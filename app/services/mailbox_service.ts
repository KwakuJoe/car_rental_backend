import app from '@adonisjs/core/services/app'
import logger from '@adonisjs/core/services/logger'
import mail from '@adonisjs/mail/services/main'
import { ImapFlow, type MessageStructureObject } from 'imapflow'
import { simpleParser, type ParsedMail } from 'mailparser'
import MailComposer from 'nodemailer/lib/mail-composer/index.js'
import { randomUUID } from 'node:crypto'
import { DateTime } from 'luxon'
import env from '#start/env'
import OutboundMessage from '#models/outbound_message'

const PAGE = 50

export type MailSummary = {
  uid: number
  from: string
  subject: string
  date: string | null
  seen: boolean
  hasAttachments: boolean
}

/** What the mailbox does for us - the real one is IMAP, tests swap in a fake */
export type MailboxClient = {
  /** Newest first, at most `limit`, only uids below `before` when given */
  list(limit: number, before?: number): Promise<MailSummary[]>
  /** The raw email, or null when there's no such uid */
  source(uid: number): Promise<Buffer | null>
  markSeen(uid: number): Promise<void>
  /** How many emails in the inbox are unread */
  unseen(): Promise<number>
  /** A copy of what we sent, in the Sent folder */
  saveSent(raw: Buffer): Promise<void>
}

/** The mailbox isn't set up, can't be reached, or refused the login. */
export class MailboxError extends Error {}

// Tests never reach a real mailbox, even when .env has one
const configured = () => !app.inTest && !!env.get('IMAP_USER') && !!env.get('IMAP_PASSWORD')

const hasAttachment = (node?: MessageStructureObject): boolean =>
  !!node &&
  (node.disposition === 'attachment' ||
    (node.childNodes ?? []).some((child) => hasAttachment(child)))

async function connected() {
  const client = new ImapFlow({
    host: env.get('IMAP_HOST') ?? 'imap.hostinger.com',
    port: env.get('IMAP_PORT') ?? 993,
    secure: true,
    auth: { user: env.get('IMAP_USER')!, pass: env.get('IMAP_PASSWORD')!.release() },
    logger: false,
  })
  // Without a listener a dropped connection would crash the server
  client.on('error', (error: Error) =>
    logger.warn({ err: error.message }, 'Mailbox connection error')
  )
  try {
    await client.connect()
  } catch (error) {
    throw new MailboxError(
      `We couldn't open the mailbox (${(error as Error).message}). Check IMAP_USER and IMAP_PASSWORD.`
    )
  }
  return client
}

/**
 * One connection kept open and shared: logging in to Hostinger takes about a second,
 * so doing it per request made every click slow. imapflow queues the commands.
 * When the server drops it (idle timeout, network), the next call reconnects.
 */
let shared: Promise<ImapFlow> | null = null

async function connection() {
  const current = shared && (await shared.catch(() => null))
  if (current?.usable) return current
  shared = connected()
  shared.catch(() => (shared = null))
  return shared
}

async function withInbox<T>(work: (client: ImapFlow) => Promise<T>): Promise<T> {
  const client = await connection()
  const lock = await client.getMailboxLock('INBOX')
  try {
    return await work(client)
  } finally {
    lock.release()
  }
}

const imapClient: MailboxClient = {
  list: (limit, before) =>
    withInbox(async (client) => {
      const all = (await client.search({ all: true }, { uid: true })) || []
      const uids = all
        .filter((uid) => !before || uid < before)
        .sort((a, b) => b - a)
        .slice(0, limit)
      if (uids.length === 0) return []
      const rows: MailSummary[] = []
      for await (const message of client.fetch(
        uids,
        { uid: true, envelope: true, flags: true, bodyStructure: true },
        { uid: true }
      )) {
        const sender = message.envelope?.from?.[0]
        rows.push({
          uid: message.uid,
          from: sender ? sender.name || sender.address || '' : '',
          subject: message.envelope?.subject ?? '',
          date: message.envelope?.date ? new Date(message.envelope.date).toISOString() : null,
          seen: message.flags?.has('\\Seen') ?? false,
          hasAttachments: hasAttachment(message.bodyStructure),
        })
      }
      return rows.sort((a, b) => b.uid - a.uid)
    }),
  source: (uid) =>
    withInbox(async (client) => {
      const message = await client.fetchOne(String(uid), { source: true }, { uid: true })
      return message && message.source ? message.source : null
    }),
  markSeen: (uid) =>
    withInbox(async (client) => {
      await client.messageFlagsAdd(String(uid), ['\\Seen'], { uid: true })
    }),
  unseen: async () => {
    const client = await connection()
    const status = await client.status('INBOX', { unseen: true })
    return status.unseen ?? 0
  },
  saveSent: async (raw) => {
    const client = await connection()
    const folders = await client.list()
    const sent = folders.find((folder) => folder.specialUse === '\\Sent')?.path ?? 'INBOX.Sent'
    await client.append(sent, raw, ['\\Seen'])
  },
}

const address = (parsed: ParsedMail['from']) => parsed?.text ?? ''

/**
 * The business mailbox (Hostinger), read live over IMAP - nothing is copied
 * into our database. Replies go out through the same SMTP as customer
 * messages, threaded onto the email they answer.
 */
export default class MailboxService {
  private static mock: MailboxClient | null = null
  private static unread: { count: number; at: number } | null = null

  static setMockClient(client: MailboxClient | null) {
    this.mock = client
    this.unread = null
  }

  private static client() {
    if (this.mock) return this.mock
    if (!configured()) throw new MailboxError('The mailbox isn’t set up.')
    return imapClient
  }

  static isConfigured() {
    return !!this.mock || configured()
  }

  static list(before?: number) {
    return this.client().list(PAGE, before)
  }

  /**
   * Unread emails, for the notification bell. Every open dashboard polls the bell,
   * so the mailbox is asked at most every 30 seconds. Never throws: 0 when it can't tell.
   */
  static async unreadCount() {
    if (!this.isConfigured()) return 0
    if (this.unread && Date.now() - this.unread.at < 30_000) return this.unread.count
    try {
      this.unread = { count: await this.client().unseen(), at: Date.now() }
      return this.unread.count
    } catch (error) {
      logger.warn({ err: (error as Error).message }, 'Could not count unread emails')
      return 0
    }
  }

  private static async parsed(uid: number) {
    const raw = await this.client().source(uid)
    return raw ? simpleParser(raw) : null
  }

  /** One email, read in full (and marked as read in the mailbox). */
  static async get(uid: number) {
    const raw = await this.client().source(uid)
    if (!raw) return null
    const [email] = await Promise.all([simpleParser(raw), this.client().markSeen(uid)])
    this.unread = null // the bell counts it as read straight away
    return {
      uid,
      from: address(email.from),
      to: Array.isArray(email.to) ? email.to.map((to) => to.text).join(', ') : address(email.to),
      cc: Array.isArray(email.cc) ? email.cc.map((cc) => cc.text).join(', ') : address(email.cc),
      date: email.date?.toISOString() ?? null,
      subject: email.subject ?? '',
      text: email.text ?? '',
      // Shown by the dashboard in a sandboxed iframe: nothing in it can run
      html: email.html || null,
      // Inline pictures are already in the HTML (cid: becomes data:), so only real attachments
      attachments: email.attachments
        .map((attachment, index) => ({
          index,
          filename: attachment.filename ?? `attachment-${index + 1}`,
          contentType: attachment.contentType,
          size: attachment.size,
          inline:
            attachment.related || (attachment.contentDisposition === 'inline' && !!attachment.cid),
        }))
        .filter((attachment) => !attachment.inline)
        .map(({ inline: _inline, ...attachment }) => attachment),
    }
  }

  static async attachment(uid: number, index: number) {
    const email = await this.parsed(uid)
    const attachment = email?.attachments[index]
    if (!attachment) return null
    return {
      // Safe in a Content-Disposition header: no quotes, slashes or control characters
      filename: (attachment.filename ?? `attachment-${index + 1}`).replace(/["\\/\r\n]/g, '_'),
      contentType: attachment.contentType,
      content: attachment.content,
    }
  }

  /** Answer an email: sent from the mailbox's address, on the same thread, copied to Sent. */
  static async reply(uid: number, body: string) {
    const email = await this.parsed(uid)
    if (!email) return null
    const recipient = email.replyTo?.value[0]?.address ?? email.from?.value[0]?.address
    if (!recipient) throw new MailboxError('This email has no address to reply to.')
    const subject = /^re:/i.test(email.subject ?? '')
      ? email.subject!
      : `Re: ${email.subject ?? ''}`
    const references = [
      ...(Array.isArray(email.references)
        ? email.references
        : email.references
          ? [email.references]
          : []),
      ...(email.messageId ? [email.messageId] : []),
    ]
    // The mailbox's own address (always set outside tests: client() refuses otherwise)
    const fromAddress = env.get('IMAP_USER') ?? env.get('MAIL_FROM_ADDRESS') ?? 'no-reply@localhost'
    const fromName = env.get('MAIL_FROM_NAME')
    const messageId = `<${randomUUID()}@${fromAddress.split('@')[1] ?? 'mailbox'}>`

    try {
      await mail.send((message) => {
        message
          .from(fromAddress, fromName)
          .to(recipient)
          .subject(subject)
          .text(body)
          .messageId(messageId)
        if (email.messageId) message.inReplyTo(email.messageId)
        if (references.length) message.references(references)
      })
    } catch (error) {
      throw new MailboxError(`The reply couldn't be sent (${(error as Error).message}).`)
    }

    // Best effort: the reply has gone either way
    try {
      const raw = await new MailComposer({
        from: fromName ? { name: fromName, address: fromAddress } : fromAddress,
        to: recipient,
        subject,
        text: body,
        messageId,
        inReplyTo: email.messageId,
        references,
        date: new Date(),
      })
        .compile()
        .build()
      await this.client().saveSent(raw)
    } catch (error) {
      logger.warn({ err: (error as Error).message }, 'Reply sent, but not copied to Sent')
    }

    await OutboundMessage.create({
      channel: 'email',
      to: recipient,
      kind: 'mailbox_reply',
      subject,
      body,
      html: null,
      bookingId: null,
      attachment: null,
      status: 'sent',
      attempts: 1,
      nextAttemptAt: null,
      sentAt: DateTime.now(),
    })
    return { to: recipient, subject }
  }
}

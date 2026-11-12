import { test } from '@japa/runner'
import testUtils from '@adonisjs/core/services/test_utils'
import mail from '@adonisjs/mail/services/main'
import AuditLog from '#models/audit_log'
import OutboundMessage from '#models/outbound_message'
import Role from '#models/role'
import User from '#models/user'
import MailboxService, { MailboxError, type MailboxClient } from '#services/mailbox_service'

const json = (response: { body(): unknown }) => response.body() as Record<string, any>

// A customer's email with a PDF attached, as the mail server keeps it
const RAW = [
  'From: Ama Owusu <ama@example.test>',
  'To: info@wynk.test',
  'Subject: Can I extend my booking?',
  'Date: Thu, 05 Nov 2026 10:00:00 +0000',
  'Message-ID: <ama-1@example.test>',
  'References: <earlier@example.test>',
  'MIME-Version: 1.0',
  'Content-Type: multipart/mixed; boundary="b1"',
  '',
  '--b1',
  'Content-Type: text/html; charset=utf-8',
  '',
  '<p>Hello, can I keep the car <b>one more day</b>?</p><img src="cid:logo1">',
  '--b1',
  'Content-Type: image/png',
  'Content-ID: <logo1>',
  'Content-Disposition: inline',
  'Content-Transfer-Encoding: base64',
  '',
  'iVBORw0KGgo=',
  '--b1',
  'Content-Type: application/pdf; name="ticket.pdf"',
  'Content-Disposition: attachment; filename="tick\\"et.pdf"',
  'Content-Transfer-Encoding: base64',
  '',
  Buffer.from('%PDF-1.4 test').toString('base64'),
  '--b1--',
  '',
].join('\r\n')

function fakeMailbox() {
  const seen: number[] = []
  const saved: Buffer[] = []
  const client: MailboxClient = {
    list: async (limit, before) =>
      [
        {
          uid: 7,
          from: 'Ama Owusu',
          subject: 'Can I extend my booking?',
          date: null,
          seen: false,
          hasAttachments: true,
        },
        { uid: 3, from: 'Kofi', subject: 'Thanks', date: null, seen: true, hasAttachments: false },
      ]
        .filter((row) => !before || row.uid < before)
        .slice(0, limit),
    source: async (uid) => (uid === 7 ? Buffer.from(RAW) : null),
    markSeen: async (uid) => {
      seen.push(uid)
    },
    unseen: async () => 4 - seen.length,
    saveSent: async (raw) => {
      saved.push(raw)
    },
  }
  return { client, seen, saved }
}

async function staff() {
  const ownerRole = await Role.create({ name: 'Owner', slug: 'owner', isSuperAdmin: true })
  const deskRole = await Role.create({ name: 'Desk', slug: 'desk' })
  const owner = await User.create({
    email: 'owner@wynk.test',
    password: 'Password123!',
    roleId: ownerRole.id,
  })
  const desk = await User.create({
    email: 'desk@wynk.test',
    password: 'Password123!',
    roleId: deskRole.id,
  })
  return { owner, desk }
}

test.group('mailbox (Emails page)', (group) => {
  group.each.setup(() => testUtils.db().withGlobalTransaction())
  group.each.teardown(() => {
    MailboxService.setMockClient(null)
    mail.restore()
  })

  test('only staff allowed to; not set up says so', async ({ client, assert }) => {
    const { owner, desk } = await staff()
    const refused = await client.get('/api/v1/admin/mailbox').loginAs(desk)
    refused.assertStatus(403)

    const notSetUp = await client.get('/api/v1/admin/mailbox').loginAs(owner)
    notSetUp.assertStatus(200)
    assert.isFalse(json(notSetUp).data.configured)
  })

  test('list, open (marked read), attachment with a safe name', async ({ client, assert }) => {
    const { owner } = await staff()
    const fake = fakeMailbox()
    MailboxService.setMockClient(fake.client)

    const list = json(await client.get('/api/v1/admin/mailbox').loginAs(owner)).data
    assert.isTrue(list.configured)
    assert.deepEqual(
      list.emails.map((email: { uid: number }) => email.uid),
      [7, 3]
    )
    const older = json(await client.get('/api/v1/admin/mailbox').qs({ before: 7 }).loginAs(owner))
    assert.deepEqual(
      older.data.emails.map((email: { uid: number }) => email.uid),
      [3]
    )

    const opened = await client.get('/api/v1/admin/mailbox/7').loginAs(owner)
    opened.assertStatus(200)
    const email = json(opened).data
    assert.include(email.from, 'ama@example.test')
    assert.equal(email.subject, 'Can I extend my booking?')
    assert.include(email.html, 'one more day')
    // The inline picture is shown in the HTML, not offered as a download
    assert.include(email.html, 'src="data:image/png;base64,')
    assert.lengthOf(email.attachments, 1)
    assert.equal(email.attachments[0].contentType, 'application/pdf')
    assert.deepEqual(fake.seen, [7])

    const missing = await client.get('/api/v1/admin/mailbox/99').loginAs(owner)
    missing.assertStatus(404)

    const file = await client
      .get(`/api/v1/admin/mailbox/7/attachments/${email.attachments[0].index}`)
      .loginAs(owner)
    file.assertStatus(200)
    assert.equal(file.header('content-type'), 'application/pdf')
    assert.equal(file.header('content-disposition'), 'attachment; filename="tick_et.pdf"')
  })

  test('a reply goes on the same thread, is copied to Sent, logged and audited', async ({
    client,
    assert,
  }) => {
    const { owner } = await staff()
    const fake = fakeMailbox()
    MailboxService.setMockClient(fake.client)
    const { messages } = mail.fake()

    const sent = await client
      .post('/api/v1/admin/mailbox/7/reply')
      .json({ body: 'Yes - one more day is fine.' })
      .loginAs(owner)
    sent.assertStatus(201)

    messages.assertSent((message) => {
      const fields = message.toJSON().message
      return (
        message.hasTo('ama@example.test') &&
        message.hasSubject('Re: Can I extend my booking?') &&
        fields.inReplyTo === '<ama-1@example.test>' &&
        JSON.stringify(fields.references) ===
          JSON.stringify(['<earlier@example.test>', '<ama-1@example.test>'])
      )
    })
    assert.lengthOf(fake.saved, 1)
    assert.include(fake.saved[0].toString(), 'In-Reply-To: <ama-1@example.test>')
    const logged = await OutboundMessage.findByOrFail('kind', 'mailbox_reply')
    assert.equal(logged.status, 'sent')
    assert.isNotNull(await AuditLog.findBy('action', 'mailbox.replied'))

    const empty = await client
      .post('/api/v1/admin/mailbox/7/reply')
      .json({ body: ' ' })
      .loginAs(owner)
    empty.assertStatus(422)
  })

  test('the bell counts unread emails for staff who can read them', async ({ client, assert }) => {
    const { owner, desk } = await staff()
    MailboxService.setMockClient(fakeMailbox().client)
    const count = async (user: User) =>
      json(await client.get('/api/v1/admin/notifications/unread-count').loginAs(user)).data.emails

    assert.equal(await count(owner), 4)
    assert.equal(await count(desk), 0)
    await client.get('/api/v1/admin/mailbox/7').loginAs(owner)
    assert.equal(await count(owner), 3) // reading it clears it from the bell straight away
  })

  test('the mailbox refusing us is a 503 with a message, not a crash', async ({
    client,
    assert,
  }) => {
    const { owner } = await staff()
    const fake = fakeMailbox()
    MailboxService.setMockClient({
      ...fake.client,
      list: async () => {
        throw new MailboxError('We couldn’t open the mailbox (login failed).')
      },
    })
    const response = await client.get('/api/v1/admin/mailbox').loginAs(owner)
    response.assertStatus(503)
    assert.include(json(response).message, 'login failed')
  })
})

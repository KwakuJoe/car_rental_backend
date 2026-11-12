import type { HttpContext } from '@adonisjs/core/http'
import AuditService from '#services/audit_service'
import MailboxService, { MailboxError } from '#services/mailbox_service'
import { mailboxListValidator, mailboxReplyValidator } from '#validators/mailbox'

const unavailable = (response: HttpContext['response'], error: unknown) => {
  if (error instanceof MailboxError) return response.serviceUnavailable({ message: error.message })
  throw error
}

const uidOf = (value: string) => {
  const uid = Number(value)
  return Number.isInteger(uid) && uid > 0 ? uid : null
}

/** The business mailbox (Hostinger) in the dashboard: read and reply (emails.view). */
export default class MailboxController {
  async index({ request, response }: HttpContext) {
    const { before } = await request.validateUsing(mailboxListValidator)
    if (!MailboxService.isConfigured()) {
      return response.ok({
        message: 'The mailbox isn’t set up',
        data: { configured: false, emails: [] },
      })
    }
    try {
      const emails = await MailboxService.list(before)
      return response.ok({ message: 'Mailbox', data: { configured: true, emails } })
    } catch (error) {
      return unavailable(response, error)
    }
  }

  async show({ params, response }: HttpContext) {
    const uid = uidOf(params.uid)
    try {
      const email = uid ? await MailboxService.get(uid) : null
      if (!email) return response.notFound({ message: 'That email isn’t in the mailbox.' })
      return response.ok({ message: 'Email', data: email })
    } catch (error) {
      return unavailable(response, error)
    }
  }

  async attachment({ params, response }: HttpContext) {
    const uid = uidOf(params.uid)
    try {
      const file = uid ? await MailboxService.attachment(uid, Number(params.index)) : null
      if (!file) return response.notFound({ message: 'That attachment isn’t there.' })
      response.header('Content-Type', file.contentType)
      response.header('Content-Disposition', `attachment; filename="${file.filename}"`)
      return response.send(file.content)
    } catch (error) {
      return unavailable(response, error)
    }
  }

  async reply(ctx: HttpContext) {
    const { params, request, response } = ctx
    const uid = uidOf(params.uid)
    const { body } = await request.validateUsing(mailboxReplyValidator)
    try {
      const sent = uid ? await MailboxService.reply(uid, body) : null
      if (!sent) return response.notFound({ message: 'That email isn’t in the mailbox.' })
      await AuditService.record(ctx, {
        action: 'mailbox.replied',
        subject: { type: 'email', id: String(uid), label: sent.subject },
        metadata: { to: sent.to },
      })
      return response.created({ message: `Reply sent to ${sent.to}`, data: sent })
    } catch (error) {
      return unavailable(response, error)
    }
  }
}

import vine from '@vinejs/vine'

export const mailboxListValidator = vine.create({
  // "Load more": emails older than this one
  before: vine.number().withoutDecimals().min(1).optional(),
})

export const mailboxReplyValidator = vine.create({
  body: vine.string().trim().minLength(1).maxLength(20_000),
})

import vine from '@vinejs/vine'
import { ALERT_CHANNELS, STAFF_ALERT_KEYS, type StaffAlertKey } from '#models/alert_recipient'

const channels = () => vine.array(vine.enum(ALERT_CHANNELS)).distinct().optional()

/**
 * Every alert in STAFF_ALERTS - built from the list, so a new alert can't be
 * left out (VineJS drops keys it doesn't know, so a missing one would
 * silently never save).
 */
const alertFields = Object.fromEntries(STAFF_ALERT_KEYS.map((key) => [key, channels()])) as Record<
  StaffAlertKey,
  ReturnType<typeof channels>
>

/** A person on the alert list: name, phone and/or email, and which alerts by which channel (see STAFF_ALERTS). */
export const alertRecipientValidator = vine.create({
  name: vine.string().trim().minLength(2).maxLength(120),
  phone: vine.string().trim().maxLength(20).nullable().optional(),
  email: vine.string().trim().email().maxLength(254).nullable().optional(),
  alerts: vine.object(alertFields),
  active: vine.boolean().optional(),
})

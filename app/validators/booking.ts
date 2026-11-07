import vine from '@vinejs/vine'
import { BOOKING_SOURCES, BOOKING_STATUSES } from '#models/booking'
import { MODIFICATION_TYPES } from '#models/booking_modification'
import { DRIVER_STATUSES } from '#models/driver'
import { FUEL_TYPES, TRANSMISSIONS } from '#models/car'
import { DRIVE_TYPES } from '#models/rate_plan'
import { paginationFields } from '#validators/shared'

const reason = () => vine.string().trim().minLength(3).maxLength(500)

export const createBookingValidator = vine.create({
  customerId: vine.string(),
  carId: vine.string(),
  // ISO date-times in the business time zone, e.g. "2026-12-20T09:00"
  pickupAt: vine.string().trim(),
  returnAt: vine.string().trim(),
  driveType: vine.enum(DRIVE_TYPES),
  source: vine.enum(BOOKING_SOURCES.filter((source) => source !== 'website')),
  outOfTown: vine.boolean().optional(),
  driverNightsAway: vine.number().withoutDecimals().min(0).max(90).optional(),
  extras: vine
    .array(
      vine.object({
        extraId: vine.string(),
        quantity: vine.number().withoutDecimals().min(1).max(20),
      })
    )
    .optional(),
  // Omit for the default plan; null for none
  protectionPlanId: vine.string().nullable().optional(),
  deliveryZoneId: vine.string().nullable().optional(),
  deliveryAddress: vine.string().trim().maxLength(500).nullable().optional(),
  collectionZoneId: vine.string().nullable().optional(),
  collectionAddress: vine.string().trim().maxLength(500).nullable().optional(),
  destination: vine.string().trim().maxLength(500).nullable().optional(),
  notes: vine.string().trim().maxLength(2000).nullable().optional(),
  // Pesewas off the rental; any discount needs a reason
  discountAmount: vine.number().withoutDecimals().min(0).optional(),
  discountReason: reason().nullable().optional(),
  // Manager only: let a blacklisted customer, an under-age driver or a big discount through
  overrideReason: reason().nullable().optional(),
  // true = confirmed now (staff confirmed / pay at pickup); false = held, waiting
  confirm: vine.boolean().optional(),
})

export const updateBookingValidator = vine.create({
  destination: vine.string().trim().maxLength(500).nullable().optional(),
  notes: vine.string().trim().maxLength(2000).nullable().optional(),
})

export const cancelBookingValidator = vine.create({
  reason: reason(),
})

export const bookingFilterValidator = vine.create({
  ...paginationFields,
  // reference, customer name or phone
  search: vine.string().trim().optional(),
  status: vine.enum(BOOKING_STATUSES).optional(),
  customerId: vine.string().optional(),
  carId: vine.string().optional(),
  source: vine.enum(BOOKING_SOURCES).optional(),
  driveType: vine.enum(DRIVE_TYPES).optional(),
  // pickup date range (YYYY-MM-DD, business time zone)
  dateFrom: vine.date({ formats: ['YYYY-MM-DD'] }).optional(),
  dateTo: vine.date({ formats: ['YYYY-MM-DD'] }).optional(),
  sortBy: vine.enum(['pickupAt', 'createdAt'] as const).optional(),
  // Held, confirmed or on rent, and not yet due back
  upcoming: vine.boolean().optional(),
})

export const availabilityValidator = vine.create({
  // Default: from now, for one day
  from: vine.string().trim().optional(),
  to: vine.string().trim().optional(),
  categoryId: vine.string().optional(),
  driveType: vine.enum(DRIVE_TYPES).optional(),
  transmission: vine.enum(TRANSMISSIONS).optional(),
  fuelType: vine.enum(FUEL_TYPES).optional(),
  // make, model or plate
  search: vine.string().trim().optional(),
  page: vine.number().min(1).optional(),
  limit: vine.number().min(1).max(100).optional(),
})

export const calendarValidator = vine.create({
  // Days (YYYY-MM-DD) in the business time zone; `to` is the last day shown.
  // Default: today and the next 13 days.
  from: vine.date({ formats: ['YYYY-MM-DD'] }).optional(),
  to: vine.date({ formats: ['YYYY-MM-DD'] }).optional(),
  categoryId: vine.string().optional(),
  // make, model or plate
  search: vine.string().trim().optional(),
  page: vine.number().min(1).optional(),
  limit: vine.number().min(1).max(100).optional(),
})

export const modificationValidator = vine.create({
  type: vine.enum(MODIFICATION_TYPES),
  // ISO date-times in the business time zone
  pickupAt: vine.string().trim().optional(),
  returnAt: vine.string().trim().optional(),
  carId: vine.string().optional(),
  charge: vine.enum(['none', 'difference'] as const).optional(),
  reason: vine.string().trim().maxLength(500).nullable().optional(),
})

export const assignDriverValidator = vine.create({
  driverId: vine.string().nullable(),
})

const driverFields = () => ({
  userId: vine.string().nullable().optional(),
  fullName: vine.string().trim().minLength(2).maxLength(150),
  phone: vine.string().trim().maxLength(20),
  // Optional (added later), but a number and its expiry come together - checked in the controller
  licenceNo: vine.string().trim().toUpperCase().minLength(3).maxLength(60).nullable().optional(),
  licenceClass: vine.string().trim().toUpperCase().maxLength(20).nullable().optional(),
  licenceExpiresOn: vine
    .date({ formats: ['YYYY-MM-DD'] })
    .nullable()
    .optional(),
  status: vine.enum(DRIVER_STATUSES).optional(),
  dailyRateAmount: vine.number().withoutDecimals().min(0).max(100_000_00).optional(),
  notes: vine.string().trim().maxLength(2000).nullable().optional(),
})

export const driverValidator = vine.create(driverFields())

export const driverFilterValidator = vine.create({
  ...paginationFields,
  search: vine.string().trim().optional(),
  status: vine.enum(DRIVER_STATUSES).optional(),
  // Free for a booking's time (YYYY-MM-DDTHH:mm, business time zone)
  availableFrom: vine.string().trim().optional(),
  availableTo: vine.string().trim().optional(),
  excludeBookingId: vine.string().optional(),
})

import type { HttpContext } from '@adonisjs/core/http'
import db from '@adonisjs/lucid/services/db'
import { createHash, randomBytes } from 'node:crypto'
import { DateTime } from 'luxon'
import Booking from '#models/booking'
import Branch from '#models/branch'
import Business from '#models/business'
import Car from '#models/car'
import CarAllocation from '#models/car_allocation'
import Category from '#models/category'
import ClosureDate from '#models/closure_date'
import Customer from '#models/customer'
import CustomerIdentity, {
  GHANA_CARD_PATTERN,
  ID_TYPES,
  LICENCE_TYPES,
} from '#models/customer_identity'
import DeliveryZone from '#models/delivery_zone'
import Extra from '#models/extra'
import File from '#models/file'
import OpeningHour from '#models/opening_hour'
import Fee from '#models/fee'
import Payment from '#models/payment'
import PricingRule from '#models/pricing_rule'
import ProtectionPlan from '#models/protection_plan'
import RatePlan from '#models/rate_plan'
import TermsVersion from '#models/terms_version'
import encryption from '@adonisjs/core/services/encryption'
import AuditService from '#services/audit_service'
import AvailabilityService from '#services/availability_service'
import BookingService, { BookingError } from '#services/bookings/booking_service'
import { CustomerStatusService } from '#services/customers/customer_status_service'
import BookingMessages from '#services/messages/booking_messages'
import StaffAlerts from '#services/messages/staff_alerts'
import NotificationService from '#services/notification_service'
import PaymentService, { normaliseRef } from '#services/payments/payment_service'
import PricingService, { type Quote, QuoteError } from '#services/pricing/pricing_service'
import SettingsService from '#services/settings/settings_service'
import IdPhotoService from '#services/customers/id_photo_service'
import { normalizeDocumentNumber, normalizePhone } from '#helpers/phone'
import { formatMoney } from '#helpers/money'

export type DriveType = 'self_drive' | 'chauffeur'

export type PublicTrip = {
  carId: string
  pickupAt: string
  returnAt: string
  driveType: DriveType
  outOfTown?: boolean
  driverNightsAway?: number
  extras?: { extraId: string; quantity: number }[]
  /** undefined = the default plan, null = none */
  protectionPlanId?: string | null
  collectionZoneId?: string | null
}

export type PublicBookingInput = PublicTrip & {
  deliveryAddress: string
  deliveryLatitude?: number | null
  deliveryLongitude?: number | null
  collectionAddress?: string | null
  destination?: string | null
  customer: {
    fullName: string
    phone: string
    email?: string | null
    ghanaCardNumber?: string | null
    passportNumber?: string | null
    licenceNumber?: string | null
    licenceExpiresOn?: DateTime | null
  }
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')

/** Statuses an online customer can still pay into */
const PAYABLE = ['pending', 'confirmed', 'on_rent', 'returned']

/** A dropped pin on Google Maps - opens in the app on a phone. */
const pinUrl = (latitude: unknown, longitude: unknown) =>
  latitude === null || longitude === null || latitude === undefined || longitude === undefined
    ? null
    : `https://www.google.com/maps/search/?api=1&query=${Number(latitude)},${Number(longitude)}`

/**
 * The public website's side of bookings (Phase 7 MVP). Everything a
 * visitor sees goes through here, so nothing private leaks: no
 * registration numbers, VINs, staff names, other customers. Bookings reuse
 * BookingService.create with the online rules (notice period, no
 * overrides, the online hold); payments reuse PaymentService.
 */
export default class PublicBookingService {
  // ── Site ──────────────────────────────────────────────────────────

  /** Business details, opening hours and the online catalogue for the website. */
  static async site() {
    const [business, branch, categories, extras, plans, zones, terms] = await Promise.all([
      Business.query().preload('logo').preload('cover').firstOrFail(),
      Branch.query().where('is_main', true).first(),
      Category.query()
        .where('active', true)
        .whereHas('cars', (cars) => cars.where('is_listed_online', true).where('status', 'active'))
        .orderBy('sort_order', 'asc'),
      Extra.query().where('active', true).where('available_online', true).orderBy('sort_order'),
      ProtectionPlan.query()
        .where('active', true)
        .where('available_online', true)
        .orderBy('sort_order'),
      // Collection zones only: online delivery is free, to the customer's address
      DeliveryZone.query()
        .where('active', true)
        .where('available_online', true)
        .orderBy('sort_order'),
      TermsVersion.current(),
    ])
    const today = DateTime.now().toISODate()!
    const [hours, closures] = branch
      ? await Promise.all([
          OpeningHour.query().where('branch_id', branch.id).orderBy('weekday', 'asc'),
          // Upcoming days the office is shut (holidays) - the date pickers skip them
          ClosureDate.query()
            .where('branch_id', branch.id)
            .where('date', '>=', today)
            .where('date', '<=', DateTime.now().plus({ months: 12 }).toISODate()!)
            .orderBy('date', 'asc'),
        ])
      : [[], []]
    const [onlineBookings, holdHours, leadHours, minAge, fleetView, idPhotoDays] =
      await Promise.all([
        SettingsService.get('booking.online_bookings_enabled'),
        SettingsService.get('booking.online_hold_hours'),
        SettingsService.get('booking.min_lead_hours'),
        SettingsService.get('booking.min_driver_age'),
        SettingsService.get('booking.website_fleet_view'),
        SettingsService.get('documents.id_photo_retention_days'),
      ])
    return {
      business: {
        name: business.tradingName || business.name,
        email: business.email,
        phone: business.phone,
        whatsappPhone: business.whatsappPhone,
        address: business.address,
        city: business.city,
        region: business.region,
        digitalAddress: business.digitalAddress,
        /** The office on Google Maps (Settings → Business) - "View on map" */
        mapsUrl: business.mapsUrl,
        logoUrl: business.logo?.url ?? null,
        coverUrl: business.cover?.url ?? null,
        currency: business.currency,
        timezone: business.timezone,
        partners: business.partners ?? [],
        social: {
          instagram: business.instagramUrl,
          facebook: business.facebookUrl,
          tiktok: business.tiktokUrl,
          x: business.xUrl,
        },
      },
      closures: closures.map((closure) => ({
        date: closure.date.toISODate()!,
        reason: closure.reason,
      })),
      openingHours: hours.map((hour) => ({
        weekday: hour.weekday,
        isClosed: Boolean(hour.isClosed),
        opensAt: hour.opensAt,
        closesAt: hour.closesAt,
      })),
      rules: {
        onlineBookings,
        holdHours,
        leadHours,
        minDriverAge: minAge,
        /** "Our fleet": 'categories' (grouped) or 'cars' (one list) */
        fleetView,
        /** ID photos are deleted this long after the rental (privacy page) */
        idPhotoRetentionDays: idPhotoDays,
      },
      categories: categories.map((category) => ({
        id: category.id,
        name: category.name,
        slug: category.slug,
        image: category.image,
        seats: category.seats,
      })),
      extras: extras.map((extra) => ({
        id: extra.id,
        name: extra.name,
        description: extra.description,
        amount: extra.amount,
        chargeType: extra.chargeType,
        maxQuantity: extra.maxQuantity,
      })),
      protectionPlans: plans.map((plan) => ({
        id: plan.id,
        name: plan.name,
        description: plan.description,
        perDayAmount: plan.perDayAmount,
        excessAmount: plan.excessAmount,
        isDefault: Boolean(plan.isDefault),
      })),
      deliveryZones: zones.map((zone) => ({
        id: zone.id,
        name: zone.name,
        description: zone.description,
        collectionAmount: zone.collectionAmount,
        mapsUrl: zone.mapsUrl,
      })),
      terms: terms ? { version: terms.version, body: terms.body } : null,
      pricing: await this.pricing(categories),
    }
  }

  /**
   * What the website shows about prices before anyone picks dates: each
   * category's day / week / month rates (self-drive and with a driver), the
   * running offers and peak dates (pricing rules), the charges at return
   * (fees) and the policies that affect the price. Only public numbers.
   */
  private static async pricing(categories: Category[]) {
    const today = DateTime.now().toISODate()!
    const ids = categories.map((category) => category.id)
    const [plans, rules, fees, counts, settings] = await Promise.all([
      ids.length
        ? RatePlan.query()
            .whereIn('category_id', ids)
            .whereNull('car_id')
            .where('active', true)
            .where((q) => q.whereNull('effective_from').orWhere('effective_from', '<=', today))
            .where((q) => q.whereNull('effective_to').orWhere('effective_to', '>=', today))
            .orderBy('effective_from', 'desc')
        : [],
      PricingRule.query().where('active', true).orderBy('priority', 'desc'),
      Fee.query().where('active', true).orderBy('sort_order'),
      ids.length
        ? db
            .from('cars')
            .whereIn('category_id', ids)
            .where('is_listed_online', true)
            .where('status', 'active')
            .groupBy('category_id')
            .select('category_id')
            .count('* as total')
        : [],
      Promise.all([
        SettingsService.get('pricing.weekly_threshold_days'),
        SettingsService.get('pricing.monthly_threshold_days'),
        SettingsService.get('rental.fuel_policy'),
        SettingsService.get('rental.mileage_policy'),
        SettingsService.get('rental.daily_km_allowance'),
        SettingsService.get('cancellation.full_refund_hours'),
        SettingsService.get('cancellation.fee_only_hours'),
        SettingsService.get('cancellation.late_charge_days'),
        SettingsService.get('booking.min_licence_years'),
        SettingsService.get('booking.min_rental_days'),
        SettingsService.get('booking.return_grace_minutes'),
        SettingsService.get('booking.after_hours_fee'),
      ]),
    ])
    const [
      weeklyFromDays,
      monthlyFromDays,
      fuelPolicy,
      mileagePolicy,
      dailyKmAllowance,
      freeCancellationHours,
      feeOnlyHours,
      lateChargeDays,
      minLicenceYears,
      minRentalDays,
      returnGraceMinutes,
      afterHoursFee,
    ] = settings
    const carsIn = new Map(counts.map((row: any) => [row.category_id, Number(row.total)]))
    // The newest plan in effect per category and drive type (they come newest first)
    const planFor = (categoryId: string, driveType: DriveType) =>
      plans.find((plan) => plan.categoryId === categoryId && plan.driveType === driveType) ?? null
    const mileage = (plan: RatePlan) =>
      plan.mileageMode === 'unlimited' ||
      (plan.mileageMode === 'default' && mileagePolicy === 'unlimited')
        ? { unlimited: true, includedKmPerDay: null, excessKmAmount: null }
        : {
            unlimited: false,
            includedKmPerDay:
              plan.mileageMode === 'limited' ? plan.includedKmPerDay : dailyKmAllowance,
            excessKmAmount: plan.excessKmAmount,
          }
    const names = new Map(categories.map((category) => [category.id, category.name]))

    return {
      weeklyFromDays,
      monthlyFromDays,
      categories: categories.map((category) => {
        const self = planFor(category.id, 'self_drive')
        const driver = planFor(category.id, 'chauffeur')
        return {
          id: category.id,
          name: category.name,
          slug: category.slug,
          image: category.image,
          description: category.description,
          carsCount: carsIn.get(category.id) ?? 0,
          selfDrive:
            self && category.selfDriveAllowed
              ? {
                  daily: self.dailyAmount,
                  weekly: self.weeklyAmount,
                  monthly: self.monthlyAmount,
                  mileage: mileage(self),
                }
              : null,
          chauffeur: driver
            ? {
                daily: driver.dailyAmount,
                weekly: driver.weeklyAmount,
                monthly: driver.monthlyAmount,
                outOfTownDaily: driver.outOfTownDailyAmount,
                fuelIncluded: Boolean(driver.fuelIncluded),
                driverHoursPerDay: driver.driverHoursPerDay,
                overnightAmount: driver.driverOvernightAmount,
                overtimeHourAmount: driver.driverOvertimeHourAmount,
              }
            : null,
        }
      }),
      // Running and upcoming rules only (a one-off period that has ended is history)
      rules: rules
        .filter((rule) => {
          if (rule.recursYearly || !rule.dateFrom) return true
          return (rule.dateTo ?? rule.dateFrom).toISODate()! >= today
        })
        .map((rule) => ({
          id: rule.id,
          name: rule.name,
          type: rule.type,
          adjustmentType: rule.adjustmentType,
          adjustmentValue: rule.adjustmentValue,
          dateFrom: rule.dateFrom?.toISODate() ?? null,
          dateTo: rule.dateTo?.toISODate() ?? null,
          recursYearly: Boolean(rule.recursYearly),
          weekdays: rule.weekdays,
          minRentalDays: rule.minRentalDays,
          blockOnlineBooking: Boolean(rule.blockOnlineBooking),
          categories:
            rule.appliesTo === 'categories'
              ? (rule.categoryIds ?? []).map((id) => names.get(id)).filter(Boolean)
              : rule.appliesTo === 'cars'
                ? ['Selected cars']
                : [],
        })),
      fees: fees.map((fee) => ({
        code: fee.code,
        name: fee.name,
        description: fee.description,
        amount: fee.amount,
        unit: fee.unit,
      })),
      policies: {
        fuel: fuelPolicy,
        freeCancellationHours,
        feeOnlyHours,
        lateChargeDays,
        minLicenceYears,
        minRentalDays,
        returnGraceMinutes,
        afterHoursFee,
      },
    }
  }

  // ── Cars ──────────────────────────────────────────────────────────

  private static carToJson(car: Car) {
    const photos = (car.photos ?? []).slice().sort((a, b) => Number(b.isCover) - Number(a.isCover))
    return {
      id: car.id,
      name: car.publicTitle || `${car.make} ${car.model}`,
      make: car.make,
      model: car.model,
      year: car.year,
      category: { id: car.category.id, name: car.category.name, slug: car.category.slug },
      transmission: car.transmission,
      fuelType: car.fuelType,
      seats: car.seats,
      doors: car.doors,
      luggage: car.luggage,
      features: car.features ?? [],
      description: car.publicDescription,
      selfDriveAllowed: Boolean(car.category.selfDriveAllowed),
      coverUrl: photos[0]?.file?.url ?? null,
      photos: photos.map((photo) => photo.file?.url).filter(Boolean) as string[],
    }
  }

  /** The day price a car starts from (no dates chosen): car plan first, then its category's. */
  private static async fromPrice(car: Car, driveType: DriveType) {
    const today = DateTime.now().toISODate()!
    const plan = await RatePlan.query()
      .where('active', true)
      .where('drive_type', driveType)
      .where((q) =>
        q
          .where('car_id', car.id)
          .orWhere((c) => c.where('category_id', car.categoryId).whereNull('car_id'))
      )
      .where((q) => q.whereNull('effective_from').orWhere('effective_from', '<=', today))
      .where((q) => q.whereNull('effective_to').orWhere('effective_to', '>=', today))
      .orderByRaw('car_id is null') // the car's own plan wins
      .first()
    return plan?.dailyAmount ?? null
  }

  /** The price summary a website card shows for the chosen trip. */
  private static priceToJson(quote: Quote) {
    const rental = quote.lines.find((line) => line.type === 'rental')?.amount ?? 0
    return {
      rentalDays: quote.rentalDays,
      perDay: Math.round(rental / Math.max(1, quote.rentalDays)),
      total: quote.total,
    }
  }

  /** Full breakdown for the car page and the booking steps (no registration number). */
  static quoteToJson(quote: Quote) {
    return {
      ...this.priceToJson(quote),
      pickupAt: quote.pickupAt,
      returnAt: quote.returnAt,
      driveType: quote.driveType,
      tier: quote.tier,
      lines: quote.lines.map((line) => ({
        type: line.type,
        label: line.label,
        quantity: line.quantity,
        unitAmount: line.unitAmount,
        amount: line.amount,
      })),
      subtotal: quote.subtotal,
      taxes: quote.taxes.map((tax) => ({ name: tax.name, amount: tax.amount })),
      taxTotal: quote.taxTotal,
      protection: quote.protection,
      mileage: quote.mileage,
      chauffeur: quote.chauffeur,
      displayTaxInclusive: quote.displayTaxInclusive,
      warnings: quote.warnings.map((warning) => ({ code: warning.code, message: warning.message })),
    }
  }

  /** Website listing: online cars; with dates only the free ones, priced for that trip. */
  static async cars(filters: {
    pickupAt?: DateTime
    returnAt?: DateTime
    driveType: DriveType
    categoryId?: string
    transmission?: string
    seats?: number
    sort?: 'price_asc' | 'price_desc'
  }) {
    const dated = !!filters.pickupAt && !!filters.returnAt
    const buffer = await SettingsService.get('booking.turnaround_buffer_minutes')
    const query = dated
      ? AvailabilityService.getAvailableCars(
          filters.pickupAt!,
          filters.returnAt!.plus({ minutes: buffer })
        )
      : Car.query()
          .where('status', 'active')
          .whereNull('archived_at')
          .preload('category')
          .preload('photos', (photos) => photos.preload('file').orderBy('sort_order', 'asc'))
    query.where('is_listed_online', true)
    if (filters.categoryId) query.where('category_id', filters.categoryId)
    if (filters.transmission) query.where('transmission', filters.transmission)
    if (filters.seats) query.where('seats', '>=', filters.seats)
    if (filters.driveType === 'self_drive') {
      query.whereHas('category', (category) => category.where('self_drive_allowed', true))
    }
    const cars = await query.orderBy('make', 'asc').orderBy('model', 'asc')

    type Row = ReturnType<typeof PublicBookingService.carToJson> & {
      price: ReturnType<typeof PublicBookingService.priceToJson> | null
      fromPerDay: number | null
    }
    const rows: Row[] = []
    for (const car of cars) {
      if (dated) {
        try {
          // Loaded and found free just above: no need to load or check it again
          const quote = await PricingService.quote({
            carId: car.id,
            car,
            knownAvailable: true,
            pickupAt: filters.pickupAt!,
            returnAt: filters.returnAt!,
            driveType: filters.driveType,
            online: true,
          })
          rows.push({ ...this.carToJson(car), price: this.priceToJson(quote), fromPerDay: null })
        } catch (error) {
          if (error instanceof QuoteError) continue // no price for this drive type: not offered
          throw error
        }
      } else {
        const fromPerDay = await this.fromPrice(car, filters.driveType)
        if (fromPerDay === null) continue
        rows.push({ ...this.carToJson(car), price: null, fromPerDay })
      }
    }
    const value = (row: Row) => row.price?.total ?? row.fromPerDay ?? 0
    if (filters.sort === 'price_desc') rows.sort((a, b) => value(b) - value(a))
    else if (filters.sort === 'price_asc') rows.sort((a, b) => value(a) - value(b))
    return rows
  }

  /** One online car, with its price (and whether it's free) when dates are given. */
  static async car(id: string, trip?: Omit<PublicTrip, 'carId'>) {
    const car = await Car.query()
      .where('id', id)
      .where('is_listed_online', true)
      .where('status', 'active')
      .whereNull('archived_at')
      .preload('category')
      .preload('photos', (photos) => photos.preload('file').orderBy('sort_order', 'asc'))
      .first()
    if (!car) return null
    const [selfDrive, chauffeur] = await Promise.all([
      this.fromPrice(car, 'self_drive'),
      this.fromPrice(car, 'chauffeur'),
    ])
    const base = {
      ...this.carToJson(car),
      fromPerDay: { selfDrive: car.category.selfDriveAllowed ? selfDrive : null, chauffeur },
    }
    if (!trip) return { ...base, quote: null }
    const quote = await this.quote({ ...trip, carId: car.id })
    return { ...base, quote }
  }

  /**
   * When one online car is taken, for the website's date picker: merged busy
   * ranges (bookings, holds, blocks, maintenance - with the turnaround
   * buffer) and the local days that are busy from start to end. Times only,
   * never who booked. Null when the car isn't listed online.
   */
  static async availability(carId: string, fromDate?: string, toDate?: string) {
    const car = await Car.query()
      .where('id', carId)
      .where('is_listed_online', true)
      .where('status', 'active')
      .whereNull('archived_at')
      .first()
    if (!car) return null
    const zone = await this.zone()
    const today = DateTime.now().setZone(zone).startOf('day')
    const from = fromDate ? DateTime.fromISO(fromDate, { zone }) : today
    const to = toDate ? DateTime.fromISO(toDate, { zone }) : from.plus({ days: 90 })
    if (!from.isValid || !to.isValid) throw new BookingError('from', 'Choose valid dates.')
    if (from < today) throw new BookingError('from', 'Start from today or later.')
    if (to < from) throw new BookingError('to', 'The end must be after the start.')
    if (to.diff(from, 'days').days > 180) {
      throw new BookingError('to', 'Ask for at most 180 days at a time.')
    }
    const windowEnd = to.plus({ days: 1 }) // `to` is a whole day

    const allocations = await CarAllocation.query()
      .where('car_id', car.id)
      .where('active', true)
      .whereRaw('tstzrange(starts_at, ends_at_with_buffer) && tstzrange(?, ?)', [
        from.toSQL({ includeOffset: true })!,
        windowEnd.toSQL({ includeOffset: true })!,
      ])
      .orderBy('starts_at', 'asc')
    const busy: { from: DateTime; to: DateTime }[] = []
    for (const allocation of allocations) {
      const last = busy.at(-1)
      if (last && allocation.startsAt <= last.to) {
        if (allocation.endsAtWithBuffer > last.to) last.to = allocation.endsAtWithBuffer
      } else {
        busy.push({ from: allocation.startsAt, to: allocation.endsAtWithBuffer })
      }
    }

    const unavailableDays: string[] = []
    for (let day = from; day < windowEnd; day = day.plus({ days: 1 })) {
      const end = day.plus({ days: 1 })
      if (busy.some((range) => range.from <= day && range.to >= end)) {
        unavailableDays.push(day.toISODate()!)
      }
    }
    return {
      timezone: zone,
      from: from.toISODate()!,
      to: to.toISODate()!,
      busy: busy.map((range) => ({
        from: range.from.setZone(zone).toISO()!,
        to: range.to.setZone(zone).toISO()!,
      })),
      unavailableDays,
    }
  }

  /**
   * A price for the website. Only what's offered online can be chosen;
   * "unavailable" comes back as a warning, so the page can say so.
   */
  static async quote(trip: PublicTrip) {
    await this.assertOfferedOnline(trip)
    const zone = await this.zone()
    try {
      const quote = await PricingService.quote({
        carId: trip.carId,
        pickupAt: DateTime.fromISO(trip.pickupAt, { zone }),
        returnAt: DateTime.fromISO(trip.returnAt, { zone }),
        driveType: trip.driveType,
        outOfTown: trip.driveType === 'chauffeur' && !!trip.outOfTown,
        driverNightsAway: trip.driveType === 'chauffeur' ? (trip.driverNightsAway ?? 0) : 0,
        extras: trip.extras ?? [],
        protectionPlanId: trip.protectionPlanId,
        collectionZoneId: trip.collectionZoneId ?? null,
        online: true,
      })
      return this.quoteToJson(quote)
    } catch (error) {
      if (error instanceof QuoteError) throw new BookingError(error.field, error.message)
      throw error
    }
  }

  private static async zone() {
    const business = await Business.query().first()
    return business?.timezone || 'Africa/Accra'
  }

  /** Extras, plans and zones the website may offer; the car must be listed online. */
  private static async assertOfferedOnline(trip: PublicTrip) {
    const car = await Car.query()
      .where('id', trip.carId)
      .where('is_listed_online', true)
      .whereNull('archived_at')
      .first()
    if (!car) throw new BookingError('carId', 'This car can’t be booked online.')
    const extraIds = (trip.extras ?? []).map((extra) => extra.extraId)
    if (extraIds.length) {
      const offered = await Extra.query()
        .whereIn('id', extraIds)
        .where('active', true)
        .where('available_online', true)
      if (offered.length !== new Set(extraIds).size) {
        throw new BookingError('extras', 'One of the extras isn’t available online.')
      }
    }
    if (trip.protectionPlanId) {
      const plan = await ProtectionPlan.query()
        .where('id', trip.protectionPlanId)
        .where('active', true)
        .where('available_online', true)
        .first()
      if (!plan) throw new BookingError('protectionPlanId', 'Choose another protection plan.')
    }
    if (trip.collectionZoneId) {
      const found = await DeliveryZone.query()
        .where('id', trip.collectionZoneId)
        .where('active', true)
        .where('available_online', true)
        .first()
      if (!found) {
        throw new BookingError(
          'collectionZoneId',
          'We don’t collect from there online - choose another place.'
        )
      }
    }
  }

  // ── Booking ───────────────────────────────────────────────────────

  /**
   * Book from the website: the customer is matched by phone (or added),
   * one unpaid online booking per phone at a time, then the booking is
   * made like a staff one with the online rules. Returns the private link
   * secret - shown once, only its hash is kept.
   */
  static async book(ctx: HttpContext, input: PublicBookingInput) {
    if (!(await SettingsService.get('booking.online_bookings_enabled'))) {
      throw new BookingError('carId', 'Online booking is paused. Please call or WhatsApp us.')
    }
    const phone = normalizePhone(input.customer.phone)
    if (!phone) throw new BookingError('phone', 'Enter a valid phone number.')
    const { ghanaCardNumber, passportNumber } = input.customer
    if (!ghanaCardNumber === !passportNumber) {
      throw new BookingError('ghanaCardNumber', 'Enter your Ghana Card or your passport number.')
    }
    const idType = passportNumber ? ('passport' as const) : ('ghana_card' as const)
    const idNumber = normalizeDocumentNumber(idType, (passportNumber ?? ghanaCardNumber)!)
    if (idType === 'ghana_card' && !GHANA_CARD_PATTERN.test(idNumber)) {
      throw new BookingError(
        'ghanaCardNumber',
        'Enter your Ghana Card number, like GHA-123456789-0.'
      )
    }
    if (input.driveType === 'self_drive' && !input.customer.licenceNumber) {
      throw new BookingError('licenceNumber', 'Enter your driving licence number.')
    }
    if (input.driveType === 'self_drive' && !input.customer.licenceExpiresOn) {
      throw new BookingError('licenceExpiresOn', 'Enter the date your licence expires.')
    }
    if (
      input.driveType === 'self_drive' &&
      input.customer.licenceExpiresOn!.toISODate()! < input.returnAt.slice(0, 10)
    ) {
      throw new BookingError(
        'licenceExpiresOn',
        'Your licence expires before the return date. Please call or WhatsApp us.'
      )
    }
    // Only a verified document: a typed one proves nothing, and would lock the real owner out
    const idOwner = await CustomerIdentity.query()
      .where('type', idType)
      .where('number', idNumber)
      .where('status', 'verified')
      .whereHas('customer', (owner) => owner.whereNot('phone', phone))
      .first()
    if (idOwner) {
      throw new BookingError(
        idType === 'passport' ? 'passportNumber' : 'ghanaCardNumber',
        `This ${idType === 'passport' ? 'passport' : 'Ghana Card'} is on another account. Please call or WhatsApp us to book.`
      )
    }
    const waiting = await Booking.query()
      .where('source', 'website')
      .where('status', 'pending')
      .whereHas('customer', (customer) => customer.where('phone', phone))
      .first()
    if (waiting) {
      throw new BookingError(
        'phone',
        'There’s already a booking waiting for payment on this phone number. Use “Find my booking” to see it.'
      )
    }

    // Everything that can refuse the booking comes first: a refusal must leave no personal data
    const offered = await this.quote(input)
    for (const warning of offered.warnings) BookingService.refuseIfBlocking(warning, true)

    const known = await Customer.query().where('phone', phone).whereNull('archived_at').first()
    const licence = input.customer.licenceNumber
      ? normalizeDocumentNumber('drivers_licence', input.customer.licenceNumber)
      : null
    const listed = await CustomerStatusService.matchingEntries({
      customerId: known?.id,
      phone,
      numbers: [idNumber, ...(licence ? [licence] : [])],
    })
    if (CustomerStatusService.severityOf(listed) === 'block') {
      // Never tell a website visitor why (a blacklist match is personal data)
      throw new BookingError(
        'customerId',
        'We can’t take this booking online. Please call or WhatsApp us.'
      )
    }

    const customer = await this.customerFor(ctx, phone, {
      ...input.customer,
      idType,
      idNumber,
      returnOn: input.returnAt.slice(0, 10),
    })
    const token = randomBytes(24).toString('base64url')
    const { booking } = await BookingService.create(
      ctx,
      {
        customerId: customer.id,
        carId: input.carId,
        pickupAt: input.pickupAt,
        returnAt: input.returnAt,
        driveType: input.driveType,
        source: 'website',
        outOfTown: input.driveType === 'chauffeur' && !!input.outOfTown,
        driverNightsAway: input.driveType === 'chauffeur' ? (input.driverNightsAway ?? 0) : 0,
        destination: input.destination ?? null,
        extras: input.extras ?? [],
        protectionPlanId: input.protectionPlanId,
        deliveryZoneId: null,
        deliveryAddress: input.deliveryAddress,
        collectionZoneId: input.collectionZoneId ?? null,
        collectionAddress: input.collectionZoneId ? (input.collectionAddress ?? null) : null,
      },
      null,
      {
        online: true,
        publicTokenHash: sha256(token),
        publicTokenEncrypted: encryption.encrypt(token),
        deliveryLatitude: input.deliveryLatitude ?? null,
        deliveryLongitude: input.deliveryLongitude ?? null,
        contactEmail: input.customer.email?.toLowerCase() ?? null,
      }
    )

    await NotificationService.sendToPermission('bookings.view', {
      type: 'booking.online',
      title: `New online booking ${booking.reference}`,
      body: `${customer.fullName} - waiting for the full payment.`,
      link: `/dashboard/bookings/${booking.id}`,
    })
    const owedNow = booking.totalAmount
    await BookingMessages.received(booking, token, owedNow)
    const about = await StaffAlerts.describe(booking)
    await StaffAlerts.send('online_booking', {
      bookingId: booking.id,
      sms: `New online booking ${booking.reference}: ${about.customer} (${about.phone}), ${about.car}, ${about.pickup}. Waiting for ${formatMoney(owedNow)}.`,
      email: {
        subject: `New online booking ${booking.reference} - ${about.customer}`,
        preheader: `${about.car}, ${about.pickup}. Waiting for ${formatMoney(owedNow)}.`,
        eyebrow: { text: 'New online booking' },
        heading: `${about.customer} booked the ${about.car}`,
        paragraphs: [
          `They're paying in full by MoMo or bank transfer. The car is held${about.hold ? ` until ${about.hold}` : ''}.`,
        ],
        amount: { label: 'Expected now', value: formatMoney(owedNow) },
        details: { rows: about.rows },
        path: `/dashboard/bookings/${booking.id}`,
        buttonLabel: 'Open the booking',
      },
    })
    return { booking, token }
  }

  /** The customer with this phone, or a new one; details they gave fill gaps only. */
  private static async customerFor(
    ctx: HttpContext,
    phone: string,
    details: PublicBookingInput['customer'] & {
      idType: 'ghana_card' | 'passport'
      idNumber: string
      /** The return date ("yyyy-MM-dd"): documents must last until then */
      returnOn: string
    }
  ) {
    return db.transaction(async (trx) => {
      let customer = await Customer.query({ client: trx })
        .where('phone', phone)
        .whereNull('archived_at')
        .first()
      // A phone number proves nothing: an existing customer's details stay as staff recorded them
      if (!customer) {
        const branch = await Branch.query({ client: trx }).where('is_main', true).firstOrFail()
        customer = await Customer.create(
          {
            branchId: branch.id,
            type: 'individual',
            fullName: details.fullName,
            phone,
            email: details.email?.toLowerCase() ?? null,
            source: 'website',
            verificationStatus: 'unverified',
          },
          { client: trx }
        )
        await AuditService.record(
          ctx,
          {
            action: 'customer.created',
            actorType: 'customer',
            actorLabel: customer.fullName,
            subject: { type: 'customer', id: customer.id, label: customer.fullName },
            metadata: { via: 'website' },
          },
          trx
        )
      }
      // The numbers they typed, for staff to check - photos can follow from the booking page
      const documents = [
        {
          type: details.idType,
          number: details.idNumber,
          expiresOn: null,
          country: details.idType === 'ghana_card' ? 'GH' : null,
        },
        ...(details.licenceNumber
          ? [
              {
                type: 'drivers_licence' as const,
                number: normalizeDocumentNumber('drivers_licence', details.licenceNumber),
                expiresOn: details.licenceExpiresOn ?? null,
                country: null,
              },
            ]
          : []),
      ]
      for (const document of documents) {
        // A phone number proves nothing, so nothing on file is changed - at most a new number
        // waits for staff. None is added when the kind is covered already: one is waiting, this
        // number was refused, or a verified one lasts to the return date. A verified one that
        // expires sooner (or has no expiry on file) is checked again: the typed number waits,
        // and photos can be sent for it (a renewed Ghana Card keeps its number).
        const kind = (ID_TYPES as readonly string[]).includes(document.type)
          ? ID_TYPES
          : LICENCE_TYPES
        const onFile = await CustomerIdentity.query({ client: trx })
          .where('customer_id', customer.id)
          .where((q) =>
            q
              .where((same) =>
                same
                  .where('type', document.type)
                  .where('number', document.number)
                  .where('status', 'rejected')
              )
              .orWhere((waiting) => waiting.whereIn('type', [...kind]).where('status', 'pending'))
              .orWhere((lasting) =>
                lasting
                  .whereIn('type', [...kind])
                  .where('status', 'verified')
                  .where('expires_on', '>=', details.returnOn)
              )
          )
          .first()
        if (onFile) continue
        await CustomerIdentity.create(
          {
            customerId: customer.id,
            type: document.type,
            number: document.number,
            issuingCountry: document.country,
            expiresOn: document.expiresOn,
            status: 'pending',
          },
          { client: trx }
        )
      }
      // A new number may match the blacklist
      await CustomerStatusService.refresh(customer, trx)
      return customer
    })
  }

  /** The booking behind a private link, or null. */
  static findByToken(token: string) {
    if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) return null
    return Booking.query()
      .where('public_token_hash', sha256(token))
      .preload('customer')
      .preload('car', (car) =>
        car.preload('photos', (photos) => photos.preload('file').orderBy('sort_order', 'asc'))
      )
      .preload('extras')
      .preload('deliveryZone')
      .preload('collectionZone')
      .first()
  }

  /** What the customer's booking page shows: status, money, how to pay. */
  static async status(booking: Booking) {
    const [business, summary, payments] = await Promise.all([
      Business.query().firstOrFail(),
      PaymentService.summary(booking),
      Payment.query()
        .where('booking_id', booking.id)
        .whereIn('type', ['rental', 'deposit', 'refund', 'deposit_refund'])
        .whereNot('status', 'void')
        .orderBy('created_at', 'asc'),
    ])
    const owedNow =
      booking.paymentPlan === 'full'
        ? summary.balance
        : Math.max(0, summary.reservationFee - summary.paid)
    const photos = booking.car.photos ?? []
    const cover = photos.find((photo) => photo.isCover) ?? photos[0]
    const snapshot = booking.priceSnapshot
    return {
      reference: booking.reference,
      status: booking.status,
      holdExpiresAt: booking.holdExpiresAt?.toISO() ?? null,
      pickupAt: booking.pickupAt.toISO(),
      returnAt: booking.returnAt.toISO(),
      rentalDays: snapshot.rentalDays,
      driveType: booking.driveType,
      outOfTown: booking.outOfTown,
      driverNightsAway: booking.driverNightsAway,
      customerFirstName: booking.customer.fullName.split(/\s+/)[0],
      /** ID photos: optional, instead of showing the card at the office */
      documents: await IdPhotoService.documents(booking),
      /** For the consent line: photos are deleted this long after the rental */
      idPhotoRetentionDays: await SettingsService.get('documents.id_photo_retention_days'),
      car: {
        name: booking.car.publicTitle || `${booking.car.make} ${booking.car.model}`,
        coverUrl: cover?.file?.url ?? null,
        transmission: booking.car.transmission,
        seats: booking.car.seats,
      },
      // Each stop's "View on map": the customer's pin, else the zone's link; the office's link
      delivery: booking.deliveryAddress
        ? {
            zone: booking.deliveryZone?.name ?? null,
            address: booking.deliveryAddress,
            latitude: booking.deliveryLatitude === null ? null : Number(booking.deliveryLatitude),
            longitude:
              booking.deliveryLongitude === null ? null : Number(booking.deliveryLongitude),
            mapsUrl:
              pinUrl(booking.deliveryLatitude, booking.deliveryLongitude) ??
              booking.deliveryZone?.mapsUrl ??
              null,
          }
        : null,
      collection: booking.collectionZone
        ? {
            zone: booking.collectionZone.name,
            address: booking.collectionAddress,
            mapsUrl: booking.collectionZone.mapsUrl,
          }
        : null,
      office: { address: business.address, mapsUrl: business.mapsUrl },
      lines: snapshot.lines.map((line) => ({ label: line.label, amount: line.amount })),
      taxes: snapshot.taxes.map((tax) => ({ name: tax.name, amount: tax.amount })),
      total: summary.total,
      paid: summary.paid,
      balance: summary.balance,
      pendingAmount: summary.pendingRental + summary.pendingDeposit,
      /** Security deposit, paid at pickup and refunded after return */
      securityDeposit: booking.depositAmount,
      paymentPlan: booking.paymentPlan,
      reservationFee: summary.reservationFee,
      owedNow,
      payTo: {
        momo: business.momoNumber
          ? { number: business.momoNumber, name: business.momoName, network: business.momoNetwork }
          : null,
        bank: business.bankAccountNumber
          ? {
              bank: business.bankName,
              accountName: business.bankAccountName,
              accountNumber: business.bankAccountNumber,
              branch: business.bankBranch,
            }
          : null,
      },
      payments: payments.map((payment) => ({
        type: payment.type,
        method: payment.method,
        amount: payment.amount,
        transactionRef: payment.transactionRef,
        status: payment.status,
        number: payment.number,
        paidAt: payment.paidAt.toISO(),
      })),
    }
  }

  /**
   * "I've paid": the customer's MoMo or bank transfer, waiting for staff to
   * check the statement. Staff with payments.verify are told.
   */
  static async submitPayment(
    ctx: HttpContext,
    booking: Booking,
    input: {
      method: 'momo' | 'bank_transfer'
      transactionRef: string
      payerName?: string | null
      proofFileId?: string | null
    }
  ) {
    if (!PAYABLE.includes(booking.status)) {
      throw new BookingError('status', 'This booking can’t take payments any more. Please call us.')
    }
    if (input.proofFileId) {
      const proof = await File.query()
        .where('id', input.proofFileId)
        .where('attachable_type', 'booking')
        .where('attachable_id', booking.id)
        .first()
      if (!proof) throw new BookingError('proofFileId', 'Upload the screenshot again.')
    }
    const status = await this.status(booking)
    const due = status.balance - status.pendingAmount
    if (due <= 0) {
      throw new BookingError('amount', 'Nothing more is due - we’re checking your payment.')
    }
    const amount = Math.min(status.owedNow || due, due)
    const payment = await PaymentService.submitByCustomer(ctx, booking.id, {
      method: input.method,
      amount,
      transactionRef: normaliseRef(input.transactionRef)!,
      payerName: input.payerName ?? null,
      proofFileId: input.proofFileId ?? null,
      customerName: booking.customer.fullName,
    })
    await NotificationService.sendToPermission('payments.verify', {
      type: 'payment.to_verify',
      title: `Payment to verify - ${booking.reference}`,
      body: `${formatMoney(amount)} by ${input.method === 'momo' ? 'MoMo' : 'bank transfer'}, ref ${payment.transactionRef}.`,
      link: '/dashboard/payments',
    })
    const about = await StaffAlerts.describe(booking)
    const method = input.method === 'momo' ? 'MoMo' : 'bank transfer'
    await StaffAlerts.send('payment_to_verify', {
      bookingId: booking.id,
      sms: `Payment to verify - ${booking.reference}: ${formatMoney(amount)} by ${method}, ref ${payment.transactionRef}, from ${about.customer}. Check the statement and verify it.`,
      email: {
        subject: `Payment to verify - ${booking.reference} (${formatMoney(amount)})`,
        preheader: `${formatMoney(amount)} by ${method}, ref ${payment.transactionRef}.`,
        eyebrow: { text: 'Payment to verify', color: '#d97706' },
        heading: `${about.customer} says they've paid`,
        paragraphs: [
          'Check that this payment is in your MoMo or bank statement, then verify it in Payments → To verify. The customer is told as soon as you do.',
        ],
        amount: {
          label: `By ${method}`,
          value: formatMoney(amount),
          note: `Transaction ID ${payment.transactionRef}`,
        },
        details: { rows: about.rows },
        path: '/dashboard/payments',
        buttonLabel: 'Verify the payment',
      },
    })
    return payment
  }
}

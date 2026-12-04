import { test } from '@japa/runner'
import testUtils from '@adonisjs/core/services/test_utils'
import { DateTime } from 'luxon'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import BlacklistEntry from '#models/blacklist_entry'
import Booking from '#models/booking'
import Branch from '#models/branch'
import Business from '#models/business'
import Car from '#models/car'
import Category from '#models/category'
import Customer from '#models/customer'
import DeliveryZone from '#models/delivery_zone'
import CustomerIdentity from '#models/customer_identity'
import Extra from '#models/extra'
import File from '#models/file'
import Notification from '#models/notification'
import OpeningHour from '#models/opening_hour'
import OutboundMessage from '#models/outbound_message'
import AlertRecipient from '#models/alert_recipient'
import Payment from '#models/payment'
import PricingRule from '#models/pricing_rule'
import RatePlan from '#models/rate_plan'
import Role from '#models/role'
import User from '#models/user'
import BookingService from '#services/bookings/booking_service'
import CancellationService from '#services/bookings/cancellation_service'
import IdPhotoService from '#services/customers/id_photo_service'
import { FileService } from '#services/file_service'
import Reminders from '#services/messages/reminders'
import SettingsService from '#services/settings/settings_service'

const json = (response: { body(): unknown }) => response.body() as Record<string, any>

async function setup() {
  const business = await Business.create({
    name: 'Wynk',
    email: 'admin@wynk.test',
    timezone: 'Africa/Accra',
    momoNumber: '+233241234567',
    momoName: 'Wynk Car Rentals',
    momoNetwork: 'mtn',
  })
  const branch = await Branch.create({
    businessId: business.id,
    name: 'Main',
    code: 'MAIN',
    isMain: true,
  })
  const category = await Category.create({
    name: 'Economy',
    slug: 'economy',
    seats: 5,
    defaultDepositAmount: 50_000,
  })
  const car = (listed: boolean, plate: string) =>
    Car.create({
      branchId: branch.id,
      categoryId: category.id,
      make: 'Toyota',
      model: listed ? 'Yaris' : 'Hidden',
      year: 2023,
      colour: 'White',
      registrationNo: plate,
      vinChassisNo: `VIN${plate.replace(/\W/g, '')}PUBLIC`,
      transmission: 'auto',
      fuelType: 'petrol',
      seats: 5,
      doors: 4,
      luggage: 2,
      currentOdometerKm: 1000,
      status: 'active',
      isListedOnline: listed,
    })
  const listed = await car(true, 'GR 1001-23')
  const hidden = await car(false, 'GR 1002-23')
  await RatePlan.create({
    categoryId: category.id,
    driveType: 'self_drive',
    dailyAmount: 40_000,
    mileageMode: 'default',
    fuelIncluded: false,
    active: true,
  })
  const ownerRole = await Role.create({ name: 'Owner', slug: 'owner', isSuperAdmin: true })
  const owner = await User.create({
    email: 'owner@wynk.test',
    password: 'Password123!',
    roleId: ownerRole.id,
  })
  return { listed, hidden, owner }
}

const trip = (carId: string) => ({
  carId,
  pickupAt: '2030-03-04T09:00',
  returnAt: '2030-03-07T09:00',
  driveType: 'self_drive' as const,
})

/** One Ghana Card per phone, so different phones are different people */
const ghanaCard = (phone: string) => `GHA-${phone.replace(/\D/g, '').slice(-9)}-1`

const booking = (carId: string, phone = '0241112233', extra: Record<string, unknown> = {}) => ({
  ...trip(carId),
  deliveryAddress: '12 Oxford Street, Osu, Accra',
  deliveryLatitude: 5.5571,
  deliveryLongitude: -0.1818,
  acceptTerms: true as const,
  customer: {
    fullName: 'Esi Mensah',
    phone,
    email: 'esi@example.com',
    ghanaCardNumber: ghanaCard(phone),
    licenceNumber: 'DL-123456',
    licenceExpiresOn: '2032-01-31',
  },
  ...extra,
})

test.group('public website', (group) => {
  group.each.setup(() => testUtils.db().withGlobalTransaction())

  test('site pricing: category rates, running offers, no ended ones', async ({
    client,
    assert,
  }) => {
    const { listed } = await setup()
    await RatePlan.query()
      .where('category_id', listed.categoryId)
      .update({ weekly_amount: 245_000 })
    await PricingRule.createMany([
      {
        name: 'Weekend deal',
        type: 'weekend',
        weekdays: [6, 7],
        adjustmentType: 'percent',
        adjustmentValue: -1000,
        appliesTo: 'all',
        priority: 0,
        stackable: false,
        recursYearly: false,
        blockOnlineBooking: false,
        minRentalDays: 2,
        active: true,
      },
      {
        name: 'Last Easter',
        type: 'holiday',
        dateFrom: DateTime.fromISO('2020-04-10'),
        dateTo: DateTime.fromISO('2020-04-13'),
        adjustmentType: 'percent',
        adjustmentValue: 2500,
        appliesTo: 'all',
        priority: 0,
        stackable: false,
        recursYearly: false,
        blockOnlineBooking: false,
        active: true,
      },
    ])

    const { pricing } = json(await client.get('/api/v1/public/site')).data
    assert.lengthOf(pricing.categories, 1)
    const economy = pricing.categories[0]
    assert.equal(economy.carsCount, 1)
    assert.equal(economy.selfDrive.daily, 40_000)
    assert.equal(economy.selfDrive.weekly, 245_000)
    assert.isNull(economy.chauffeur)
    assert.deepEqual(
      pricing.rules.map((rule: { name: string }) => rule.name),
      ['Weekend deal']
    )
    assert.equal(pricing.rules[0].minRentalDays, 2)
    assert.isNumber(pricing.weeklyFromDays)
    assert.property(pricing.policies, 'freeCancellationHours')
  })

  test('site and cars: only listed cars, priced for the dates, nothing private', async ({
    client,
    assert,
  }) => {
    const { listed } = await setup()
    await DeliveryZone.create({
      name: 'Airport',
      deliveryAmount: 0,
      collectionAmount: 10_000,
      mapsUrl: 'https://maps.app.goo.gl/Kotoka1',
    })
    const site = json(await client.get('/api/v1/public/site')).data
    assert.equal(site.business.name, 'Wynk')
    // "View on map" for each collection place
    assert.equal(site.deliveryZones[0].mapsUrl, 'https://maps.app.goo.gl/Kotoka1')
    assert.property(site.business, 'mapsUrl')
    assert.isTrue(site.rules.onlineBookings)
    assert.equal(site.rules.fleetView, 'categories')
    assert.notProperty(site.business, 'tin')

    const undated = json(await client.get('/api/v1/public/cars')).data
    assert.lengthOf(undated, 1)
    assert.equal(undated[0].id, listed.id)
    assert.equal(undated[0].fromPerDay, 40_000)
    assert.notProperty(undated[0], 'registrationNo')

    const dated = json(
      await client
        .get('/api/v1/public/cars')
        .qs({ pickupAt: '2030-03-04T09:00', returnAt: '2030-03-07T09:00' })
    ).data
    assert.equal(dated[0].price.rentalDays, 3)
    assert.equal(dated[0].price.perDay, 40_000)

    const car = await client.get(`/api/v1/public/cars/${listed.id}`).qs(trip(listed.id))
    car.assertStatus(200)
    assert.notProperty(json(car).data.quote, 'car') // no registration number in the quote
  })

  test('book, follow the private link, say "I’ve paid"; staff verify and it is confirmed', async ({
    client,
    assert,
  }) => {
    const { listed, owner } = await setup()
    const made = await client.post('/api/v1/public/bookings').json(booking(listed.id))
    made.assertStatus(201)
    const { reference, token } = json(made).data

    const saved = await Booking.findByOrFail('reference', reference)
    assert.equal(saved.status, 'pending')
    assert.equal(saved.source, 'website')
    assert.isNull(saved.createdBy)
    assert.notEqual(saved.publicTokenHash, token) // only the hash is stored
    const holdHours = saved.holdExpiresAt!.diff(DateTime.now(), 'hours').hours
    assert.closeTo(holdHours, 24, 0.1)
    // Paid in full, no security deposit; delivered to the address and pin they gave
    assert.equal(saved.depositAmount, 0)
    assert.equal(saved.paymentPlan, 'full')
    assert.equal(saved.deliveryAddress, '12 Oxford Street, Osu, Accra')
    assert.equal(Number(saved.deliveryLatitude), 5.5571)
    const customer = await Customer.findOrFail(saved.customerId)
    assert.equal(customer.phone, '+233241112233')
    assert.equal(customer.source, 'website')
    const documents = await CustomerIdentity.query()
      .where('customer_id', customer.id)
      .orderBy('type')
    assert.deepEqual(
      documents.map((document) => [document.type, document.number, document.status]),
      [
        ['drivers_licence', 'DL-123456', 'pending'],
        ['ghana_card', 'GHA-241112233-1', 'pending'],
      ]
    )
    const alerts = await Notification.query().where('type', 'booking.online')
    assert.isAbove(alerts.length, 0)

    const page = json(await client.get(`/api/v1/public/bookings/${token}`)).data
    assert.equal(page.status, 'pending')
    assert.equal(page.payTo.momo.number, '+233241234567')
    assert.equal(page.owedNow, saved.totalAmount)
    assert.equal(page.securityDeposit, 0)
    assert.equal(page.delivery.address, '12 Oxford Street, Osu, Accra')
    assert.equal(page.delivery.longitude, -0.1818)
    // "View on map": their pin; the office has no link saved yet
    assert.equal(
      page.delivery.mapsUrl,
      'https://www.google.com/maps/search/?api=1&query=5.5571,-0.1818'
    )
    assert.deepInclude(page.office, { mapsUrl: null })
    assert.equal(page.customerFirstName, 'Esi')
    assert.notProperty(page, 'customer')

    // A second unpaid booking on the same phone is refused
    const again = await client.post('/api/v1/public/bookings').json(booking(listed.id))
    again.assertStatus(422)

    // "I've paid" - waits for staff, keeps the car
    const paid = await client
      .post(`/api/v1/public/bookings/${token}/payments`)
      .json({ method: 'momo', transactionRef: '5512 3456 78', payerName: 'Esi M' })
    paid.assertStatus(201)
    assert.equal(json(paid).data.pendingAmount, saved.totalAmount)
    const payment = await Payment.findByOrFail('booking_id', saved.id)
    assert.equal(payment.status, 'pending_verification')
    assert.isNull(payment.recordedBy)
    await BookingService.expireHolds(DateTime.now().plus({ days: 2 }))
    await saved.refresh()
    assert.equal(saved.status, 'pending')

    const verified = await client.post(`/api/v1/admin/payments/${payment.id}/verify`).loginAs(owner)
    verified.assertStatus(200)
    const after = json(await client.get(`/api/v1/public/bookings/${token}`)).data
    assert.equal(after.status, 'confirmed')
    assert.equal(after.owedNow, 0)

    const wrong = await client.get('/api/v1/public/bookings/not-a-real-token-at-all-xx')
    wrong.assertStatus(404)

    // Messages: recorded for SMS and email, never sent from tests; the link works
    const messages = await OutboundMessage.query()
      .where('booking_id', saved.id)
      .orderBy('created_at')
    const kinds = messages.map((message) => `${message.channel}:${message.kind}`)
    assert.includeMembers(kinds, [
      'sms:booking_received',
      'email:booking_received',
      'sms:booking_confirmed',
      'email:booking_confirmed',
    ])
    const received = messages.find((message) => message.kind === 'booking_received')!
    assert.include(received.body, reference)
    assert.include(received.body, `/booking/${token}`)
    assert.include(received.body, '0241234567') // where to pay, as people dial it

    // "Find my booking": the same answer whether or not it matches; a match texts the link
    for (const phone of ['0241112233', '0200000000']) {
      const lookup = await client.post('/api/v1/public/bookings/lookup').json({ reference, phone })
      lookup.assertStatus(200)
      assert.include(json(lookup).message, 'If those details match')
    }
    const links = await OutboundMessage.query()
      .where('booking_id', saved.id)
      .where('kind', 'booking_link')
    assert.lengthOf(
      links.filter((message) => message.channel === 'sms'),
      1
    )
    assert.include(links[0].body, `/booking/${token}`)
  })

  test('refused: an existing customer is matched (not overwritten); blacklist, short notice, offline extras, bots', async ({
    client,
    assert,
  }) => {
    const { listed } = await setup()
    const branch = await Branch.query().firstOrFail()
    const known = await Customer.create({
      branchId: branch.id,
      fullName: 'Kofi Known',
      phone: '+233209998877',
      verificationStatus: 'unverified',
    })
    const made = await client
      .post('/api/v1/public/bookings')
      .json(booking(listed.id, '020 999 8877'))
    made.assertStatus(201)
    await known.refresh()
    assert.equal(known.fullName, 'Kofi Known')
    assert.isNull(known.email) // a phone number proves nothing: staff add it
    const page = json(await client.get(`/api/v1/public/bookings/${json(made).data.token}`)).data
    assert.equal(page.owedNow, page.total) // paying in full

    // Blacklisted: refused without saying why
    await BlacklistEntry.create({
      phone: '+233207776655',
      reason: 'unpaid_balance',
      severity: 'block',
    })
    const blocked = await client.post('/api/v1/public/bookings').json(
      booking(listed.id, '0207776655', {
        pickupAt: '2030-04-01T09:00',
        returnAt: '2030-04-03T09:00',
      })
    )
    blocked.assertStatus(422)
    assert.include(json(blocked).message, 'can’t take this booking online')
    assert.notInclude(json(blocked).message, 'blacklist')

    // Less than the notice period (3 hours by default)
    const soon = DateTime.now().setZone('Africa/Accra').plus({ hours: 1 })
    const short = await client.post('/api/v1/public/bookings').json(
      booking(listed.id, '0245556677', {
        pickupAt: soon.toFormat("yyyy-LL-dd'T'HH:mm"),
        returnAt: soon.plus({ days: 2 }).toFormat("yyyy-LL-dd'T'HH:mm"),
      })
    )
    short.assertStatus(422)

    // An extra that isn't offered online
    const offline = await Extra.create({
      name: 'Staff-only extra',
      chargeType: 'per_rental',
      amount: 1000,
      active: true,
      availableOnline: false,
    })
    const withExtra = await client
      .post('/api/v1/public/bookings')
      .json(booking(listed.id, '0245556688', { extras: [{ extraId: offline.id, quantity: 1 }] }))
    withExtra.assertStatus(422)

    // The hidden field filled in: a bot
    const bot = await client
      .post('/api/v1/public/bookings')
      .json(booking(listed.id, '0245556699', { website: 'https://spam.example' }))
    bot.assertStatus(422)
  })

  test('refused: a Ghana Card on another account; self-drive without a licence', async ({
    client,
    assert,
  }) => {
    const { listed } = await setup()
    const branch = await Branch.query().firstOrFail()
    const other = await Customer.create({
      branchId: branch.id,
      fullName: 'Kofi Known',
      phone: '+233209998877',
      verificationStatus: 'unverified',
    })
    await CustomerIdentity.create({
      customerId: other.id,
      type: 'ghana_card',
      number: 'GHA-209998877-1',
      status: 'verified',
    })
    const borrowed = await client.post('/api/v1/public/bookings').json(
      booking(listed.id, '0245556611', {
        customer: {
          ...booking(listed.id, '0245556611').customer,
          ghanaCardNumber: 'gha 209998877 1', // typed loosely: still matched
        },
      })
    )
    borrowed.assertStatus(422)
    assert.include(json(borrowed).message, 'another account')

    const noLicence = await client.post('/api/v1/public/bookings').json(
      booking(listed.id, '0245556622', {
        customer: { ...booking(listed.id, '0245556622').customer, licenceNumber: null },
      })
    )
    noLicence.assertStatus(422)
    assert.equal(json(noLicence).errors[0].field, 'licenceNumber')
  })

  test('availability: busy ranges with the turnaround, whole days off, times only', async ({
    client,
    assert,
  }) => {
    const { listed, hidden } = await setup()
    const made = await client.post('/api/v1/public/bookings').json(booking(listed.id))
    made.assertStatus(201)
    const buffer = await SettingsService.get('booking.turnaround_buffer_minutes')

    const response = await client
      .get(`/api/v1/public/cars/${listed.id}/availability`)
      .qs({ from: '2030-03-01', to: '2030-03-10' })
    response.assertStatus(200)
    const data = json(response).data
    assert.equal(data.timezone, 'Africa/Accra')
    assert.lengthOf(data.busy, 1)
    assert.equal(
      DateTime.fromISO(data.busy[0].from).toISO(),
      DateTime.fromISO('2030-03-04T09:00:00Z').toISO()
    )
    assert.equal(
      DateTime.fromISO(data.busy[0].to).toMillis(),
      DateTime.fromISO('2030-03-07T09:00:00Z').plus({ minutes: buffer }).toMillis()
    )
    // Pickup and return days are only partly taken: still pickable
    assert.deepEqual(data.unavailableDays, ['2030-03-05', '2030-03-06'])
    assert.notProperty(data.busy[0], 'bookingId')

    // Default window: from today, nothing booked yet
    const now = json(await client.get(`/api/v1/public/cars/${listed.id}/availability`)).data
    assert.deepEqual(now.busy, [])

    const hiddenCar = await client.get(`/api/v1/public/cars/${hidden.id}/availability`)
    hiddenCar.assertStatus(404)
    const tooLong = await client
      .get(`/api/v1/public/cars/${listed.id}/availability`)
      .qs({ from: '2030-01-01', to: '2030-12-31' })
    tooLong.assertStatus(422)
    const past = await client
      .get(`/api/v1/public/cars/${listed.id}/availability`)
      .qs({ from: '2020-01-01', to: '2020-01-10' })
    past.assertStatus(422)
  })

  test('paid in full: part payments wait, a late cancellation keeps only the fee, no deposit later', async ({
    client,
    assert,
  }) => {
    const { listed, owner } = await setup()
    const made = await client.post('/api/v1/public/bookings').json(booking(listed.id))
    made.assertStatus(201)
    const saved = await Booking.findByOrFail('reference', json(made).data.reference)
    const fee = saved.reservationFeeAmount!
    assert.isAbove(fee, 0)
    assert.isBelow(fee, saved.totalAmount)

    // 48 hours before pickup: the fee is kept, not the whole price
    const policy = await CancellationService.evaluate(saved, {
      now: saved.pickupAt.minus({ hours: 48 }),
    })
    assert.equal(policy.tier, 'fee_only')
    assert.equal(policy.feeAmount, fee)

    // Part paid at the desk (more than the fee): not confirmed, and never expired as unpaid
    const pay = async (amount: number) => {
      const paid = await client
        .post(`/api/v1/admin/bookings/${saved.id}/payments`)
        .json({ type: 'rental', method: 'cash', amount })
        .loginAs(owner)
      paid.assertStatus(201)
    }
    await pay(fee + 100)
    await saved.refresh()
    assert.equal(saved.status, 'pending')
    await BookingService.expireHolds(DateTime.now().plus({ days: 2 }))
    await saved.refresh()
    assert.equal(saved.status, 'pending')

    await pay(saved.balanceAmount)
    await saved.refresh()
    assert.equal(saved.status, 'confirmed')

    // New dates: a new price, still no security deposit
    const changed = await client
      .post(`/api/v1/admin/bookings/${saved.id}/modifications`)
      .json({ type: 'change_dates', pickupAt: '2030-03-11T09:00', returnAt: '2030-03-15T09:00' })
      .loginAs(owner)
    changed.assertStatus(200)
    await saved.refresh()
    assert.isAbove(saved.balanceAmount, 0)
    assert.equal(saved.depositAmount, 0)
  })

  test('ID at booking: passport or Ghana Card, a typed card locks nobody out, licence must last', async ({
    client,
    assert,
  }) => {
    const { listed } = await setup()
    const branch = await Branch.query().firstOrFail()
    const customerOf = (phone: string, extra: Record<string, unknown>) => ({
      customer: { ...booking(listed.id, phone).customer, ...extra },
    })
    const book = (phone: string, extra: Record<string, unknown>) =>
      client.post('/api/v1/public/bookings').json(booking(listed.id, phone, extra))

    const neither = await book('0245550001', customerOf('0245550001', { ghanaCardNumber: null }))
    neither.assertStatus(422)
    assert.equal(json(neither).errors[0].field, 'ghanaCardNumber')

    const expired = await book(
      '0245550002',
      customerOf('0245550002', { licenceExpiresOn: '2030-03-06' }) // returns on the 7th
    )
    expired.assertStatus(422)
    assert.equal(json(expired).errors[0].field, 'licenceExpiresOn')

    const passport = await book(
      '0245550003',
      customerOf('0245550003', { ghanaCardNumber: null, passportNumber: 'g1234567' })
    )
    passport.assertStatus(201)
    const saved = await Booking.findByOrFail('reference', json(passport).data.reference)
    const documents = await CustomerIdentity.query().where('customer_id', saved.customerId)
    assert.includeDeepMembers(
      documents.map((document) => [document.type, document.number]),
      [['passport', 'G1234567']]
    )

    // Someone only typed this card on their account: the real owner can still book
    const typed = await Customer.create({
      branchId: branch.id,
      fullName: 'Typed It',
      phone: '+233245550099',
      verificationStatus: 'unverified',
    })
    await CustomerIdentity.create({
      customerId: typed.id,
      type: 'ghana_card',
      number: ghanaCard('0245550004'),
      status: 'pending',
    })
    const owner = await book('0245550004', {
      pickupAt: '2030-05-06T09:00',
      returnAt: '2030-05-08T09:00',
    })
    owner.assertStatus(201)
  })

  test('refused bookings leave nothing behind; deliveries keep to opening hours', async ({
    client,
    assert,
  }) => {
    const { listed } = await setup()
    const branch = await Branch.query().firstOrFail()
    for (let weekday = 0; weekday <= 6; weekday++) {
      await OpeningHour.create({
        branchId: branch.id,
        weekday,
        isClosed: weekday === 0,
        opensAt: weekday === 0 ? null : '08:00',
        closesAt: weekday === 0 ? null : '18:00',
      })
    }
    const refused = async (extra: Record<string, unknown>, message: string) => {
      const response = await client
        .post('/api/v1/public/bookings')
        .json(booking(listed.id, '0245550011', extra))
      response.assertStatus(422)
      assert.include(json(response).message, message)
    }
    await refused(
      { pickupAt: '2030-03-04T20:00', returnAt: '2030-03-07T09:00' }, // Monday evening
      'We deliver during opening hours'
    )
    await refused(
      { pickupAt: '2030-03-03T10:00', returnAt: '2030-03-07T09:00' }, // Sunday
      'We don’t deliver on days we’re closed'
    )
    const soon = DateTime.now().setZone('Africa/Accra').plus({ hours: 1 })
    const short = await client.post('/api/v1/public/bookings').json(
      booking(listed.id, '0245550011', {
        pickupAt: soon.toFormat("yyyy-LL-dd'T'HH:mm"),
        returnAt: soon.plus({ days: 2 }).toFormat("yyyy-LL-dd'T'HH:mm"),
      })
    )
    short.assertStatus(422)

    assert.isNull(await Customer.findBy('phone', '+233245550011'))
    assert.isNull(await CustomerIdentity.findBy('number', ghanaCard('0245550011')))
  })

  test('a screenshot that can’t be uploaded gets a clear answer, not a crash', async ({
    client,
    assert,
  }) => {
    const { listed } = await setup()
    const made = await client.post('/api/v1/public/bookings').json(booking(listed.id))
    made.assertStatus(201)
    const screenshot = path.join(os.tmpdir(), 'wynk-proof-test.png')
    fs.writeFileSync(
      screenshot,
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/AAAMBAQAY3Y2wAAAAAElFTkSuQmCC',
        'base64'
      )
    )
    FileService.setMockUploader(async () => {
      throw new Error('Invalid Signature')
    })
    try {
      const response = await client
        .post(`/api/v1/public/bookings/${json(made).data.token}/proof`)
        .file('file', screenshot, { filename: 'proof.png', contentType: 'image/png' })
      response.assertStatus(503)
      assert.include(json(response).message, 'transaction ID')
    } finally {
      FileService.setMockUploader(null)
      fs.unlinkSync(screenshot)
    }
  })

  test('an existing customer: typed email stays on the booking, a current document isn’t doubled', async ({
    client,
    assert,
  }) => {
    const { listed } = await setup()
    const branch = await Branch.query().firstOrFail()
    const known = await Customer.create({
      branchId: branch.id,
      fullName: 'Kofi Known',
      phone: '+233209998877',
      email: 'kofi@known.test',
      verificationStatus: 'unverified',
    })
    await CustomerIdentity.createMany([
      {
        customerId: known.id,
        type: 'ghana_card',
        number: 'GHA-111111111-1',
        status: 'verified',
        expiresOn: DateTime.now().plus({ years: 8 }),
      },
      {
        customerId: known.id,
        type: 'drivers_licence',
        number: 'OLD-LICENCE',
        status: 'verified',
        expiresOn: DateTime.now().minus({ days: 1 }),
      },
    ])
    const made = await client
      .post('/api/v1/public/bookings')
      .json(booking(listed.id, '020 999 8877'))
    made.assertStatus(201)
    const saved = await Booking.findByOrFail('reference', json(made).data.reference)
    assert.equal(saved.customerId, known.id)
    assert.equal(saved.contactEmail, 'esi@example.com')
    await known.refresh()
    assert.equal(known.email, 'kofi@known.test')

    const sent = await OutboundMessage.query()
      .where('booking_id', saved.id)
      .where('channel', 'email')
      .where('kind', 'booking_received')
    assert.deepEqual(
      sent.map((message) => message.to),
      ['esi@example.com']
    )

    // The card on file stays alone; the expired licence makes room for the typed one
    const documents = await CustomerIdentity.query()
      .where('customer_id', known.id)
      .orderBy('number', 'asc')
    assert.deepEqual(
      documents.map((document) => document.number),
      ['DL-123456', 'GHA-111111111-1', 'OLD-LICENCE']
    )
  })

  test('a blacklisted number is refused before anything is saved', async ({ client, assert }) => {
    const { listed } = await setup()
    await BlacklistEntry.create({
      ghanaCardNo: ghanaCard('0245550021'),
      reason: 'unpaid_balance',
      severity: 'block',
    })
    const refused = await client
      .post('/api/v1/public/bookings')
      .json(booking(listed.id, '0245550021'))
    refused.assertStatus(422)
    assert.include(json(refused).message, 'can’t take this booking online')
    assert.notInclude(json(refused).message, 'blacklist')
    assert.isNull(await Customer.findBy('phone', '+233245550021'))
    assert.isNull(await CustomerIdentity.findBy('number', ghanaCard('0245550021')))
  })

  test('part paid past its hold: the car stays, staff are told once', async ({
    client,
    assert,
  }) => {
    const { listed, owner } = await setup()
    await AlertRecipient.create({
      name: 'Ama',
      phone: '+233201112233',
      active: true,
      alerts: { part_paid_hold: ['sms'] },
    })
    const made = await client.post('/api/v1/public/bookings').json(booking(listed.id))
    made.assertStatus(201)
    const saved = await Booking.findByOrFail('reference', json(made).data.reference)
    const paid = await client
      .post(`/api/v1/admin/bookings/${saved.id}/payments`)
      .json({ type: 'rental', method: 'cash', amount: 100_00 })
      .loginAs(owner)
    paid.assertStatus(201)

    const later = DateTime.now().plus({ days: 2 })
    await BookingService.expireHolds(later)
    await BookingService.expireHolds(later)
    await saved.refresh()
    assert.equal(saved.status, 'pending')
    const alerts = await OutboundMessage.query()
      .where('booking_id', saved.id)
      .where('kind', 'staff_part_paid_hold')
    assert.lengthOf(alerts, 1)
    assert.include(alerts[0].body, saved.reference)
    assert.include(alerts[0].body, 'still owed')
  })

  test('staff alerts go to the alert list, by the channels each person chose', async ({
    client,
    assert,
  }) => {
    const { listed } = await setup()
    const ama = await AlertRecipient.create({
      name: 'Ama Owner',
      phone: '+233201112222',
      email: 'ama@wynk.test',
      alerts: { online_booking: ['sms', 'email'], hold_expiring: ['email'] },
      active: true,
    })
    const kofi = await AlertRecipient.create({
      name: 'Kofi Desk',
      phone: null,
      email: 'kofi@wynk.test',
      alerts: { payment_to_verify: ['email'] },
      active: true,
    })
    await AlertRecipient.create({
      name: 'Switched off',
      phone: '+233209998888',
      email: null,
      alerts: { online_booking: ['sms'] },
      active: false,
    })

    const made = await client.post('/api/v1/public/bookings').json(booking(listed.id))
    made.assertStatus(201)
    const { reference, token } = json(made).data
    const saved = await Booking.findByOrFail('reference', reference)

    const staff = async (kind: string) => {
      const messages = await OutboundMessage.query().where('kind', kind).orderBy('channel')
      return messages.map((message) => `${message.channel}:${message.to}`)
    }
    assert.deepEqual(await staff('staff_online_booking'), [
      'email:ama@wynk.test',
      'sms:+233201112222',
    ])
    const sms = await OutboundMessage.findByOrFail({ kind: 'staff_online_booking', channel: 'sms' })
    assert.include(sms.body, reference)
    assert.include(sms.body, 'Esi Mensah')
    const email = await OutboundMessage.findByOrFail({
      kind: 'staff_online_booking',
      channel: 'email',
    })
    assert.include(email.html!, `/dashboard/bookings/${saved.id}`)

    // Hold ending, nothing paid: warned once, however often the job runs
    const almost = saved.holdExpiresAt!.minus({ hours: 1 })
    await BookingService.warnExpiringHolds(almost)
    await BookingService.warnExpiringHolds(almost.plus({ minutes: 10 }))
    assert.deepEqual(await staff('staff_hold_expiring'), ['email:ama@wynk.test'])

    const paid = await client
      .post(`/api/v1/public/bookings/${token}/payments`)
      .json({ method: 'momo', transactionRef: '5512 3456 79' })
    paid.assertStatus(201)
    assert.deepEqual(await staff('staff_payment_to_verify'), [`email:${kofi.email}`])
    assert.lengthOf(await staff('staff_booking_ended'), 0)
    assert.isTrue(ama.active)
  })

  test('reminders: unpaid hold, pickup, return - each once, and only when due', async ({
    client,
    assert,
  }) => {
    const { listed, owner } = await setup()
    // Quiet hours off: the test's clock may land at night in Accra
    const off = await client
      .put('/api/v1/admin/settings')
      .json({ values: { 'reminders.quiet_hours': false } })
      .loginAs(owner)
    off.assertStatus(200)
    const made = await client.post('/api/v1/public/bookings').json(booking(listed.id, '0245557700'))
    made.assertStatus(201)
    const saved = await Booking.findByOrFail('reference', json(made).data.reference)
    const reminders = async (kind: string) => {
      const messages = await OutboundMessage.query()
        .where('booking_id', saved.id)
        .where('kind', kind)
      return messages.map((message) => message.channel).sort()
    }

    // Unpaid hold: not yet (hours to go), then once in the last 3 hours
    await Reminders.run(saved.holdExpiresAt!.minus({ hours: 6 }))
    assert.deepEqual(await reminders('hold_reminder'), [])
    await Reminders.run(saved.holdExpiresAt!.minus({ hours: 2 }))
    await Reminders.run(saved.holdExpiresAt!.minus({ hours: 1 }))
    assert.deepEqual(await reminders('hold_reminder'), ['email', 'sms'])
    const hold = await OutboundMessage.findByOrFail({
      bookingId: saved.id,
      kind: 'hold_reminder',
      channel: 'sms',
    })
    assert.include(hold.body, saved.reference)
    assert.include(hold.body, '/booking/')

    // Confirmed: a pickup reminder the day before (once)
    saved.status = 'confirmed'
    await saved.save()
    await Reminders.run(saved.pickupAt.minus({ hours: 20 }))
    await Reminders.run(saved.pickupAt.minus({ hours: 19 }))
    assert.deepEqual(await reminders('pickup_reminder'), ['email', 'sms'])
    const pickup = await OutboundMessage.findByOrFail({
      bookingId: saved.id,
      kind: 'pickup_reminder',
      channel: 'sms',
    })
    assert.include(pickup.body, 'Ghana Card')

    // On rent: a return reminder a few hours before (once)
    saved.status = 'on_rent'
    await saved.save()
    await Reminders.run(saved.returnAt.minus({ hours: 5 }))
    assert.deepEqual(await reminders('return_reminder'), [])
    await Reminders.run(saved.returnAt.minus({ hours: 2 }))
    await Reminders.run(saved.returnAt.minus({ hours: 1 }))
    assert.deepEqual(await reminders('return_reminder'), ['email', 'sms'])
  })

  test('reminders wait for the morning when quiet hours are on', async ({ assert }) => {
    const night = DateTime.fromISO('2030-03-03T23:30', { zone: 'Africa/Accra' })
    const sent = await Reminders.run(night)
    assert.deepEqual(sent, { pickup: 0, return: 0, hold: 0 })
  })

  test('online booking can be switched off', async ({ client, assert }) => {
    const { listed, owner } = await setup()
    await client
      .put('/api/v1/admin/settings')
      .json({ values: { 'booking.online_bookings_enabled': false } })
      .loginAs(owner)
    const paused = await client
      .post('/api/v1/public/bookings')
      .json(booking(listed.id, '0245556600'))
    paused.assertStatus(422)
    assert.include(json(paused).message, 'paused')
  })
})

test.group('ID photos from the booking page', (group) => {
  group.each.setup(() => testUtils.db().withGlobalTransaction())

  const photo = path.join(os.tmpdir(), 'wynk-id-photo-test.png')
  let uploads = 0
  group.setup(() => {
    fs.writeFileSync(
      photo,
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/AAAMBAQAY3Y2wAAAAAElFTkSuQmCC',
        'base64'
      )
    )
    FileService.setMockUploader(async (_file, options) => {
      uploads++
      return {
        url: `https://res.cloudinary.com/test/authenticated/${options.purpose}/${uploads}.png`,
        publicId: `wynk/${options.purpose}/${uploads}`,
        bytes: 1000,
        resourceType: 'image',
        format: 'png',
      }
    })
    return () => {
      FileService.setMockUploader(null)
      fs.unlinkSync(photo)
    }
  })

  const send = (client: any, token: string, fields: Record<string, string>) => {
    let request = client.post(`/api/v1/public/bookings/${token}/documents`)
    for (const [key, value] of Object.entries(fields)) request = request.field(key, value)
    return request.file('file', photo, { filename: 'card.png', contentType: 'image/png' })
  }
  const documentsOf = async (client: any, token: string) =>
    json(await client.get(`/api/v1/public/bookings/${token}`)).data.documents as any[]

  test('upload, review, and a returning customer has nothing to send', async ({
    client,
    assert,
  }) => {
    const { listed, owner } = await setup()
    const made = await client.post('/api/v1/public/bookings').json(booking(listed.id))
    made.assertStatus(201)
    const token = json(made).data.token

    // Self-drive: the ID and the licence, both waiting for photos
    let documents = await documentsOf(client, token)
    assert.deepEqual(
      documents.map((document) => [document.kind, document.label, document.state, document.sides]),
      [
        ['id', 'Ghana Card', 'needed', ['front', 'back']],
        ['licence', 'Driving licence', 'needed', ['front', 'back']],
      ]
    )

    // The consent line must be ticked
    const noConsent = await send(client, token, { kind: 'id', side: 'front' })
    noConsent.assertStatus(422)

    for (const side of ['front', 'back']) {
      const sent = await send(client, token, { kind: 'id', side, consent: 'true' })
      sent.assertStatus(201)
    }
    documents = await documentsOf(client, token)
    assert.equal(documents[0].state, 'received')
    assert.deepEqual(documents[0].uploaded, ['front', 'back'])

    // Retaking a side replaces their own earlier photo - no copies left behind
    await send(client, token, { kind: 'id', side: 'front', consent: 'true' })
    const card = await CustomerIdentity.query().where('type', 'ghana_card').firstOrFail()
    const files = await File.query().where('attachable_id', card.id)
    assert.lengthOf(files, 2)
    assert.isTrue(files.every((file) => file.isPrivate))
    assert.equal(files.find((file) => file.id === card.frontFileId)?.metadata?.via, 'website')

    // The team is told once both sides are in
    const told = await Notification.query().where('dedupe_key', `id_photos:${card.id}`)
    assert.isAbove(told.length, 0)

    // Staff verify with the expiry from the photo
    const verified = await client
      .post(`/api/v1/admin/customers/${card.customerId}/identities/${card.id}/verify`)
      .json({ expiresOn: '2033-01-01' })
      .loginAs(owner)
    verified.assertStatus(200)
    documents = await documentsOf(client, token)
    assert.equal(documents[0].state, 'verified')
    assert.isFalse(documents[0].canUpload)

    // A verified document is never touched from a link (anyone with the phone number can book)
    const again = await send(client, token, { kind: 'id', side: 'front', consent: 'true' })
    again.assertStatus(422)
    await card.refresh()
    assert.equal(card.status, 'verified')

    // The next booking (the first is paid by now): the ID is already verified - only the licence is asked for
    await Booking.query()
      .where('reference', json(made).data.reference)
      .update({ status: 'confirmed' })
    const next = await client.post('/api/v1/public/bookings').json({
      ...booking(listed.id),
      pickupAt: '2030-05-04T09:00',
      returnAt: '2030-05-06T09:00',
    })
    next.assertStatus(201)
    documents = await documentsOf(client, json(next).data.token)
    assert.deepEqual(
      documents.map((document) => [document.kind, document.state]),
      [
        ['id', 'verified'],
        ['licence', 'needed'],
      ]
    )
  })

  test('verified only counts if the expiry is on file and lasts to the return date', async ({
    client,
    assert,
  }) => {
    const { listed, owner } = await setup()
    const first = json(await client.post('/api/v1/public/bookings').json(booking(listed.id))).data
    const card = await CustomerIdentity.query().where('type', 'ghana_card').firstOrFail()
    const licence = await CustomerIdentity.query().where('type', 'drivers_licence').firstOrFail()
    // The card runs out on 2030-04-30; the licence was verified before the expiry was asked for
    for (const [identity, expiresOn] of [
      [card, '2030-04-30'],
      [licence, '2032-01-31'],
    ] as const) {
      const verified = await client
        .post(`/api/v1/admin/customers/${identity.customerId}/identities/${identity.id}/verify`)
        .json({ expiresOn })
        .loginAs(owner)
      verified.assertStatus(200)
    }
    await CustomerIdentity.query().where('id', licence.id).update({ expires_on: null })
    await Booking.query().where('reference', first.reference).update({ status: 'confirmed' })

    // A trip in May: the card ends first and the licence has no date - both are checked again
    const may = await client.post('/api/v1/public/bookings').json({
      ...booking(listed.id),
      pickupAt: '2030-05-04T09:00',
      returnAt: '2030-05-06T09:00',
    })
    may.assertStatus(201)
    const documents = await documentsOf(client, json(may).data.token)
    assert.deepEqual(
      documents.map((document) => [document.kind, document.state, document.canUpload]),
      [
        ['id', 'needed', true],
        ['licence', 'needed', true],
      ]
    )
    // The typed numbers wait as new records; the staff-verified ones are left as they were
    const cards = await CustomerIdentity.query().where('type', 'ghana_card').orderBy('created_at')
    assert.deepEqual(
      cards.map((each) => [each.number, each.status]),
      [
        [card.number, 'verified'],
        [card.number, 'pending'],
      ]
    )
    const sent = await send(client, json(may).data.token, {
      kind: 'id',
      side: 'front',
      consent: 'true',
    })
    sent.assertStatus(201)
    await card.refresh()
    assert.isNull(card.frontFileId)

    // A trip that ends before the card does: nothing to send for the ID
    await Booking.query()
      .where('reference', json(may).data.reference)
      .update({ status: 'cancelled' })
    await CustomerIdentity.query().where('status', 'pending').delete()
    const april = await client.post('/api/v1/public/bookings').json({
      ...booking(listed.id),
      pickupAt: '2030-04-10T09:00',
      returnAt: '2030-04-12T09:00',
    })
    april.assertStatus(201)
    const aprilDocuments = await documentsOf(client, json(april).data.token)
    assert.equal(aprilDocuments[0].state, 'verified')
    assert.equal(aprilDocuments[1].state, 'needed')
  })

  test('photos staff or another booking put there are not replaced from a link', async ({
    client,
    assert,
  }) => {
    const { listed } = await setup()
    const made = await client.post('/api/v1/public/bookings').json(booking(listed.id))
    const token = json(made).data.token
    const card = await CustomerIdentity.query().where('type', 'ghana_card').firstOrFail()
    const staffPhoto = await File.create({
      disk: 'cloudinary',
      path: 'wynk/id_front/staff',
      url: 'https://res.cloudinary.com/test/id_front/staff.png',
      originalName: 'front.png',
      mime: 'image/png',
      size: 1000,
      purpose: 'id_front',
      isPrivate: true,
      attachableType: 'customer_identity',
      attachableId: card.id,
      metadata: {},
    })
    card.frontFileId = staffPhoto.id
    await card.save()

    const documents = await documentsOf(client, token)
    assert.isFalse(documents[0].canUpload)
    const refused = await send(client, token, { kind: 'id', side: 'back', consent: 'true' })
    refused.assertStatus(422)
    await card.refresh()
    assert.equal(card.frontFileId, staffPhoto.id)
    assert.isNull(card.backFileId)
  })

  test('photos go 30 days after the last rental; the verified record stays', async ({
    client,
    assert,
  }) => {
    const { listed, owner } = await setup()
    const made = await client.post('/api/v1/public/bookings').json(booking(listed.id))
    const token = json(made).data.token
    await send(client, token, { kind: 'id', side: 'front', consent: 'true' })
    await send(client, token, { kind: 'id', side: 'back', consent: 'true' })
    const card = await CustomerIdentity.query().where('type', 'ghana_card').firstOrFail()
    await client
      .post(`/api/v1/admin/customers/${card.customerId}/identities/${card.id}/verify`)
      .json({ expiresOn: '2033-01-01' })
      .loginAs(owner)
    const rental = await Booking.findByOrFail('reference', json(made).data.reference)
    const now = DateTime.now()

    // Still booked: kept, however old
    assert.equal(await IdPhotoService.purgeExpired(now.plus({ days: 400 })), 0)

    // Back today: kept for the retention period (30 days)
    rental.merge({ status: 'returned', actualReturnAt: now })
    await rental.save()
    assert.equal(await IdPhotoService.purgeExpired(now.plus({ days: 29 })), 0)

    // 31 days after the return: the photos go, the verification stays
    assert.equal(await IdPhotoService.purgeExpired(now.plus({ days: 31 })), 1)
    await card.refresh()
    assert.isNull(card.frontFileId)
    assert.isNull(card.backFileId)
    assert.isNotNull(card.photosDeletedAt)
    assert.equal(card.status, 'verified')
    assert.lengthOf(await File.query().where('attachable_id', card.id), 0)
    const customer = await Customer.findOrFail(card.customerId)
    assert.equal(customer.verificationStatus, 'id_verified')
  })
})

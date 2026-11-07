import { DateTime } from 'luxon'
import type Driver from '#models/driver'

export function driverToJson(driver: Driver) {
  const today = DateTime.now().startOf('day')
  const expires = driver.licenceExpiresOn
  const daysLeft = expires ? Math.floor(expires.diff(today, 'days').days) : null
  return {
    id: driver.id,
    userId: driver.userId,
    fullName: driver.fullName,
    phone: driver.phone,
    licenceNo: driver.licenceNo,
    licenceClass: driver.licenceClass,
    licenceExpiresOn: expires?.toISODate() ?? null,
    licenceExpired: daysLeft !== null && daysLeft < 0,
    licenceExpiresInDays: daysLeft,
    status: driver.status,
    dailyRateAmount: driver.dailyRateAmount,
    notes: driver.notes,
    createdAt: driver.createdAt.toISO(),
  }
}

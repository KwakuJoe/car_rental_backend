import logger from '@adonisjs/core/services/logger'
import { DateTime } from 'luxon'
import MaintenanceSchedule from '#models/maintenance_schedule'
import Notification from '#models/notification'
import MaintenanceService from '#services/maintenance/maintenance_service'
import { currentBusiness } from '#services/memo'
import NotificationService from '#services/notification_service'
import StaffAlerts from '#services/messages/staff_alerts'

type Due = { schedule: MaintenanceSchedule; overdue: boolean; when: string; dedupeKey: string }

const km = (value: number) => `${value.toLocaleString('en-GB')} km`

type AlertCar = MaintenanceSchedule['car']
/** "Toyota Corolla (GR 1234-22)" - tells the car at a glance, not just its plate */
const carName = (car: AlertCar) => `${car.make} ${car.model} (${car.registrationNo})`
/** "Silver Toyota Corolla 2022" - for the email, where there's room */
const carDetail = (car: AlertCar) =>
  [car.colour, car.make, car.model, car.year].filter(Boolean).join(' ')

/**
 * Daily (06:00 Accra), and for one car right after it's checked in (its
 * odometer just moved). By time: services reaching their reminder day, due
 * today, or overdue (again each week while overdue). By distance: once the
 * car passes the reminder reading (e.g. 80% of the way), once it passes the
 * due reading, then again each week while it's overdue. A schedule by both
 * alerts on whichever comes first, once per run. Each shows in the bell
 * once per milestone (dedupe key); the team gets ONE SMS / email listing
 * them all - per "Service due" in Settings → Notifications, which can be
 * switched on or off per person and channel.
 */
export default class MaintenanceAlerts {
  static async check(options: { carId?: string } = {}) {
    const business = await currentBusiness()
    const today = DateTime.now()
      .setZone(business?.timezone || 'Africa/Accra')
      .toISODate()!
    const query = MaintenanceSchedule.query()
      .where('active', true)
      .where((q) =>
        q
          .where('next_due_on', '<=', DateTime.fromISO(today).plus({ days: 90 }).toISODate()!)
          .orWhereNotNull('next_due_km')
      )
      .whereHas('car', (car) => car.whereNull('archived_at').whereNot('status', 'retired'))
      .preload('car')
    if (options.carId) query.where('car_id', options.carId)
    const schedules = await query

    const fresh: Due[] = []
    for (const schedule of schedules) {
      const due = (await this.byTime(schedule, today)) ?? (await this.byDistance(schedule, today))
      if (!due) continue

      const car = carName(schedule.car)
      await NotificationService.sendToPermission('maintenance.manage', {
        type: 'maintenance_due',
        title: due.overdue ? `Service overdue: ${car}` : `Service due: ${car}`,
        body: `${schedule.task} for the ${carDetail(schedule.car)} (${schedule.car.registrationNo}) ${due.when}.`,
        link: `/dashboard/maintenance?car=${schedule.carId}`,
        dedupeKey: due.dedupeKey,
      })
      fresh.push(due)
    }

    if (fresh.length > 0) {
      const overdue = fresh.filter((item) => item.overdue).length
      const first = fresh[0]
      await StaffAlerts.send('maintenance_due', {
        sms:
          fresh.length === 1
            ? `${first.schedule.task} for ${carName(first.schedule.car)} ${first.when}.`
            : `${fresh.length} services need booking in${overdue ? ` (${overdue} overdue)` : ''}: ${fresh
                .slice(0, 4)
                .map((item) => `${item.schedule.car.model} ${item.schedule.car.registrationNo}`)
                .join(', ')}${fresh.length > 4 ? '…' : ''}. See Maintenance.`,
        email: {
          subject:
            fresh.length === 1
              ? `Service ${first.overdue ? 'overdue' : 'due'}: ${carName(first.schedule.car)} - ${first.schedule.task}`
              : `${fresh.length} services due${overdue ? ` (${overdue} overdue)` : ''}`,
          preheader: 'Services coming up or overdue - book them in before the cars go out again.',
          eyebrow: {
            text: overdue ? 'Overdue' : 'Coming up',
            color: overdue ? '#fb242f' : '#d97706',
          },
          heading:
            fresh.length === 1
              ? first.overdue
                ? 'A service is overdue'
                : 'A service is due'
              : 'Services are due',
          paragraphs: ['Book these in, or open a job card when the car goes to the garage.'],
          details: {
            rows: fresh.map((item) => ({
              label: `${item.schedule.car.registrationNo} · ${carDetail(item.schedule.car)}`,
              value: `${item.schedule.task} ${item.when}`,
            })),
          },
          path: '/dashboard/maintenance',
          buttonLabel: 'Open Maintenance',
        },
      })
    }
    return { checked: schedules.length, alerted: fresh.length }
  }

  /**
   * Right after a car's odometer moves (check-in, a manual reading): it may
   * have just passed a service by distance - before it goes out again. Never
   * fails the caller.
   */
  static async afterOdometerMoved(carId: string) {
    try {
      await this.check({ carId })
    } catch (error) {
      logger.error({ err: error, carId }, 'maintenance alert after odometer update failed')
    }
  }

  /** The reminder day, the due day, then weekly while overdue */
  private static async byTime(schedule: MaintenanceSchedule, today: string): Promise<Due | null> {
    if (!schedule.nextDueOn) return null
    const daysLeft = Math.round(
      DateTime.fromISO(schedule.nextDueOn.toISODate()!).diff(DateTime.fromISO(today), 'days').days
    )
    const milestone =
      daysLeft === schedule.remindDaysBefore ||
      daysLeft === 0 ||
      (daysLeft < 0 && -daysLeft % 7 === 0)
    if (!milestone) return null
    const dedupeKey = `maintenance:${schedule.id}:${schedule.nextDueOn.toISODate()}:${daysLeft}`
    if (await this.sent(dedupeKey)) return null
    const date = schedule.nextDueOn.toFormat('d LLL yyyy')
    return {
      schedule,
      overdue: daysLeft < 0,
      dedupeKey,
      when:
        daysLeft === 0
          ? 'is due today'
          : daysLeft < 0
            ? `was due ${date} (${-daysLeft} day${daysLeft === -1 ? '' : 's'} ago)`
            : `is due ${date} (in ${daysLeft} day${daysLeft === 1 ? '' : 's'})`,
    }
  }

  /**
   * The odometer jumps (it's read at check-in), so these are crossings, not
   * exact readings: past the reminder reading once, past the due reading
   * once, then again a week after the last overdue alert.
   */
  private static async byDistance(
    schedule: MaintenanceSchedule,
    today: string
  ): Promise<Due | null> {
    const remindAt = MaintenanceService.remindAtKm(schedule)
    if (schedule.nextDueKm === null || remindAt === null) return null
    const odometer = schedule.car.currentOdometerKm
    const kmLeft = schedule.nextDueKm - odometer
    const base = `maintenance:${schedule.id}:km:${schedule.nextDueKm}`

    if (kmLeft < 0) {
      const last = await Notification.query()
        .whereLike('dedupe_key', `${base}:overdue:%`)
        .orderBy('created_at', 'desc')
        .first()
      if (last && last.createdAt > DateTime.now().minus({ days: 7 })) return null
      const dedupeKey = `${base}:overdue:${today}`
      if (await this.sent(dedupeKey)) return null
      return {
        schedule,
        overdue: true,
        dedupeKey,
        when: `was due at ${km(schedule.nextDueKm)} (${km(-kmLeft)} over, now at ${km(odometer)})`,
      }
    }
    if (odometer < remindAt) return null
    const dedupeKey = `${base}:soon`
    if (await this.sent(dedupeKey)) return null
    return {
      schedule,
      overdue: false,
      dedupeKey,
      when:
        kmLeft === 0
          ? `is due now (${km(schedule.nextDueKm)})`
          : `is due at ${km(schedule.nextDueKm)} (in ${km(kmLeft)})`,
    }
  }

  private static async sent(dedupeKey: string) {
    return !!(await Notification.query().where('dedupe_key', dedupeKey).first())
  }
}

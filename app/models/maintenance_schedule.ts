import { MaintenanceScheduleSchema } from '#database/schema'
import { compose } from '@adonisjs/core/helpers'
import { belongsTo } from '@adonisjs/lucid/orm'
import type { BelongsTo } from '@adonisjs/lucid/types/relations'
import Car from '#models/car'
import { withUlid } from '#models/mixins/with_ulid'

/**
 * A recurring service for one car: every interval_months (reminded
 * remind_days_before), every interval_km (reminded at remind_at_percent of
 * the distance), or both - whichever comes first.
 */
export default class MaintenanceSchedule extends compose(MaintenanceScheduleSchema, withUlid) {
  @belongsTo(() => Car)
  declare car: BelongsTo<typeof Car>
}

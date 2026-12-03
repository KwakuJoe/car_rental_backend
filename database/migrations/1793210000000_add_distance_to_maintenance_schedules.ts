import { BaseSchema } from '@adonisjs/lucid/schema'

/**
 * Service schedules by distance as well as time: every N months, every N km,
 * or both (whichever comes first). A distance schedule reminds once the car
 * has used remind_at_percent of the interval (e.g. 80% of 5,000 km) and is
 * due at next_due_km on the car's odometer.
 */
export default class extends BaseSchema {
  protected tableName = 'maintenance_schedules'

  async up() {
    this.schema.alterTable(this.tableName, (table) => {
      table.integer('interval_months').nullable().alter()
      table.date('next_due_on').nullable().alter()
      table.integer('interval_km').nullable()
      table.integer('remind_at_percent').notNullable().defaultTo(80)
      table.integer('last_done_km').nullable()
      table.integer('next_due_km').nullable()
      table.index(['next_due_km'])
    })
    this.schema.raw(`
      ALTER TABLE maintenance_schedules
        ADD CONSTRAINT maintenance_schedules_has_interval
          CHECK (interval_months IS NOT NULL OR interval_km IS NOT NULL),
        ADD CONSTRAINT maintenance_schedules_time_due
          CHECK ((interval_months IS NULL) = (next_due_on IS NULL)),
        ADD CONSTRAINT maintenance_schedules_distance_due
          CHECK ((interval_km IS NULL) = (next_due_km IS NULL)),
        ADD CONSTRAINT maintenance_schedules_remind_percent
          CHECK (remind_at_percent BETWEEN 1 AND 100)
    `)
  }

  async down() {
    this.schema.raw(`
      ALTER TABLE maintenance_schedules
        DROP CONSTRAINT maintenance_schedules_has_interval,
        DROP CONSTRAINT maintenance_schedules_time_due,
        DROP CONSTRAINT maintenance_schedules_distance_due,
        DROP CONSTRAINT maintenance_schedules_remind_percent
    `)
    // Distance-only schedules can't survive without a time interval
    this.defer(async (db) => {
      await db.from(this.tableName).whereNull('interval_months').delete()
    })
    this.schema.alterTable(this.tableName, (table) => {
      table.dropIndex(['next_due_km'])
      table.dropColumn('interval_km')
      table.dropColumn('remind_at_percent')
      table.dropColumn('last_done_km')
      table.dropColumn('next_due_km')
      table.integer('interval_months').notNullable().alter()
      table.date('next_due_on').notNullable().alter()
    })
  }
}

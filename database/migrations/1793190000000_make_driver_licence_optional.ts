import { BaseSchema } from '@adonisjs/lucid/schema'

/** A driver can be added before their licence is on file (staff add it later). */
export default class extends BaseSchema {
  async up() {
    this.schema.alterTable('drivers', (table) => {
      table.string('licence_no', 60).nullable().alter()
      table.date('licence_expires_on').nullable().alter()
    })
  }

  async down() {
    this.schema.alterTable('drivers', (table) => {
      table.string('licence_no', 60).notNullable().alter()
      table.date('licence_expires_on').notNullable().alter()
    })
  }
}

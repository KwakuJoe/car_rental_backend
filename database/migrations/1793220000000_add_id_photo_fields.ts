import { BaseSchema } from '@adonisjs/lucid/schema'

/**
 * ID photos from the website, and the in-person check:
 *  - customer_identities.photos_deleted_at: when the images were removed
 *    under the retention rule (the record itself stays)
 *  - inspections.id_checked(_by): at check-out someone looked at the real
 *    card and the person - every time, even for a verified customer
 */
export default class extends BaseSchema {
  async up() {
    this.schema.alterTable('customer_identities', (table) => {
      table.timestamp('photos_deleted_at', { useTz: true }).nullable()
    })
    this.schema.alterTable('inspections', (table) => {
      table.boolean('id_checked').notNullable().defaultTo(false)
      table
        .string('id_checked_by', 26)
        .nullable()
        .references('id')
        .inTable('users')
        .onDelete('SET NULL')
    })
  }

  async down() {
    this.schema.alterTable('inspections', (table) => {
      table.dropColumn('id_checked_by')
      table.dropColumn('id_checked')
    })
    this.schema.alterTable('customer_identities', (table) => {
      table.dropColumn('photos_deleted_at')
    })
  }
}

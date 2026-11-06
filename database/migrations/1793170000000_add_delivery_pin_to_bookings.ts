import { BaseSchema } from '@adonisjs/lucid/schema'

/** Website bookings are delivered: the map pin the customer dropped, beside the typed address. */
export default class extends BaseSchema {
  async up() {
    this.schema.alterTable('bookings', (table) => {
      table.decimal('delivery_latitude', 10, 7).nullable()
      table.decimal('delivery_longitude', 10, 7).nullable()
    })
  }

  async down() {
    this.schema.alterTable('bookings', (table) => {
      table.dropColumn('delivery_latitude')
      table.dropColumn('delivery_longitude')
    })
  }
}

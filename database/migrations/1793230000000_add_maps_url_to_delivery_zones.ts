import { BaseSchema } from '@adonisjs/lucid/schema'

/** A zone's Google Maps link - "View on map" on the website (Settings → Delivery zones). */
export default class extends BaseSchema {
  async up() {
    this.schema.alterTable('delivery_zones', (table) => {
      table.string('maps_url', 500).nullable()
    })
  }

  async down() {
    this.schema.alterTable('delivery_zones', (table) => {
      table.dropColumn('maps_url')
    })
  }
}

import { BaseSchema } from '@adonisjs/lucid/schema'

/** The office's Google Maps link (Settings → Business → Address). */
export default class extends BaseSchema {
  async up() {
    this.schema.alterTable('businesses', (table) => {
      table.string('maps_url', 255).nullable()
    })
  }

  async down() {
    this.schema.alterTable('businesses', (table) => {
      table.dropColumn('maps_url')
    })
  }
}

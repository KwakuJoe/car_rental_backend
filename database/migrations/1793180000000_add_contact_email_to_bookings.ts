import { BaseSchema } from '@adonisjs/lucid/schema'

/** The email typed with a website booking: its messages go there, the customer record stays as staff left it. */
export default class extends BaseSchema {
  async up() {
    this.schema.alterTable('bookings', (table) => {
      table.string('contact_email', 254).nullable()
    })
  }

  async down() {
    this.schema.alterTable('bookings', (table) => {
      table.dropColumn('contact_email')
    })
  }
}

import type { TransactionClientContract } from '@adonisjs/lucid/types/database'
import File from '#models/file'
import { BookingError } from '#services/bookings/booking_service'

/**
 * A receipt uploaded (purpose expense_receipt) before the expense exists -
 * from the Expense dialog, completing a job card, or paying a fine.
 */
export default class ExpenseReceipt {
  /** It must be a receipt upload no other record has claimed yet. */
  static async check(fileId: string, trx?: TransactionClientContract) {
    const file = await File.find(fileId, { client: trx })
    if (!file || file.purpose !== 'expense_receipt' || file.attachableId) {
      throw new BookingError('receiptFileId', 'Upload the receipt again.')
    }
    return file
  }

  /** The receipt belongs to the expense now (so the nightly clean-up keeps it). */
  static async attach(fileId: string, expenseId: string, trx?: TransactionClientContract) {
    const query = trx ? File.query({ client: trx }) : File.query()
    await query.where('id', fileId).update({ attachable_type: 'expense', attachable_id: expenseId })
  }
}

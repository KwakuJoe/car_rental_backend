import { BaseCommand, flags } from '@adonisjs/core/ace'
import type { CommandOptions } from '@adonisjs/core/types/ace'

/**
 * Service-due alerts (by time and distance). The queue runs this daily at
 * 06:00 Accra time (CheckMaintenanceDueJob); this command is for running it
 * by hand. Safe to re-run: each schedule + milestone alerts once.
 */
export default class CheckMaintenanceDue extends BaseCommand {
  static commandName = 'check:maintenance-due'
  static description = 'Check service schedules (by time and distance) and alert the team'

  static options: CommandOptions = {
    startApp: true,
  }

  @flags.string({ description: 'Only this car (its id)' })
  declare car?: string

  async run() {
    // Imported lazily - see check_document_expiries.ts
    const { default: MaintenanceAlerts } = await import('#services/maintenance/maintenance_alerts')

    this.logger.info('Checking service schedules...')
    const result = await MaintenanceAlerts.check(this.car ? { carId: this.car } : {})
    this.logger.success(
      `Done. Checked ${result.checked} schedules. Alerted ${result.alerted} (bell, plus SMS / email to the alert list).`
    )
  }
}

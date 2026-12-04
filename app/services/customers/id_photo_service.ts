import type { HttpContext } from '@adonisjs/core/http'
import type { MultipartFile } from '@adonisjs/core/bodyparser'
import db from '@adonisjs/lucid/services/db'
import logger from '@adonisjs/core/services/logger'
import { DateTime } from 'luxon'
import type Booking from '#models/booking'
import CustomerIdentity, { ID_TYPES, LICENCE_TYPES } from '#models/customer_identity'
import File from '#models/file'
import AuditService from '#services/audit_service'
import { currentBusiness } from '#services/memo'
import { BookingError } from '#services/bookings/booking_service'
import FileService from '#services/file_service'
import NotificationService from '#services/notification_service'
import SettingsService from '#services/settings/settings_service'

export type DocumentKind = 'id' | 'licence'
export type Side = 'front' | 'back'

const TYPE_LABELS: Record<string, string> = {
  ghana_card: 'Ghana Card',
  passport: 'Passport',
  voter_id: 'Voter ID',
  drivers_licence: 'Driving licence',
  international_driving_permit: 'International driving permit',
}

/** A passport's photo page is enough; cards have two sides. */
const sidesFor = (type: string): Side[] => (type === 'passport' ? ['front'] : ['front', 'back'])

const typesFor = (kind: DocumentKind) => [...(kind === 'id' ? ID_TYPES : LICENCE_TYPES)] as string[]

/** Uploads are open until the car goes out - after that, the desk has seen the card. */
const UPLOADABLE = ['pending', 'confirmed']

/**
 * What the customer's booking page shows for one document:
 *  - verified: already checked, with an expiry that lasts the rental - nothing to upload
 *  - needed: the number they typed is waiting; photos can be sent here
 *  - received: photos are in and waiting for the team
 *  - rejected: the team couldn't accept them - bring the card instead
 *  - office: nothing to upload online (bring the card at pickup)
 * Says nothing else about the record: whoever has the link only knows the phone number.
 */
export type DocumentState = {
  kind: DocumentKind
  label: string
  state: 'verified' | 'needed' | 'received' | 'rejected' | 'office'
  sides: Side[]
  uploaded: Side[]
  canUpload: boolean
}

type PhotoMeta = { via?: string; bookingId?: string }

/**
 * ID photos sent from the website (optional - the card can still be shown
 * at the office). They fill in the pending document the booking created
 * from the typed number; never a verified one, never another booking's
 * photos. Staff review them on the customer (customers.verify). Every ID
 * photo, however it arrived, is deleted N days after the customer's last
 * rental (Act 843) - the document record stays, so verification lasts.
 */
export default class IdPhotoService {
  static kindsFor(booking: Booking): DocumentKind[] {
    return booking.driveType === 'self_drive' ? ['id', 'licence'] : ['id']
  }

  static async documents(booking: Booking): Promise<DocumentState[]> {
    const identities = await CustomerIdentity.query()
      .where('customer_id', booking.customerId)
      .orderBy('created_at', 'desc')
    const files = await this.filesOf(identities)
    const until = await this.neededUntil(booking)
    return this.kindsFor(booking).map((kind) =>
      this.stateOf(kind, booking, identities, files, until)
    )
  }

  /**
   * Verified is only good enough for this booking if the expiry date is on
   * file and lasts to the return date. No expiry (verified before the date
   * was required) means it's checked again - "verified" can't last forever.
   */
  static validThrough(identity: CustomerIdentity, until: string) {
    return (
      identity.status === 'verified' &&
      !!identity.expiresOn &&
      identity.expiresOn.toISODate()! >= until
    )
  }

  /** The return date, in the business's time zone ("yyyy-MM-dd") */
  private static async neededUntil(booking: Booking) {
    const business = await currentBusiness()
    return booking.returnAt.setZone(business?.timezone || 'Africa/Accra').toISODate()!
  }

  static async upload(
    ctx: HttpContext,
    booking: Booking,
    input: { kind: DocumentKind; side: Side; file: MultipartFile }
  ) {
    if (!this.kindsFor(booking).includes(input.kind)) {
      throw new BookingError('kind', 'This booking doesn’t need that document.')
    }
    const identities = await CustomerIdentity.query()
      .where('customer_id', booking.customerId)
      .orderBy('created_at', 'desc')
    const files = await this.filesOf(identities)
    const state = this.stateOf(
      input.kind,
      booking,
      identities,
      files,
      await this.neededUntil(booking)
    )
    const identity = this.target(input.kind, identities)
    if (!state.canUpload || !identity) {
      throw new BookingError(
        'kind',
        state.state === 'verified'
          ? 'This document is already verified - no need to send it again.'
          : 'This can’t be uploaded online now. Please bring the card when you pick up.'
      )
    }
    if (!state.sides.includes(input.side)) {
      throw new BookingError('side', 'Only the photo page is needed for a passport.')
    }

    const column = input.side === 'front' ? 'frontFileId' : 'backFileId'
    const purpose =
      input.kind === 'licence' ? 'licence' : input.side === 'front' ? 'id_front' : 'id_back'
    const file = await FileService.upload(input.file, {
      purpose,
      attachableType: 'customer_identity',
      attachableId: identity.id,
    })
    file.metadata = { ...file.metadata, via: 'website', bookingId: booking.id }
    await file.save()

    const previous = identity[column] ? files.get(identity[column]!) : null
    await db.transaction(async (trx) => {
      identity.useTransaction(trx)
      identity[column] = file.id
      identity.photosDeletedAt = null
      await identity.save()
      await AuditService.record(
        ctx,
        {
          action: 'customer.document_photo_uploaded',
          actorType: 'customer',
          actorLabel: booking.customer?.fullName ?? null,
          subject: { type: 'customer', id: booking.customerId, label: booking.customer?.fullName },
          metadata: {
            documentId: identity.id,
            type: identity.type,
            side: input.side,
            booking: booking.reference,
            // The consent line on the upload form - they agreed before sending
            consent: true,
          },
        },
        trx
      )
    })
    // Their own earlier photo of this side (this booking only - see stateOf)
    if (previous) await FileService.delete(previous)

    const uploaded = sidesFor(identity.type).every((side) =>
      side === 'front' ? identity.frontFileId : identity.backFileId
    )
    if (uploaded) {
      await NotificationService.sendToPermission('customers.verify', {
        type: 'customer.id_photos',
        title: `ID photos to check - ${booking.reference}`,
        body: `${booking.customer?.fullName ?? 'A customer'} sent photos of their ${TYPE_LABELS[identity.type] ?? 'document'}. Compare them with the number on file, then verify or reject.`,
        link: `/dashboard/customers/${booking.customerId}`,
        dedupeKey: `id_photos:${identity.id}`,
      })
    }
    const fresh = await this.documents(booking)
    return fresh.find((document) => document.kind === input.kind)!
  }

  /**
   * Nightly: delete ID photos once the customer's last rental ended more
   * than the retention period ago (Settings → Customer documents). Kept
   * while any booking is still open; a photo is never younger than the
   * period when it goes. Returns how many documents lost their photos.
   */
  static async purgeExpired(now = DateTime.now()) {
    const days = await SettingsService.get('documents.id_photo_retention_days')
    const cutoff = now.minus({ days })
    const identities = await CustomerIdentity.query()
      .where((q) => q.whereNotNull('front_file_id').orWhereNotNull('back_file_id'))
      .preload('frontFile')
      .preload('backFile')
    let purged = 0
    for (const identity of identities) {
      const bookings = await db
        .from('bookings')
        .where('customer_id', identity.customerId)
        .select(
          'status',
          'return_at',
          'actual_return_at',
          'cancelled_at',
          'no_show_at',
          'hold_expires_at',
          'updated_at'
        )
      if (
        bookings.some((booking) => ['pending', 'confirmed', 'on_rent'].includes(booking.status))
      ) {
        continue
      }
      const moments = [
        ...bookings.map((booking) => this.endOf(booking)),
        identity.frontFile?.createdAt,
        identity.backFile?.createdAt,
        identity.createdAt,
      ].filter((moment): moment is DateTime => !!moment)
      const last = moments.reduce((latest, moment) => (moment > latest ? moment : latest))
      if (last > cutoff) continue

      const photos = [identity.frontFile, identity.backFile].filter(Boolean) as unknown as File[]
      try {
        await db.transaction(async (trx) => {
          identity.useTransaction(trx)
          identity.frontFileId = null
          identity.backFileId = null
          identity.photosDeletedAt = now
          await identity.save()
          for (const photo of photos) await FileService.delete(photo, trx)
          await AuditService.record(
            null,
            {
              action: 'customer.document_photos_deleted',
              subject: { type: 'customer', id: identity.customerId },
              metadata: { documentId: identity.id, type: identity.type, retentionDays: days },
            },
            trx
          )
        })
        purged++
      } catch (error) {
        logger.error({ err: error, identityId: identity.id }, 'ID photo clean-up failed')
      }
    }
    return purged
  }

  /** When a booking stopped needing the customer's documents. */
  private static endOf(row: Record<string, any>): DateTime | null {
    const at = (value: unknown) =>
      value ? DateTime.fromJSDate(value instanceof Date ? value : new Date(value as string)) : null
    switch (row.status) {
      case 'returned':
      case 'closed':
        return at(row.actual_return_at) ?? at(row.return_at)
      case 'cancelled':
        return at(row.cancelled_at) ?? at(row.updated_at)
      case 'no_show':
        return at(row.no_show_at) ?? at(row.updated_at)
      case 'expired':
        return at(row.hold_expires_at) ?? at(row.updated_at)
      default:
        return at(row.updated_at)
    }
  }

  /** The newest pending document of the kind - the one the typed number created. */
  private static target(kind: DocumentKind, identities: CustomerIdentity[]) {
    return identities.find(
      (identity) => typesFor(kind).includes(identity.type) && identity.status === 'pending'
    )
  }

  private static stateOf(
    kind: DocumentKind,
    booking: Booking,
    identities: CustomerIdentity[],
    files: Map<string, File>,
    until: string
  ): DocumentState {
    const ofKind = identities.filter((identity) => typesFor(kind).includes(identity.type))
    const base = { kind, label: kind === 'id' ? 'Ghana Card or passport' : 'Driving licence' }
    const valid = ofKind.find((identity) => this.validThrough(identity, until))
    if (valid) {
      return {
        ...base,
        label: TYPE_LABELS[valid.type],
        state: 'verified',
        sides: [],
        uploaded: [],
        canUpload: false,
      }
    }
    const identity = this.target(kind, identities)
    if (!identity) {
      const rejected = ofKind[0]?.status === 'rejected'
      return {
        ...base,
        state: rejected ? 'rejected' : 'office',
        sides: [],
        uploaded: [],
        canUpload: false,
      }
    }
    const sides = sidesFor(identity.type)
    const fileOf = (side: Side) => (side === 'front' ? identity.frontFileId : identity.backFileId)
    const uploaded = sides.filter((side) => !!fileOf(side))
    // Photos someone else put there (staff, another booking) are never replaced from this link
    const ours = (side: Side) => {
      const id = fileOf(side)
      if (!id) return true
      const meta = (files.get(id)?.metadata ?? {}) as PhotoMeta
      return meta.via === 'website' && meta.bookingId === booking.id
    }
    const canUpload = UPLOADABLE.includes(booking.status) && sides.every(ours)
    return {
      ...base,
      label: TYPE_LABELS[identity.type] ?? base.label,
      state: uploaded.length === sides.length ? 'received' : 'needed',
      sides,
      uploaded,
      canUpload,
    }
  }

  private static async filesOf(identities: CustomerIdentity[]) {
    const ids = identities
      .flatMap((identity) => [identity.frontFileId, identity.backFileId])
      .filter((id): id is string => !!id)
    const files = ids.length ? await File.query().whereIn('id', ids) : []
    return new Map(files.map((file) => [file.id, file]))
  }
}

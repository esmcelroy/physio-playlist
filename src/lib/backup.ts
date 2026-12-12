import { z } from 'zod'
import { BODY_AREAS, bodyAreasOf, EQUIPMENT, equipmentOf, MAX_CATALOGUE_MEDIA_BYTES } from './types'
import type { Backup } from './types'
import { MAX_ROUTINE_ITEMS, MAX_ROUTINES, MAX_STRETCHES, routineWorkError } from './limits'

export const MAX_BACKUP_MEDIA_BYTES = MAX_CATALOGUE_MEDIA_BYTES
export const MAX_BACKUP_TOTAL_MEDIA_BYTES = 100 * 1024 * 1024
// Base64 expansion plus bounded library metadata (including 1000 x 5000-character notes).
export const MAX_BACKUP_BYTES = 160 * 1024 * 1024
const uuid = z.uuid().transform((id) => id.toLowerCase())
const count = (min: number, max: number) => z.number().int().min(min).max(max)
const name = z.string().min(1).max(200).refine((s) => s.trim().length > 0)
const tags = <T extends string>(values: readonly T[]) => z.array(z.enum(values)).max(values.length)
  .refine((items) => new Set(items).size === items.length, 'Duplicate tags')
const schema = z.object({
  version: z.literal(1),
  stretches: z.array(z.object({
    id: uuid, name, position: z.enum(['sitting', 'standing', 'lying']),
    band: z.boolean().optional(),
    equipment: tags(EQUIPMENT.map((e) => e.value)).optional(),
    bodyAreas: tags(BODY_AREAS.map((a) => a.value)).optional(),
    sided: z.boolean(), defaultReps: count(1, 1000), defaultHoldSec: count(1, 3600),
    notes: z.string().max(5000), mediaId: uuid.optional(),
    mediaKey: z.string().regex(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}\.(jpg|png|webp|mp4|webm)$/).optional(),
    common: z.boolean().optional(),
  }).transform(({ band, ...s }) => ({ ...s, equipment: equipmentOf({ ...s, band }), bodyAreas: bodyAreasOf(s) }))).max(MAX_STRETCHES),
  routines: z.array(z.object({
    id: uuid, name, leadInSec: count(0, 3600), setRestSec: count(0, 3600), transitionSec: count(0, 3600),
    items: z.array(z.object({
      id: uuid, stretchId: uuid, sets: count(1, 100), reps: count(1, 1000),
      holdSec: count(1, 3600), restSec: count(0, 3600),
    })).max(MAX_ROUTINE_ITEMS),
  })).max(MAX_ROUTINES),
  settings: z.object({ announce: z.boolean() }).default({ announce: true }),
  media: z.record(uuid, z.string()).optional(),
})

/** Enforce the byte limit before JSON.parse, including when reading device-local storage. */
export function parseBackup(json: string): Backup {
  if (json.length > MAX_BACKUP_BYTES || new TextEncoder().encode(json).byteLength > MAX_BACKUP_BYTES) {
    throw new Error('Backup must be 160 MiB or smaller.')
  }
  const raw = JSON.parse(json)
  // Reject oversized collections before the schema walks their members or builds errors.
  if (!raw || !Array.isArray(raw.stretches) || raw.stretches.length > MAX_STRETCHES
    || !Array.isArray(raw.routines) || raw.routines.length > MAX_ROUTINES
    || raw.routines.some((r: unknown) => r && typeof r === 'object' && 'items' in r && Array.isArray(r.items) && r.items.length > MAX_ROUTINE_ITEMS)
    || (raw.media && typeof raw.media === 'object' && Object.keys(raw.media).length > MAX_STRETCHES)) {
    throw new Error('Invalid backup or too many stretches, routines, items or media files.')
  }
  const parsed = schema.safeParse(raw)
  if (!parsed.success) throw new Error('Invalid physio playlist backup: check fields, identifiers and limits.')
  const data = parsed.data
  // Match the database's namespaces: item IDs are unique within a routine, not globally.
  for (const entities of [data.stretches, data.routines, ...data.routines.map((r) => r.items)]) {
    if (new Set(entities.map((entity) => entity.id)).size !== entities.length) throw new Error('Backup identifiers must be unique within their collection.')
  }
  const stretches = new Set(data.stretches.map((s) => s.id))
  for (const routine of data.routines) {
    if (routine.items.some((i) => !stretches.has(i.stretchId))) throw new Error('Backup routine refers to a missing stretch.')
    const error = routineWorkError(routine, data.stretches)
    if (error) throw new Error(error)
  }
  if (data.media) {
    const referenced = new Set(data.stretches.flatMap((s) => s.mediaId ? [s.mediaId] : []))
    if (Object.keys(data.media).some((id) => !referenced.has(id))) throw new Error('Backup contains unreferenced media.')
    decodeBackupMedia(data.media)
  }
  return data
}

/** Detect supported media MIME type from binary magic bytes. */
export function detectMediaType(buffer: Uint8Array): string | null {
  if (buffer.length < 12) return null
  const prefix = (...values: number[]) => values.every((v, i) => buffer[i] === v)
  const ascii = (start: number, end: number) => String.fromCharCode(...buffer.subarray(start, end))
  if (prefix(255, 216, 255)) return 'image/jpeg'
  if (prefix(137, 80, 78, 71, 13, 10, 26, 10)) return 'image/png'
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp'
  if (ascii(4, 8) === 'ftyp' && ['isom', 'iso2', 'mp41', 'mp42', 'avc1', 'M4V '].includes(ascii(8, 12))) return 'video/mp4'
  if (prefix(0x1a, 0x45, 0xdf, 0xa3)) {
    const window = buffer.subarray(4, Math.min(buffer.length, 4096))
    const webm = [0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d]
    for (let i = 0; i <= window.length - webm.length; i++) {
      if (webm.every((b, j) => window[i + j] === b)) return 'video/webm'
    }
  }
  return null
}

/** Decode locally, never through fetch. MIME declarations must match an allowed binary signature. */
export function decodeBackupMedia(media: Record<string, string>): Map<string, Blob> {
  if (!media || typeof media !== 'object' || Array.isArray(media) || Object.keys(media).length > MAX_STRETCHES) {
    throw new Error('Invalid backup media.')
  }
  const out = new Map<string, Blob>()
  let total = 0
  // Preflight every size before allocating any decoded payload.
  const entries = Object.entries(media).map(([id, url]) => {
    if (!z.uuid().safeParse(id).success || typeof url !== 'string') throw new Error('Invalid backup media.')
    const match = /^data:(image\/(?:jpeg|png|webp)|video\/(?:mp4|webm));base64,/.exec(url)
    if (!match) throw new Error('Backup media must be JPEG, PNG, WebP, MP4 or WebM data URLs.')
    const encoded = url.slice(match[0].length)
    const bytes = encoded.length / 4 * 3 - (encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0)
    total += bytes
    if (bytes > MAX_BACKUP_MEDIA_BYTES || total > MAX_BACKUP_TOTAL_MEDIA_BYTES) {
      throw new Error('Backup media exceeds 25 MiB per file or 100 MiB total.')
    }
    if (!encoded.length || encoded.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) throw new Error('Invalid media base64.')
    return { id, encoded, declared: match[1] }
  })
  for (const { id, encoded, declared } of entries) {
    const binary = atob(encoded)
    const buffer = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) buffer[i] = binary.charCodeAt(i)
    const type = detectMediaType(buffer)
    if (type !== declared) throw new Error('Backup media content does not match a supported format.')
    out.set(id, new Blob([buffer], { type }))
  }
  return out
}

import { sql } from 'drizzle-orm'
import {
  boolean,
  check,
  integer,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'
import type { Position } from '../../src/lib/types.ts'

const created = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
const updated = () => timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()

export const positionEnum = pgEnum('position', ['sitting', 'standing', 'lying'] as const satisfies readonly Position[])
export const clinicRoleEnum = pgEnum('clinic_role', ['physio', 'admin'])

/** Anyone who signs in. Whether they are a patient, a self-directed user or a physio follows from the tables below. */
export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  /** Lower-cased; the identity Authelia vouches for. */
  email: text('email').notNull().unique(),
  name: text('name').notNull().default(''),
  createdAt: created(),
})

export const clinics = pgTable('clinics', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  createdAt: created(),
})

/** Staff of a clinic. A user is a physio by being a member here. */
export const clinicMembers = pgTable(
  'clinic_members',
  {
    clinicId: uuid('clinic_id').notNull().references(() => clinics.id, { onDelete: 'cascade' }),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    role: clinicRoleEnum('role').notNull(),
  },
  (t) => [primaryKey({ columns: [t.clinicId, t.userId] })],
)

/**
 * A patient under a physio's care. A patient has at most one active link;
 * users with none are self-directed. Ended links are kept as history.
 */
export const careLinks = pgTable(
  'care_links',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    patientId: uuid('patient_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    physioId: uuid('physio_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    clinicId: uuid('clinic_id').notNull().references(() => clinics.id, { onDelete: 'cascade' }),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('care_links_one_active_per_patient').on(t.patientId).where(sql`${t.endedAt} is null`),
    check('care_links_not_self', sql`${t.patientId} <> ${t.physioId}`),
  ],
)

/**
 * Every stretch. Scope comes from the owner columns: neither set means the
 * common library; owner_id means a user's own stretch; clinic_id means a
 * clinic's library.
 */
export const stretches = pgTable(
  'stretches',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ownerId: uuid('owner_id').references(() => users.id, { onDelete: 'cascade' }),
    clinicId: uuid('clinic_id').references(() => clinics.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    position: positionEnum('position').notNull(),
    band: boolean('band').notNull().default(false),
    sided: boolean('sided').notNull().default(false),
    defaultReps: integer('default_reps').notNull(),
    defaultHoldSec: integer('default_hold_sec').notNull(),
    notes: text('notes').notNull().default(''),
    /** Object storage key for the photo or video (physio-8bg); none yet. */
    mediaKey: text('media_key'),
    createdAt: created(),
    updatedAt: updated(),
  },
  (t) => [
    check('stretches_one_scope', sql`${t.ownerId} is null or ${t.clinicId} is null`),
    check('stretches_positive', sql`${t.defaultReps} > 0 and ${t.defaultHoldSec} > 0`),
  ],
)

/** A common or clinic stretch a user added to their library, with their own defaults. */
export const libraryEntries = pgTable(
  'library_entries',
  {
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    stretchId: uuid('stretch_id').notNull().references(() => stretches.id, { onDelete: 'cascade' }),
    reps: integer('reps'),
    holdSec: integer('hold_sec'),
    addedAt: timestamp('added_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.stretchId] })],
)

export const routines = pgTable('routines', {
  id: uuid('id').primaryKey(),
  ownerId: uuid('owner_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  /** The physio who assigned it; such routines are read-only for the patient (physio-228). */
  assignedBy: uuid('assigned_by').references(() => users.id, { onDelete: 'set null' }),
  name: text('name').notNull(),
  /** The physio's note shown with an assigned routine. */
  note: text('note').notNull().default(''),
  leadInSec: integer('lead_in_sec').notNull(),
  setRestSec: integer('set_rest_sec').notNull(),
  transitionSec: integer('transition_sec').notNull(),
  createdAt: created(),
  updatedAt: updated(),
})

export const routineItems = pgTable(
  'routine_items',
  {
    routineId: uuid('routine_id').notNull().references(() => routines.id, { onDelete: 'cascade' }),
    /** The client's item id, unique within its routine. */
    id: uuid('id').notNull(),
    sortOrder: integer('sort_order').notNull(),
    // Deleting a stretch removes it from routines, as the app already does locally.
    stretchId: uuid('stretch_id').notNull().references(() => stretches.id, { onDelete: 'cascade' }),
    sets: integer('sets').notNull(),
    reps: integer('reps').notNull(),
    holdSec: integer('hold_sec').notNull(),
    restSec: integer('rest_sec').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.routineId, t.id] }),
    uniqueIndex('routine_items_order').on(t.routineId, t.sortOrder),
  ],
)

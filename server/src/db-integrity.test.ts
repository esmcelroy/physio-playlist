import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { drizzle } from 'drizzle-orm/pglite'
import { migrate } from 'drizzle-orm/pglite/migrator'
import { eq, sql } from 'drizzle-orm'
import { beginScopedWrite, openDb, type Db } from './db.ts'
import { careLinks, clinicMembers, clinics, libraryEntries, routineItems, routines, stretches, users } from './schema.ts'

// Set only to a disposable database. The same SQL/lifecycle suite can run on real
// Postgres; the upgrade fixtures below always use separate temporary PGlite DBs.
const url = process.env.INTEGRITY_TEST_DATABASE_URL
let db: Db
let close: () => Promise<void>
beforeAll(async () => { ({ db, close } = await openDb({ url })) }, 30_000)
afterAll(async () => { await close?.() })

const uuid = () => crypto.randomUUID()
async function fixture(target: Db = db) {
  const [patient, physio, other] = await target.insert(users).values(
    ['patient', 'physio', 'other'].map((name) => ({ email: `${name}-${uuid()}@integrity.test` })),
  ).returning()
  const [clinic, elsewhere] = await target.insert(clinics).values([{ name: 'Clinic' }, { name: 'Elsewhere' }]).returning()
  const [own, privateOther, common, local] = await target.insert(stretches).values([
    { ownerId: patient!.id }, { ownerId: other!.id }, {}, { clinicId: clinic!.id },
  ].map((scope) => ({ ...scope, name: 'Stretch', position: 'standing' as const, defaultReps: 1, defaultHoldSec: 1 }))).returning()
  const [routine] = await target.insert(routines).values({ id: uuid(), ownerId: patient!.id, name: 'Routine', leadInSec: 0, setRestSec: 0, transitionSec: 0 }).returning()
  return { patient: patient!, physio: physio!, other: other!, clinic: clinic!, elsewhere: elsewhere!, own: own!, privateOther: privateOther!, common: common!, local: local!, routine: routine! }
}
type Fixture = Awaited<ReturnType<typeof fixture>>
const item = (f: Fixture, stretchId = f.own.id) => ({ routineId: f.routine.id, id: uuid(), sortOrder: 0, stretchId, sets: 1, reps: 1, holdSec: 1, restSec: 0 })
const care = (f: Fixture) => ({ patientId: f.patient.id, physioId: f.physio.id, clinicId: f.clinic.id })
const staff = (f: Fixture) => db.insert(clinicMembers).values({ clinicId: f.clinic.id, userId: f.physio.id, role: 'physio' })

async function rejected(action: PromiseLike<unknown>, code = '23514', constraint?: string) {
  let failure: unknown
  try { await action } catch (error) { failure = error }
  expect(failure, 'SQL write must reject, not silently accept the invalid state').toBeDefined()
  while (failure instanceof Error && failure.cause) failure = failure.cause
  expect(failure).toMatchObject({ code, ...(constraint ? { constraint } : {}) })
}

describe('database integrity: direct SQL and ownership transitions', () => {
  it('accepts own/common references and rejects private cross-owner inserts and updates', async () => {
    const f = await fixture()
    await db.insert(libraryEntries).values([{ userId: f.patient.id, stretchId: f.own.id }, { userId: f.patient.id, stretchId: f.common.id }])
    await rejected(db.insert(libraryEntries).values({ userId: f.patient.id, stretchId: f.privateOther.id }), '23514', 'library_entries_visible')
    await rejected(db.update(libraryEntries).set({ userId: f.other.id }).where(eq(libraryEntries.stretchId, f.own.id)))
    await db.insert(routineItems).values(item(f))
    await rejected(db.update(routineItems).set({ stretchId: f.privateOther.id }).where(eq(routineItems.routineId, f.routine.id)), '23514', 'routine_items_visible')
    await rejected(db.update(routines).set({ ownerId: f.other.id }).where(eq(routines.id, f.routine.id)))
    await rejected(db.update(stretches).set({ ownerId: f.other.id }).where(eq(stretches.id, f.own.id)))
    // Transfer the stretch, library reference and routine atomically.
    await db.transaction(async (tx) => {
      await tx.update(stretches).set({ ownerId: f.other.id }).where(eq(stretches.id, f.own.id))
      await tx.update(libraryEntries).set({ userId: f.other.id }).where(eq(libraryEntries.stretchId, f.own.id))
      await tx.update(routines).set({ ownerId: f.other.id }).where(eq(routines.id, f.routine.id))
    })
    expect(await db.select().from(routineItems).where(eq(routineItems.routineId, f.routine.id))).toHaveLength(1)
  })

  it('rejects new care without physio membership, including wrong clinic, admin role and forged ended history', async () => {
    const f = await fixture()
    await rejected(db.insert(careLinks).values(care(f)), '23514', 'care_links_new_staff')
    await rejected(db.insert(careLinks).values({ ...care(f), endedAt: new Date() }))
    await db.insert(clinicMembers).values({ clinicId: f.elsewhere.id, userId: f.physio.id, role: 'physio' })
    await rejected(db.insert(careLinks).values(care(f)))
    await db.insert(clinicMembers).values({ clinicId: f.clinic.id, userId: f.physio.id, role: 'admin' })
    await rejected(db.insert(careLinks).values(care(f)))
    await db.update(clinicMembers).set({ role: 'physio' }).where(eq(clinicMembers.clinicId, f.clinic.id))
    const [link] = await db.insert(careLinks).values(care(f)).returning()
    await rejected(db.update(careLinks).set({ physioId: f.other.id }).where(eq(careLinks.id, link!.id)))
    await rejected(db.update(careLinks).set({ clinicId: f.elsewhere.id, physioId: f.other.id }).where(eq(careLinks.id, link!.id)))
    await rejected(db.update(clinicMembers).set({ role: 'admin' }).where(eq(clinicMembers.clinicId, f.clinic.id)), '23514', 'care_links_active_staff')
    await rejected(db.delete(clinicMembers).where(eq(clinicMembers.clinicId, f.clinic.id)))
    await rejected(db.update(clinicMembers).set({ userId: f.other.id }).where(eq(clinicMembers.clinicId, f.clinic.id)))
    await rejected(db.update(clinicMembers).set({ clinicId: uuid() }).where(eq(clinicMembers.clinicId, f.clinic.id)), '23503')
    await db.transaction(async (tx) => {
      // Deferred checks validate the final state, not the order of lifecycle operations.
      await tx.delete(clinicMembers).where(eq(clinicMembers.clinicId, f.clinic.id))
      await tx.update(careLinks).set({ endedAt: new Date() }).where(eq(careLinks.id, link!.id))
    })
    expect(await db.select().from(careLinks).where(eq(careLinks.id, link!.id))).toEqual([expect.objectContaining({ endedAt: expect.any(Date), physioId: f.physio.id })])
    await rejected(db.update(careLinks).set({ endedAt: null }).where(eq(careLinks.id, link!.id)), '23514', 'care_links_active_staff')
    // Rejoining staff permits reactivation; ending and demoting retains history.
    await staff(f)
    await db.update(careLinks).set({ endedAt: null }).where(eq(careLinks.id, link!.id))
    await db.transaction(async (tx) => {
      await tx.update(careLinks).set({ endedAt: new Date() }).where(eq(careLinks.id, link!.id))
      await tx.update(clinicMembers).set({ role: 'admin' }).where(eq(clinicMembers.clinicId, f.clinic.id))
    })
  })

  it('grants clinic scope to staff or active patients, and restricts access-revoking transitions until references are resolved', async () => {
    const f = await fixture()
    await rejected(db.insert(libraryEntries).values({ userId: f.patient.id, stretchId: f.local.id }))
    await rejected(db.insert(routineItems).values(item(f, f.local.id)))
    await staff(f)
    const [link] = await db.insert(careLinks).values(care(f)).returning()
    await db.insert(libraryEntries).values({ userId: f.patient.id, stretchId: f.local.id })
    await db.insert(routineItems).values(item(f, f.local.id))
    await rejected(db.update(careLinks).set({ endedAt: new Date() }).where(eq(careLinks.id, link!.id)))
    await rejected(db.delete(careLinks).where(eq(careLinks.id, link!.id)))
    await rejected(db.update(stretches).set({ clinicId: f.elsewhere.id }).where(eq(stretches.id, f.local.id)))
    // Clinic admins can use clinic material; they just cannot be the treating physio.
    await db.insert(clinicMembers).values({ clinicId: f.clinic.id, userId: f.patient.id, role: 'admin' })
    await db.update(careLinks).set({ endedAt: new Date() }).where(eq(careLinks.id, link!.id))
    await rejected(db.delete(clinicMembers).where(eq(clinicMembers.userId, f.patient.id)))
    await db.transaction(async (tx) => {
      await tx.delete(clinicMembers).where(eq(clinicMembers.userId, f.patient.id))
      await tx.delete(libraryEntries).where(eq(libraryEntries.userId, f.patient.id))
      await tx.delete(routineItems).where(eq(routineItems.routineId, f.routine.id))
    })
    expect(await db.select().from(careLinks).where(eq(careLinks.id, link!.id))).toHaveLength(1)
  })

  it('retains existing FK cascade semantics without dangling references', async () => {
    const f = await fixture()
    await staff(f)
    await db.insert(careLinks).values(care(f))
    await db.insert(libraryEntries).values({ userId: f.patient.id, stretchId: f.local.id })
    await db.insert(routineItems).values(item(f, f.local.id))
    await db.delete(clinics).where(eq(clinics.id, f.clinic.id))
    expect(await db.select().from(careLinks).where(eq(careLinks.patientId, f.patient.id))).toEqual([])
    expect(await db.select().from(routineItems).where(eq(routineItems.routineId, f.routine.id))).toEqual([])
    expect(await db.select().from(libraryEntries).where(eq(libraryEntries.userId, f.patient.id))).toEqual([])
    await db.insert(routineItems).values(item(f))
    await db.delete(users).where(eq(users.id, f.patient.id))
    expect(await db.select().from(routines).where(eq(routines.id, f.routine.id))).toEqual([])
    expect(await db.select().from(stretches).where(eq(stretches.id, f.own.id))).toEqual([])
    await rejected(db.insert(libraryEntries).values({ userId: f.other.id, stretchId: uuid() }), '23503')
    await rejected(db.insert(routineItems).values({ ...item(f), routineId: uuid() }), '23503')
  })

  it('blocks TRUNCATE so membership history and visibility checks cannot be bypassed', async () => {
    await rejected(db.execute(sql`truncate table clinic_members`))
  })

  it.each(['deferred', 'immediate'] as const)('rejects later invalid writes after a successful constraint flush, with constraints %s', async (mode) => {
    const f = await fixture()
    let completedInvalidWrite = false
    await rejected(db.transaction(async (tx) => {
      await tx.insert(libraryEntries).values({ userId: f.patient.id, stretchId: f.own.id })
      await tx.execute(sql`set constraints all immediate`)
      if (mode === 'deferred') await tx.execute(sql`set constraints all deferred`)
      await tx.update(libraryEntries).set({ stretchId: f.privateOther.id }).where(eq(libraryEntries.userId, f.patient.id))
      completedInvalidWrite = true
    }), '23514', 'library_entries_visible')
    expect(completedInvalidWrite).toBe(mode === 'deferred')
    expect(await db.select().from(libraryEntries).where(eq(libraryEntries.userId, f.patient.id))).toEqual([])
  })

  it('validates immediate multi-row statements as a whole and rolls back an invalid batch', async () => {
    const f = await fixture()
    await db.transaction(async (tx) => {
      await tx.execute(sql`set constraints all immediate`)
      await tx.insert(routineItems).values(Array.from({ length: 200 }, (_, sortOrder) => ({ ...item(f), sortOrder })))
    })
    await rejected(db.transaction(async (tx) => {
      await tx.execute(sql`set constraints all immediate`)
      await tx.execute(sql`update routine_items set stretch_id = case when sort_order = 199 then ${f.privateOther.id}::uuid else ${f.common.id}::uuid end where routine_id = ${f.routine.id}`)
    }), '23514', 'routine_items_visible')
    const rows = await db.select().from(routineItems).where(eq(routineItems.routineId, f.routine.id))
    expect(rows).toHaveLength(200)
    expect(rows.every((row) => row.stretchId === f.own.id)).toBe(true)
  })

  it('validates later writes after savepoint rollback restores an earlier scope', async () => {
    const f = await fixture()
    await rejected(db.transaction(async (tx) => {
      await tx.insert(libraryEntries).values({ userId: f.patient.id, stretchId: f.own.id })
      await tx.execute(sql`set constraints all immediate`)
      await tx.execute(sql`set constraints all deferred`)
      await tx.execute(sql`savepoint validated_scope`)
      await tx.update(libraryEntries).set({ stretchId: f.common.id }).where(eq(libraryEntries.userId, f.patient.id))
      await tx.execute(sql`set constraints all immediate`)
      await tx.execute(sql`rollback to savepoint validated_scope`)
      // The final current reference is checked, not the rolled-back common one.
      await tx.update(libraryEntries).set({ stretchId: f.privateOther.id }).where(eq(libraryEntries.userId, f.patient.id))
    }), '23514', 'library_entries_visible')
    expect(await db.select().from(libraryEntries).where(eq(libraryEntries.userId, f.patient.id))).toEqual([])
  })

  it('checks affected scopes without inspecting corruption in an unrelated tenant', async () => {
    const corrupt = await fixture()
    const clean = await fixture()
    // Simulate legacy/operator-bypassed state; only startup should audit all
    // tenants. Ordinary writes must be confined to their affected keys/scopes.
    await db.transaction(async (tx) => {
      await tx.execute(sql`alter table library_entries disable trigger user`)
      await tx.insert(libraryEntries).values({ userId: corrupt.patient.id, stretchId: corrupt.privateOther.id })
      await tx.execute(sql`alter table library_entries enable trigger user`)
    })
    try {
      await db.update(stretches).set({ notes: 'Public note edit' }).where(eq(stretches.id, clean.common.id))
      await db.update(routines).set({ note: 'Patient note', leadInSec: 1 }).where(eq(routines.id, clean.routine.id))
      await db.insert(libraryEntries).values({ userId: clean.patient.id, stretchId: clean.own.id })
      await db.insert(routineItems).values(item(clean))
      await rejected(db.update(stretches).set({ ownerId: corrupt.physio.id }).where(eq(stretches.id, corrupt.privateOther.id)), '23514', 'library_entries_visible')
      expect(await db.select().from(libraryEntries).where(eq(libraryEntries.userId, clean.patient.id))).toHaveLength(1)
    } finally {
      await db.delete(libraryEntries).where(eq(libraryEntries.userId, corrupt.patient.id))
    }
  })

  it('follows deferred reference identity changes instead of validating stale event keys', async () => {
    const f = await fixture()
    const first = item(f, f.privateOther.id)
    await rejected(db.transaction(async (tx) => {
      await tx.insert(routineItems).values(first)
      await tx.update(routineItems).set({ id: uuid() }).where(eq(routineItems.routineId, f.routine.id))
    }), '23514', 'routine_items_visible')
    expect(await db.select().from(routineItems).where(eq(routineItems.routineId, f.routine.id))).toEqual([])
    await db.transaction(async (tx) => {
      await tx.insert(routineItems).values(first)
      await tx.update(routineItems).set({ id: uuid(), stretchId: f.own.id }).where(eq(routineItems.routineId, f.routine.id))
    })
  })

  it('fails closed if the guard disappears after a deferred write, not just before it', async () => {
    const f = await fixture()
    await rejected(db.transaction(async (tx) => {
      await tx.insert(libraryEntries).values({ userId: f.patient.id, stretchId: f.own.id })
      await tx.execute(sql`delete from db_integrity_guard`)
    }))
    expect(await db.select().from(libraryEntries).where(eq(libraryEntries.userId, f.patient.id))).toEqual([])
    // Both the reference and the privileged guard deletion rolled back.
    await db.insert(libraryEntries).values({ userId: f.patient.id, stretchId: f.own.id })
  })

  it('enforces nullable library overrides, stretch bounds, and routine timing bounds', async () => {
    const f = await fixture()
    await db.insert(libraryEntries).values({ userId: f.patient.id, stretchId: f.common.id, reps: null, holdSec: null })
    for (const [column, maximum] of [['reps', 1000], ['hold_sec', 3600]] as const) {
      for (const value of [-1, 0, maximum + 1]) {
        await rejected(db.execute(sql`update library_entries set ${sql.identifier(column)} = ${value} where user_id = ${f.patient.id}`))
      }
      await db.execute(sql`update library_entries set ${sql.identifier(column)} = ${maximum} where user_id = ${f.patient.id}`)
    }
    for (const [column, maximum] of [['default_reps', 1000], ['default_hold_sec', 3600]] as const) {
      for (const value of [-1, 0, maximum + 1]) {
        await rejected(db.execute(sql`update stretches set ${sql.identifier(column)} = ${value} where id = ${f.own.id}`))
      }
      await db.execute(sql`update stretches set ${sql.identifier(column)} = ${maximum} where id = ${f.own.id}`)
    }
    for (const column of ['lead_in_sec', 'set_rest_sec', 'transition_sec']) {
      for (const value of [-1, 3601]) await rejected(db.execute(sql`update routines set ${sql.identifier(column)} = ${value} where id = ${f.routine.id}`))
      await db.execute(sql`update routines set ${sql.identifier(column)} = 3600 where id = ${f.routine.id}`)
    }
  })

  it('bounds every item field and enforces at most 200 unique positions', async () => {
    const f = await fixture()
    await db.insert(routineItems).values(item(f))
    for (const [column, minimum, maximum] of [['sort_order', 0, 199], ['sets', 1, 100], ['reps', 1, 1000], ['hold_sec', 1, 3600], ['rest_sec', 0, 3600]] as const) {
      for (const value of [minimum - 1, maximum + 1]) {
        await rejected(db.execute(sql`update routine_items set ${sql.identifier(column)} = ${value} where routine_id = ${f.routine.id}`))
      }
      await db.execute(sql`update routine_items set ${sql.identifier(column)} = ${maximum} where routine_id = ${f.routine.id}`)
      await db.execute(sql`update routine_items set ${sql.identifier(column)} = ${minimum} where routine_id = ${f.routine.id}`)
    }
    await db.insert(routineItems).values(Array.from({ length: 199 }, (_, i) => ({ ...item(f), sortOrder: i + 1 })))
    await rejected(db.insert(routineItems).values({ ...item(f), sortOrder: 200 }))
    await rejected(db.insert(routineItems).values({ ...item(f), sortOrder: 199 }), '23505')
    expect(await db.select().from(routineItems).where(eq(routineItems.routineId, f.routine.id))).toHaveLength(200)
  })
})

describe('migration and startup integrity audit', () => {
  it('fails closed on old invalid values and scopes, preserves data/history, and installs idempotently after explicit repair', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'physio-integrity-'))
    try {
      const migrationsFolder = join(dir, 'old-migrations')
      await mkdir(join(migrationsFolder, 'meta'), { recursive: true })
      const journal = JSON.parse(await readFile(new URL('../migrations/meta/_journal.json', import.meta.url), 'utf8'))
      journal.entries = journal.entries.filter((entry: { idx: number }) => entry.idx <= 3)
      await writeFile(join(migrationsFolder, 'meta/_journal.json'), JSON.stringify(journal))
      for (const entry of journal.entries) await copyFile(new URL(`../migrations/${entry.tag}.sql`, import.meta.url), join(migrationsFolder, `${entry.tag}.sql`))
      const dataDir = join(dir, 'db')
      let old = new PGlite(dataDir)
      await migrate(drizzle(old), { migrationsFolder })
      const f = await fixture(drizzle(old) as Db)
      await old.query('update routines set lead_in_sec = -1 where id = $1', [f.routine.id])
      await old.query('insert into library_entries (user_id, stretch_id) values ($1, $2)', [f.patient.id, f.privateOther.id])
      await old.query('insert into routine_items (routine_id, id, sort_order, stretch_id, sets, reps, hold_sec, rest_sec) values ($1, $2, 0, $3, 1, 1, 1, 0)', [f.routine.id, uuid(), f.privateOther.id])
      await old.query('insert into care_links (patient_id, physio_id, clinic_id) values ($1, $2, $3)', [f.patient.id, f.physio.id, f.clinic.id])
      // Ended history legitimately survives a clinician leaving their clinic.
      await old.query('insert into care_links (patient_id, physio_id, clinic_id, ended_at) values ($1, $2, $3, now())', [f.other.id, f.physio.id, f.elsewhere.id])
      await old.close()
      await rejected(openDb({ dataDir }), '23514', 'routines_timing_limits')
      old = new PGlite(dataDir)
      expect((await old.query('select lead_in_sec from routines where id = $1', [f.routine.id])).rows).toEqual([{ lead_in_sec: -1 }])
      await old.query('update routines set lead_in_sec = 0 where id = $1', [f.routine.id])
      await old.close()
      await rejected(openDb({ dataDir }), '23514', 'care_links_active_staff')
      old = new PGlite(dataDir)
      expect((await old.query('select * from care_links')).rows).toHaveLength(2)
      expect((await old.query("select tgname from pg_trigger where tgname like 'physio_%'")).rows).toEqual([])
      await old.query("insert into clinic_members (clinic_id, user_id, role) values ($1, $2, 'physio')", [f.clinic.id, f.physio.id])
      await old.close()
      await rejected(openDb({ dataDir }), '23514', 'library_entries_visible')
      old = new PGlite(dataDir)
      expect((await old.query('select stretch_id from library_entries')).rows).toEqual([{ stretch_id: f.privateOther.id }])
      // Repair is deliberate and operator-owned, never performed by openDb.
      await old.query('update library_entries set stretch_id = $1 where user_id = $2', [f.common.id, f.patient.id])
      await old.close()
      await rejected(openDb({ dataDir }), '23514', 'routine_items_visible')
      old = new PGlite(dataDir)
      expect((await old.query('select stretch_id from routine_items')).rows).toEqual([{ stretch_id: f.privateOther.id }])
      await old.query('update routine_items set stretch_id = $1 where routine_id = $2', [f.own.id, f.routine.id])
      await old.close()
      for (let attempt = 0; attempt < 2; attempt++) {
        const upgraded = await openDb({ dataDir })
        try {
          expect(await upgraded.db.select().from(careLinks)).toHaveLength(2)
          await rejected(upgraded.db.insert(libraryEntries).values({ userId: f.patient.id, stretchId: f.privateOther.id }))
        } finally { await upgraded.close() }
      }
      // Startup must audit every scope even if a privileged external write
      // bypassed the targeted triggers.
      old = new PGlite(dataDir)
      await old.exec('alter table library_entries disable trigger user')
      await old.query('insert into library_entries (user_id, stretch_id) values ($1, $2)', [f.patient.id, f.privateOther.id])
      await old.exec('alter table library_entries enable trigger user')
      await old.close()
      await rejected(openDb({ dataDir }), '23514', 'library_entries_visible')
    } finally { await rm(dir, { recursive: true, force: true }) }
  }, 30_000)

  it('allows DML-only runtime writes through hardened owner triggers, but not DDL, helper calls or guard tampering', async () => {
    // PGlite role switching exercises SQL grants without changing shared PG roles.
    const local = await openDb({})
    try {
      const f = await fixture(local.db)
      await local.db.execute(sql`create role integrity_runtime`)
      await local.db.execute(sql`revoke create on schema public from public`)
      await local.db.execute(sql`grant usage on schema public to integrity_runtime`)
      await local.db.execute(sql`grant select, insert, update, delete on all tables in schema public to integrity_runtime`)
      await local.db.execute(sql`revoke all on db_integrity_guard from integrity_runtime`)
      const asRuntime = (statement: Parameters<Db['execute']>[0]) => local.db.transaction(async (tx) => {
        await tx.execute(sql`set local role integrity_runtime`)
        await beginScopedWrite(tx)
        return tx.execute(statement)
      })
      await asRuntime(sql`insert into library_entries (user_id, stretch_id) values (${f.patient.id}, ${f.common.id})`)
      await rejected(asRuntime(sql`insert into library_entries (user_id, stretch_id) values (${f.patient.id}, ${f.privateOther.id})`))
      await rejected(asRuntime(sql`delete from db_integrity_guard`), '42501')
      await rejected(asRuntime(sql`update db_integrity_guard set revision = revision + 1`), '42501')
      await rejected(asRuntime(sql`select public.physio_assert_integrity()`), '42501')
      await rejected(asRuntime(sql`select public.physio_assert_clinic_access(${f.patient.id}, ${f.clinic.id})`), '42501')
      await rejected(asRuntime(sql`select public.physio_stretch_visible(${f.patient.id}, ${f.own.id})`), '42501')
      await rejected(asRuntime(sql`alter table stretches disable trigger all`), '42501')
      // An absent guard fails closed even when a privileged operator removed it.
      await local.db.execute(sql`delete from db_integrity_guard`)
      await rejected(local.db.transaction((tx) => beginScopedWrite(tx)))
      await rejected(local.db.update(stretches).set({ ownerId: f.other.id }).where(eq(stretches.id, f.own.id)))
    } finally { await local.close() }
  }, 15_000)
})

it.skipIf(!url).each(['read committed', 'repeatable read'] as const)('serializes competing reference/scope writes at %s (Postgres only)', async (isolation) => {
  const { Pool } = await import('pg')
  const pool = new Pool({ connectionString: url })
  const f = await fixture()
  const a = await pool.connect()
  const b = await pool.connect()
  try {
    await a.query("set statement_timeout = '5s'")
    await b.query("set statement_timeout = '5s'")
    await a.query("set lock_timeout = '2s'")
    await b.query("set lock_timeout = '2s'")
    await a.query('begin')
    await b.query(`begin isolation level ${isolation}`)
    await b.query('select * from stretches where id = $1', [f.own.id])
    await a.query('insert into library_entries (user_id, stretch_id) values ($1, $2)', [f.patient.id, f.own.id])
    // At RC the deferred check sees the newly committed reference. At RR the
    // guard's conflicting UPDATE rejects the stale snapshot before it can commit.
    const competing = b.query('update stretches set owner_id = $1 where id = $2', [f.other.id, f.own.id])
      .then(() => b.query('commit')).then(() => null, (error: unknown) => error)
    await a.query('commit')
    expect(await competing).toMatchObject({ code: isolation === 'read committed' ? '23514' : '40001' })
    await b.query('rollback')
    expect(await db.select().from(stretches).where(eq(stretches.id, f.own.id))).toEqual([expect.objectContaining({ ownerId: f.patient.id })])
  } finally {
    await a.query('rollback')
    await b.query('rollback')
    a.release()
    b.release()
    await pool.end()
  }
}, 15_000)

it.skipIf(!url)('orders a media-style explicit row lock before competing metadata UPSERT safely (Postgres only)', async () => {
  const { Pool } = await import('pg')
  const { drizzle: drizzlePg } = await import('drizzle-orm/node-postgres')
  const pool = new Pool({ connectionString: url })
  const f = await fixture()
  const media = await pool.connect()
  const metadata = await pool.connect()
  try {
    for (const client of [media, metadata]) {
      await client.query("set statement_timeout = '5s'")
      await client.query("set lock_timeout = '2s'")
    }
    await media.query('begin')
    await beginScopedWrite(drizzlePg(media) as Db)
    // A content-only UPDATE on another stretch does not join the guard queue.
    await metadata.query('update stretches set notes = $1 where id = $2', ['Other note', f.common.id])
    await media.query('select id from stretches where id = $1 for update', [f.own.id])
    await metadata.query('begin')
    const competing = metadata.query(`
      insert into stretches (id, owner_id, name, position, default_reps, default_hold_sec, notes)
      values ($1, $2, 'Metadata', 'standing', 1, 1, 'Metadata note')
      on conflict (id) do update set notes = excluded.notes`, [f.own.id, f.patient.id])
      .then(() => metadata.query('commit')).then(() => null, (error: unknown) => error)
    // The automatic UPSERT guard cannot take the stretch row ahead of media:
    // media acquired the guard through the reusable DB interface before its row.
    await media.query('update stretches set media_key = $1 where id = $2', ['media-key', f.own.id])
    await media.query('commit')
    expect(await competing).toBeNull()
    expect(await db.select().from(stretches).where(eq(stretches.id, f.own.id))).toEqual([
      expect.objectContaining({ notes: 'Metadata note', mediaKey: 'media-key' }),
    ])
  } finally {
    await media.query('rollback')
    await metadata.query('rollback')
    media.release()
    metadata.release()
    await pool.end()
  }
}, 15_000)

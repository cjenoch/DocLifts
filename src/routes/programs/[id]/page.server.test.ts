import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { eq, isNotNull, isNull } from 'drizzle-orm';
import {
	createTestUser,
	setupTestDb,
	resetTestDb,
	withTwoUsers,
	type TestDb
} from '#lib/server/test-db.ts';
import { endSession, startSessionForDay } from '#lib/server/sessions.ts';

const testDb = vi.hoisted(() => ({ db: null as TestDb | null }));
vi.mock('#lib/server/db/index.ts', async () => {
	const schema = await import('#lib/server/db/schema.ts');
	return {
		get db() {
			return testDb.db;
		},
		...schema
	};
});

import { actions, load } from './+page.server';
import * as s from '#lib/server/db/schema.ts';

let harness: Awaited<ReturnType<typeof setupTestDb>>;
beforeAll(async () => {
	harness = await setupTestDb();
	testDb.db = harness.db;
});
let userId: string;
beforeEach(async () => {
	await resetTestDb(harness.client);
	userId = await createTestUser(harness.db, 'programs-route');
});
afterAll(async () => {
	await harness?.end();
});

type ActionEvent = Parameters<(typeof actions)['deleteSession']>[0];
const post = (id: string, form: Record<string, string>): ActionEvent => {
	const fd = new FormData();
	for (const [k, v] of Object.entries(form)) fd.append(k, v);
	return {
		request: new Request('http://test.local/', { method: 'POST', body: fd }),
		params: { id },
		locals: { user: { id: userId } } as App.Locals
	} as unknown as ActionEvent;
};

async function endedSession() {
	const db = testDb.db!;
	const [program] = await db.insert(s.programs).values({ name: 'P', userId }).returning();
	const [day] = await db
		.insert(s.days)
		.values({ programId: program.id, name: 'D', position: 1 })
		.returning();
	const started = await startSessionForDay(db, userId, day.id);
	if (!started.ok) throw new Error(started.message);
	await endSession(db, userId, started.sessionId);
	return { programId: program.id, sessionId: started.sessionId };
}

async function deletedAtOf(sessionId: string) {
	const [row] = await testDb.db!.select().from(s.sessions).where(eq(s.sessions.id, sessionId));
	return row?.deletedAt ?? null;
}

it('deleteSession rejects a malformed program id with 400', async () => {
	const result = await actions.deleteSession(post('nope', { sessionId: randomUUID() }));
	expect(result).toMatchObject({ status: 400, data: { message: 'Invalid program id' } });
});

it('deleteSession rejects a malformed session id with 400', async () => {
	const { programId } = await endedSession();
	const result = await actions.deleteSession(post(programId, { sessionId: 'bad' }));
	expect(result).toMatchObject({ status: 400 });
});

it('deleteSession returns 404 for a session that does not exist', async () => {
	const { programId } = await endedSession();
	const result = await actions.deleteSession(post(programId, { sessionId: randomUUID() }));
	expect(result).toMatchObject({ status: 404 });
});

it('deleteSession soft-deletes an ended session', async () => {
	const { programId, sessionId } = await endedSession();
	const result = await actions.deleteSession(post(programId, { sessionId }));
	expect(result).toEqual({ ok: true });
	expect(await deletedAtOf(sessionId)).not.toBeNull();
});

it('restoreSession rejects a malformed program id with 400', async () => {
	const result = await actions.restoreSession(post('nope', { sessionId: randomUUID() }));
	expect(result).toMatchObject({ status: 400, data: { message: 'Invalid program id' } });
});

it('restoreSession restores a trashed session', async () => {
	const { programId, sessionId } = await endedSession();
	await actions.deleteSession(post(programId, { sessionId }));
	const result = await actions.restoreSession(post(programId, { sessionId }));
	expect(result).toEqual({ ok: true });
	expect(await deletedAtOf(sessionId)).toBeNull();
});

it('restoreSession returns 404 for a session that is not in trash', async () => {
	const { programId, sessionId } = await endedSession();
	const result = await actions.restoreSession(post(programId, { sessionId }));
	expect(result).toMatchObject({ status: 404 });
});

it('permanentDeleteSession requires the typed confirmation', async () => {
	const { programId, sessionId } = await endedSession();
	await actions.deleteSession(post(programId, { sessionId }));
	const result = await actions.permanentDeleteSession(post(programId, { sessionId }));
	expect(result).toMatchObject({ status: 400 });
	expect(await deletedAtOf(sessionId)).not.toBeNull();
});

it('permanentDeleteSession hard-deletes a trashed session', async () => {
	const { programId, sessionId } = await endedSession();
	await actions.deleteSession(post(programId, { sessionId }));
	const result = await actions.permanentDeleteSession(
		post(programId, { sessionId, confirmDelete: 'd' })
	);
	expect(result).toEqual({ ok: true });
	const rows = await testDb.db!.select().from(s.sessions).where(eq(s.sessions.id, sessionId));
	expect(rows).toHaveLength(0);
});

it('purgeTrash rejects a malformed program id with 400', async () => {
	const result = await actions.purgeTrash(
		post('nope', { confirmPurge: 'PURGE', expectedCount: '0' })
	);
	expect(result).toMatchObject({ status: 400, data: { message: 'Invalid program id' } });
});

it('purgeTrash returns 409 when the trash count changed', async () => {
	const { programId, sessionId } = await endedSession();
	await actions.deleteSession(post(programId, { sessionId }));
	const result = await actions.purgeTrash(
		post(programId, { confirmPurge: 'PURGE', expectedCount: '2' })
	);
	expect(result).toMatchObject({ status: 409 });
	// Nothing purged on a count mismatch.
	expect(await deletedAtOf(sessionId)).not.toBeNull();
});

it('purgeTrash empties the trash when the count matches', async () => {
	const { programId, sessionId } = await endedSession();
	await actions.deleteSession(post(programId, { sessionId }));
	const result = await actions.purgeTrash(
		post(programId, { confirmPurge: 'PURGE', expectedCount: '1' })
	);
	expect(result).toMatchObject({ ok: true, purged: 1 });
	const remaining = await testDb
		.db!.select()
		.from(s.sessions)
		.where(isNotNull(s.sessions.deletedAt));
	expect(remaining).toHaveLength(0);
	const active = await testDb.db!.select().from(s.sessions).where(isNull(s.sessions.deletedAt));
	expect(active).toHaveLength(0);
});

// Cross-tenant: another user's program is a 404, identical to an id that never
// existed — no 403, no distinct message (D6).
it("load returns 404 for another user's program", async () => {
	const db = testDb.db!;
	const { bob } = await withTwoUsers(harness.db);
	const [program] = await db.insert(s.programs).values({ name: 'P', userId }).returning();
	const [day] = await db
		.insert(s.days)
		.values({ programId: program.id, name: 'D', position: 1 })
		.returning();

	const event = (as: string) =>
		({ params: { id: program.id }, locals: { user: { id: as } } as App.Locals }) as Parameters<
			typeof load
		>[0];

	await expect(load(event(userId))).resolves.toBeTruthy();
	await expect(load(event(bob))).rejects.toMatchObject({ status: 404 });
	await expect(
		load({
			params: { id: randomUUID() },
			locals: { user: { id: userId } } as App.Locals
		} as Parameters<typeof load>[0])
	).rejects.toMatchObject({ status: 404 });
	void day;
});

it('a system program has no program page: 404, like a missing id', async () => {
	// 0.5.1: the quick-workout program is hidden from every program control.
	const { isHttpError } = await import('@sveltejs/kit');
	const { ensureQuickProgram } = await import('#lib/server/quick-workouts.ts');
	const [ordinary] = await testDb
		.db!.insert(s.programs)
		.values({ name: 'Mine', userId })
		.returning();
	const loadEvent = (id: string) =>
		({ params: { id }, locals: { user: { id: userId } } }) as unknown as Parameters<typeof load>[0];
	// Positive first: an ordinary program renders.
	expect(await load(loadEvent(ordinary.id))).toMatchObject({ program: { id: ordinary.id } });
	const { programId } = await ensureQuickProgram(testDb.db!, userId);
	const result = await Promise.resolve(load(loadEvent(programId))).catch((e: unknown) => e);
	expect(isHttpError(result, 404)).toBe(true);
});

// A retired version is read-only, with a link to the current one (owner
// decision, 2026-11-08). Phone: reached from History's "(archived)" link.
async function retiredProgram() {
	const db = testDb.db!;
	const { duplicateProgramForEditInTransaction } = await import('#lib/server/programs.ts');
	const [program] = await db.insert(s.programs).values({ name: 'Old', userId }).returning();
	const [day] = await db
		.insert(s.days)
		.values({ programId: program.id, name: 'D', position: 1 })
		.returning();
	const current = await db.transaction((tx) =>
		duplicateProgramForEditInTransaction(tx, userId, program.id)
	);
	return { programId: program.id, dayId: day.id, currentId: current.id };
}

const loadAs = (id: string) =>
	({ params: { id }, locals: { user: { id: userId } } }) as unknown as Parameters<typeof load>[0];

it('load marks a retired version read-only and names its current version', async () => {
	const { programId, currentId } = await retiredProgram();
	// Positive first: the current version is not retired.
	expect(await load(loadAs(currentId))).toMatchObject({ retired: null });
	expect(await load(loadAs(programId))).toMatchObject({
		retired: { current: { id: currentId, name: 'Old' } }
	});
});

it('startSession refuses a retired version with 409 and writes no session', async () => {
	const { programId, dayId, currentId } = await retiredProgram();
	const { programUi } = await import('#lib/program-ui.ts');
	const result = await actions.startSession(post(programId, { dayId }));
	expect(result).toMatchObject({ status: 409, data: { message: programUi.startRefused } });
	expect(await testDb.db!.select().from(s.sessions)).toHaveLength(0);
	// The current version's day starts (redirect to the new session).
	const [currentDay] = await testDb
		.db!.select()
		.from(s.days)
		.where(eq(s.days.programId, currentId));
	await expect(
		actions.startSession(post(currentId, { dayId: currentDay.id }))
	).rejects.toMatchObject({ status: 303 });
	expect(await testDb.db!.select().from(s.sessions)).toHaveLength(1);
});

it('load still offers Resume for a workout open on a retired version', async () => {
	const db = testDb.db!;
	const [program] = await db.insert(s.programs).values({ name: 'Old', userId }).returning();
	const [day] = await db
		.insert(s.days)
		.values({ programId: program.id, name: 'D', position: 1 })
		.returning();
	const open = await startSessionForDay(db, userId, day.id);
	if (!open.ok) throw new Error(open.message);
	const { duplicateProgramForEditInTransaction } = await import('#lib/server/programs.ts');
	await db.transaction((tx) => duplicateProgramForEditInTransaction(tx, userId, program.id));
	const data = await load(loadAs(program.id));
	expect(data).toMatchObject({ retired: { current: { name: 'Old' } } });
	expect(data && 'days' in data ? data.days[0].openSessionId : null).toBe(open.sessionId);
});

// Phone: the program page's 14-day strip is read at the gym in the evening; an
// 8 pm Detroit workout must land on that day, as History shows it (2026-11-09).
it("load counts an evening workout on the user's local day", async () => {
	const db = testDb.db!;
	const [program] = await db.insert(s.programs).values({ name: 'P', userId }).returning();
	const [day] = await db
		.insert(s.days)
		.values({ programId: program.id, name: 'D', position: 1 })
		.returning();
	const started = await startSessionForDay(db, userId, day.id);
	if (!started.ok) throw new Error(started.message);
	// 00:30 UTC on Nov 9 is 19:30 on Nov 8 in Detroit.
	const at = new Date('2026-11-09T00:30:00Z');
	await db
		.update(s.sessions)
		.set({ startedAt: at, endedAt: new Date('2026-11-09T01:15:00Z') })
		.where(eq(s.sessions.id, started.sessionId));

	// Positive first: no stored zone counts the UTC day, as before.
	const utc = await load(loadAs(program.id));
	expect(utc && 'sessionsByDay' in utc ? utc.sessionsByDay : null).toEqual({ '2026-11-09': 1 });

	await db
		.update(s.authUsers)
		.set({ timeZone: 'America/Detroit' })
		.where(eq(s.authUsers.id, userId));
	const local = await load(loadAs(program.id));
	expect(local && 'sessionsByDay' in local ? local.sessionsByDay : null).toEqual({
		'2026-11-08': 1
	});
});

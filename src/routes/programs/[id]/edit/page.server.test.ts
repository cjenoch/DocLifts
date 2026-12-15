import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { isHttpError } from '@sveltejs/kit';
import { createTestUser, setupTestDb, resetTestDb, type TestDb } from '#lib/server/test-db.ts';
import { load } from './+page.server';
import type { PageServerLoad } from './$types';

const testDb = vi.hoisted(() => ({ db: null as TestDb | null }));
vi.mock('#lib/server/db/index.ts', () => ({
	get db() {
		return testDb.db;
	}
}));

let harness: Awaited<ReturnType<typeof setupTestDb>>;
beforeAll(async () => {
	harness = await setupTestDb();
	testDb.db = harness.db;
});
let userId: string;
beforeEach(async () => {
	await resetTestDb(harness.client);
	userId = await createTestUser(harness.db, 'programs-edit');
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
	await harness?.end();
});

// requireUser(locals) runs first in load, so the event carries a signed-in
// user — the same shape hooks.server.ts populates.
const event = (id: string) =>
	({
		params: { id },
		url: new URL(`http://localhost/programs/${id}/edit`),
		locals: { user: { id: userId } } as App.Locals
	}) as Parameters<PageServerLoad>[0];

it('returns HTTP 404 for a valid UUID absent from an empty database', async () => {
	const result = await Promise.resolve(load(event(randomUUID()))).catch((cause: unknown) => cause);
	expect(isHttpError(result, 404)).toBe(true);
	expect(result).toMatchObject({ body: { message: 'Program not found' } });
});

it.each(['Database connection failed', 'Program not found'])(
	'does not disguise database failures as HTTP 404: %s',
	async (message) => {
		const failure = new Error(message);
		const select = harness.db.select.bind(harness.db);
		vi.spyOn(harness.db, 'select')
			.mockImplementationOnce(select) // Let the library query succeed; fail the program lookup.
			.mockImplementation(() => {
				throw failure;
			});
		await expect(load(event(randomUUID()))).rejects.toBe(failure);
	}
);

it('keeps malformed program identifiers as HTTP 400', async () => {
	const result = await Promise.resolve(load(event('bad'))).catch((cause: unknown) => cause);
	expect(isHttpError(result, 400)).toBe(true);
});

it('returns HTTP 404 for a system program, which has no editor', async () => {
	// 0.5.1: the quick-workout program is never edited.
	const { ensureQuickProgram } = await import('#lib/server/quick-workouts.ts');
	const { programId } = await ensureQuickProgram(harness.db, userId);
	const result = await Promise.resolve(load(event(programId))).catch((cause: unknown) => cause);
	expect(isHttpError(result, 404)).toBe(true);
});

it('redirects the editor of a retired version to its read-only page', async () => {
	// Owner decision 2026-11-08: a retired version's editor never opens, so it
	// cannot open and then fail on save with "Program is inactive".
	const s = await import('#lib/server/db/schema.ts');
	const { duplicateProgramForEditInTransaction } = await import('#lib/server/programs.ts');
	const [program] = await harness.db.insert(s.programs).values({ name: 'P', userId }).returning();
	// Positive first: the active version's editor opens.
	expect(await load(event(program.id))).toMatchObject({ sourceProgramId: program.id });
	const current = await harness.db.transaction((tx) =>
		duplicateProgramForEditInTransaction(tx, userId, program.id)
	);
	const result = await Promise.resolve(load(event(program.id))).catch((cause: unknown) => cause);
	expect(result).toMatchObject({ status: 303, location: `/programs/${program.id}` });
	expect(await load(event(current.id))).toMatchObject({ sourceProgramId: current.id });
});

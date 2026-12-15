import { error, fail, redirect } from '@sveltejs/kit';
import { dayKeyIn, userTimeZone, zoneOrUtc } from '#lib/server/user-time-zone.ts';
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db, days, programs, sessions } from '#lib/server/db/index.ts';
import {
	listDeletedSessionsForProgram,
	loadProgramOwnedSession,
	restoreSoftDeletedSession,
	softDeleteEndedSession,
	startSessionForDay,
	hardDeleteSession,
	purgeDeletedSessionsForProgram
} from '#lib/server/sessions.ts';
import { z } from 'zod';
import { requireUser } from '#lib/server/request-user.ts';
import type { Actions, PageServerLoad } from './$types';
import { sessionIs } from '#lib/server/workout-state-sql.ts';
import { sessionPhase } from '#lib/workout-state.ts';
import { currentProgramVersion } from '#lib/server/program-versions.ts';

const uuidParamSchema = z.string().uuid();

export const load: PageServerLoad = async ({ params, locals }) => {
	const parsedProgramId = uuidParamSchema.safeParse(params.id);
	if (!parsedProgramId.success) {
		error(400, 'Invalid program id');
	}

	// Ownership in the query: another user's program is a 404, the same as an
	// id that never existed (D6). The session queries below also filter on the
	// owner themselves (0.4.7), so none of them depends on this check alone.
	// A system program (the hidden quick-workout program, 0.5.1) has no
	// program page: its sessions are reached from Home, History and Reports.
	const [program] = await db
		.select()
		.from(programs)
		.where(
			and(
				eq(programs.id, parsedProgramId.data),
				eq(programs.userId, requireUser(locals).id),
				isNull(programs.systemKind)
			)
		)
		.limit(1);

	if (!program) {
		error(404, 'Program not found');
	}

	const programDays = await db
		.select({
			id: days.id,
			name: days.name,
			position: days.position,
			alternateGroupId: days.alternateGroupId,
			notes: days.notes
		})
		.from(days)
		.where(eq(days.programId, program.id))
		.orderBy(asc(days.position));

	const dayIds = programDays.map((d) => d.id);
	const openSessions = dayIds.length
		? await db
				.select({ id: sessions.id, dayId: sessions.dayId })
				.from(sessions)
				.where(
					and(
						eq(sessions.userId, program.userId),
						inArray(sessions.dayId, dayIds),
						sessionIs.open()
					)
				)
		: [];
	const openByDay = new Map(openSessions.map((s) => [s.dayId, s.id]));

	const recentSessions = await db
		.select({
			id: sessions.id,
			dayId: sessions.dayId,
			dayName: days.name,
			startedAt: sessions.startedAt,
			endedAt: sessions.endedAt,
			deletedAt: sessions.deletedAt
		})
		.from(sessions)
		.innerJoin(days, eq(days.id, sessions.dayId))
		.where(
			and(
				eq(sessions.userId, program.userId),
				eq(sessions.programId, program.id),
				sessionIs.notTrashed()
			)
		)
		.orderBy(desc(sessions.startedAt))
		.limit(20);

	const timeZone = zoneOrUtc(await userTimeZone(db, requireUser(locals).id));
	const sessionsByDay = recentSessions.reduce<Record<string, number>>((acc, s) => {
		if (sessionPhase(s) !== 'ended') return acc;
		// The user's local day, as History and /reports count it (2026-11-09).
		const key = dayKeyIn(new Date(s.startedAt), timeZone);
		acc[key] = (acc[key] ?? 0) + 1;
		return acc;
	}, {});

	const trashSessions = await listDeletedSessionsForProgram(
		db,
		requireUser(locals).id,
		program.id,
		50
	);

	// True trash count for the purge expectedCount guard — the display list
	// above is capped at 50, but the purgeTrash action re-counts with limit
	// 1000. If the UI submitted the capped display length, >50 trashed
	// sessions would 409 forever (audit finding, 2026-09-26).
	const trashCountRow = await db
		.select({ count: sql<number>`count(*)::int` })
		.from(sessions)
		.where(
			and(
				eq(sessions.userId, program.userId),
				eq(sessions.programId, program.id),
				sessionIs.trashed()
			)
		);
	const trashCount = trashCountRow[0]?.count ?? 0;

	// A retired version (replaced by an edit) renders read-only, with a link
	// to the newest active version of its lineage, or none (owner decision,
	// 2026-11-08). startSessionForDay refuses a new workout on it regardless.
	const retired = program.isActive
		? null
		: { current: await currentProgramVersion(db, program.userId, program.id) };

	return {
		program,
		retired,
		days: programDays.map((d) => ({
			...d,
			openSessionId: openByDay.get(d.id) ?? null
		})),
		recentSessions,
		sessionsByDay,
		trashSessions,
		trashCount
	};
};

const deleteSessionSchema = z.object({
	sessionId: z.string().uuid()
});

const restoreSessionSchema = z.object({
	sessionId: z.string().uuid()
});

const permanentDeleteSchema = z.object({
	sessionId: z.string().uuid(),
	confirmDelete: z.preprocess((v) => (typeof v === 'string' ? v.toLowerCase() : v), z.literal('d'))
});

const purgeTrashSchema = z.object({
	confirmPurge: z.preprocess(
		(v) => (typeof v === 'string' ? v.toUpperCase() : v),
		z.literal('PURGE')
	),
	expectedCount: z.preprocess(
		(v) => (typeof v === 'string' ? Number(v) : v),
		z.number().int().nonnegative()
	)
});

export const actions: Actions = {
	startSession: async ({ request, locals }) => {
		const form = await request.formData();
		const dayId = form.get('dayId');
		if (typeof dayId !== 'string' || dayId.length === 0) {
			return fail(400, { message: 'Missing dayId' });
		}
		const parsedDayId = uuidParamSchema.safeParse(dayId);
		if (!parsedDayId.success) {
			return fail(400, { message: 'Invalid dayId' });
		}

		const result = await startSessionForDay(db, requireUser(locals).id, parsedDayId.data);
		if (!result.ok) {
			return fail(result.status, { message: result.message });
		}

		redirect(303, `/sessions/${result.sessionId}`);
	},

	deleteSession: async ({ request, params, locals }) => {
		const form = await request.formData();
		if (!uuidParamSchema.safeParse(params.id).success) {
			return fail(400, { message: 'Invalid program id' });
		}
		const parsed = deleteSessionSchema.safeParse({
			sessionId: form.get('sessionId')
		});
		if (!parsed.success) {
			return fail(400, { message: 'Invalid session id' });
		}

		const ownedSession = await loadProgramOwnedSession(
			db,
			requireUser(locals).id,
			parsed.data.sessionId,
			params.id,
			'ended'
		);
		if (!ownedSession) {
			return fail(404, { message: 'Session not found for this program' });
		}

		const result = await softDeleteEndedSession(db, requireUser(locals).id, parsed.data.sessionId);
		if (!result.ok) {
			return fail(result.status, { message: result.message });
		}
		return { ok: true };
	},

	restoreSession: async ({ request, params, locals }) => {
		const form = await request.formData();
		if (!uuidParamSchema.safeParse(params.id).success) {
			return fail(400, { message: 'Invalid program id' });
		}
		const parsed = restoreSessionSchema.safeParse({
			sessionId: form.get('sessionId')
		});
		if (!parsed.success) {
			return fail(400, { message: 'Invalid session id' });
		}

		const ownedSession = await loadProgramOwnedSession(
			db,
			requireUser(locals).id,
			parsed.data.sessionId,
			params.id,
			'trashed'
		);
		if (!ownedSession) {
			return fail(404, { message: 'Session not found for this program' });
		}

		const result = await restoreSoftDeletedSession(
			db,
			requireUser(locals).id,
			parsed.data.sessionId
		);
		if (!result.ok) {
			return fail(result.status, { message: result.message });
		}
		return { ok: true };
	},

	permanentDeleteSession: async ({ request, params, locals }) => {
		const form = await request.formData();
		if (!uuidParamSchema.safeParse(params.id).success) {
			return fail(400, { message: 'Invalid program id' });
		}
		const parsed = permanentDeleteSchema.safeParse({
			sessionId: form.get('sessionId'),
			confirmDelete: form.get('confirmDelete')
		});
		if (!parsed.success) {
			return fail(400, { message: 'Press d in the permanent delete box to confirm' });
		}

		const ownedSession = await loadProgramOwnedSession(
			db,
			requireUser(locals).id,
			parsed.data.sessionId,
			params.id,
			'trashed'
		);
		if (!ownedSession) {
			return fail(404, { message: 'Session not found for this program' });
		}

		const result = await hardDeleteSession(db, requireUser(locals).id, parsed.data.sessionId);
		if (!result.ok) {
			return fail(result.status, { message: result.message });
		}
		return { ok: true };
	},

	purgeTrash: async ({ request, params, locals }) => {
		const form = await request.formData();
		if (!uuidParamSchema.safeParse(params.id).success) {
			return fail(400, { message: 'Invalid program id' });
		}
		const parsed = purgeTrashSchema.safeParse({
			confirmPurge: form.get('confirmPurge'),
			expectedCount: form.get('expectedCount')
		});
		if (!parsed.success) {
			return fail(400, { message: 'Type PURGE and confirm count to empty trash' });
		}

		// Count check and delete are one transaction inside the helper.
		const purged = await purgeDeletedSessionsForProgram(
			db,
			requireUser(locals).id,
			params.id,
			parsed.data.expectedCount
		);
		if (!purged.ok) {
			return fail(purged.status, { message: purged.message });
		}
		return { ok: true, purged: purged.purged };
	}
};

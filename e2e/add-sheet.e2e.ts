import { browserSuite, authenticatedPage, violations } from './browser';
/**
 * 0.8.0 (machines spec Parts I and J): the add sheet and the Exercises page,
 * through the PRODUCTION build at 390 px. Every action is reached from the
 * rendered page; each test checks the database, not only the screen.
 * Strings come from `pickerUi`.
 *
 * Prerequisites and skip rules are the same as csp.e2e.ts.
 */
import { afterAll, beforeAll, expect, it } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright';
import { and, eq } from 'drizzle-orm';
import { setupTestDb } from '#lib/server/test-db.ts';
import {
	freshTestDb,
	seedTestUser,
	signInAs,
	startTestServer
} from '#lib/server/test-auth-helpers.ts';
import * as s from '#lib/server/db/schema.ts';
import { addSessionExercise, createGym, createMachine } from '#lib/server/machines.ts';
import { startQuickSession } from '#lib/server/quick-workouts.ts';
import { endSession } from '#lib/server/sessions.ts';
import { pickerUi as ui } from '#lib/picker-ui.ts';

const { run, executablePath } = browserSuite();

run('the add sheet and the Exercises page (production build)', () => {
	let harness: Awaited<ReturnType<typeof setupTestDb>>;
	let stopServer = async () => {};
	let origin: string;
	let cookie: string;
	let browser: Browser;
	let userId: string;
	let gymId: string;
	let machineId: string;

	beforeAll(async () => {
		harness = await freshTestDb();
		userId = (await seedTestUser(harness.db)).id;
		gymId = (await createGym(harness.db, userId, { name: 'Sheet gym' })).id;
		// Last visit: "Leg curl" on the gym's curl machine, 100 x 10, weight shown on the stack.
		machineId = (
			await createMachine(harness.db, userId, {
				gymId,
				localLabel: 'Curl by the door',
				equipmentType: 'machine-stack'
			})
		).id;
		const started = await startQuickSession(harness.db, userId, gymId);
		if (!started.ok) throw new Error(started.message);
		const [curl] = await harness.db
			.select()
			.from(s.exercises)
			.where(and(eq(s.exercises.userId, userId), eq(s.exercises.name, 'Leg curl')));
		const block = await addSessionExercise(harness.db, userId, started.sessionId, {
			exerciseId: curl.id,
			equipmentType: 'machine-stack',
			gymId,
			gymEquipmentId: machineId,
			loadConvention: 'displayed',
			setCount: 1,
			repsMin: 8,
			repsMax: 12,
			rir: 2,
			tier: 'secondary',
			progressionPolicy: 'standard'
		});
		await harness.db
			.update(s.sets)
			.set({ executedLoad: 100, executedReps: 10 })
			.where(eq(s.sets.sessionExerciseId, block.id));
		await endSession(harness.db, userId, started.sessionId);

		const server = await startTestServer();
		origin = server.origin;
		stopServer = server.stop;
		cookie = await signInAs(origin);
		browser = await chromium.launch({ executablePath });
	});

	afterAll(async () => {
		await browser?.close();
		await stopServer();
		await harness?.end();
	});

	const signedInPage = () =>
		authenticatedPage(browser, cookie, { viewport: { width: 390, height: 844 } });

	/** A new quick workout at the gym, its page open, the sheet open. */
	async function openSheet(page: Page) {
		await page.goto(origin + '/workout/start', { waitUntil: 'networkidle' });
		const existing = await harness.db
			.select({ id: s.sessions.id })
			.from(s.sessions)
			.where(and(eq(s.sessions.userId, userId)));
		for (const row of existing)
			await harness.db
				.update(s.sessions)
				.set({ endedAt: new Date() })
				.where(and(eq(s.sessions.id, row.id), eq(s.sessions.userId, userId)));
		await page.goto(origin + '/workout/start', { waitUntil: 'networkidle' });
		await page.getByRole('radio', { name: 'Sheet gym' }).check();
		await page.getByRole('button', { name: 'Start', exact: true }).click();
		await page.waitForURL('**/sessions/*');
		const sessionId = page.url().split('/').pop()!;
		await page.getByRole('button', { name: `+ ${ui.addExercise}` }).click();
		const sheet = page.getByRole('dialog', { name: ui.addExercise });
		await sheet.waitFor();
		return { sheet, sessionId };
	}
	const blocksOf = (sessionId: string) =>
		harness.db.select().from(s.sessionExercises).where(eq(s.sessionExercises.sessionId, sessionId));

	it('a known machine and its usual exercise: two taps, last time shown, the format remembered', async () => {
		const page = await signedInPage();
		const { sheet, sessionId } = await openSheet(page);
		// Machines first: this gym has machines.
		expect(
			await sheet.getByRole('tab', { name: ui.machinesTab }).getAttribute('aria-selected')
		).toBe('true');
		const row = sheet.getByTestId('machine-row').filter({ hasText: 'Curl by the door' }).first();
		expect(await row.innerText()).toContain('Leg curl');
		await row.click();
		await sheet.getByRole('button', { name: /^Leg curl/ }).click();
		await expect.poll(() => page.getByRole('heading', { name: 'Leg curl' }).count()).toBe(1);
		expect(
			await page.getByRole('spinbutton', { name: 'Weight', exact: true }).first().inputValue()
		).toBe('100');
		const [block] = await blocksOf(sessionId);
		expect(block).toMatchObject({ gymEquipmentId: machineId, loadConvention: 'displayed' });
		// At 390 px the page never scrolls sideways.
		expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
			390
		);
		expect(await violations(page)).toEqual([]);
		await page.close();
	});

	it('a free weight is added at once, with no gym equipment', async () => {
		const page = await signedInPage();
		const { sheet, sessionId } = await openSheet(page);
		await sheet.getByRole('tab', { name: ui.exercisesTab }).click();
		await sheet.getByRole('searchbox', { name: ui.searchExercises }).fill('Dumbbell curl');
		await sheet.getByTestId('exercise-row').filter({ hasText: 'Dumbbell curl' }).first().click();
		await expect.poll(() => page.getByRole('heading', { name: 'Dumbbell curl' }).count()).toBe(1);
		const [block] = await blocksOf(sessionId);
		expect(block).toMatchObject({ gymEquipmentId: null, equipmentType: 'dumbbell' });
		await page.close();
	});

	it('the sheet reopens on the tab used last in this workout', async () => {
		const page = await signedInPage();
		const { sheet } = await openSheet(page);
		await sheet.getByRole('tab', { name: ui.exercisesTab }).click();
		await sheet.getByRole('button', { name: ui.close }).click();
		await page.getByRole('button', { name: `+ ${ui.addExercise}` }).click();
		expect(
			await page
				.getByRole('dialog', { name: ui.addExercise })
				.getByRole('tab', { name: ui.exercisesTab })
				.getAttribute('aria-selected')
		).toBe('true');
		await page.close();
	});

	it('create from typed text: chips for equipment and region, then a new machine by name', async () => {
		const page = await signedInPage();
		const { sheet, sessionId } = await openSheet(page);
		await sheet.getByRole('tab', { name: ui.exercisesTab }).click();
		await sheet.getByRole('searchbox', { name: ui.searchExercises }).fill('Cable woodchop');
		await sheet.getByRole('button', { name: ui.create('Cable woodchop') }).click();
		await sheet.getByRole('button', { name: 'Cable', exact: true }).click();
		await sheet.getByRole('button', { name: 'core', exact: true }).click();
		await sheet.getByRole('button', { name: ui.add, exact: true }).click();
		// A cable exercise: name the machine it is on.
		await sheet.getByRole('button', { name: ui.addByName }).click();
		await sheet.getByLabel(ui.machineName).fill('Cable tower');
		await sheet.getByRole('button', { name: ui.add, exact: true }).click();
		await sheet.getByRole('button', { name: ui.add, exact: true }).click();
		await expect.poll(() => page.getByRole('heading', { name: 'Cable woodchop' }).count()).toBe(1);
		const [created] = await harness.db
			.select()
			.from(s.exercises)
			.where(and(eq(s.exercises.userId, userId), eq(s.exercises.name, 'Cable woodchop')));
		expect(created).toMatchObject({ equipmentType: 'cable', bodyRegion: 'core' });
		const [block] = await blocksOf(sessionId);
		expect(block.machineLabel).toBe('Cable tower');
		await page.close();
	});

	it('the Exercises page: rename, region and hide; a hidden exercise leaves the sheet and comes back', async () => {
		const page = await signedInPage();
		await page.goto(origin + '/account', { waitUntil: 'networkidle' });
		await page.getByRole('link', { name: 'Exercises' }).click();
		await page.waitForURL('**/exercises');
		const row = page.getByTestId('exercise-row').filter({ hasText: 'Pallof press' });
		await row.locator('summary').click();
		await row.getByRole('textbox', { name: ui.rename }).fill('Pallof hold');
		await row.getByRole('button', { name: ui.save }).click();
		await expect
			.poll(
				async () =>
					(
						await harness.db
							.select()
							.from(s.exercises)
							.where(and(eq(s.exercises.userId, userId), eq(s.exercises.name, 'Pallof hold')))
					).length
			)
			.toBe(1);
		const renamed = page.getByTestId('exercise-row').filter({ hasText: 'Pallof hold' });
		if ((await renamed.getAttribute('open')) === null) await renamed.locator('summary').click();
		await renamed.getByRole('button', { name: ui.hide }).click();
		await page.getByTestId('hidden-exercises').waitFor();

		const { sheet } = await openSheet(page);
		await sheet.getByRole('tab', { name: ui.exercisesTab }).click();
		await sheet.getByRole('searchbox', { name: ui.searchExercises }).fill('Pallof');
		expect(await sheet.getByTestId('exercise-row').count()).toBe(0);

		await page.goto(origin + '/exercises', { waitUntil: 'networkidle' });
		const hidden = page.getByTestId('hidden-exercises');
		await hidden.locator('summary').click();
		await hidden.getByRole('button', { name: ui.restore }).click();
		await expect
			.poll(
				async () =>
					(
						await harness.db
							.select()
							.from(s.exercises)
							.where(and(eq(s.exercises.userId, userId), eq(s.exercises.name, 'Pallof hold')))
					).map((r) => r.archivedAt)[0]
			)
			.toBeNull();
		expect(await violations(page)).toEqual([]);
		await page.close();
	});

	/**
	 * Audit of main, 2026-11-08. On a phone at 390 px the sheet is full screen,
	 * so its own Back is the only way back a step: Back from the weight-format
	 * step returns to the machine list with the chosen exercise still waiting,
	 * and Escape (keyboard, assistive tech) closes the sheet without adding.
	 */
	it('Back from the weight format keeps the chosen exercise; Escape closes without adding', async () => {
		const page = await signedInPage();
		const { sheet, sessionId } = await openSheet(page);
		await sheet.getByRole('tab', { name: ui.exercisesTab }).click();
		await sheet.getByRole('searchbox', { name: ui.searchExercises }).fill('Leg extension');
		await sheet.getByTestId('exercise-row').filter({ hasText: 'Leg extension' }).first().click();
		await sheet.getByTestId('machine-row').filter({ hasText: 'Curl by the door' }).first().click();
		// Never done on this machine: the format is asked.
		await sheet.getByText(ui.weightFormat, { exact: true }).waitFor();
		await sheet.getByRole('button', { name: ui.back, exact: true }).click();
		expect(await sheet.getByTestId('exercise-context').innerText()).toContain('Leg extension');
		expect(
			await sheet.getByTestId('machine-row').filter({ hasText: 'Curl by the door' }).count()
		).toBeGreaterThan(0);

		await page.keyboard.press('Escape');
		await expect.poll(() => page.getByRole('dialog').count()).toBe(0);
		expect(await blocksOf(sessionId)).toHaveLength(0);
		await page.close();
	});

	/**
	 * 2026-11-09: a machine named in the sheet has no id yet, and its weight
	 * format was looked up under the key a machine-less memory uses
	 * (`${exerciseId}|`), so an exercise with one was added on the new machine
	 * in that format without a question. The fixture is a past machine-less
	 * "Calf raise" block recorded in 'unknown' (older data; today's paths write
	 * a machine block with a machine). On a phone: the question is one tap.
	 */
	it('a machine named in the sheet asks for its weight format; the block is saved in the one chosen', async () => {
		const [past] = await harness.db
			.select({ id: s.sessions.id })
			.from(s.sessions)
			.where(eq(s.sessions.userId, userId))
			.orderBy(s.sessions.startedAt)
			.limit(1);
		const [calf] = await harness.db
			.select()
			.from(s.exercises)
			.where(and(eq(s.exercises.userId, userId), eq(s.exercises.name, 'Calf raise')));
		await harness.db.insert(s.sessionExercises).values({
			sessionId: past.id,
			exerciseId: calf.id,
			exerciseName: calf.name,
			position: 99,
			equipmentType: 'machine-stack',
			loadConvention: 'unknown',
			tier: 'secondary',
			progressionPolicy: 'standard'
		});

		const page = await signedInPage();
		const { sheet, sessionId } = await openSheet(page);
		await sheet.getByRole('tab', { name: ui.exercisesTab }).click();
		await sheet.getByRole('searchbox', { name: ui.searchExercises }).fill('Calf raise');
		await sheet.getByTestId('exercise-row').filter({ hasText: 'Calf raise' }).first().click();
		await sheet.getByRole('button', { name: ui.addByName }).click();
		await sheet.getByLabel(ui.machineName).fill('Calf machine');
		await sheet.getByRole('button', { name: ui.add, exact: true }).click();
		// Asked, not added in the remembered 'unknown'.
		await sheet.getByText(ui.weightFormat, { exact: true }).waitFor({ timeout: 5000 });
		expect(await blocksOf(sessionId)).toHaveLength(0);
		await sheet.getByRole('button', { name: 'Per hand / arm' }).click();
		await sheet.getByRole('button', { name: ui.add, exact: true }).click();
		await expect.poll(() => page.getByRole('heading', { name: 'Calf raise' }).count()).toBe(1);
		const [block] = await blocksOf(sessionId);
		expect(block).toMatchObject({
			exerciseId: calf.id,
			machineLabel: 'Calf machine',
			loadConvention: 'per_arm'
		});
		expect(block.gymEquipmentId).not.toBeNull();
		const blockSets = await harness.db
			.select({ loadConvention: s.sets.loadConvention })
			.from(s.sets)
			.where(eq(s.sets.sessionExerciseId, block.id));
		expect(blockSets.length).toBeGreaterThan(0);
		expect(blockSets.every((r) => r.loadConvention === 'per_arm')).toBe(true);
		expect(await violations(page)).toEqual([]);
		await page.close();
	});

	/**
	 * Audit of main, 2026-11-08: the add, bind and swap sheets were three
	 * booleans, and the timer settings a fourth overlay at the same z-index.
	 * On a phone only one may be up at a time; opening a sheet closes the rest.
	 */
	it('one overlay at a time: Add over an open Bind sheet leaves one dialog, and closes timer settings', async () => {
		const page = await signedInPage();
		const { sheet } = await openSheet(page);
		await sheet.getByTestId('machine-row').filter({ hasText: 'Curl by the door' }).first().click();
		await sheet.getByRole('button', { name: /^Leg curl/ }).click();
		await expect.poll(() => page.getByRole('heading', { name: 'Leg curl' }).count()).toBe(1);
		await expect.poll(() => page.getByRole('dialog').count()).toBe(0);

		await page.getByRole('button', { name: 'Timer settings', exact: true }).click();
		await page.getByRole('region', { name: 'Rest timer settings' }).waitFor();
		// Reached as assistive tech would, past the panel's backdrop.
		await page.getByRole('button', { name: ui.changeMachine, exact: true }).dispatchEvent('click');
		await page.getByRole('heading', { name: ui.chooseMachineFor('Leg curl') }).waitFor();
		expect(await page.getByRole('region', { name: 'Rest timer settings' }).count()).toBe(0);

		await page.locator('footer .jump-add').dispatchEvent('click');
		await page.getByRole('heading', { name: ui.addExercise, exact: true }).waitFor();
		expect(await page.getByRole('dialog').count()).toBe(1);
		expect(await page.getByRole('heading', { name: ui.chooseMachineFor('Leg curl') }).count()).toBe(
			0
		);
		await page.keyboard.press('Escape');
		await expect.poll(() => page.getByRole('dialog').count()).toBe(0);
		expect(await violations(page)).toEqual([]);
		await page.close();
	});
});

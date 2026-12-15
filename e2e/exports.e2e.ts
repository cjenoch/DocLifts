import { afterAll, beforeAll, expect, it } from 'vitest';
import { chromium, type Browser } from 'playwright';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { unzipSync, strFromU8 } from 'fflate';
import { eq } from 'drizzle-orm';
import { browserSuite, authenticatedPage, violations } from './browser';
import {
	freshTestDb,
	seedTestUser,
	signInAs,
	startTestServer
} from '#lib/server/test-auth-helpers.ts';
import { seedExportFixture } from '#lib/server/exports/test-fixtures.ts';
import * as s from '#lib/server/db/schema.ts';

const { run, executablePath } = browserSuite();
run('account downloads (production build)', () => {
	let harness: Awaited<ReturnType<typeof freshTestDb>>;
	let browser: Browser;
	let downloadsDirectory: string;
	let stop = async () => {};
	let origin: string, alice: string, bob: string, cookieA: string, cookieB: string;
	beforeAll(async () => {
		harness = await freshTestDb();
		alice = (await seedTestUser(harness.db, 'export-a@test.local', 'ALICE')).id;
		bob = (await seedTestUser(harness.db, 'export-b@test.local', 'BOB')).id;
		await seedExportFixture(harness.db, alice, 'ALICE', 100);
		await seedExportFixture(harness.db, bob, 'BOB', 200);
		const server = await startTestServer();
		origin = server.origin;
		stop = server.stop;
		cookieA = await signInAs(origin, { email: 'export-a@test.local' });
		cookieB = await signInAs(origin, { email: 'export-b@test.local' });
		// Snap Chromium has a private /tmp; a checkout-local download directory works there and in CI.
		downloadsDirectory = await mkdtemp(join(process.cwd(), '.export-downloads-'));
		browser = await chromium.launch({ executablePath, downloadsPath: downloadsDirectory });
	});
	afterAll(async () => {
		await browser?.close();
		await stop();
		await harness?.end();
		if (downloadsDirectory) await rm(downloadsDirectory, { recursive: true, force: true });
	});
	const post = (fields: Record<string, string> = {}, cookie = cookieA, source = origin) =>
		fetch(origin + '/account/export/download', {
			method: 'POST',
			headers: { cookie, origin: source },
			redirect: 'manual',
			body: new URLSearchParams({
				format: 'json',
				timeZone: 'UTC',
				...fields
			})
		});
	it('downloads actual JSON, ZIP and Strong files on a phone-width page without changing training data', async () => {
		const before = await harness.db.select().from(s.sets);
		const page = await authenticatedPage(browser, cookieA, {
			viewport: { width: 390, height: 844 }
		});
		await page.goto(origin + '/account');
		await page.getByRole('link', { name: 'Export your data', exact: true }).click();
		await page.waitForURL('**/account/export');
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
			true
		);
		// No password step (owner decision 2026-11-09); the zone defaults to the phone's.
		expect(await page.getByLabel('Current password', { exact: true }).count()).toBe(0);
		await page.getByLabel('Time zone for Strong dates').fill('America/New_York');
		const files: Record<string, Buffer> = {};
		for (const [format, label, extension] of [
			['json', 'Download JSON', '.json'],
			['csv', 'Download CSV tables', '.zip'],
			['strong', 'Download Strong-style CSV', '.csv']
		]) {
			const waiting = page.waitForEvent('download');
			await page.getByRole('button', { name: label, exact: true }).click();
			const download = await waiting;
			expect(download.suggestedFilename()).toMatch(new RegExp(extension.replace('.', '\\.') + '$'));
			expect(await download.failure()).toBeNull();
			files[format] = await readFile((await download.path())!);
		}
		const native = JSON.parse(files.json.toString());
		expect(native.data.profile[0].id).toBe(alice);
		expect(native.data.sets).toHaveLength(6);
		expect(files.json.toString()).not.toContain('BOB');
		expect(files.json.toString()).not.toContain('private-object-ALICE');
		const zip = unzipSync(files.csv);
		expect(strFromU8(zip['workout_sets.csv'])).toContain('ALICE historical name');
		expect(strFromU8(zip['notebook_sets.csv'])).toContain('user_authorized_estimate');
		expect(files.strong.toString()).toContain('"45.359237","5"');
		expect(files.strong.toString()).toContain('2026-06-09 21:30:00');
		expect(await violations(page)).toEqual([]);
		expect(await harness.db.select().from(s.sets)).toEqual(before);
		await page.close();
		const response = await post({}, cookieB);
		expect(response.status).toBe(200);
		expect(response.headers.get('cache-control')).toContain('no-store');
		expect(response.headers.get('content-disposition')).toContain(
			'attachment; filename="doclifts-account-'
		);
		expect(response.headers.get('content-type')).toContain('application/json');
		const body = await response.text();
		expect(body).toContain('BOB');
		expect(body).not.toContain('ALICE');
	});
	it('needs no password, defaults Strong dates to the stored zone, and still requires same-origin bounded input', async () => {
		// Positive first: a live session alone downloads.
		expect((await post()).status).toBe(200);
		// A page loaded before the change still sends a password; it is ignored.
		expect((await post({ password: 'anything' })).status).toBe(200);
		// A blank zone uses the zone the phone reported.
		await harness.db
			.update(s.authUsers)
			.set({ timeZone: 'America/New_York' })
			.where(eq(s.authUsers.id, alice));
		const strong = await post({ format: 'strong', timeZone: '' });
		expect(strong.status).toBe(200);
		expect(await strong.text()).toContain('2026-06-09 21:30:00');
		await harness.db.update(s.authUsers).set({ timeZone: null }).where(eq(s.authUsers.id, alice));
		const utc = await post({ format: 'strong', timeZone: '' });
		expect(await utc.text()).not.toContain('2026-06-09 21:30:00');
		expect((await post({}, cookieA, 'https://evil.example')).status).toBe(403);
		for (const fields of [
			{ format: 'unknown' },
			{ timeZone: 'not-a-timezone' },
			{ userId: bob },
			{ password: 'x'.repeat(9000) }
		]) {
			expect([400, 413]).toContain((await post(fields)).status);
		}
		const anonymous = await post({}, '');
		expect(anonymous.status).toBeGreaterThanOrEqual(300);
		expect(anonymous.headers.get('content-disposition')).toBeNull();
		const get = await fetch(origin + '/account/export/download', {
			headers: { cookie: cookieA },
			redirect: 'manual'
		});
		expect(get.status).toBe(405);
	});
	it('refuses revoked sessions and accounts fenced for deletion', async () => {
		await harness.db.delete(s.authSessions).where(eq(s.authSessions.userId, alice));
		const revoked = await post();
		expect(revoked.status).toBeGreaterThanOrEqual(300);
		expect(revoked.headers.get('content-disposition')).toBeNull();
		await harness.db
			.update(s.authUsers)
			.set({ deletionRequestedAt: new Date() })
			.where(eq(s.authUsers.id, bob));
		const deleting = await post({}, cookieB);
		expect(deleting.status).toBeGreaterThanOrEqual(300);
		expect(deleting.headers.get('content-disposition')).toBeNull();
	});
});

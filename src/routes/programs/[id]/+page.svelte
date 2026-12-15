<script lang="ts">
	import { sessionPhase } from '#lib/workout-state.ts';
	import TrashAction from '#lib/TrashAction.svelte';
	import TrashPurgeForm from '#lib/TrashPurgeForm.svelte';
	import { enhance } from '$app/forms';
	import { invalidateAll } from '$app/navigation';
	import type { ActionData, PageData } from './$types';
	import { pageTitle } from '#lib/app-shell.ts';
	import { programUi } from '#lib/program-ui.ts';
	import { dayKeyIn, displayZone, lastLocalDays } from '#lib/local-day.ts';

	let { data, form }: { data: PageData; form: ActionData } = $props();

	// Per-day flag: one day's in-flight start must not disable other days' buttons.
	let starting = $state<Record<string, boolean>>({});
	let historyOpen = $state(false);
	let selectedDate = $state<string | null>(null);
	let trashOpen = $state(false);

	// Days in the user's stored zone (UTC until the phone reports one), the same
	// days the server counted sessionsByDay in, so the strip and its labels agree.
	const zone = $derived(displayZone(data.timeZone));
	const calendarDays = $derived(
		lastLocalDays(14, zone).map((d) => ({ ...d, count: data.sessionsByDay[d.dateKey] ?? 0 }))
	);

	const filteredSessions = $derived.by(() => {
		const date = selectedDate;
		if (!date) return data.recentSessions;
		return data.recentSessions.filter(
			(session) => dayKeyIn(new Date(session.startedAt), zone) === date
		);
	});
</script>

<svelte:head><title>{pageTitle(data.program.name)}</title></svelte:head>

<div class="mx-auto max-w-md px-4 py-6">
	<a href="/" class="text-sm text-indigo-400 active:underline">← Workout</a>

	<h1 class="mt-2 text-2xl font-semibold tracking-tight">{data.program.name}</h1>
	{#if data.program.description}
		<p class="mt-1 text-sm text-zinc-400">{data.program.description}</p>
	{/if}

	<!-- A retired version (replaced by an edit) is read-only: no Edit, no Start;
		open workouts still resume (owner decision, 2026-11-08). On a phone the
		link to the current version is the one large tap target at the top. -->
	{#if data.retired}
		<section
			class="mt-4 rounded-xl border border-amber-500/40 bg-amber-500/10 p-4"
			data-testid="retired-version"
		>
			<p class="font-medium text-amber-200">{programUi.replaced}</p>
			{#if data.retired.current}
				<a
					href="/programs/{data.retired.current.id}"
					class="mt-3 flex min-h-11 items-center rounded-lg bg-indigo-500 px-4 py-2 text-sm font-semibold text-white active:bg-indigo-600"
					>{programUi.openCurrent(data.retired.current.name)}</a
				>
			{:else}
				<p class="mt-2 text-sm text-zinc-300">{programUi.noCurrent}</p>
			{/if}
			<p class="mt-2 text-xs text-zinc-400">{programUi.readOnlyNote}</p>
		</section>
	{:else}
		<a
			href="/programs/{data.program.id}/edit"
			class="mt-4 inline-block rounded-lg border border-zinc-700 px-4 py-3 text-sm text-indigo-300"
			>Edit program as new version</a
		>
	{/if}

	{#if form?.message}
		<p role="alert" class="mt-4 text-sm text-rose-300">{form.message}</p>
	{/if}

	<h2 class="mt-7 mb-2 text-xs font-semibold tracking-wider text-zinc-500 uppercase">Days</h2>

	{#if data.days.length === 0}
		<p class="text-zinc-500">No days configured.</p>
	{:else}
		<ul class="space-y-2">
			{#each data.days as day (day.id)}
				<li class="rounded-xl border border-zinc-800 bg-zinc-900/60 p-4">
					<div class="flex items-baseline justify-between gap-2">
						<div class="font-medium text-zinc-100">{day.name}</div>
						{#if day.alternateGroupId}
							<span class="text-xs text-zinc-500">alt: {day.alternateGroupId}</span>
						{/if}
					</div>
					{#if day.notes}
						<div class="mt-1 text-xs text-zinc-400">{day.notes}</div>
					{/if}

					<div class="mt-3">
						{#if day.openSessionId}
							<a
								href="/sessions/{day.openSessionId}"
								class="inline-block rounded-lg bg-amber-500 px-4 py-2 text-sm font-semibold text-zinc-950 shadow-sm shadow-amber-500/20 transition active:scale-[0.98] active:bg-amber-600"
							>
								Resume
							</a>
						{:else if !data.retired}
							<form
								method="POST"
								action="?/startSession"
								use:enhance={({ formData, cancel }) => {
									const id = String(formData.get('dayId') ?? '');
									if (starting[id]) {
										cancel();
										return;
									}
									starting[id] = true;
									return async ({ result, update }) => {
										await update();
										// A refused start (the version was replaced in another
										// tab) reloads the page, which then renders read-only.
										if (result.type === 'failure') await invalidateAll();
										starting[id] = false;
									};
								}}
							>
								<input type="hidden" name="dayId" value={day.id} />
								<button
									type="submit"
									disabled={starting[day.id]}
									class="rounded-lg bg-indigo-500 px-4 py-2 text-sm font-semibold text-white shadow-sm shadow-indigo-500/20 transition active:scale-[0.98] active:bg-indigo-600 disabled:opacity-60"
								>
									{starting[day.id] ? 'Starting…' : 'Start'}
								</button>
							</form>
						{/if}
					</div>
				</li>
			{/each}
		</ul>
	{/if}

	<section class="mt-8">
		<button
			type="button"
			class="flex w-full items-center justify-between rounded-xl border border-zinc-800 bg-zinc-900/60 px-4 py-3 text-left"
			onclick={() => (historyOpen = !historyOpen)}
		>
			<span class="text-xs font-semibold tracking-wider text-zinc-400 uppercase"
				>Recent Workouts</span
			>
			<span class="text-sm text-zinc-300">{historyOpen ? 'Hide' : 'Show'}</span>
		</button>

		{#if historyOpen}
			<div class="mt-3 rounded-xl border border-zinc-800 bg-zinc-900/40 p-3">
				<div class="mb-3 text-xs tracking-wider text-zinc-500 uppercase">Last 14 days</div>
				<div class="grid grid-cols-7 gap-1.5 text-center text-[11px]">
					{#each calendarDays as cell (cell.dateKey)}
						<button
							type="button"
							class="rounded border px-1 py-1.5 {selectedDate === cell.dateKey
								? 'border-indigo-400 bg-indigo-500/20 text-indigo-200'
								: cell.count > 0
									? 'border-emerald-500/50 bg-emerald-500/10 text-emerald-300'
									: 'border-zinc-800 bg-zinc-950 text-zinc-500'}"
							title={`${cell.dateKey}: ${cell.count} workout${cell.count === 1 ? '' : 's'}`}
							onclick={() => {
								selectedDate = selectedDate === cell.dateKey ? null : cell.dateKey;
							}}
						>
							<div>{cell.label}</div>
							<div class="mt-0.5 font-semibold">{cell.count}</div>
						</button>
					{/each}
				</div>
				{#if selectedDate}
					<div class="mt-2 flex items-center justify-between text-[11px] text-zinc-400">
						<span>Filtering to {selectedDate}</span>
						<button
							type="button"
							class="rounded bg-zinc-800 px-2 py-0.5 text-zinc-200"
							onclick={() => (selectedDate = null)}
						>
							Clear
						</button>
					</div>
				{/if}
			</div>

			{#if filteredSessions.length === 0}
				<p class="mt-3 text-zinc-500">
					{selectedDate ? 'No workouts on selected date.' : 'No recent sessions yet.'}
				</p>
			{:else}
				<ul class="mt-3 space-y-2">
					{#each filteredSessions as session (session.id)}
						<li class="rounded-xl border border-zinc-800 bg-zinc-900/60 p-3 text-sm">
							<div class="flex items-center justify-between gap-2">
								<div>
									<div class="font-medium text-zinc-100">{session.dayName}</div>
									<div class="text-xs text-zinc-500">
										{new Date(session.startedAt).toLocaleString(undefined, { timeZone: zone })}
										{#if sessionPhase(session) === 'ended'}
											· ended
										{:else}
											· open
										{/if}
									</div>
								</div>
								<div class="flex items-center gap-2">
									<a
										href="/sessions/{session.id}{sessionPhase(session) === 'ended'
											? '?edit=1'
											: ''}"
										class="rounded-md bg-zinc-800 px-2.5 py-1 text-xs font-semibold text-zinc-100 active:bg-zinc-700"
									>
										{sessionPhase(session) === 'ended' ? 'Edit' : 'Resume'}
									</a>
								</div>
							</div>
						</li>
					{/each}
				</ul>
			{/if}
		{/if}
	</section>

	<section class="mt-8">
		<button
			type="button"
			class="flex w-full items-center justify-between rounded-xl border border-zinc-700 bg-zinc-900/50 px-4 py-3 text-left"
			onclick={() => (trashOpen = !trashOpen)}
			aria-expanded={trashOpen}
		>
			<span class="text-sm font-semibold text-zinc-200">Trash ({data.trashSessions.length})</span
			><span class="text-sm text-zinc-400">{trashOpen ? 'Hide' : 'Show'}</span>
		</button>
		{#if trashOpen}
			<div class="mt-3 rounded-xl border border-zinc-800 p-4">
				{#if data.trashSessions.length === 0}<p class="text-sm text-zinc-400">Trash is empty.</p>
				{:else}
					<p class="text-sm text-zinc-400">Restore a workout or delete it for good.</p>
					<ul class="mt-4 space-y-3">
						{#each data.trashSessions as session (session.id)}
							<li class="rounded-xl border border-zinc-800 bg-zinc-900/60 p-4">
								<h3 class="font-medium text-zinc-100">{session.dayName}</h3>
								<p class="mt-1 text-sm text-zinc-400">
									{new Date(session.startedAt).toLocaleDateString(undefined, {
										timeZone: zone,
										month: 'short',
										day: 'numeric',
										year: 'numeric'
									})}
								</p>
								<div class="mt-3 flex flex-wrap gap-2">
									<TrashAction action="?/restoreSession" label="Restore" sessionId={session.id} />
									<TrashAction
										action="?/permanentDeleteSession"
										label="Delete permanently"
										sessionId={session.id}
										destructive
										confirmation={`Permanently delete ${session.dayName} from ${new Date(session.startedAt).toLocaleDateString(undefined, { timeZone: zone })}? This cannot be undone.`}
										confirmationField="confirmDelete"
										confirmationValue="d"
									/>
								</div>
							</li>
						{/each}
					</ul>
					<div class="mt-5 border-t border-zinc-800 pt-4">
						<!-- Owner decision 2026-09-26: purge requires the user to TYPE "PURGE".
							     The two-click reveal alone was judged too weak for an irreversible
							     bulk delete (audit finding). Typed value is validated client-side
							     (submit disabled until it matches) and server-side by the
							     purgeTrash Zod literal, which stays authoritative. -->
						<TrashPurgeForm
							action="?/purgeTrash"
							expectedCount={data.trashCount}
							confirmation={`Permanently delete all ${data.trashCount} workouts in this program's Trash? This cannot be undone. Type PURGE to confirm.`}
						/>
					</div>
				{/if}
			</div>
		{/if}
	</section>
</div>

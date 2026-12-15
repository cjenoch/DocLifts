import { onMount } from 'svelte';
import { requestId as newRequestId } from '#lib/request-id.ts';
import { photoClientSettings, resizeForUpload } from '#lib/photo-client.ts';
import { workoutUi } from '#lib/workout-ui.ts';
import type { SubmitFunction } from '$app/forms';
/** One instance per workout page, retained while server data is invalidated. */
export class WorkoutPhotos {
	autoRead = $state<string[]>([]);
	readingIds = $state<string[]>([]);
	laterIds = $state<string[]>([]);
	/** Photos whose read, run from this page, came back failed (until read again). */
	failedIds = $state<string[]>([]);
	/** Photos whose read, run from this page, found identification temporarily unavailable. */
	unavailableIds = $state<string[]>([]);
	photoStage = $state<string | null>(null);
	photoError = $state('');
	photoRequestId = $state('');
	constructor() {
		onMount(() => {
			this.photoRequestId = newRequestId();
		});
	}
	photoSubmit: SubmitFunction = async ({ formData, cancel }) => {
		if (this.photoStage) return cancel();
		this.photoError = '';
		this.photoStage = photoClientSettings.labels.preparing;
		const chosen = formData.get('photo');
		if (!(chosen instanceof File) || chosen.size === 0) {
			this.photoStage = null;
			return cancel();
		}
		const sent = await resizeForUpload(chosen);
		formData.set('photo', sent, sent.name);
		formData.set('clientOriginalBytes', String(chosen.size));
		formData.set('clientResized', sent === chosen ? '0' : '1');
		// The phone's own clock for the placeholder's label ("Photo 2:32 PM").
		formData.set(
			'timeLabel',
			new Date().toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
		);
		this.photoStage = workoutUi.photoAdding;
		return async ({ result, update }) => {
			try {
				if (result.type === 'success' && result.data?.photoId) {
					this.autoRead = [...this.autoRead, String(result.data.photoId)];
					this.photoRequestId = newRequestId();
				} else if (result.type === 'failure') {
					this.photoError = String(result.data?.message ?? workoutUi.photoReadFailed);
				} else if (result.type === 'error') {
					this.photoError = 'The photo did not get through. Try again.';
					return;
				}
				await update({ reset: true });
			} finally {
				this.photoStage = null;
			}
		};
	};

	readSubmit =
		(photoId: string): SubmitFunction =>
		() => {
			this.readingIds = [...this.readingIds, photoId];
			this.autoRead = this.autoRead.filter((id) => id !== photoId);
			this.failedIds = this.failedIds.filter((id) => id !== photoId);
			this.unavailableIds = this.unavailableIds.filter((id) => id !== photoId);
			return async ({ result, update }) => {
				try {
					if (result.type === 'success' && result.data?.read === 'unavailable')
						this.unavailableIds = [...this.unavailableIds, photoId];
					// A refusal or an error is a failed read too: the block stays as it was.
					if (
						result.type === 'failure' ||
						result.type === 'error' ||
						(result.type === 'success' && result.data?.read === 'failed')
					)
						this.failedIds = [...this.failedIds, photoId];
					await update();
				} finally {
					this.readingIds = this.readingIds.filter((id) => id !== photoId);
				}
			};
		};
}

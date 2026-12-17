import { NiceScribeApiError } from './api';
import type { PendingTranscription } from './types';

export type { PendingTranscription } from './types';

/** Longest file name shown in the status bar and status menu before it is cut with `…`. */
export const MAX_STATUS_NAME_LENGTH = 28;

/** Poll every 10 s for the first 3 minutes of a transcription, then every 30 s. */
export const FAST_POLL_INTERVAL_MS = 10_000;
export const FAST_POLL_WINDOW_MS = 3 * 60_000;
export const SLOW_POLL_INTERVAL_MS = 30_000;
/** Stop waiting for a transcription after 30 minutes; the next sync imports it. */
export const POLL_DEADLINE_MS = 30 * 60_000;

/** How long each kind of Notice stays on screen. `0` keeps it until `hide()`. */
export const NOTICE_MS = {
	sticky: 0,
	queuedDesktop: 4_000,
	queuedMobile: 6_000,
	done: 6_000,
	error: 10_000,
	statusEmpty: 4_000,
	statusList: 6_000,
} as const;

export type TranscriptionPhase = 'uploading' | 'transcribing';

export interface TranscriptionTask {
	/** Local key: the NiceScribe file id once known, otherwise a temporary id. */
	key: string;
	/** NiceScribe file id, known once the file has been created. */
	fileId: string | null;
	name: string;
	phase: TranscriptionPhase;
	/** When the current phase started (epoch ms); drives the elapsed timer. */
	startedAt: number;
}

export function truncateName(name: string, max = MAX_STATUS_NAME_LENGTH): string {
	const chars = Array.from(name);
	if (chars.length <= max) {
		return name;
	}
	return `${chars.slice(0, max - 1).join('')}…`;
}

/** Elapsed time as `m:ss` (minutes keep counting past 59). */
export function formatElapsed(ms: number): string {
	const totalSeconds = Math.max(0, Math.floor(ms / 1000));
	const minutes = Math.floor(totalSeconds / 60);
	const seconds = totalSeconds % 60;
	return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

/** User-facing status and notification copy. */
export const COPY = {
	uploading: (name: string) => `NiceScribe: uploading “${name}”…`,
	sendingLink: () => 'NiceScribe: sending link…',
	queued: (name: string) => `NiceScribe: transcribing “${name}”. The note opens when it’s ready.`,
	queuedNoImport: (name: string) =>
		`NiceScribe: transcribing “${name}”. Run “Sync completed transcripts” to import it when it’s ready.`,
	barUploadingOne: (name: string) => `NiceScribe: uploading “${truncateName(name)}”`,
	barTranscribingOne: (name: string, elapsed: string) =>
		`NiceScribe: transcribing “${truncateName(name)}” · ${elapsed}`,
	barTooltip: 'Show transcription status',
	done: (name: string) => `NiceScribe: “${name}” is ready.`,
	failUpload: (name: string) => `NiceScribe: couldn’t upload “${name}”. Check your connection and try again.`,
	failLink: () => 'NiceScribe: couldn’t send the link. Check your connection and try again.',
	failTranscribe: (name: string) =>
		`NiceScribe: couldn’t transcribe “${name}”. Try again, or open it in NiceScribe for details.`,
	tooLarge: (name: string) => `NiceScribe: “${name}” is too large. Audio can be up to 100 MB, video up to 500 MB.`,
	busy: () => 'NiceScribe: your plan’s active transcription limit has been reached. Wait for one to finish and try again.',
	timeout: (name: string) =>
		`NiceScribe: “${name}” is taking longer than usual. It will be imported the next time you sync.`,
	reconnect: (name: string) => `NiceScribe: reconnect your account to finish importing “${name}”.`,
	statusEmpty: () => 'NiceScribe: no transcriptions in progress.',
	sessionExpired: () => 'NiceScribe: your session expired. Reconnect in plugin settings.',
} as const;

export function statusRowText(task: TranscriptionTask, now: number): string {
	const name = truncateName(task.name);
	if (task.phase === 'uploading') {
		return `${name} — Uploading`;
	}
	return `${name} — Transcribing · ${formatElapsed(now - task.startedAt)}`;
}

/** Status bar text, or `null` when nothing is in progress and the item should be hidden. */
export function statusBarText(tasks: readonly TranscriptionTask[], now: number): string | null {
	if (tasks.length === 0) {
		return null;
	}
	const [task] = tasks;
	if (tasks.length === 1 && task) {
		return task.phase === 'uploading'
			? COPY.barUploadingOne(task.name)
			: COPY.barTranscribingOne(task.name, formatElapsed(now - task.startedAt));
	}
	const uploading = tasks.filter((task) => task.phase === 'uploading').length;
	const transcribing = tasks.length - uploading;
	const parts: string[] = [];
	if (uploading > 0) {
		parts.push(`${uploading} uploading`);
	}
	if (transcribing > 0) {
		parts.push(`${transcribing} transcribing`);
	}
	return `NiceScribe: ${parts.join(', ')}`;
}

/** Text for the `Show transcription status` command. */
export function statusListText(tasks: readonly TranscriptionTask[], now: number): string {
	if (tasks.length === 0) {
		return COPY.statusEmpty();
	}
	return tasks.map((task) => statusRowText(task, now)).join('\n');
}

export function nextPollDelay(transcribingSinceMs: number): number {
	return transcribingSinceMs < FAST_POLL_WINDOW_MS ? FAST_POLL_INTERVAL_MS : SLOW_POLL_INTERVAL_MS;
}

/** API error codes whose own message is written for the user and says what to do next. */
const ACTIONABLE_CODES = new Set([
	'quota_exceeded',
	'too_long',
	'unsupported_link',
	'link_unavailable',
	'link_blocked',
	'resolve_failed',
	'rate_limited',
	'app_disabled',
	'app_create_disabled',
]);

/**
 * Maps a failure while starting a transcription (uploading a vault file or sending a link)
 * to the Notice the user sees. Raw error details belong in `console.error`, not here.
 */
export function startFailureMessage(error: unknown, kind: 'upload' | 'link', name: string): string {
	if (error instanceof NiceScribeApiError) {
		if (error.status === 401 || error.code === 'reconnect_required') {
			return COPY.sessionExpired();
		}
		if (error.status === 409 && error.code === 'transcription_in_progress') {
			return COPY.busy();
		}
		if (error.code === 'file_too_large') {
			return COPY.tooLarge(name);
		}
		if (error.code && ACTIONABLE_CODES.has(error.code)) {
			const serverText = error.message.trim();
			if (!serverText) {
				return kind === 'upload' ? COPY.failTranscribe(name) : COPY.failLink();
			}
			return `NiceScribe: ${/[.!?]$/.test(serverText) ? serverText : `${serverText}.`}`;
		}
	}
	return kind === 'upload' ? COPY.failUpload(name) : COPY.failLink();
}

/** Restores pending transcriptions from plugin data, dropping malformed entries. */
export function sanitizePendingTranscriptions(stored: unknown): PendingTranscription[] {
	if (!Array.isArray(stored)) {
		return [];
	}
	const result: PendingTranscription[] = [];
	for (const entry of stored) {
		if (!entry || typeof entry !== 'object') {
			continue;
		}
		const { fileId, name, startedAt } = entry as Record<string, unknown>;
		if (typeof fileId === 'string' && fileId && typeof name === 'string' && typeof startedAt === 'number') {
			result.push({ fileId, name, startedAt });
		}
	}
	return result;
}

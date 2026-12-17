declare const __NICESCRIBE_ORIGIN__: string | undefined;

/** Build-time constant NiceScribe server origin (never user-editable in plugin settings). */
export const NICESCRIBE_ORIGIN = (
	typeof __NICESCRIBE_ORIGIN__ === 'string' && __NICESCRIBE_ORIGIN__.trim()
		? __NICESCRIBE_ORIGIN__.trim()
		: 'https://nicescribe.com'
).replace(/\/+$/, '');

export const OAUTH_CLIENT_ID = 'nicescribe-obsidian';
export const OAUTH_PROTOCOL_ACTION = 'nicescribe-auth';
export const OAUTH_SCOPES = 'openid profile email offline_access transcripts:read transcripts:create';
export const OAUTH_REDIRECT_PATH = '/oauth/obsidian/callback';
export const OAUTH_RESOURCE_PATH = '/api/apps';
export const OAUTH_ISSUER_PATH = '/api/auth';

/** Maximum upload file sizes accepted by NiceScribe for official plugins. */
export const MAX_AUDIO_UPLOAD_BYTES = 100 * 1024 * 1024;
export const MAX_VIDEO_UPLOAD_BYTES = 500 * 1024 * 1024;

export const UNCATEGORIZED_FOLDER_FILTER = '__uncategorized__';

export type TranscribeSource = 'link' | 'file';

export interface NiceScribeSettings {
	targetFolder: string;
	folderFilter: string;
	includeTimestamps: boolean;
	includeSpeakerNames: boolean;
	syncAiSummaries: boolean;
	filenameTemplate: string;
	overwriteExisting: boolean;
	/** Maps NiceScribe file ID -> last synced vault path for fast incremental sync. */
	syncedIds: Record<string, string>;
	/** Language last chosen in the transcribe dialog (`''` = detect automatically). Not shown in settings. */
	lastLanguage: string;
	/** Speaker option last chosen in the transcribe dialog. Not shown in settings. */
	lastSpeakers: string;
	/** Source last used in the Transcribe dialog. Not shown in settings. */
	lastSource: TranscribeSource;
	/** Transcriptions submitted from this vault that are still being waited on; resumed after reload. */
	pendingTranscriptions: PendingTranscription[];
}

/** A transcription the plugin is waiting on so it can import the note when it is ready. */
export interface PendingTranscription {
	fileId: string;
	name: string;
	/** When transcription started (epoch ms). */
	startedAt: number;
}

export const DEFAULT_SETTINGS: NiceScribeSettings = {
	targetFolder: 'NiceScribe',
	folderFilter: '',
	includeTimestamps: true,
	includeSpeakerNames: true,
	syncAiSummaries: true,
	filenameTemplate: '{{date}} - {{title}}',
	overwriteExisting: false,
	syncedIds: {},
	lastLanguage: '',
	lastSpeakers: 'off',
	lastSource: 'link',
	pendingTranscriptions: [],
};

export interface NiceScribeMeResponse {
	user: {
		id: string;
		email?: string | null;
		name?: string | null;
		plan: string;
		locale?: string;
	};
	app?: {
		key: string;
		canCreate: boolean;
	};
	limits?: {
		maxAudioBytes: number;
		maxVideoBytes: number;
		maxDurationMs: number | null;
	};
}

export interface NiceScribeFile {
	id: string;
	name: string;
	folderId: string | null;
	source: string;
	mediaKind: string | null;
	status: string;
	stage: string | null;
	progress: number;
	durationMs: number | null;
	sizeBytes: number | null;
	language: string | null;
	noSpeech: boolean;
	warnings: string[];
	speakerCount: number | null;
	createdAt: string;
	completedAt: string | null;
}

export interface NiceScribeFileListResponse {
	files: NiceScribeFile[];
	counts: {
		all: number;
		ready: number;
		processing: number;
		failed: number;
	};
	total: number;
	page: number;
	pageSize: number;
	pageCount: number;
}

export interface NiceScribeFolder {
	id: string;
	name: string;
	fileCount: number;
}

export interface NiceScribeAiOutput {
	id: string;
	kind: string;
	prompt: string;
	status: string;
	content: string;
	parts: number;
	model: string;
	transcriptRev: number;
	createdAt: string;
	error?: string;
}

export interface NiceScribeAiState {
	transcriptRev: number;
	outputs: Record<string, NiceScribeAiOutput | undefined>;
	asks: NiceScribeAiOutput[];
	pending: NiceScribeAiOutput[];
	history: NiceScribeAiOutput[];
	usage: {
		monthUsed?: number;
		monthLimit?: number | null;
		dayUsed?: number;
		dayLimit?: number;
		resetsAt?: string;
		dayResetsAt?: string;
		used?: number;
		limit?: number;
	};
}

export interface NiceScribeUpload {
	id: string;
	fileId: string;
	key: string;
	partSize: number;
	partCount: number;
	expiresAt: string;
	status: string;
}

export interface NiceScribeTranscriptionOptions {
	language: string | null;
	speakers: 'off' | 'auto' | number;
	translate: boolean;
	restore_audio: boolean;
}

export const AUDIO_EXTENSIONS = new Set([
	'mp3',
	'wav',
	'm4a',
	'aac',
	'flac',
	'ogg',
	'oga',
	'opus',
	'wma',
	'aif',
	'aiff',
	'amr',
	'caf',
	'm4b',
]);

export const VIDEO_EXTENSIONS = new Set([
	'mp4',
	'mov',
	'm4v',
	'webm',
	'mkv',
	'avi',
	'flv',
	'mpeg',
	'mpg',
	'wmv',
	'3gp',
	'rm',
	'rmvb',
]);

export const MIME_BY_EXTENSION: Record<string, string> = {
	mp3: 'audio/mpeg',
	wav: 'audio/wav',
	m4a: 'audio/mp4',
	aac: 'audio/aac',
	flac: 'audio/flac',
	ogg: 'audio/ogg',
	oga: 'audio/ogg',
	opus: 'audio/opus',
	wma: 'audio/x-ms-wma',
	aif: 'audio/aiff',
	aiff: 'audio/aiff',
	amr: 'audio/amr',
	caf: 'audio/x-caf',
	m4b: 'audio/mp4',
	mp4: 'video/mp4',
	mov: 'video/quicktime',
	m4v: 'video/x-m4v',
	webm: 'video/webm',
	mkv: 'video/x-matroska',
	avi: 'video/x-msvideo',
	flv: 'video/x-flv',
	mpeg: 'video/mpeg',
	mpg: 'video/mpeg',
	wmv: 'video/x-ms-wmv',
	'3gp': 'video/3gpp',
	rm: 'application/vnd.rn-realmedia',
	rmvb: 'application/vnd.rn-realmedia-vbr',
};

export function isMediaExtension(extension: string): boolean {
	return Object.prototype.hasOwnProperty.call(MIME_BY_EXTENSION, extension.trim().toLowerCase());
}

export function mediaKindForExtension(extension: string): 'audio' | 'video' {
	return VIDEO_EXTENSIONS.has(extension.trim().toLowerCase()) ? 'video' : 'audio';
}

export function mimeTypeForExtension(extension: string): string {
	return MIME_BY_EXTENSION[extension.trim().toLowerCase()] ?? 'application/octet-stream';
}

export const MAX_LINK_URL_LENGTH = 2048;

/**
 * Lightweight client check for a public http(s) URL (up to 2,048 characters).
 * The NiceScribe server runs full link resolution and private-network safety checks.
 */
export function isPublicHttpUrl(raw: string): boolean {
	const trimmed = raw.trim();
	if (!trimmed || trimmed.length > MAX_LINK_URL_LENGTH) {
		return false;
	}
	try {
		const url = new URL(trimmed);
		if (url.protocol !== 'https:' && url.protocol !== 'http:') {
			return false;
		}
		if (url.username || url.password) {
			return false;
		}
		const host = url.hostname.toLowerCase();
		if (
			!host ||
			!host.includes('.') ||
			host === 'localhost' ||
			host.endsWith('.localhost') ||
			host.endsWith('.local') ||
			host === '0.0.0.0' ||
			host.startsWith('127.') ||
			host.startsWith('10.') ||
			host.startsWith('192.168.') ||
			host.startsWith('169.254.')
		) {
			return false;
		}
		return true;
	} catch {
		return false;
	}
}

const YOUTUBE_VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const YOUTUBE_HOSTS = new Set([
	'youtube.com',
	'www.youtube.com',
	'm.youtube.com',
	'music.youtube.com',
	'youtu.be',
	'www.youtu.be',
]);

/** Validates that a link points to a single public YouTube video (matching official-app server policy). */
export function isYouTubeVideoUrl(raw: string): boolean {
	const trimmed = raw.trim();
	if (!trimmed) {
		return false;
	}
	try {
		const url = new URL(trimmed);
		if (url.protocol !== 'https:' && url.protocol !== 'http:') {
			return false;
		}
		const host = url.hostname.toLowerCase();
		if (!YOUTUBE_HOSTS.has(host)) {
			return false;
		}
		if (host === 'youtu.be' || host === 'www.youtu.be') {
			const id = url.pathname.split('/').filter(Boolean)[0] ?? '';
			return YOUTUBE_VIDEO_ID.test(id);
		}
		if (url.pathname === '/watch' || url.pathname === '/watch/') {
			return YOUTUBE_VIDEO_ID.test(url.searchParams.get('v') ?? '');
		}
		const match = /^\/(shorts|live|embed)\/([^/?#]+)/.exec(url.pathname);
		return Boolean(match?.[2] && YOUTUBE_VIDEO_ID.test(match[2]));
	} catch {
		return false;
	}
}

export interface NiceScribeSearchSnippet {
	before: string;
	match: string;
	after: string;
}

export interface NiceScribeSearchHit {
	segmentId: string;
	startMs: number;
	endMs: number;
	speakerName: string | null;
	snippet: NiceScribeSearchSnippet;
}

export interface NiceScribeSearchFile {
	file: {
		id: string;
		name: string;
		durationMs: number | null;
		createdAt: string;
	};
	hits: NiceScribeSearchHit[];
	hitCount: number;
}

export interface NiceScribeSearchResponse {
	files: NiceScribeSearchFile[];
	nextCursor: string | null;
}

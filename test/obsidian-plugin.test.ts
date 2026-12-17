import { describe, expect, it, vi } from 'vitest';
import type { RequestUrlParam, RequestUrlResponse } from 'obsidian';

vi.mock('obsidian', () => ({
	normalizePath: (p: string) =>
		p
			.replace(/\\/g, '/')
			.replace(/\/+/g, '/')
			.replace(/^\/+|\/+$/g, ''),
	requestUrl: vi.fn(),
	TFile: class TFile {},
}));

import {
	rememberedLanguage,
	rememberedSpeakers,
	TRANSCRIPTION_LANGUAGES,
	transcriptionLanguageOptions,
} from '../src/languages';
import { NiceScribeApiError, NiceScribeClient, type AccessTokenProvider } from '../src/api';
import {
	formatClockTime,
	formatDurationClock,
	formatLocalDateTime,
	formatTranscriptFilename,
	niceScribeIdFromFrontmatter,
	niceScribeIdFromUrl,
	publicNoteOrigin,
	renderTranscriptNote,
	sanitizeFilename,
	stripMediaExtension,
	stripNiceScribeExportHeader,
} from '../src/markdown';
import {
	COPY,
	formatElapsed,
	MAX_STATUS_NAME_LENGTH,
	nextPollDelay,
	POLL_DEADLINE_MS,
	sanitizePendingTranscriptions,
	startFailureMessage,
	statusBarText,
	statusListText,
	statusRowText,
	truncateName,
	type TranscriptionTask,
} from '../src/progress';
import {
	computePkceChallenge,
	NiceScribeOAuthManager,
	PENDING_AUTH_TTL_MS,
	SECRET_STORAGE_KEY,
	type OAuthStorageAdapter,
	type PendingOAuthFlow,
} from '../src/oauth';
import {
	importSingleTranscript,
	resolveUniquePath,
	syncCompletedTranscripts,
	type VaultSyncAdapter,
} from '../src/sync';
import {
	DEFAULT_SETTINGS,
	isMediaExtension,
	isPublicHttpUrl,
	isYouTubeVideoUrl,
	MAX_LINK_URL_LENGTH,
	MAX_AUDIO_UPLOAD_BYTES,
	mimeTypeForExtension,
	OAUTH_CLIENT_ID,
	UNCATEGORIZED_FOLDER_FILTER,
	type NiceScribeFile,
	type NiceScribeSettings,
} from '../src/types';

function makeFile(overrides: Partial<NiceScribeFile> = {}): NiceScribeFile {
	return {
		id: '019a0000-0000-7000-8000-000000000001',
		name: 'Customer Interview: Alex / Q4?',
		folderId: null,
		source: 'upload',
		mediaKind: 'audio',
		status: 'ready',
		stage: 'done',
		progress: 100,
		durationMs: 42 * 60_000,
		sizeBytes: 12_000_000,
		language: 'en',
		noSpeech: false,
		warnings: [],
		speakerCount: 2,
		createdAt: '2026-12-07T04:00:00Z',
		completedAt: '2026-12-07T05:10:00Z',
		...overrides,
	};
}

function makeResponse(
	status: number,
	body: unknown,
	headers: Record<string, string> = {},
): RequestUrlResponse {
	const text = typeof body === 'string' ? body : JSON.stringify(body);
	return {
		status,
		headers,
		text,
		json: typeof body === 'string' ? undefined : body,
		arrayBuffer: new ArrayBuffer(0),
	};
}

function staticAuth(token = 'oauth-access-token'): AccessTokenProvider {
	return {
		getAccessToken: async () => token,
	};
}

function createMemoryOAuthStorage() {
	const secrets = new Map<string, string>();
	let pending: PendingOAuthFlow | null = null;
	const adapter: OAuthStorageAdapter = {
		getSecret: (id) => secrets.get(id) ?? null,
		setSecret: (id, value) => {
			secrets.set(id, value);
		},
		loadPending: () => pending,
		savePending: (flow) => {
			pending = flow;
		},
	};
	return { adapter, secrets, getPending: () => pending };
}

/** Mirrors Obsidian's metadata cache for the flat frontmatter the plugin writes. */
function idFromNoteContent(content: string): string | undefined {
	const frontmatter: Record<string, string> = {};
	for (const line of /^---\n([\s\S]*?)\n---/.exec(content)?.[1]?.split('\n') ?? []) {
		const match = /^(\w+):\s*"?([^"]*)"?$/.exec(line);
		if (match?.[1] && match[2] !== undefined) {
			frontmatter[match[1]] = match[2];
		}
	}
	return niceScribeIdFromFrontmatter(frontmatter) ?? undefined;
}

function createMemoryVault(initial: Record<string, { content: string; nicescribeId?: string }> = {}) {
	const files = new Map<string, { content: string; nicescribeId?: string }>(
		Object.entries(initial).map(([path, entry]) => [
			path,
			{ ...entry, nicescribeId: entry.nicescribeId ?? idFromNoteContent(entry.content) },
		]),
	);
	const folders = new Set<string>();

	const adapter: VaultSyncAdapter = {
		normalize: (p) => p.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\/+|\/+$/g, ''),
		async ensureFolder(folderPath) {
			folders.add(folderPath);
		},
		exists: (p) => files.has(p),
		indexSyncedFiles() {
			const map = new Map<string, string>();
			for (const [path, entry] of files.entries()) {
				if (entry.nicescribeId) {
					map.set(entry.nicescribeId, path);
				}
			}
			return map;
		},
		async createFile(path, content) {
			files.set(path, { content, nicescribeId: idFromNoteContent(content) });
			return { path };
		},
		async modifyFile(path, content) {
			files.set(path, { content, nicescribeId: idFromNoteContent(content) });
			return { path };
		},
	};

	return { adapter, files, folders };
}

describe('OAuth 2.1 PKCE manager & single-flight refresh', () => {
	it('runs PKCE S256 authorize -> callback -> secretless token exchange -> /me and stores tokens in SecretStorage', async () => {
		let nowMs = 1_700_000_000_000;
		const storage = createMemoryOAuthStorage();
		const requests: RequestUrlParam[] = [];

		const manager = new NiceScribeOAuthManager({
			storage: storage.adapter,
			origin: 'https://nicescribe.com',
			now: () => nowMs,
			requester: async (req) => {
				requests.push(req);
				if (req.url === 'https://nicescribe.com/api/auth/oauth2/token') {
					const body = new URLSearchParams(String(req.body));
					expect(body.get('grant_type')).toBe('authorization_code');
					expect(body.get('client_id')).toBe(OAUTH_CLIENT_ID);
					expect(body.get('client_secret')).toBeNull();
					expect(body.get('redirect_uri')).toBe('https://nicescribe.com/oauth/obsidian/callback');
					expect(body.get('resource')).toBe('https://nicescribe.com/api/apps');
					expect(body.get('code')).toBe('auth-code-1');
					expect(body.get('code_verifier')).toBeTruthy();
					return makeResponse(200, {
						access_token: 'at-1',
						refresh_token: 'rt-1',
						expires_in: 900,
					});
				}
				if (req.url === 'https://nicescribe.com/api/v1/me') {
					expect(req.headers?.Authorization).toBe('Bearer at-1');
					return makeResponse(200, {
						user: { id: 'u1', email: 'alice@example.com', plan: 'free' },
					});
				}
				return makeResponse(404, {});
			},
		});

		expect(manager.getStatus()).toBe('disconnected');
		const authorizeUrl = new URL(await manager.beginAuthorization());
		expect(manager.getStatus()).toBe('connecting');
		expect(authorizeUrl.origin + authorizeUrl.pathname).toBe('https://nicescribe.com/api/auth/oauth2/authorize');
		expect(authorizeUrl.searchParams.get('client_id')).toBe(OAUTH_CLIENT_ID);
		expect(authorizeUrl.searchParams.get('redirect_uri')).toBe('https://nicescribe.com/oauth/obsidian/callback');
		expect(authorizeUrl.searchParams.get('resource')).toBe('https://nicescribe.com/api/apps');
		expect(authorizeUrl.searchParams.get('code_challenge_method')).toBe('S256');

		const pending = storage.getPending()!;
		expect(pending).toBeTruthy();
		expect(authorizeUrl.searchParams.get('code_challenge')).toBe(await computePkceChallenge(pending.codeVerifier));

		// Mismatched state is ignored without clearing the active pending authorization.
		const mismatched = await manager.handleProtocolCallback({
			code: 'evil-code',
			state: 'wrong-state',
			iss: 'https://nicescribe.com/api/auth',
		});
		expect(mismatched.ignored).toBe(true);
		expect(manager.getStatus()).toBe('connecting');

		// Matching callback consumes pending state once, exchanges code, and stores tokens in SecretStorage.
		const result = await manager.handleProtocolCallback({
			code: 'auth-code-1',
			state: pending.state,
			iss: 'https://nicescribe.com/api/auth',
		});
		expect(result).toEqual({ ok: true, email: 'alice@example.com' });
		expect(storage.getPending()).toBeNull();
		expect(manager.getStatus()).toBe('connected');
		expect(manager.getAccountEmail()).toBe('alice@example.com');
		expect(storage.secrets.get(SECRET_STORAGE_KEY)).toContain('at-1');

		// Replaying the same callback after single-use consumption is ignored.
		const replay = await manager.handleProtocolCallback({
			code: 'auth-code-1',
			state: pending.state,
			iss: 'https://nicescribe.com/api/auth',
		});
		expect(replay.ignored).toBe(true);

		// Local disconnect clears device secretStorage without hitting the server.
		manager.disconnectLocal();
		expect(manager.getStatus()).toBe('disconnected');
		expect(storage.secrets.get(SECRET_STORAGE_KEY)).toBe('');
		expect(requests).toHaveLength(2);

		// Expired pending state (> 10 minutes) is rejected and cleared.
		const authUrl2 = new URL(await manager.beginAuthorization());
		nowMs += PENDING_AUTH_TTL_MS + 1;
		const expired = await manager.handleProtocolCallback({
			code: 'late-code',
			state: authUrl2.searchParams.get('state') ?? '',
		});
		expect(expired.ok).toBe(false);
		expect(storage.getPending()).toBeNull();
		expect(manager.getStatus()).toBe('disconnected');
	});

	it('serializes concurrent refreshes in a single flight and enters reconnect_required on invalid_grant or 401 disconnect', async () => {
		let nowMs = 1_700_000_000_000;
		const storage = createMemoryOAuthStorage();
		storage.adapter.setSecret(
			SECRET_STORAGE_KEY,
			JSON.stringify({
				accessToken: 'at-expiring',
				refreshToken: 'rt-1',
				expiresAt: nowMs + 10_000, // Within 60s margin -> proactive refresh
				accountEmail: 'alice@example.com',
			}),
		);

		let refreshCalls = 0;
		const manager = new NiceScribeOAuthManager({
			storage: storage.adapter,
			origin: 'https://nicescribe.com',
			now: () => nowMs,
			requester: async (req) => {
				if (req.url === 'https://nicescribe.com/api/auth/oauth2/token') {
					refreshCalls += 1;
					const body = new URLSearchParams(String(req.body));
					await new Promise((r) => setTimeout(r, 15));
					if (body.get('refresh_token') === 'rt-1') {
						return makeResponse(200, {
							access_token: 'at-2',
							refresh_token: 'rt-2',
							expires_in: 900,
						});
					}
					return makeResponse(400, { error: 'invalid_grant' });
				}
				return makeResponse(401, { error: { code: 'unauthorized' } });
			},
		});

		// Three parallel callers share a single refresh call so rt-1 is never reused.
		const [t1, t2, t3] = await Promise.all([
			manager.getAccessToken(),
			manager.getAccessToken(),
			manager.getAccessToken(),
		]);
		expect([t1, t2, t3]).toEqual(['at-2', 'at-2', 'at-2']);
		expect(refreshCalls).toBe(1);
		expect(manager.getSession()?.refreshToken).toBe('rt-2');

		// When Connected apps disconnects the user, resource returns 401 -> refresh returns invalid_grant -> reconnect_required & wipe.
		const client = new NiceScribeClient({
			auth: manager,
			baseUrl: 'https://nicescribe.com',
			requester: async () => makeResponse(401, { error: { code: 'unauthorized' } }),
		});
		await expect(client.listFolders()).rejects.toMatchObject({ status: 401, code: 'reconnect_required' });
		expect(manager.getStatus()).toBe('reconnect_required');
		expect(storage.secrets.get(SECRET_STORAGE_KEY)).toBe('');
	});
});

describe('note titles and names', () => {
	it('strips only supported audio and video extensions, in any case', () => {
		expect(stripMediaExtension('meeting.m4a')).toBe('meeting');
		expect(stripMediaExtension('Board call.MP4')).toBe('Board call');
		expect(stripMediaExtension('Interview.WaV')).toBe('Interview');
		expect(stripMediaExtension('Roadmap v1.2')).toBe('Roadmap v1.2');
		expect(stripMediaExtension('report.pdf')).toBe('report.pdf');
		expect(stripMediaExtension('.m4a')).toBe('.m4a');
		expect(stripMediaExtension('季度产品复盘会议')).toBe('季度产品复盘会议');
	});

	it('numbers duplicate note names the way Obsidian does', () => {
		const existing = new Set(['NiceScribe/Standup.md', 'NiceScribe/Standup 2.md']);
		const adapter = { exists: (path: string) => existing.has(path), normalize: (path: string) => path };
		const reserved = new Set<string>();
		expect(resolveUniquePath(adapter, 'NiceScribe', 'Fresh.md', reserved)).toBe('NiceScribe/Fresh.md');
		expect(resolveUniquePath(adapter, 'NiceScribe', 'Standup.md', reserved)).toBe('NiceScribe/Standup 3.md');
		// Paths reserved earlier in the same sync run count as taken.
		expect(resolveUniquePath(adapter, 'NiceScribe', 'Standup.md', reserved)).toBe('NiceScribe/Standup 4.md');
		expect(resolveUniquePath(adapter, '', 'Fresh.md', reserved)).toBe('Fresh.md');
		expect(resolveUniquePath(adapter, '', 'Fresh.md', reserved)).toBe('Fresh 2.md');
	});
});

describe('markdown formatting', () => {
	it('sanitizes filenames and expands templates safely', () => {
		expect(sanitizeFilename('Q4: Roadmap / [Draft] #1?')).toBe('Q4 Roadmap Draft 1');
		expect(formatTranscriptFilename('{{date}} - {{title}}', makeFile())).toBe(
			'2026-12-07 - Customer Interview Alex Q4.md',
		);
		expect(formatTranscriptFilename('{{title}}', makeFile({ name: 'Product Sync Multi-Speaker.m4a' }))).toBe(
			'Product Sync Multi-Speaker.md',
		);
		expect(formatTranscriptFilename('{{title}}', makeFile({ name: 'Board call.MP4' }))).toBe('Board call.md');
		expect(formatTranscriptFilename('{{title}}', makeFile({ name: 'Notes v2.final' }))).toBe('Notes v2.final.md');
		expect(formatClockTime(4000)).toBe('0:04');
		expect(formatClockTime(3_665_000)).toBe('1:01:05');
	});

	it('strips NiceScribe export header and renders frontmatter, summary, and transcript', () => {
		const rawExport = '# Customer Interview: Alex / Q4?\n\nSpeakers: Alex, Priya\n\n[0:04] **Alex:** Welcome.\n';
		expect(stripNiceScribeExportHeader(rawExport)).toBe('[0:04] **Alex:** Welcome.');

		const rendered = renderTranscriptNote({
			file: makeFile(),
			transcriptMarkdown: rawExport,
			aiState: {
				transcriptRev: 1,
				outputs: {
					summary: {
						id: 'ai-1',
						kind: 'summary',
						prompt: '',
						status: 'done',
						content: '- Key takeaway one\n- Key takeaway two',
						parts: 1,
						model: 'gpt',
						transcriptRev: 1,
						createdAt: '2026-12-07T05:15:00Z',
					},
				},
				asks: [],
				pending: [],
				history: [],
				usage: { used: 1, limit: 50 },
			},
			publicOrigin: 'https://nicescribe.com/',
			includeAiSummary: true,
		});

		const frontmatter = rendered.slice(0, rendered.indexOf('\n---\n', 4) + 5);
		expect(frontmatter).toBe(
			[
				'---',
				'duration: "00:42:00"',
				'speakers: 2',
				`transcribed: ${formatLocalDateTime('2026-12-07T05:10:00Z')}`,
				'url: "https://nicescribe.com/app/f/019a0000-0000-7000-8000-000000000001"',
				'tags:',
				'  - nicescribe',
				'---',
				'',
			].join('\n'),
		);
		for (const removed of ['source:', 'title:', 'language:', 'nicescribe_id:', 'duration_minutes:', 'transcribed_at:', 'nicescribe_url:']) {
			expect(frontmatter).not.toContain(removed);
		}
		expect(rendered).not.toContain('Transcribed with');
		// No H1: Obsidian shows the file name as the title.
		expect(rendered).not.toMatch(/^# /m);
		expect(rendered).toContain('---\n\n## Summary');
		expect(rendered).toContain('## Summary\n\n- Key takeaway one');
		expect(rendered).toContain('## Transcript\n\n[0:04] **Alex:** Welcome.');
		expect(rendered).not.toContain('Speakers: Alex, Priya');
	});
});

describe('transcription language options', () => {
	it('lists every supported language once with readable English names sorted by name', () => {
		const options = transcriptionLanguageOptions('en');
		expect(options.map((o) => o.value).sort()).toEqual([...TRANSCRIPTION_LANGUAGES].sort());
		const byValue = Object.fromEntries(options.map((o) => [o.value, o.label]));
		expect(byValue.zh).toBe('Chinese');
		expect(byValue.ja).toBe('Japanese');
		expect(byValue.jw).toBe('Javanese');
		const labels = options.map((o) => o.label);
		expect(labels).toEqual([...labels].sort(new Intl.Collator('en').compare));
	});

	it('restores the last chosen language and speaker option', () => {
		expect(rememberedLanguage('ja')).toBe('ja');
		expect(rememberedLanguage('')).toBe('');
		expect(rememberedSpeakers('auto')).toBe('auto');
		expect(rememberedSpeakers('4')).toBe('4');
		expect(DEFAULT_SETTINGS.lastLanguage).toBe('');
		expect(DEFAULT_SETTINGS.lastSpeakers).toBe('off');
	});

	it('falls back to Detect automatically / Off when the remembered value is no longer offered', () => {
		for (const stale of ['yue', 'english', 'EN', 42, null, undefined, {}]) {
			expect(rememberedLanguage(stale)).toBe('');
		}
		for (const stale of ['1', '9', 'on', 3, null, undefined]) {
			expect(rememberedSpeakers(stale)).toBe('off');
		}
	});
});

describe('note properties', () => {
	it('formats duration as zero-padded HH:MM:SS and omits empty values', () => {
		expect(formatDurationClock(65_000)).toBe('00:01:05');
		expect(formatDurationClock(3_665_400)).toBe('01:01:05');
		expect(formatDurationClock(400)).toBe('00:00:01');
		expect(formatDurationClock(null)).toBeNull();
		expect(formatDurationClock(0)).toBeNull();

		const rendered = renderTranscriptNote({
			file: makeFile({ durationMs: null, speakerCount: null }),
			transcriptMarkdown: '[0:00] Hi.',
			includeAiSummary: false,
		});
		expect(rendered).not.toContain('duration:');
		expect(rendered).not.toContain('speakers:');
	});

	it('writes transcribed as unquoted local YYYY-MM-DDTHH:mm so Obsidian auto-detects Date & time', () => {
		const local = new Date(2026, 11, 8, 21, 15, 28, 900);
		expect(formatLocalDateTime(local.toISOString())).toBe('2026-12-08T21:15');
		expect(formatLocalDateTime('not a date')).toBeNull();
		const rendered = renderTranscriptNote({
			file: makeFile({ completedAt: local.toISOString() }),
			transcriptMarkdown: '',
			includeAiSummary: false,
		});
		expect(rendered).toMatch(/\ntranscribed: 2026-12-08T21:15\n/);
	});

	it('never writes a loopback origin into the note url', () => {
		expect(publicNoteOrigin('http://localhost:3000')).toBe('https://nicescribe.com');
		expect(publicNoteOrigin('https://127.0.0.1:3000')).toBe('https://nicescribe.com');
		expect(publicNoteOrigin('https://staging.example.com/')).toBe('https://staging.example.com');
		const rendered = renderTranscriptNote({
			file: makeFile(),
			transcriptMarkdown: '',
			includeAiSummary: false,
			publicOrigin: 'http://localhost:3000',
		});
		expect(rendered).toContain('url: "https://nicescribe.com/app/f/019a0000-0000-7000-8000-000000000001"');
		expect(rendered).not.toContain('localhost');
	});

	it('reads the file id from the url path on any host', () => {
		const id = '019a0000-0000-7000-8000-000000000001';
		expect(niceScribeIdFromUrl(`https://nicescribe.com/app/f/${id}`)).toBe(id);
		expect(niceScribeIdFromUrl(`https://staging.example.com/app/f/${id}?t=12#x`)).toBe(id);
		expect(niceScribeIdFromUrl(`https://example.com/app/f/${id.toUpperCase()}/`)).toBe(id);
		expect(niceScribeIdFromUrl('https://nicescribe.com/app/f/not-a-uuid')).toBeNull();
		expect(niceScribeIdFromUrl(`https://nicescribe.com/app/folders/${id}`)).toBeNull();
		expect(niceScribeIdFromUrl('nicescribe.com/app/f/x')).toBeNull();
		expect(niceScribeIdFromFrontmatter({ url: `https://nicescribe.com/app/f/${id}` })).toBe(id);
	});

	it('still recognises notes imported with the legacy nicescribe_id / nicescribe_url properties', () => {
		const id = '019a0000-0000-7000-8000-000000000002';
		expect(niceScribeIdFromFrontmatter({ nicescribe_id: id, title: 'Old' })).toBe(id);
		expect(niceScribeIdFromFrontmatter({ nicescribe_url: `http://localhost:3000/app/f/${id}` })).toBe(id);
		expect(niceScribeIdFromFrontmatter({ url: 'https://example.com/unrelated', nicescribe_id: id })).toBe(id);
		expect(niceScribeIdFromFrontmatter({ title: 'Not from NiceScribe' })).toBeNull();
		expect(niceScribeIdFromFrontmatter(undefined)).toBeNull();
	});
});

describe('NiceScribeClient (requestUrl)', () => {
	it('validates public http(s) links and rejects malformed, local, or overly long URLs before calling the API', async () => {
		expect(isYouTubeVideoUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ')).toBe(true);
		expect(isPublicHttpUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ')).toBe(true);
		expect(isPublicHttpUrl('https://drive.google.com/file/d/abc123/view')).toBe(true);
		expect(isPublicHttpUrl('https://www.dropbox.com/scl/fi/abc/clip.mp3?dl=0')).toBe(true);
		expect(isPublicHttpUrl('https://example.com/podcast.mp3')).toBe(true);
		expect(isPublicHttpUrl('ftp://example.com/podcast.mp3')).toBe(false);
		expect(isPublicHttpUrl('http://localhost:3000/audio.mp3')).toBe(false);
		expect(isPublicHttpUrl('http://127.0.0.1/audio.mp3')).toBe(false);
		expect(isPublicHttpUrl(`https://example.com/${'a'.repeat(MAX_LINK_URL_LENGTH)}`)).toBe(false);
		expect(isMediaExtension('flv')).toBe(true);
		expect(isMediaExtension('rm')).toBe(true);
		expect(isMediaExtension('rmvb')).toBe(true);

		const requester = vi.fn();
		const client = new NiceScribeClient({ auth: staticAuth(), requester });
		await expect(
			client.createFileFromUrl({ url: 'ftp://example.com/podcast.mp3' }),
		).rejects.toMatchObject({ status: 400, code: 'unsupported_link' });
		await expect(
			client.createFileFromYouTubeUrl({ url: 'http://127.0.0.1/audio.mp3' }),
		).rejects.toMatchObject({ status: 400, code: 'unsupported_link' });
		expect(requester).not.toHaveBeenCalled();
	});

	it('enforces 100 MB audio cap locally before uploading and retries once on 429', async () => {
		const requester = vi.fn();
		const clientCap = new NiceScribeClient({ auth: staticAuth(), requester });
		const oversizedFake = { byteLength: MAX_AUDIO_UPLOAD_BYTES + 1 } as ArrayBuffer;
		await expect(
			clientCap.uploadAndTranscribe({
				name: 'huge.mp3',
				data: oversizedFake,
				contentType: 'audio/mpeg',
			}),
		).rejects.toMatchObject({ status: 400, code: 'file_too_large' });
		expect(requester).not.toHaveBeenCalled();

		let calls = 0;
		const sleepFn = vi.fn(async () => {});
		const retryRequester = vi.fn(async (_req: RequestUrlParam) => {
			calls += 1;
			if (calls === 1) {
				return makeResponse(429, { error: { code: 'rate_limited', message: 'Too many' } }, { 'Retry-After': '3' });
			}
			return makeResponse(200, { folders: [{ id: 'fld-1', name: 'Interviews', fileCount: 2 }] });
		});

		const client = new NiceScribeClient({
			auth: staticAuth(),
			requester: retryRequester,
			sleepFn,
		});

		const folders = await client.listFolders();
		expect(folders).toEqual([{ id: 'fld-1', name: 'Interviews', fileCount: 2 }]);
		expect(sleepFn).toHaveBeenCalledExactlyOnceWith(3000);
		expect(retryRequester).toHaveBeenCalledTimes(2);
	});

	it('throws NiceScribeApiError on 401 and returns null gracefully on 404 AI state', async () => {
		const client401 = new NiceScribeClient({
			auth: staticAuth('bad-jwt'),
			requester: async () => makeResponse(401, { error: { code: 'unauthorized' } }),
		});
		await expect(client401.getMe()).rejects.toBeInstanceOf(NiceScribeApiError);

		const client404 = new NiceScribeClient({
			auth: staticAuth(),
			requester: async () => makeResponse(404, { error: { code: 'not_found' } }),
		});
		expect(await client404.getFileAi('missing-id')).toBeNull();
	});

	it('uploads multi-part media via requestUrl without leaking auth headers to storage and submits transcription', async () => {
		const calls: RequestUrlParam[] = [];
		const uploadedParts: Uint8Array[] = [];
		const bytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
		const queued = makeFile({ id: 'file-up-1', status: 'queued' });

		const client = new NiceScribeClient({
			auth: staticAuth(),
			requester: async (req) => {
				calls.push(req);
				if (req.url.endsWith('/api/v1/uploads') && req.method === 'POST') {
					return makeResponse(201, {
						upload: {
							id: 'up-1',
							fileId: 'file-up-1',
							key: 'orig/u/file-up-1.m4a',
							partSize: 8,
							partCount: 2,
							expiresAt: '2026-12-09T00:00:00Z',
							status: 'initiated',
						},
					});
				}
				if (req.url.endsWith('/api/v1/uploads/up-1/parts')) {
					return makeResponse(200, {
						parts: [
							{ partNumber: 1, url: 'https://r2.example/part1' },
							{ partNumber: 2, url: 'https://r2.example/part2' },
						],
					});
				}
				if (req.url.startsWith('https://r2.example/') && req.method === 'PUT') {
					expect(req.headers).toBeUndefined();
					uploadedParts.push(new Uint8Array(req.body as ArrayBuffer));
					return makeResponse(200, '');
				}
				if (req.url.endsWith('/api/v1/uploads/up-1/complete')) {
					return makeResponse(200, { upload: { id: 'up-1', status: 'completed' } });
				}
				if (req.url.endsWith('/api/v1/files') && req.method === 'POST') {
					return makeResponse(201, { file: queued });
				}
				return makeResponse(404, {});
			},
		});

		const created = await client.uploadAndTranscribe({
			name: 'voice-memo.m4a',
			data: bytes.buffer,
			contentType: mimeTypeForExtension('m4a'),
			folderId: 'fld-1',
			options: { speakers: 'auto' },
		});

		expect(created.id).toBe('file-up-1');
		expect(isMediaExtension('m4a')).toBe(true);
		expect(isMediaExtension('md')).toBe(false);
		expect(uploadedParts).toHaveLength(2);
		expect(Array.from(uploadedParts[0] ?? [])).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
		expect(Array.from(uploadedParts[1] ?? [])).toEqual([9, 10, 11, 12]);
		expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
			'POST https://nicescribe.com/api/v1/uploads',
			'POST https://nicescribe.com/api/v1/uploads/up-1/parts',
			'PUT https://r2.example/part1',
			'PUT https://r2.example/part2',
			'POST https://nicescribe.com/api/v1/uploads/up-1/complete',
			'POST https://nicescribe.com/api/v1/files',
		]);
	});

	it('aborts upload on part failure and maps kill-switch 503 / quota_exceeded 402 errors cleanly', async () => {
		const methods: string[] = [];
		const failingUploadClient = new NiceScribeClient({
			auth: staticAuth(),
			requester: async (req) => {
				methods.push(`${req.method} ${req.url}`);
				if (req.url.endsWith('/api/v1/uploads')) {
					return makeResponse(201, {
						upload: {
							id: 'up-fail',
							fileId: 'f-1',
							key: 'orig/u/f.mp3',
							partSize: 10,
							partCount: 1,
							expiresAt: '2026-12-09T00:00:00Z',
							status: 'initiated',
						},
					});
				}
				if (req.url.endsWith('/parts')) {
					return makeResponse(200, { parts: [{ partNumber: 1, url: 'https://r2.example/bad' }] });
				}
				if (req.method === 'PUT') {
					return makeResponse(500, 'storage error');
				}
				if (req.method === 'DELETE') {
					return makeResponse(204, '');
				}
				return makeResponse(404, {});
			},
		});

		await expect(
			failingUploadClient.uploadAndTranscribe({
				name: 'clip.mp3',
				data: new Uint8Array([1, 2, 3]).buffer,
				contentType: 'audio/mpeg',
			}),
		).rejects.toMatchObject({ code: 'part_upload_failed', status: 500 });
		expect(methods).toContain('DELETE https://nicescribe.com/api/v1/uploads/up-fail');

		const disabledClient = new NiceScribeClient({
			auth: staticAuth(),
			requester: async () =>
				makeResponse(503, {
					error: { code: 'app_create_disabled', message: 'Temporarily disabled' },
				}),
		});
		await expect(
			disabledClient.createFileFromYouTubeUrl({ url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }),
		).rejects.toMatchObject({ status: 503, code: 'app_create_disabled' });
	});
});

describe('incremental vault sync', () => {
	it('skips existing notes without overwriting user edits, avoids filename collisions, and respects concurrency <= 2', async () => {
		const f1 = makeFile({ id: '019a0000-0000-7000-8000-000000000001', name: 'Weekly Sync' });
		const f2 = makeFile({ id: '019a0000-0000-7000-8000-000000000002', name: 'Weekly Sync' });
		const f3 = makeFile({ id: '019a0000-0000-7000-8000-000000000003', name: 'Weekly Sync' });

		const { adapter, files } = createMemoryVault({
			'NiceScribe/2026-12-07 - Weekly Sync.md': {
				content: '---\nnicescribe_id: "019a0000-0000-7000-8000-000000000001"\n---\nUser notes!',
				nicescribeId: f1.id,
			},
		});

		let active = 0;
		let peak = 0;

		const requester = vi.fn(async (req: RequestUrlParam) => {
			if (req.url.includes('/api/v1/files?')) {
				expect(req.url).toContain('view=uncategorized');
				expect(req.url).toContain('sort=createdAt');
				return makeResponse(200, {
					files: [f1, f2, f3],
					counts: { all: 3, ready: 3, processing: 0, failed: 0 },
					total: 3,
					page: 1,
					pageSize: 50,
					pageCount: 1,
				});
			}
			if (req.url.includes('/transcript')) {
				active += 1;
				peak = Math.max(peak, active);
				await new Promise((r) => setTimeout(r, 15));
				active -= 1;
				return makeResponse(200, '# Weekly Sync\n\n[0:00] Transcript line.');
			}
			if (req.url.includes('/ai')) {
				return makeResponse(200, {
					transcriptRev: 1,
					outputs: {},
					asks: [],
					pending: [],
					history: [],
					usage: { used: 0, limit: 50 },
				});
			}
			return makeResponse(404, {});
		});

		const client = new NiceScribeClient({ auth: staticAuth(), requester });
		const settings: NiceScribeSettings = {
			...DEFAULT_SETTINGS,
			folderFilter: UNCATEGORIZED_FOLDER_FILTER,
			overwriteExisting: false,
		};

		const result = await syncCompletedTranscripts({ client, adapter, settings });

		expect(result.synced).toBe(2);
		expect(result.skipped).toBe(1);
		expect(result.failed).toBe(0);
		expect(peak).toBeLessThanOrEqual(2);
		expect(files.get('NiceScribe/2026-12-07 - Weekly Sync.md')?.content).toContain('User notes!');
		expect(files.size).toBe(3);
	});

	it('updates existing note when overwriteExisting is enabled', async () => {
		const f1 = makeFile({ id: '019a0000-0000-7000-8000-000000000009', name: 'Board Call' });
		const { adapter, files } = createMemoryVault({
			'NiceScribe/2026-12-07 - Board Call.md': {
				content: '---\nnicescribe_id: "019a0000-0000-7000-8000-000000000009"\n---\nOld text',
				nicescribeId: f1.id,
			},
		});

		const client = new NiceScribeClient({
			auth: staticAuth(),
			requester: async (req) => {
				if (req.url.includes('/transcript')) {
					return makeResponse(200, '# Board Call\n\n[0:00] Fresh updated transcript.');
				}
				return makeResponse(200, {
					transcriptRev: 1,
					outputs: {},
					asks: [],
					pending: [],
					history: [],
					usage: { used: 0, limit: 50 },
				});
			},
		});

		const outcome = await importSingleTranscript({
			client,
			adapter,
			settings: { ...DEFAULT_SETTINGS, overwriteExisting: true },
			file: f1,
		});

		expect(outcome.action).toBe('updated');
		const migrated = files.get('NiceScribe/2026-12-07 - Board Call.md');
		expect(migrated?.content).toContain('Fresh updated transcript.');
		// Overwriting a legacy note migrates it to the new properties and keeps it indexed by url.
		expect(migrated?.content).toContain('url: "https://nicescribe.com/app/f/019a0000-0000-7000-8000-000000000009"');
		expect(migrated?.content).not.toContain('nicescribe_id:');
		expect(migrated?.nicescribeId).toBe(f1.id);
	});

	it('skips notes already imported in the new url format instead of duplicating them', async () => {
		const f1 = makeFile({ id: '019a0000-0000-7000-8000-00000000000a', name: 'Standup' });
		const content = renderTranscriptNote({ file: f1, transcriptMarkdown: '[0:00] Hi.', includeAiSummary: false });
		const { adapter, files } = createMemoryVault({ 'NiceScribe/Standup.md': { content } });
		expect(adapter.indexSyncedFiles().get(f1.id)).toBe('NiceScribe/Standup.md');

		const client = new NiceScribeClient({
			auth: staticAuth(),
			requester: async () => makeResponse(200, { files: [f1], total: 1, page: 1, pageSize: 50, pageCount: 1 }),
		});
		const result = await syncCompletedTranscripts({
			client,
			adapter,
			settings: { ...DEFAULT_SETTINGS, overwriteExisting: false },
		});
		expect(result).toMatchObject({ synced: 0, skipped: 1, failed: 0 });
		expect(files.size).toBe(1);
	});

	it('does not loop infinitely when an onChange listener re-subscribes during emitChange', async () => {
		const { adapter } = createMemoryOAuthStorage();
		const manager = new NiceScribeOAuthManager({ storage: adapter });
		let notifications = 0;
		let unsubscribe: (() => void) | null = null;

		const subscribe = () => {
			unsubscribe?.();
			unsubscribe = manager.onChange(() => {
				notifications += 1;
				if (notifications > 5) {
					throw new Error('Infinite emitChange loop detected');
				}
				subscribe();
			});
		};
		subscribe();

		await manager.beginAuthorization();
		expect(notifications).toBe(1);

		manager.cancelAuthorization();
		expect(notifications).toBe(2);
		unsubscribe?.();
	});
});

describe('transcription progress feedback', () => {
	const now = 1_000_000;
	const uploading: TranscriptionTask = {
		key: 'upload:a',
		fileId: null,
		name: 'meeting.m4a',
		phase: 'uploading',
		startedAt: now - 5_000,
	};
	const transcribing: TranscriptionTask = {
		key: 'f1',
		fileId: 'f1',
		name: 'meeting.m4a',
		phase: 'transcribing',
		startedAt: now - 72_000,
	};

	it('truncates long names by characters with an ellipsis', () => {
		expect(truncateName('meeting.m4a')).toBe('meeting.m4a');
		const exact = 'a'.repeat(MAX_STATUS_NAME_LENGTH);
		expect(truncateName(exact)).toBe(exact);
		const long = truncateName('Quarterly planning review with the whole team.m4a');
		expect(Array.from(long)).toHaveLength(MAX_STATUS_NAME_LENGTH);
		expect(long.endsWith('…')).toBe(true);
		const cjk = truncateName('季度产品复盘会议纪要与下阶段路线图讨论记录全文归档示例标题内容');
		expect(Array.from(cjk)).toHaveLength(MAX_STATUS_NAME_LENGTH);
		expect(cjk).toBe('季度产品复盘会议纪要与下阶段路线图讨论记录全文归档示例…');
	});

	it('formats elapsed time as m:ss', () => {
		expect(formatElapsed(0)).toBe('0:00');
		expect(formatElapsed(-500)).toBe('0:00');
		expect(formatElapsed(72_999)).toBe('1:12');
		expect(formatElapsed(3_725_000)).toBe('62:05');
	});

	it('builds the status bar text for one or many tasks', () => {
		expect(statusBarText([], now)).toBeNull();
		expect(statusBarText([uploading], now)).toBe('NiceScribe: uploading “meeting.m4a”');
		expect(statusBarText([transcribing], now)).toBe('NiceScribe: transcribing “meeting.m4a” · 1:12');
		expect(statusBarText([transcribing, { ...transcribing, key: 'f2', fileId: 'f2' }], now)).toBe(
			'NiceScribe: 2 transcribing',
		);
		expect(statusBarText([uploading, transcribing, { ...transcribing, key: 'f2' }], now)).toBe(
			'NiceScribe: 1 uploading, 2 transcribing',
		);
		expect(statusBarText([{ ...transcribing, name: 'x'.repeat(40) }], now)).toBe(
			`NiceScribe: transcribing “${'x'.repeat(27)}…” · 1:12`,
		);
	});

	it('builds menu rows and the status command text', () => {
		expect(statusRowText(uploading, now)).toBe('meeting.m4a — Uploading');
		expect(statusRowText(transcribing, now)).toBe('meeting.m4a — Transcribing · 1:12');
		expect(statusListText([], now)).toBe('NiceScribe: no transcriptions in progress.');
		expect(statusListText([uploading, transcribing], now)).toBe(
			'meeting.m4a — Uploading\nmeeting.m4a — Transcribing · 1:12',
		);
	});

	it('polls every 10 s for the first 3 minutes, then every 30 s', () => {
		expect(nextPollDelay(0)).toBe(10_000);
		expect(nextPollDelay(179_999)).toBe(10_000);
		expect(nextPollDelay(180_000)).toBe(30_000);
		expect(POLL_DEADLINE_MS).toBe(30 * 60_000);
	});

	it('maps start failures to user copy without raw error details', () => {
		expect(
			startFailureMessage(
				new NiceScribeApiError('raw', 409, 'transcription_in_progress'),
				'upload',
				'meeting.m4a',
			),
		).toBe('NiceScribe: your plan’s active transcription limit has been reached. Wait for one to finish and try again.');
		expect(
			startFailureMessage(
				new NiceScribeApiError('Playlists are not supported', 422, 'unsupported_link'),
				'link',
				'',
			),
		).toBe('NiceScribe: Playlists are not supported.');
		expect(
			startFailureMessage(
				new NiceScribeApiError('This link is private or unavailable', 422, 'link_unavailable'),
				'link',
				'',
			),
		).toBe('NiceScribe: This link is private or unavailable.');
		expect(startFailureMessage(new NiceScribeApiError('raw', 401, 'reconnect_required'), 'link', '')).toBe(
			'NiceScribe: your session expired. Reconnect in plugin settings.',
		);
		expect(
			startFailureMessage(new NiceScribeApiError('Media duration exceeds your plan', 402, 'too_long'), 'upload', 'a'),
		).toBe('NiceScribe: Media duration exceeds your plan.');
		expect(startFailureMessage(new NiceScribeApiError('  ', 402, 'quota_exceeded'), 'upload', 'a.m4a')).toBe(
			'NiceScribe: couldn’t transcribe “a.m4a”. Try again, or open it in NiceScribe for details.',
		);
		expect(startFailureMessage(new NiceScribeApiError('', 400, 'unsupported_link'), 'link', '')).toBe(
			'NiceScribe: couldn’t send the link. Check your connection and try again.',
		);
		expect(COPY.queuedNoImport('Talk')).toBe(
			'NiceScribe: transcribing “Talk”. Run “Sync completed transcripts” to import it when it’s ready.',
		);
		expect(startFailureMessage(new NiceScribeApiError('raw', 400, 'file_too_large'), 'upload', 'big.mp4')).toBe(
			'NiceScribe: “big.mp4” is too large. Audio can be up to 100 MB, video up to 500 MB.',
		);
		expect(
			startFailureMessage(
				new NiceScribeApiError('Monthly transcription quota exceeded.', 402, 'quota_exceeded'),
				'link',
				'',
			),
		).toBe('NiceScribe: Monthly transcription quota exceeded.');
		expect(startFailureMessage(new NiceScribeApiError('boom 500', 500, 'internal'), 'upload', 'a.m4a')).toBe(
			'NiceScribe: couldn’t upload “a.m4a”. Check your connection and try again.',
		);
		expect(startFailureMessage(new TypeError('Failed to fetch'), 'link', '')).toBe(
			'NiceScribe: couldn’t send the link. Check your connection and try again.',
		);
	});

	it('uses curly quotes in every Notice', () => {
		const samples = [
			COPY.uploading('a'),
			COPY.queued('a'),
			COPY.queuedNoImport('a'),
			COPY.done('a'),
			COPY.failUpload('a'),
			COPY.failLink(),
			COPY.failTranscribe('a'),
			COPY.tooLarge('a'),
			COPY.busy(),
			COPY.timeout('a'),
			COPY.reconnect('a'),
		];
		for (const text of samples) {
			expect(text).not.toMatch(/["']/);
		}
		expect(COPY.done('meeting.m4a')).toBe('NiceScribe: “meeting.m4a” is ready.');
	});

	it('restores only well-formed pending transcriptions', () => {
		expect(sanitizePendingTranscriptions(undefined)).toEqual([]);
		expect(
			sanitizePendingTranscriptions([
				{ fileId: 'f1', name: 'a.m4a', startedAt: 1 },
				{ fileId: '', name: 'b', startedAt: 1 },
				{ fileId: 'f3', name: 'c' },
				null,
				'x',
			]),
		).toEqual([{ fileId: 'f1', name: 'a.m4a', startedAt: 1 }]);
		expect(DEFAULT_SETTINGS.pendingTranscriptions).toEqual([]);
	});
});

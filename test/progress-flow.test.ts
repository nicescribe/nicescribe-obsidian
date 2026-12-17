import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface FakeNotice {
	message: string;
	duration: number | undefined;
	hidden: boolean;
}

const { notices, menus, platform, openedModals } = vi.hoisted(() => ({
	openedModals: [] as unknown[],
	notices: [] as FakeNotice[],
	menus: [] as { titles: string[]; disabled: boolean[]; clicks: (() => void)[] }[],
	platform: { isMobile: false },
}));

vi.mock('obsidian', () => {
	class Notice {
		private readonly record: FakeNotice;
		constructor(message: string | { textContent?: string; lines?: string[] }, duration?: number) {
			const text =
				typeof message === 'string' ? message : (message as { lines: string[] }).lines.join('\n');
			this.record = { message: text, duration, hidden: false };
			notices.push(this.record);
		}
		hide(): void {
			this.record.hidden = true;
		}
	}
	class Menu {
		private readonly entry = { titles: [] as string[], disabled: [] as boolean[], clicks: [] as (() => void)[] };
		addItem(cb: (item: unknown) => void): this {
			const index = this.entry.titles.length;
			this.entry.titles.push('');
			this.entry.disabled.push(false);
			this.entry.clicks.push(() => undefined);
			const item = {
				setTitle: (title: string) => {
					this.entry.titles[index] = title;
					return item;
				},
				setDisabled: (disabled: boolean) => {
					this.entry.disabled[index] = disabled;
					return item;
				},
				onClick: (fn: () => void) => {
					this.entry.clicks[index] = fn;
					return item;
				},
			};
			cb(item);
			return this;
		}
		showAtMouseEvent(): this {
			menus.push(this.entry);
			return this;
		}
	}
	class Plugin {
		app: unknown;
		private readonly cleanups: (() => void)[] = [];
		constructor(app: unknown) {
			this.app = app;
		}
		register(cb: () => void): void {
			this.cleanups.push(cb);
		}
	}
	class Base {
		app: unknown;
		constructor(app?: unknown) {
			this.app = app;
		}
		open(): void {
			openedModals.push(this);
		}
		update(): void {}
	}
	return {
		addIcon: () => undefined,
		normalizePath: (p: string) => p,
		requestUrl: vi.fn(),
		Menu,
		Notice,
		Platform: platform,
		Plugin,
		TFile: class TFile {},
		Modal: Base,
		FuzzySuggestModal: Base,
		SuggestModal: Base,
		PluginSettingTab: Base,
		Setting: Base,
		MarkdownView: Base,
	};
});

import { TFile } from 'obsidian';
import { NiceScribeApiError } from '../src/api';
import NiceScribePlugin from '../src/main';
import { TranscribeFormState } from '../src/transcribe-form';
import { NiceScribeTranscribeModal, runSubmission } from '../src/transcribe-modal';
import type { NiceScribeFile } from '../src/types';

class FakeStatusBarItem {
	text = '';
	hidden = false;
	classes: string[] = [];
	attrs: Record<string, string> = {};
	setText(text: string): void {
		this.text = text;
	}
	hide(): void {
		this.hidden = true;
	}
	show(): void {
		this.hidden = false;
	}
	addClass(cls: string): void {
		this.classes.push(cls);
	}
	setAttr(name: string, value: string): void {
		this.attrs[name] = value;
	}
}

function makeFile(id: string, name: string, status = 'processing'): NiceScribeFile {
	return {
		id,
		name,
		folderId: null,
		source: 'upload',
		mediaKind: 'audio',
		status,
		stage: null,
		progress: 0,
		durationMs: 8_000,
		sizeBytes: 100,
		language: null,
		noSpeech: false,
		warnings: [],
		speakerCount: null,
		createdAt: '2026-12-11T10:00:00.000Z',
		completedAt: null,
	};
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

interface Harness {
	plugin: NiceScribePlugin;
	statusBar: FakeStatusBarItem | null;
	statusBarCreated: boolean;
	commands: Record<string, () => void>;
	events: Record<string, (...args: unknown[]) => void>;
	propertyTypes: Record<string, string>;
	clicks: ((event: unknown) => void)[];
	layoutReady: (() => void)[];
	saved: unknown[];
	client: {
		uploadAndTranscribe: ReturnType<typeof vi.fn>;
		createFileFromYouTubeUrl: ReturnType<typeof vi.fn>;
		getFile: ReturnType<typeof vi.fn>;
	};
	opened: string[];
	imported: string[];
}

async function setup(stored: Record<string, unknown> | null = null): Promise<Harness> {
	const opened: string[] = [];
	const imported: string[] = [];
	const app = {
		workspace: {
			on: (name: string, cb: (...args: unknown[]) => void) => {
				harness.events[name] = cb;
				return {};
			},
			onLayoutReady: (fn: () => void) => harness.layoutReady.push(fn),
			getLeaf: () => ({ openFile: async (file: { path: string }) => void opened.push(file.path) }),
		},
		vault: {
			readBinary: async () => new ArrayBuffer(10),
			getAbstractFileByPath: (path: string) => Object.assign(new TFile(), { path }),
		},
		secretStorage: { getSecret: () => null, setSecret: () => undefined },
		loadLocalStorage: () => null,
		saveLocalStorage: () => undefined,
	};
	const plugin = new NiceScribePlugin(app as never, {} as never);
	const harness: Harness = {
		plugin,
		statusBar: null,
		statusBarCreated: false,
		commands: {},
		events: {},
		propertyTypes: {},
		clicks: [],
		layoutReady: [],
		saved: [],
		client: {
			uploadAndTranscribe: vi.fn(),
			createFileFromYouTubeUrl: vi.fn(),
			getFile: vi.fn(),
		},
		opened,
		imported,
	};
	const p = plugin as unknown as Record<string, unknown>;
	p.loadData = async () => stored;
	p.saveData = async (data: unknown) => void harness.saved.push(structuredClone(data));
	p.registerObsidianProtocolHandler = () => undefined;
	p.addRibbonIcon = () => undefined;
	p.addCommand = (command: { id: string; callback: () => void }) => {
		harness.commands[command.id] = command.callback;
	};
	p.registerEvent = () => undefined;
	p.addSettingTab = () => undefined;
	p.addStatusBarItem = () => {
		harness.statusBarCreated = true;
		harness.statusBar = new FakeStatusBarItem();
		return harness.statusBar;
	};
	p.registerDomEvent = (_el: unknown, _type: string, fn: (event: unknown) => void) => {
		harness.clicks.push(fn);
	};
	p.registerInterval = (id: number) => id;
	harness.propertyTypes = {};
	p.registerPropertyType = (name: string, type: string) => {
		harness.propertyTypes[name] = type;
	};

	await plugin.onload();

	p.oauth = {
		getStatus: () => 'connected',
		isConnected: () => true,
		origin: 'https://staging.example.com',
	};
	p.createClient = () => harness.client;
	p.importTranscriptById = async (id: string) => {
		imported.push(id);
		return { path: `NiceScribe/${id}.md`, created: true };
	};
	return harness;
}

function vaultFile(name: string, size = 1_000) {
	return Object.assign(new TFile(), {
		name,
		basename: name.replace(/\.[^.]+$/, ''),
		path: `media/${name}`,
		extension: name.split('.').pop() ?? '',
		stat: { size },
	}) as TFile;
}

const flush = async () => {
	for (let i = 0; i < 10; i += 1) {
		await Promise.resolve();
	}
};

describe('upload and transcription progress (plugin flow)', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-12-11T10:00:00.000Z'));
		(globalThis as unknown as { window: unknown }).window = globalThis;
		(globalThis as unknown as { createFragment: unknown }).createFragment = (
			cb: (fragment: { createDiv: (opts: { text: string }) => void }) => void,
		) => {
			const lines: string[] = [];
			cb({ createDiv: ({ text }) => void lines.push(text) });
			return { lines };
		};
		notices.length = 0;
		menus.length = 0;
		openedModals.length = 0;
		platform.isMobile = false;
		vi.spyOn(console, 'error').mockImplementation(() => undefined);
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it('keeps the upload Notice up, then tracks the transcription in the status bar until it is ready', async () => {
		const h = await setup();
		const bar = h.statusBar!;
		expect(bar.hidden).toBe(true);
		expect(bar.classes).toContain('mod-clickable');
		expect(bar.attrs['aria-label']).toBe('Show transcription status');

		const upload = deferred<NiceScribeFile>();
		h.client.uploadAndTranscribe.mockReturnValue(upload.promise);
		const done = h.plugin.transcribeVaultFile(vaultFile('meeting.m4a'));
		await flush();

		expect(notices[0]).toEqual({ message: 'NiceScribe: uploading “meeting”…', duration: 0, hidden: false });
		expect(bar.hidden).toBe(false);
		expect(bar.text).toBe('NiceScribe: uploading “meeting”');

		expect(h.client.uploadAndTranscribe.mock.calls[0]?.[0]).toMatchObject({
			name: 'meeting.m4a',
			displayName: 'meeting',
		});
		upload.resolve(makeFile('f1', 'meeting'));
		await done;

		expect(notices[0]?.hidden).toBe(true);
		expect(notices[1]).toEqual({
			message: 'NiceScribe: transcribing “meeting”. The note opens when it’s ready.',
			duration: 4_000,
			hidden: false,
		});
		expect(bar.text).toBe('NiceScribe: transcribing “meeting” · 0:00');
		expect(h.plugin.settings.pendingTranscriptions).toEqual([
			{ fileId: 'f1', name: 'meeting', startedAt: Date.now() },
		]);

		h.client.getFile.mockResolvedValue(makeFile('f1', 'meeting'));
		await vi.advanceTimersByTimeAsync(72_000);
		expect(bar.text).toBe('NiceScribe: transcribing “meeting” · 1:12');
		// 10 s cadence during the first 3 minutes.
		expect(h.client.getFile).toHaveBeenCalledTimes(7);

		// A link submitted meanwhile turns the bar into a count.
		h.client.createFileFromYouTubeUrl.mockResolvedValue(makeFile('f2', 'Talk'));
		await h.plugin.submitYouTubeTranscription({ url: 'https://youtu.be/x' });
		expect(notices.find((n) => n.message === 'NiceScribe: sending link…')).toMatchObject({
			duration: 0,
			hidden: true,
		});
		expect(bar.text).toBe('NiceScribe: 2 transcribing');

		h.clicks[0]?.({});
		expect(menus[0]?.titles).toEqual(['meeting — Transcribing · 1:12', 'Talk — Transcribing · 0:00']);
		const openSpy = vi.fn();
		(globalThis as unknown as { open: unknown }).open = openSpy;
		menus[0]?.clicks[1]?.();
		expect(openSpy).toHaveBeenCalledWith('https://staging.example.com/app/f/f2', '_blank', 'noopener');

		h.client.getFile.mockImplementation(async (id: string) =>
			makeFile(id, id === 'f1' ? 'meeting' : 'Talk', 'ready'),
		);
		await vi.advanceTimersByTimeAsync(10_000);

		expect(h.imported.sort()).toEqual(['f1', 'f2']);
		expect(notices.filter((n) => n.message.endsWith('is ready.'))).toEqual([
			{ message: 'NiceScribe: “meeting” is ready.', duration: 6_000, hidden: false },
			{ message: 'NiceScribe: “Talk” is ready.', duration: 6_000, hidden: false },
		]);
		expect(h.opened.sort()).toEqual(['NiceScribe/f1.md', 'NiceScribe/f2.md']);
		expect(bar.hidden).toBe(true);
		expect(h.plugin.settings.pendingTranscriptions).toEqual([]);
	});

	it('shows the 409 copy for 10 s and clears the status bar when the upload is refused', async () => {
		const h = await setup();
		h.client.uploadAndTranscribe.mockRejectedValue(
			new NiceScribeApiError('raw detail', 409, 'transcription_in_progress'),
		);
		await h.plugin.transcribeVaultFile(vaultFile('meeting.m4a'));
		expect(notices[0]?.hidden).toBe(true);
		expect(notices[1]).toEqual({
			message: 'NiceScribe: your plan’s active transcription limit has been reached. Wait for one to finish and try again.',
			duration: 10_000,
			hidden: false,
		});
		expect(notices.some((n) => n.message.includes('raw detail'))).toBe(false);
		expect(h.statusBar?.hidden).toBe(true);
	});

	it('shows the upload failure copy for network errors', async () => {
		const h = await setup();
		h.client.uploadAndTranscribe.mockRejectedValue(new TypeError('net::ERR_INTERNET_DISCONNECTED'));
		await h.plugin.transcribeVaultFile(vaultFile('meeting.m4a'));
		expect(notices[1]).toEqual({
			message: 'NiceScribe: couldn’t upload “meeting”. Check your connection and try again.',
			duration: 10_000,
			hidden: false,
		});
	});

	it('refuses oversized files with the size copy', async () => {
		const h = await setup();
		await h.plugin.transcribeVaultFile(vaultFile('big.m4a', 200 * 1024 * 1024));
		expect(notices).toEqual([
			{
				message: 'NiceScribe: “big” is too large. Audio can be up to 100 MB, video up to 500 MB.',
				duration: 10_000,
				hidden: false,
			},
		]);
		expect(h.client.uploadAndTranscribe).not.toHaveBeenCalled();
	});

	it('reports failed transcriptions and switches to a 30 s cadence after 3 minutes', async () => {
		const h = await setup();
		h.client.uploadAndTranscribe.mockResolvedValue(makeFile('f1', 'meeting'));
		h.client.getFile.mockResolvedValue(makeFile('f1', 'meeting'));
		await h.plugin.transcribeVaultFile(vaultFile('meeting.m4a'));
		await vi.advanceTimersByTimeAsync(180_000);
		const fastCalls = h.client.getFile.mock.calls.length;
		expect(fastCalls).toBe(18);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(h.client.getFile.mock.calls.length - fastCalls).toBeLessThanOrEqual(3);

		h.client.getFile.mockResolvedValue(makeFile('f1', 'meeting', 'failed'));
		await vi.advanceTimersByTimeAsync(30_000);
		expect(notices.at(-1)).toEqual({
			message: 'NiceScribe: couldn’t transcribe “meeting”. Try again, or open it in NiceScribe for details.',
			duration: 10_000,
			hidden: false,
		});
		expect(h.statusBar?.hidden).toBe(true);
	});

	it('gives up after 30 minutes with the timeout copy', async () => {
		const h = await setup();
		h.client.uploadAndTranscribe.mockResolvedValue(makeFile('f1', 'meeting'));
		h.client.getFile.mockResolvedValue(makeFile('f1', 'meeting'));
		await h.plugin.transcribeVaultFile(vaultFile('meeting.m4a'));
		await vi.advanceTimersByTimeAsync(31 * 60_000);
		expect(notices.at(-1)).toEqual({
			message: 'NiceScribe: “meeting” is taking longer than usual. It will be imported the next time you sync.',
			duration: 10_000,
			hidden: false,
		});
		expect(h.plugin.settings.pendingTranscriptions).toEqual([]);
		expect(h.statusBar?.hidden).toBe(true);
	});

	it('asks to reconnect when polling hits a 401', async () => {
		const h = await setup();
		h.client.uploadAndTranscribe.mockResolvedValue(makeFile('f1', 'meeting'));
		h.client.getFile.mockRejectedValue(new NiceScribeApiError('raw', 401, 'reconnect_required'));
		await h.plugin.transcribeVaultFile(vaultFile('meeting.m4a'));
		await vi.advanceTimersByTimeAsync(10_000);
		expect(notices.at(-1)).toEqual({
			message: 'NiceScribe: reconnect your account to finish importing “meeting”.',
			duration: 10_000,
			hidden: false,
		});
	});

	it('resumes saved transcriptions after a reload and drops expired ones', async () => {
		const now = new Date('2026-12-11T10:00:00.000Z').getTime();
		const h = await setup({
			pendingTranscriptions: [
				{ fileId: 'f1', name: 'meeting', startedAt: now - 60_000 },
				{ fileId: 'old', name: 'old.m4a', startedAt: now - 40 * 60_000 },
			],
		});
		h.client.getFile.mockResolvedValue(makeFile('f1', 'meeting', 'ready'));
		h.layoutReady.forEach((fn) => fn());
		await flush();
		await flush();
		expect(h.client.getFile).toHaveBeenCalledWith('f1');
		expect(h.client.getFile).not.toHaveBeenCalledWith('old');
		expect(h.imported).toEqual(['f1']);
		expect(h.plugin.settings.pendingTranscriptions).toEqual([]);
	});

	it('registers transcribed as a date and time property', async () => {
		const h = await setup();
		expect(h.propertyTypes).toEqual({ transcribed: 'datetime' });
	});

	it('skips the status bar on mobile and still answers the status command', async () => {
		platform.isMobile = true;
		const h = await setup();
		expect(h.statusBarCreated).toBe(false);

		h.commands['show-transcription-status']?.();
		expect(notices.at(-1)).toEqual({
			message: 'NiceScribe: no transcriptions in progress.',
			duration: 4_000,
			hidden: false,
		});

		h.client.uploadAndTranscribe.mockResolvedValue(makeFile('f1', 'meeting'));
		h.client.getFile.mockResolvedValue(makeFile('f1', 'meeting'));
		await h.plugin.transcribeVaultFile(vaultFile('meeting.m4a'));
		expect(notices.at(-1)?.duration).toBe(6_000);
		await vi.advanceTimersByTimeAsync(65_000);
		h.commands['show-transcription-status']?.();
		expect(notices.at(-1)).toEqual({
			message: 'meeting — Transcribing · 1:05',
			duration: 6_000,
			hidden: false,
		});
	});

	it('opens one Transcribe dialog from the command, remembering the last source', async () => {
		const h = await setup({ lastSource: 'file', lastLanguage: 'ja', lastSpeakers: '3' });
		expect(Object.keys(h.commands)).toContain('transcribe-link-or-file');
		expect(Object.keys(h.commands)).not.toContain('transcribe-url');
		expect(Object.keys(h.commands)).not.toContain('transcribe-vault-file');
		h.commands['transcribe-link-or-file']?.();
		const modal = openedModals.at(-1) as { state: TranscribeFormState };
		expect(modal).toBeInstanceOf(NiceScribeTranscribeModal);
		expect(modal.state.source).toBe('file');
		expect(modal.state.file).toBeNull();
		expect(modal.state.language).toBe('ja');
		expect(modal.state.speakers).toBe('3');
	});

	it('opens the dialog on File with the right-clicked file selected', async () => {
		const h = await setup({ lastSource: 'link' });
		const items: { title: string; click: () => void }[] = [];
		const fakeMenu = {
			addItem: (cb: (item: unknown) => void) => {
				const entry = { title: '', click: () => undefined };
				const item = {
					setTitle: (title: string) => ((entry.title = title), item),
					setIcon: () => item,
					onClick: (fn: () => void) => ((entry.click = fn), item),
				};
				cb(item);
				items.push(entry);
			},
		};
		const file = vaultFile('meeting.m4a', 12_400_000);
		h.events['file-menu']?.(fakeMenu, file);
		expect(items.map((item) => item.title)).toEqual(['Transcribe with NiceScribe']);
		items[0]?.click();
		expect(h.client.uploadAndTranscribe).not.toHaveBeenCalled();
		const modal = openedModals.at(-1) as { state: TranscribeFormState };
		expect(modal.state.source).toBe('file');
		expect(modal.state.file).toBe(file);
		expect(modal.state.fileRow().desc).toBe('meeting.m4a · 11.8 MB');
		expect(modal.state.canSubmit()).toBe(true);
	});

	it('uploads a vault file with the language and speakers chosen in the dialog', async () => {
		const h = await setup();
		h.client.uploadAndTranscribe.mockResolvedValue(makeFile('f1', 'meeting'));
		const file = vaultFile('meeting.m4a');
		(h.plugin.app as { vault: { getAbstractFileByPath: (p: string) => unknown } }).vault.getAbstractFileByPath =
			() => file;
		const state = new TranscribeFormState(h.plugin.settings, { file });
		state.language = 'de';
		state.speakers = '2';
		state.autoImport = false;
		await runSubmission(h.plugin, state.submission()!);
		expect(h.client.uploadAndTranscribe.mock.calls[0]?.[0].options).toEqual({
			language: 'de',
			speakers: 2,
			translate: false,
			restore_audio: false,
		});
		expect(notices.at(-1)?.message).toBe(
			'NiceScribe: transcribing “meeting”. Run “Sync completed transcripts” to import it when it’s ready.',
		);
		// Not imported automatically, so nothing is tracked in the status bar.
		expect(h.statusBar?.hidden).toBe(true);
		expect(h.plugin.settings.pendingTranscriptions).toEqual([]);
	});

	it('reports a refused link after the dialog has closed', async () => {
		const h = await setup();
		h.client.createFileFromYouTubeUrl.mockRejectedValue(
			new NiceScribeApiError('Monthly transcription quota exceeded', 402, 'quota_exceeded'),
		);
		const state = new TranscribeFormState(h.plugin.settings);
		state.url = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
		await runSubmission(h.plugin, state.submission()!);
		expect(notices.at(-1)).toEqual({
			message: 'NiceScribe: Monthly transcription quota exceeded.',
			duration: 10_000,
			hidden: false,
		});
	});
});

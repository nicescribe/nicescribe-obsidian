import { addIcon, Menu, Notice, Platform, Plugin, TFile, type ObsidianProtocolData } from 'obsidian';
import { NiceScribeApiError, NiceScribeClient } from './api';
import { createObsidianOAuthStorage, NiceScribeOAuthManager } from './oauth';
import { NiceScribeSearchModal } from './search-modal';
import { NiceScribeSettingTab } from './settings';
import {
	createObsidianVaultAdapter,
	importSingleTranscript,
	syncCompletedTranscripts,
	type ImportTranscriptResult,
} from './sync';
import { NiceScribeTranscribeModal } from './transcribe-modal';
import { FORM_COPY, rememberedSource } from './transcribe-form';
import {
	DEFAULT_SETTINGS,
	isMediaExtension,
	MAX_AUDIO_UPLOAD_BYTES,
	MAX_VIDEO_UPLOAD_BYTES,
	mediaKindForExtension,
	mimeTypeForExtension,
	OAUTH_PROTOCOL_ACTION,
	UNCATEGORIZED_FOLDER_FILTER,
	type NiceScribeFile,
	type NiceScribeSettings,
	type NiceScribeTranscriptionOptions,
} from './types';
import { rememberedLanguage, rememberedSpeakers } from './languages';
import {
	COPY,
	nextPollDelay,
	NOTICE_MS,
	POLL_DEADLINE_MS,
	sanitizePendingTranscriptions,
	startFailureMessage,
	statusBarText,
	statusListText,
	statusRowText,
	type PendingTranscription,
	type TranscriptionTask,
} from './progress';

const NICESCRIBE_ICON_ID = 'nicescribe-wave';
const NICESCRIBE_ICON_SVG =
	'<path d="M8.75 78.33c5.5-30.25 24.75-52.25 52.25-56.38 19.25-2.75 31.62 9.62 28.88 23.38-2.2 11-15.12 15.12-22.83 9.07-6.32-4.95-4.4-14.57 3.3-15.4M8.75 78.33h82.5" fill="none" stroke="currentColor" stroke-width="8.33" stroke-linecap="round" stroke-linejoin="round"/>';

export default class NiceScribePlugin extends Plugin {
	settings: NiceScribeSettings = { ...DEFAULT_SETTINGS };
	oauth!: NiceScribeOAuthManager;
	private isSyncing = false;
	private unloaded = false;
	/** In-progress uploads and transcriptions, keyed by NiceScribe file id (or a temporary upload key). */
	private tasks = new Map<string, TranscriptionTask>();
	private pollTimers = new Map<string, number>();
	private statusBarEl: HTMLElement | null = null;

	async onload(): Promise<void> {
		this.unloaded = false;
		await this.loadSettings();

		this.oauth = new NiceScribeOAuthManager({
			storage: createObsidianOAuthStorage(this.app),
		});

		this.registerObsidianProtocolHandler(OAUTH_PROTOCOL_ACTION, (params: ObsidianProtocolData) => {
			void this.handleOAuthCallback(params);
		});

		addIcon(NICESCRIBE_ICON_ID, NICESCRIBE_ICON_SVG);

		this.addRibbonIcon(NICESCRIBE_ICON_ID, 'Sync completed transcripts', () => {
			void this.runSync();
		});

		this.addCommand({
			id: 'sync-transcripts',
			name: 'Sync completed transcripts',
			callback: () => {
				void this.runSync();
			},
		});

		this.addCommand({
			id: 'search-and-import',
			name: 'Search and import transcript',
			callback: () => {
				if (!this.ensureConnectedNotice()) {
					return;
				}
				new NiceScribeSearchModal(this.app, this).open();
			},
		});

		this.addCommand({
			id: 'transcribe-link-or-file',
			name: FORM_COPY.command,
			callback: () => {
				this.openTranscribeModal();
			},
		});

		this.registerEvent(
			this.app.workspace.on('file-menu', (menu, file) => {
				if (!(file instanceof TFile) || !isMediaExtension(file.extension)) {
					return;
				}
				menu.addItem((item) => {
					item
						.setTitle(FORM_COPY.fileMenu)
						.setIcon(NICESCRIBE_ICON_ID)
						.onClick(() => {
							this.openTranscribeModal({ file });
						});
				});
			}),
		);

		this.addCommand({
			id: 'show-transcription-status',
			name: 'Show transcription status',
			callback: () => {
				this.showStatusNotice();
			},
		});

		if (!Platform.isMobile) {
			const statusBarEl = this.addStatusBarItem();
			statusBarEl.addClass('mod-clickable');
			statusBarEl.setAttr('aria-label', COPY.barTooltip);
			statusBarEl.setAttr('data-tooltip-position', 'top');
			statusBarEl.hide();
			this.registerDomEvent(statusBarEl, 'click', (event) => {
				this.showStatusMenu(event);
			});
			this.statusBarEl = statusBarEl;
			this.registerInterval(window.setInterval(() => this.renderStatusBar(), 1000));
		}

		this.addSettingTab(new NiceScribeSettingTab(this.app, this));

		// Show `transcribed` as a date and time instead of plain text (API available on newer Obsidian).
		if (typeof this.registerPropertyType === 'function') {
			this.registerPropertyType('transcribed', 'datetime');
		}

		this.app.workspace.onLayoutReady(() => {
			void this.resumePendingTranscriptions();
		});
	}

	onunload(): void {
		this.unloaded = true;
		for (const timer of this.pollTimers.values()) {
			window.clearTimeout(timer);
		}
		this.pollTimers.clear();
		this.tasks.clear();
		this.statusBarEl = null;
	}

	async loadSettings(): Promise<void> {
		const stored = (await this.loadData()) as (Partial<NiceScribeSettings> & Record<string, unknown>) | null;
		this.settings = {
			targetFolder: typeof stored?.targetFolder === 'string' ? stored.targetFolder : DEFAULT_SETTINGS.targetFolder,
			folderFilter: typeof stored?.folderFilter === 'string' ? stored.folderFilter : DEFAULT_SETTINGS.folderFilter,
			includeTimestamps:
				typeof stored?.includeTimestamps === 'boolean'
					? stored.includeTimestamps
					: DEFAULT_SETTINGS.includeTimestamps,
			includeSpeakerNames:
				typeof stored?.includeSpeakerNames === 'boolean'
					? stored.includeSpeakerNames
					: DEFAULT_SETTINGS.includeSpeakerNames,
			syncAiSummaries:
				typeof stored?.syncAiSummaries === 'boolean'
					? stored.syncAiSummaries
					: DEFAULT_SETTINGS.syncAiSummaries,
			filenameTemplate:
				typeof stored?.filenameTemplate === 'string'
					? stored.filenameTemplate
					: DEFAULT_SETTINGS.filenameTemplate,
			overwriteExisting:
				typeof stored?.overwriteExisting === 'boolean'
					? stored.overwriteExisting
					: DEFAULT_SETTINGS.overwriteExisting,
			syncedIds: {
				...(stored?.syncedIds && typeof stored.syncedIds === 'object' ? stored.syncedIds : {}),
			},
			lastLanguage: rememberedLanguage(stored?.lastLanguage),
			lastSpeakers: rememberedSpeakers(stored?.lastSpeakers),
			lastSource: rememberedSource(stored?.lastSource),
			pendingTranscriptions: sanitizePendingTranscriptions(stored?.pendingTranscriptions),
		};
		// Remove legacy PAT / custom baseUrl keys if migrating from an earlier preview build.
		if (stored && ('apiToken' in stored || 'baseUrl' in stored)) {
			await this.saveSettings();
		}
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
	}

	ensureConnectedNotice(): boolean {
		const status = this.oauth.getStatus();
		if (status === 'connected') {
			return true;
		}
		if (status === 'reconnect_required') {
			new Notice('Your NiceScribe session expired or was disconnected. Reconnect in plugin settings.');
			return false;
		}
		new Notice('Connect your NiceScribe account in plugin settings first.');
		return false;
	}

	async startOAuthConnect(): Promise<void> {
		const authorizeUrl = await this.oauth.beginAuthorization();
		window.open(authorizeUrl, '_blank', 'noopener');
	}

	cancelOAuthConnect(): void {
		this.oauth.cancelAuthorization();
	}

	disconnectAccount(): void {
		this.oauth.disconnectLocal();
		new Notice('Disconnected NiceScribe on this device.');
	}

	private async handleOAuthCallback(params: ObsidianProtocolData): Promise<void> {
		const normalized: Record<string, string | undefined> = {};
		for (const [key, value] of Object.entries(params)) {
			if (typeof value === 'string') {
				normalized[key] = value;
			}
		}
		const result = await this.oauth.handleProtocolCallback(normalized);
		if (result.ignored) {
			return;
		}
		if (result.ok) {
			new Notice(
				result.email
					? `Connected to NiceScribe as ${result.email}.`
					: 'Connected to NiceScribe.',
			);
			return;
		}
		if (result.cancelled) {
			new Notice('NiceScribe connection cancelled.');
			return;
		}
		new Notice(result.error ?? 'Could not connect to NiceScribe.');
	}

	createClient(): NiceScribeClient {
		return new NiceScribeClient({
			auth: this.oauth,
			baseUrl: this.oauth.origin,
		});
	}

	async importTranscriptById(fileId: string): Promise<ImportTranscriptResult> {
		const client = this.createClient();
		const file = await client.getFile(fileId);
		const adapter = createObsidianVaultAdapter(this.app);
		const outcome = await importSingleTranscript({
			client,
			adapter,
			settings: this.settings,
			file,
		});
		this.settings.syncedIds[file.id] = outcome.path;
		await this.saveSettings();
		return outcome;
	}

	private getDefaultDestinationFolderId(): string | undefined {
		const filter = this.settings.folderFilter.trim();
		if (!filter || filter === UNCATEGORIZED_FOLDER_FILTER) {
			return undefined;
		}
		return filter;
	}

	/**
	 * Sends a YouTube link to NiceScribe. Throws on failure so the dialog can stay open; the caller
	 * shows the failure Notice via `startFailureMessage`.
	 */
	async submitYouTubeTranscription(params: {
		url: string;
		name?: string;
		options?: Partial<NiceScribeTranscriptionOptions>;
		autoImport?: boolean;
	}): Promise<NiceScribeFile> {
		const sending = new Notice(COPY.sendingLink(), NOTICE_MS.sticky);
		let created: NiceScribeFile;
		try {
			const client = this.createClient();
			created = await client.createFileFromYouTubeUrl({
				url: params.url,
				name: params.name,
				folderId: this.getDefaultDestinationFolderId(),
				options: params.options,
			});
		} catch (error) {
			console.error('NiceScribe: sending link failed', error);
			throw error;
		} finally {
			sending.hide();
		}
		await this.beginTranscribing(created, params.autoImport !== false);
		return created;
	}

	/** Opens the Transcribe dialog; from the file menu it starts on File with that file chosen. */
	openTranscribeModal(preset?: { file?: TFile }): void {
		if (!this.ensureConnectedNotice()) {
			return;
		}
		new NiceScribeTranscribeModal(this.app, this, preset).open();
	}

	async transcribeVaultFile(
		file: TFile,
		params: { options?: Partial<NiceScribeTranscriptionOptions>; autoImport?: boolean } = {},
	): Promise<void> {
		if (!this.ensureConnectedNotice()) {
			return;
		}

		// Show the vault name without its extension (`meeting`, not `meeting.m4a`).
		const name = file.basename;
		const mediaKind = mediaKindForExtension(file.extension);
		const maxBytes = mediaKind === 'video' ? MAX_VIDEO_UPLOAD_BYTES : MAX_AUDIO_UPLOAD_BYTES;
		if (file.stat.size > maxBytes) {
			new Notice(COPY.tooLarge(name), NOTICE_MS.error);
			return;
		}

		const uploadKey = `upload:${file.path}:${Date.now()}`;
		this.setTask({ key: uploadKey, fileId: null, name, phase: 'uploading', startedAt: Date.now() });
		const uploading = new Notice(COPY.uploading(name), NOTICE_MS.sticky);
		let created: NiceScribeFile;
		try {
			const data = await this.app.vault.readBinary(file);
			const client = this.createClient();
			created = await client.uploadAndTranscribe({
				name: file.name,
				displayName: name,
				data,
				contentType: mimeTypeForExtension(file.extension),
				folderId: this.getDefaultDestinationFolderId(),
				options: params.options,
			});
		} catch (error) {
			console.error(`NiceScribe: uploading "${file.path}" failed`, error);
			new Notice(startFailureMessage(error, 'upload', name), NOTICE_MS.error);
			return;
		} finally {
			uploading.hide();
			this.deleteTask(uploadKey);
		}
		await this.beginTranscribing(created, params.autoImport !== false);
	}

	/** Announces a queued transcription and, when importing automatically, starts waiting for it. */
	private async beginTranscribing(file: NiceScribeFile, autoImport: boolean): Promise<void> {
		const queuedMs = Platform.isMobile ? NOTICE_MS.queuedMobile : NOTICE_MS.queuedDesktop;
		if (!autoImport) {
			new Notice(COPY.queuedNoImport(file.name), queuedMs);
			return;
		}
		new Notice(COPY.queued(file.name), queuedMs);
		const pending: PendingTranscription = { fileId: file.id, name: file.name, startedAt: Date.now() };
		this.settings.pendingTranscriptions = [
			...this.settings.pendingTranscriptions.filter((entry) => entry.fileId !== file.id),
			pending,
		];
		await this.saveSettings();
		this.watchTranscription(pending);
	}

	private watchTranscription(pending: PendingTranscription): void {
		this.setTask({
			key: pending.fileId,
			fileId: pending.fileId,
			name: pending.name,
			phase: 'transcribing',
			startedAt: pending.startedAt,
		});
		this.schedulePoll(pending.fileId);
	}

	/** Resumes waiting on transcriptions submitted before Obsidian was reloaded or restarted. */
	private async resumePendingTranscriptions(): Promise<void> {
		const pending = this.settings.pendingTranscriptions;
		if (pending.length === 0) {
			return;
		}
		const now = Date.now();
		// Past the deadline the next sync imports them, as the timeout Notice promised.
		const live = pending.filter((entry) => now - entry.startedAt < POLL_DEADLINE_MS);
		if (live.length !== pending.length) {
			this.settings.pendingTranscriptions = live;
			await this.saveSettings();
		}
		if (this.unloaded || !this.oauth.isConnected()) {
			return;
		}
		for (const entry of live) {
			if (this.tasks.has(entry.fileId)) {
				continue;
			}
			this.setTask({
				key: entry.fileId,
				fileId: entry.fileId,
				name: entry.name,
				phase: 'transcribing',
				startedAt: entry.startedAt,
			});
			void this.pollTranscription(entry.fileId);
		}
	}

	private schedulePoll(fileId: string): void {
		const task = this.tasks.get(fileId);
		if (this.unloaded || !task) {
			return;
		}
		const elapsed = Date.now() - task.startedAt;
		if (elapsed >= POLL_DEADLINE_MS) {
			void this.finishTranscription(fileId);
			new Notice(COPY.timeout(task.name), NOTICE_MS.error);
			return;
		}
		const timer = window.setTimeout(() => {
			this.pollTimers.delete(fileId);
			void this.pollTranscription(fileId);
		}, nextPollDelay(elapsed));
		this.pollTimers.set(fileId, timer);
	}

	private async pollTranscription(fileId: string): Promise<void> {
		const task = this.tasks.get(fileId);
		if (this.unloaded || !task) {
			return;
		}
		try {
			const client = this.createClient();
			const current = await client.getFile(fileId);
			if (this.unloaded) {
				return;
			}
			if (current.status === 'ready') {
				const outcome = await this.importTranscriptById(current.id);
				await this.finishTranscription(fileId);
				new Notice(COPY.done(current.name), NOTICE_MS.done);
				const target = this.app.vault.getAbstractFileByPath(outcome.path);
				if (target instanceof TFile) {
					await this.app.workspace.getLeaf(false).openFile(target);
				}
				return;
			}
			if (current.status === 'failed') {
				await this.finishTranscription(fileId);
				new Notice(COPY.failTranscribe(current.name || task.name), NOTICE_MS.error);
				return;
			}
			this.schedulePoll(fileId);
		} catch (error) {
			if (this.unloaded) {
				return;
			}
			console.error(`NiceScribe: checking transcription ${fileId} failed`, error);
			if (
				(error instanceof NiceScribeApiError && (error.status === 401 || error.code === 'reconnect_required')) ||
				!this.oauth.isConnected()
			) {
				await this.finishTranscription(fileId);
				new Notice(COPY.reconnect(task.name), NOTICE_MS.error);
				return;
			}
			if (error instanceof NiceScribeApiError && (error.status === 404 || error.status === 403)) {
				await this.finishTranscription(fileId);
				new Notice(COPY.failTranscribe(task.name), NOTICE_MS.error);
				return;
			}
			// Network hiccups and import retries: keep waiting until the deadline.
			this.schedulePoll(fileId);
		}
	}

	/** Stops waiting on a transcription: clears its timer, status bar entry and saved record. */
	private async finishTranscription(fileId: string): Promise<void> {
		const timer = this.pollTimers.get(fileId);
		if (timer !== undefined) {
			window.clearTimeout(timer);
			this.pollTimers.delete(fileId);
		}
		this.deleteTask(fileId);
		const remaining = this.settings.pendingTranscriptions.filter((entry) => entry.fileId !== fileId);
		if (remaining.length !== this.settings.pendingTranscriptions.length) {
			this.settings.pendingTranscriptions = remaining;
			await this.saveSettings();
		}
	}

	private setTask(task: TranscriptionTask): void {
		this.tasks.set(task.key, task);
		this.renderStatusBar();
	}

	private deleteTask(key: string): void {
		this.tasks.delete(key);
		this.renderStatusBar();
	}

	private renderStatusBar(): void {
		const el = this.statusBarEl;
		if (!el) {
			return;
		}
		const text = statusBarText([...this.tasks.values()], Date.now());
		if (text === null) {
			el.hide();
			return;
		}
		el.setText(text);
		el.show();
	}

	private showStatusMenu(event: MouseEvent): void {
		const tasks = [...this.tasks.values()];
		if (tasks.length === 0) {
			return;
		}
		const now = Date.now();
		const menu = new Menu();
		for (const task of tasks) {
			menu.addItem((item) => {
				item.setTitle(statusRowText(task, now));
				const fileId = task.fileId;
				if (fileId) {
					item.onClick(() => {
						window.open(this.fileWebUrl(fileId), '_blank', 'noopener');
					});
				} else {
					item.setDisabled(true);
				}
			});
		}
		menu.showAtMouseEvent(event);
	}

	private showStatusNotice(): void {
		const tasks = [...this.tasks.values()];
		if (tasks.length === 0) {
			new Notice(COPY.statusEmpty(), NOTICE_MS.statusEmpty);
			return;
		}
		const lines = statusListText(tasks, Date.now()).split('\n');
		new Notice(
			createFragment((fragment) => {
				for (const line of lines) {
					fragment.createDiv({ text: line });
				}
			}),
			NOTICE_MS.statusList,
		);
	}

	private fileWebUrl(fileId: string): string {
		return `${this.oauth.origin}/app/f/${encodeURIComponent(fileId)}`;
	}

	async runSync(): Promise<void> {
		if (this.isSyncing) {
			new Notice('A NiceScribe sync is already in progress.');
			return;
		}
		if (!this.ensureConnectedNotice()) {
			return;
		}

		this.isSyncing = true;
		new Notice('Syncing transcripts from NiceScribe...');

		try {
			const client = this.createClient();
			const adapter = createObsidianVaultAdapter(this.app);
			const result = await syncCompletedTranscripts({
				client,
				adapter,
				settings: this.settings,
			});

			this.settings.syncedIds = result.syncedIds;
			await this.saveSettings();

			const parts: string[] = [];
			if (result.synced > 0) {
				parts.push(`synced ${result.synced} new`);
			}
			if (result.updated > 0) {
				parts.push(`updated ${result.updated}`);
			}
			if (result.skipped > 0 && result.synced === 0 && result.updated === 0) {
				parts.push(`${result.skipped} already up to date`);
			}
			if (result.failed > 0) {
				parts.push(`${result.failed} failed`);
			}

			const summary = parts.length > 0 ? parts.join(', ') : 'no completed transcripts found';
			new Notice(`NiceScribe: ${summary}.`);
		} catch (error) {
			new Notice(
				`NiceScribe sync failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		} finally {
			this.isSyncing = false;
		}
	}
}

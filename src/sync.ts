import { normalizePath, TFile, type App } from 'obsidian';
import type { NiceScribeClient } from './api';
import { formatTranscriptFilename, niceScribeIdFromFrontmatter, renderTranscriptNote } from './markdown';
import type { NiceScribeFile, NiceScribeSettings } from './types';

export const MAX_SYNC_CONCURRENCY = 2;
export const MAX_SYNC_PAGES = 20;

export interface VaultFileRef {
	path: string;
}

export interface VaultSyncAdapter {
	normalize(path: string): string;
	ensureFolder(folderPath: string): Promise<void>;
	exists(path: string): boolean;
	indexSyncedFiles(): Map<string, string>;
	createFile(path: string, content: string): Promise<VaultFileRef>;
	modifyFile(path: string, content: string): Promise<VaultFileRef>;
}

export function normalizeVaultPath(raw: string): string {
	return raw
		.replace(/\\/g, '/')
		.replace(/\/+/g, '/')
		.replace(/^\/+|\/+$/g, '');
}

export function createObsidianVaultAdapter(app: App): VaultSyncAdapter {
	return {
		normalize(path: string): string {
			return normalizePath(path);
		},

		async ensureFolder(folderPath: string): Promise<void> {
			const clean = normalizePath(folderPath).replace(/^\/+|\/+$/g, '');
			if (!clean || clean === '.') {
				return;
			}
			const parts = clean.split('/').filter(Boolean);
			let current = '';
			for (const part of parts) {
				current = current ? `${current}/${part}` : part;
				const existing = app.vault.getAbstractFileByPath(current);
				if (!existing) {
					await app.vault.createFolder(current);
				}
			}
		},

		exists(path: string): boolean {
			return app.vault.getAbstractFileByPath(normalizePath(path)) !== null;
		},

		indexSyncedFiles(): Map<string, string> {
			const map = new Map<string, string>();
			for (const file of app.vault.getMarkdownFiles()) {
				const cache = app.metadataCache.getFileCache(file);
				const id = niceScribeIdFromFrontmatter(cache?.frontmatter);
				if (id) {
					map.set(id, file.path);
				}
			}
			return map;
		},

		async createFile(path: string, content: string): Promise<VaultFileRef> {
			const created = await app.vault.create(normalizePath(path), content);
			return { path: created.path };
		},

		async modifyFile(path: string, content: string): Promise<VaultFileRef> {
			const existing = app.vault.getAbstractFileByPath(normalizePath(path));
			if (existing instanceof TFile) {
				await app.vault.modify(existing, content);
				return { path: existing.path };
			}
			const created = await app.vault.create(normalizePath(path), content);
			return { path: created.path };
		},
	};
}

export interface SyncResult {
	synced: number;
	updated: number;
	skipped: number;
	failed: number;
	errors: string[];
	syncedIds: Record<string, string>;
}

function joinVaultPath(folder: string, filename: string): string {
	const cleanFolder = normalizeVaultPath(folder);
	if (!cleanFolder || cleanFolder === '.') {
		return filename;
	}
	return `${cleanFolder}/${filename}`;
}

/**
 * Picks a free note path, numbering duplicates the way Obsidian does (`Name.md`, `Name 2.md`,
 * `Name 3.md`, …). Whether a transcript was already imported is decided by the note's `url`
 * property, not its file name, so renamed notes are never imported twice.
 */
export function resolveUniquePath(
	adapter: Pick<VaultSyncAdapter, 'exists' | 'normalize'>,
	folder: string,
	filename: string,
	reservedPaths: Set<string>,
): string {
	const isFree = (path: string) => !adapter.exists(path) && !reservedPaths.has(path);
	const candidate = adapter.normalize(joinVaultPath(folder, filename));
	if (isFree(candidate)) {
		reservedPaths.add(candidate);
		return candidate;
	}

	const stem = filename.replace(/\.md$/i, '');
	for (let suffix = 2; suffix < 10_000; suffix += 1) {
		const numbered = adapter.normalize(joinVaultPath(folder, `${stem} ${suffix}.md`));
		if (isFree(numbered)) {
			reservedPaths.add(numbered);
			return numbered;
		}
	}
	throw new Error(`No free note name for "${stem}" in ${folder || 'the vault root'}.`);
}

async function runWithConcurrency<T>(
	items: T[],
	concurrency: number,
	worker: (item: T) => Promise<void>,
): Promise<void> {
	let cursor = 0;
	const workerCount = Math.min(Math.max(1, concurrency), items.length);
	const runners = Array.from({ length: workerCount }, async () => {
		while (cursor < items.length) {
			const index = cursor;
			cursor += 1;
			const item = items[index];
			if (item !== undefined) {
				await worker(item);
			}
		}
	});
	await Promise.all(runners);
}

export interface ImportTranscriptResult {
	path: string;
	action: 'created' | 'updated' | 'existing';
}

export async function importSingleTranscript(params: {
	client: NiceScribeClient;
	adapter: VaultSyncAdapter;
	settings: NiceScribeSettings;
	file: NiceScribeFile;
	forceOverwrite?: boolean;
	vaultIndex?: Map<string, string>;
	reservedPaths?: Set<string>;
}): Promise<ImportTranscriptResult> {
	const { client, adapter, settings, file, forceOverwrite = false } = params;
	const vaultIndex = params.vaultIndex ?? adapter.indexSyncedFiles();
	const reservedPaths = params.reservedPaths ?? new Set<string>();

	const existingPath =
		vaultIndex.get(file.id) ??
		(settings.syncedIds[file.id] && adapter.exists(settings.syncedIds[file.id] ?? '')
			? settings.syncedIds[file.id]
			: undefined);

	if (existingPath && !settings.overwriteExisting && !forceOverwrite) {
		return { path: existingPath, action: 'existing' };
	}

	const [transcriptMarkdown, aiState] = await Promise.all([
		client.getTranscriptMarkdown(file.id, {
			timestamps: settings.includeTimestamps,
			speakerNames: settings.includeSpeakerNames,
		}),
		settings.syncAiSummaries ? client.getFileAi(file.id) : Promise.resolve(null),
	]);

	const noteContent = renderTranscriptNote({
		file,
		transcriptMarkdown,
		aiState,
		includeAiSummary: settings.syncAiSummaries,
	});

	if (existingPath) {
		const modified = await adapter.modifyFile(existingPath, noteContent);
		return { path: modified.path, action: 'updated' };
	}

	const targetFolder = normalizeVaultPath(settings.targetFolder || 'NiceScribe');
	if (targetFolder) {
		await adapter.ensureFolder(targetFolder);
	}
	const filename = formatTranscriptFilename(settings.filenameTemplate, file);
	const targetPath = resolveUniquePath(adapter, targetFolder, filename, reservedPaths);
	const created = await adapter.createFile(targetPath, noteContent);
	vaultIndex.set(file.id, created.path);
	return { path: created.path, action: 'created' };
}

export async function syncCompletedTranscripts(params: {
	client: NiceScribeClient;
	adapter: VaultSyncAdapter;
	settings: NiceScribeSettings;
	concurrency?: number;
}): Promise<SyncResult> {
	const { client, adapter, settings, concurrency = MAX_SYNC_CONCURRENCY } = params;
	const vaultIndex = adapter.indexSyncedFiles();
	const syncedIds: Record<string, string> = { ...settings.syncedIds };

	// Prune stale cached paths that were removed from the vault and refresh moved paths.
	for (const [id, path] of Object.entries(syncedIds)) {
		const indexed = vaultIndex.get(id);
		if (indexed) {
			syncedIds[id] = indexed;
		} else if (!adapter.exists(path)) {
			delete syncedIds[id];
		}
	}
	for (const [id, path] of vaultIndex.entries()) {
		syncedIds[id] = path;
	}

	const readyFiles: NiceScribeFile[] = [];
	let page = 1;
	let pageCount = 1;
	while (page <= pageCount && page <= MAX_SYNC_PAGES) {
		const response = await client.listFiles({
			status: 'ready',
			folderFilter: settings.folderFilter || undefined,
			sort: 'createdAt',
			dir: 'desc',
			page,
		});
		const batch = Array.isArray(response.files) ? response.files : [];
		readyFiles.push(...batch.filter((file) => file.status === 'ready'));
		pageCount = typeof response.pageCount === 'number' ? response.pageCount : page;
		if (batch.length === 0) {
			break;
		}
		page += 1;
	}

	const toProcess: NiceScribeFile[] = [];
	let skipped = 0;

	for (const file of readyFiles) {
		const alreadyExists = Boolean(vaultIndex.get(file.id) || syncedIds[file.id]);
		if (alreadyExists && !settings.overwriteExisting) {
			skipped += 1;
		} else {
			toProcess.push(file);
		}
	}

	const reservedPaths = new Set<string>();
	let synced = 0;
	let updated = 0;
	let failed = 0;
	const errors: string[] = [];

	await runWithConcurrency(toProcess, Math.min(concurrency, MAX_SYNC_CONCURRENCY), async (file) => {
		try {
			const outcome = await importSingleTranscript({
				client,
				adapter,
				settings,
				file,
				vaultIndex,
				reservedPaths,
			});
			syncedIds[file.id] = outcome.path;
			if (outcome.action === 'created') {
				synced += 1;
			} else if (outcome.action === 'updated') {
				updated += 1;
			} else {
				skipped += 1;
			}
		} catch (error) {
			failed += 1;
			errors.push(`${file.name}: ${error instanceof Error ? error.message : String(error)}`);
		}
	});

	return {
		synced,
		updated,
		skipped,
		failed,
		errors,
		syncedIds,
	};
}

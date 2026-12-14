import { MarkdownView, Notice, SuggestModal, TFile, type App } from 'obsidian';
import { formatClockTime, formatDurationLabel } from './markdown';
import type NiceScribePlugin from './main';
import type { NiceScribeSearchFile, NiceScribeSearchHit } from './types';

interface SearchSuggestion {
	fileId: string;
	fileName: string;
	durationMs: number | null;
	hitCount: number;
	hit: NiceScribeSearchHit | null;
}

export class NiceScribeSearchModal extends SuggestModal<SearchSuggestion> {
	private readonly plugin: NiceScribePlugin;
	private requestSequence = 0;
	private debounceTimer: number | null = null;

	constructor(app: App, plugin: NiceScribePlugin) {
		super(app);
		this.plugin = plugin;
		this.setPlaceholder('Search NiceScribe transcripts...');
		this.setInstructions([
			{ command: '↑↓', purpose: 'navigate' },
			{ command: '↵', purpose: 'import and open transcript' },
			{ command: 'esc', purpose: 'dismiss' },
		]);
	}

	onClose(): void {
		if (this.debounceTimer !== null) {
			window.clearTimeout(this.debounceTimer);
			this.debounceTimer = null;
		}
		super.onClose();
	}

	getSuggestions(query: string): Promise<SearchSuggestion[]> {
		const trimmed = query.trim();
		if (!trimmed) {
			return Promise.resolve([]);
		}

		const seq = ++this.requestSequence;
		if (this.debounceTimer !== null) {
			window.clearTimeout(this.debounceTimer);
		}

		return new Promise((resolve) => {
			this.debounceTimer = window.setTimeout(() => {
				this.debounceTimer = null;
				void this.runSearch(trimmed, seq).then(resolve);
			}, 250);
		});
	}

	private async runSearch(query: string, seq: number): Promise<SearchSuggestion[]> {
		try {
			const client = this.plugin.createClient();
			const response = await client.search(query);
			if (seq !== this.requestSequence) {
				return [];
			}
			return this.flattenResults(response.files);
		} catch (error) {
			if (seq === this.requestSequence) {
				new Notice(
					`NiceScribe search failed: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			return [];
		}
	}

	private flattenResults(files: NiceScribeSearchFile[]): SearchSuggestion[] {
		const suggestions: SearchSuggestion[] = [];
		for (const item of files) {
			if (item.hits.length === 0) {
				suggestions.push({
					fileId: item.file.id,
					fileName: item.file.name,
					durationMs: item.file.durationMs,
					hitCount: item.hitCount,
					hit: null,
				});
			} else {
				for (const hit of item.hits.slice(0, 3)) {
					suggestions.push({
						fileId: item.file.id,
						fileName: item.file.name,
						durationMs: item.file.durationMs,
						hitCount: item.hitCount,
						hit,
					});
				}
			}
		}
		return suggestions;
	}

	renderSuggestion(item: SearchSuggestion, el: HTMLElement): void {
		const container = el.createDiv({ cls: 'nicescribe-search-item' });
		const header = container.createDiv({ cls: 'nicescribe-search-header' });
		header.createSpan({ cls: 'nicescribe-search-title', text: item.fileName });

		const metaParts: string[] = [];
		const duration = formatDurationLabel(item.durationMs);
		if (duration) {
			metaParts.push(duration);
		}
		if (item.hitCount > 0) {
			metaParts.push(item.hitCount === 1 ? '1 match' : `${item.hitCount} matches`);
		}
		if (metaParts.length > 0) {
			header.createSpan({ cls: 'nicescribe-search-meta', text: metaParts.join(' · ') });
		}

		if (item.hit) {
			const snippetEl = container.createDiv({ cls: 'nicescribe-search-snippet' });
			snippetEl.createSpan({
				cls: 'nicescribe-search-timestamp',
				text: `[${formatClockTime(item.hit.startMs)}]`,
			});
			if (item.hit.speakerName) {
				snippetEl.createSpan({ text: `${item.hit.speakerName}: ` });
			}
			if (item.hit.snippet.before) {
				snippetEl.createSpan({ text: item.hit.snippet.before });
			}
			if (item.hit.snippet.match) {
				snippetEl.createSpan({ cls: 'nicescribe-search-match', text: item.hit.snippet.match });
			}
			if (item.hit.snippet.after) {
				snippetEl.createSpan({ text: item.hit.snippet.after });
			}
		}
	}

	onChooseSuggestion(item: SearchSuggestion): void {
		void this.importAndOpen(item);
	}

	private async importAndOpen(item: SearchSuggestion): Promise<void> {
		try {
			const result = await this.plugin.importTranscriptById(item.fileId);
			const abstractFile = this.app.vault.getAbstractFileByPath(result.path);
			if (abstractFile instanceof TFile) {
				const leaf = this.app.workspace.getLeaf(false);
				await leaf.openFile(abstractFile);
				if (item.hit) {
					await this.scrollToTimestamp(abstractFile, item.hit.startMs);
				}
			}
			if (result.action === 'created') {
				new Notice(`Imported "${item.fileName}".`);
			} else if (result.action === 'updated') {
				new Notice(`Updated "${item.fileName}".`);
			} else {
				new Notice(`Opened existing note for "${item.fileName}".`);
			}
		} catch (error) {
			new Notice(
				`Failed to import transcript: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	private async scrollToTimestamp(file: TFile, startMs: number): Promise<void> {
		const targetStamp = `[${formatClockTime(startMs)}]`;
		const content = await this.app.vault.cachedRead(file);
		const lines = content.split('\n');
		const lineIndex = lines.findIndex((line) => line.includes(targetStamp));
		if (lineIndex < 0) {
			return;
		}
		const view = this.app.workspace.getActiveViewOfType(MarkdownView);
		if (view?.file?.path === file.path) {
			view.editor.setCursor({ line: lineIndex, ch: 0 });
			view.editor.scrollIntoView(
				{ from: { line: lineIndex, ch: 0 }, to: { line: lineIndex, ch: 0 } },
				true,
			);
		}
	}
}

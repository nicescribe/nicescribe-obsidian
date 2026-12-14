import { ButtonComponent, FuzzySuggestModal, Modal, Notice, Setting, TFile, type App } from 'obsidian';
import type NiceScribePlugin from './main';
import { transcriptionLanguageOptions } from './languages';
import { stripMediaExtension } from './markdown';
import { NOTICE_MS, startFailureMessage } from './progress';
import { FORM_COPY, TranscribeFormState, type TranscribeSubmission } from './transcribe-form';
import { isMediaExtension } from './types';

/** One dialog for YouTube links and vault files (see obsidian-unified-transcribe-modal.md). */
export class NiceScribeTranscribeModal extends Modal {
	private readonly plugin: NiceScribePlugin;
	private readonly state: TranscribeFormState;
	private sourceRowsEl: HTMLElement | null = null;
	private linkSetting: Setting | null = null;
	private fileSetting: Setting | null = null;
	private fileButton: ButtonComponent | null = null;
	private submitButton: ButtonComponent | null = null;

	constructor(app: App, plugin: NiceScribePlugin, preset?: { file?: TFile }) {
		super(app);
		this.plugin = plugin;
		this.state = new TranscribeFormState(plugin.settings, preset);
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		this.setTitle(FORM_COPY.title);

		new Setting(contentEl).setName(FORM_COPY.sourceName).addDropdown((dropdown) => {
			dropdown
				.addOption('link', FORM_COPY.sourceLink)
				.addOption('file', FORM_COPY.sourceFile)
				.setValue(this.state.source)
				.onChange((value) => {
					this.state.setSource(value === 'file' ? 'file' : 'link');
					this.renderSourceRows();
				});
		});

		this.sourceRowsEl = contentEl.createDiv();
		this.renderSourceRows();

		new Setting(contentEl)
			.setName('Language')
			.setDesc('The language spoken in the video. Detect automatically works for most recordings.')
			.addDropdown((dropdown) => {
				dropdown.addOption('', 'Detect automatically');
				for (const option of transcriptionLanguageOptions()) {
					dropdown.addOption(option.value, option.label);
				}
				dropdown.setValue(this.state.language).onChange((value) => {
					this.state.language = value;
				});
			});

		new Setting(contentEl)
			.setName('Speaker labels')
			.setDesc('Detect distinct speakers during transcription.')
			.addDropdown((dropdown) => {
				dropdown.addOption('off', 'Off');
				dropdown.addOption('auto', 'Auto-detect');
				for (let count = 2; count <= 8; count += 1) {
					dropdown.addOption(String(count), `${count} speakers`);
				}
				dropdown.setValue(this.state.speakers).onChange((value) => {
					this.state.speakers = value;
				});
			});

		new Setting(contentEl)
			.setName('Import note automatically')
			.setDesc('Create and open the transcript note in your vault as soon as NiceScribe finishes.')
			.addToggle((toggle) => {
				toggle.setValue(this.state.autoImport).onChange((value) => {
					this.state.autoImport = value;
				});
			});

		new Setting(contentEl)
			.addButton((button) => {
				button.setButtonText(FORM_COPY.cancel).onClick(() => {
					this.close();
				});
			})
			.addButton((button) => {
				this.submitButton = button;
				button
					.setButtonText(FORM_COPY.submit)
					.setCta()
					.onClick(() => {
						this.submit();
					});
			});

		this.scope.register([], 'Enter', (event) => {
			if (!this.state.canSubmit()) {
				return;
			}
			event.preventDefault();
			this.submit();
			return false;
		});

		this.updateSubmitState();
	}

	onClose(): void {
		this.contentEl.empty();
	}

	/** Redraws only the Link / File / Title rows; the shared rows keep their values. */
	private renderSourceRows(): void {
		const container = this.sourceRowsEl;
		if (!container) {
			return;
		}
		container.empty();
		this.linkSetting = null;
		this.fileSetting = null;
		this.fileButton = null;

		if (this.state.source === 'link') {
			this.linkSetting = new Setting(container).setName(FORM_COPY.linkName).addText((text) => {
				text
					.setPlaceholder(FORM_COPY.linkPlaceholder)
					.setValue(this.state.url)
					.onChange((value) => {
						this.state.url = value;
						this.updateLinkRow();
					});
				text.inputEl.addEventListener('blur', () => {
					this.state.linkTouched = true;
					this.updateLinkRow();
				});
				window.setTimeout(() => text.inputEl.focus(), 0);
			});
			this.updateLinkRow();

			new Setting(container)
				.setName(FORM_COPY.titleName)
				.setDesc(FORM_COPY.titleDesc)
				.addText((text) => {
					text
						.setPlaceholder(FORM_COPY.titlePlaceholder)
						.setValue(this.state.title)
						.onChange((value) => {
							this.state.title = value;
						});
				});
		} else {
			this.fileSetting = new Setting(container).setName(FORM_COPY.fileName).addButton((button) => {
				this.fileButton = button;
				button.onClick(() => {
					new NiceScribeMediaPickerModal(this.app, (file) => {
						this.state.file = file;
						this.updateFileRow();
					}).open();
				});
			});
			this.updateFileRow();
		}
		this.updateSubmitState();
	}

	private updateLinkRow(): void {
		if (!this.linkSetting) {
			return;
		}
		const row = this.state.linkRow();
		this.linkSetting.setDesc(row.desc);
		this.linkSetting.descEl.toggleClass('mod-warning', row.warning);
		this.updateSubmitState();
	}

	private updateFileRow(): void {
		if (!this.fileSetting) {
			return;
		}
		const row = this.state.fileRow();
		this.fileSetting.setDesc(row.desc);
		this.fileSetting.descEl.toggleClass('mod-warning', row.warning);
		this.fileButton?.setButtonText(row.button);
		this.updateSubmitState();
	}

	private updateSubmitState(): void {
		this.submitButton?.setDisabled(!this.state.canSubmit());
	}

	private submit(): void {
		const submission = this.state.submission();
		if (!submission) {
			return;
		}
		this.plugin.settings.lastSource = submission.source;
		this.plugin.settings.lastLanguage = this.state.language;
		this.plugin.settings.lastSpeakers = this.state.speakers;
		void this.plugin.saveSettings();
		this.close();
		void runSubmission(this.plugin, submission);
	}
}

/** Hands a dialog submission to the plugin; progress and failures are reported by Notices. */
export async function runSubmission(plugin: NiceScribePlugin, submission: TranscribeSubmission): Promise<void> {
	if (submission.source === 'file') {
		const file = plugin.app.vault.getAbstractFileByPath(submission.file.path);
		if (!(file instanceof TFile)) {
			new Notice(startFailureMessage(null, 'upload', stripMediaExtension(submission.file.name)), NOTICE_MS.error);
			return;
		}
		await plugin.transcribeVaultFile(file, { options: submission.options, autoImport: submission.autoImport });
		return;
	}
	try {
		await plugin.submitYouTubeTranscription({
			url: submission.url,
			name: submission.title,
			autoImport: submission.autoImport,
			options: submission.options,
		});
	} catch (error) {
		new Notice(startFailureMessage(error, 'link', submission.title ?? submission.url), NOTICE_MS.error);
	}
}

/** Picks an audio or video file from the vault for the Transcribe dialog; it never uploads. */
export class NiceScribeMediaPickerModal extends FuzzySuggestModal<TFile> {
	private readonly onPick: (file: TFile) => void;

	constructor(app: App, onPick: (file: TFile) => void) {
		super(app);
		this.onPick = onPick;
		this.setPlaceholder(FORM_COPY.pickerPlaceholder);
		this.emptyStateText = FORM_COPY.pickerEmpty;
	}

	getItems(): TFile[] {
		return this.app.vault
			.getFiles()
			.filter((file) => isMediaExtension(file.extension))
			.sort((a, b) => b.stat.mtime - a.stat.mtime);
	}

	getItemText(file: TFile): string {
		return file.path;
	}

	onChooseItem(file: TFile): void {
		this.onPick(file);
	}
}


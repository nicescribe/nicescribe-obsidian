import { PluginSettingTab, Setting, type App } from 'obsidian';
import type NiceScribePlugin from './main';
import { UNCATEGORIZED_FOLDER_FILTER, type NiceScribeFolder } from './types';

export class NiceScribeSettingTab extends PluginSettingTab {
	private readonly plugin: NiceScribePlugin;
	private cachedFolders: NiceScribeFolder[] = [];
	private statusMessage = '';
	private statusOk: boolean | null = null;
	private unsubscribeAuth: (() => void) | null = null;

	constructor(app: App, plugin: NiceScribePlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	hide(): void {
		this.unsubscribeAuth?.();
		this.unsubscribeAuth = null;
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();

		if (!this.unsubscribeAuth) {
			this.unsubscribeAuth = this.plugin.oauth.onChange(() => {
				this.display();
			});
		}

		const authStatus = this.plugin.oauth.getStatus();
		const accountEmail = this.plugin.oauth.getAccountEmail();

		const accountSetting = new Setting(containerEl).setName('Account');

		if (authStatus === 'disconnected') {
			accountSetting
				.setDesc('Connect your NiceScribe account to sync transcripts, upload vault media, and transcribe YouTube links.')
				.addButton((button) => {
					button
						.setButtonText('Connect')
						.setCta()
						.onClick(() => {
							void this.plugin.startOAuthConnect();
						});
				});
		} else if (authStatus === 'connecting') {
			accountSetting
				.setDesc('Finish signing in to NiceScribe in your browser, then return to Obsidian.')
				.addButton((button) => {
					button.setButtonText('Cancel').onClick(() => {
						this.plugin.cancelOAuthConnect();
					});
				});
		} else if (authStatus === 'connected') {
			const connectedDesc = createFragment((frag) => {
				frag.appendText(accountEmail ? `Connected as ${accountEmail}. ` : 'Connected to NiceScribe. ');
				frag.createEl('a', {
					text: 'Manage connected apps',
					href: `${this.plugin.oauth.origin}/app/account`,
				});
			});
			accountSetting.setDesc(connectedDesc).addButton((button) => {
				button.setButtonText('Disconnect').onClick(() => {
					this.cachedFolders = [];
					this.statusMessage = '';
					this.statusOk = null;
					this.plugin.disconnectAccount();
				});
			});
		} else {
			accountSetting
				.setDesc('Your NiceScribe session expired or was disconnected. Reconnect to continue syncing and transcribing.')
				.addButton((button) => {
					button
						.setButtonText('Reconnect')
						.setCta()
						.onClick(() => {
							void this.plugin.startOAuthConnect();
						});
				});
			accountSetting.descEl.addClass('nicescribe-status-warning');
		}

		if (this.statusMessage) {
			containerEl.createDiv({
				cls: `nicescribe-status ${this.statusOk ? 'is-success' : 'is-error'}`,
				text: this.statusMessage,
			});
		}

		new Setting(containerEl)
			.setName('Target folder')
			.setDesc('Vault folder where synced transcript notes are created.')
			.addText((text) =>
				text
					.setPlaceholder('NiceScribe')
					.setValue(this.plugin.settings.targetFolder)
					.onChange(async (value) => {
						this.plugin.settings.targetFolder = value.trim() || 'NiceScribe';
						await this.plugin.saveSettings();
					}),
			);

		new Setting(containerEl)
			.setName('Folder filter')
			.setDesc('Optionally restrict sync to a single NiceScribe folder.')
			.addDropdown((dropdown) => {
				dropdown.addOption('', 'All folders');
				dropdown.addOption(UNCATEGORIZED_FOLDER_FILTER, 'Uncategorized only');
				for (const folder of this.cachedFolders) {
					dropdown.addOption(folder.id, `${folder.name} (${folder.fileCount})`);
				}
				const current = this.plugin.settings.folderFilter;
				if (
					current &&
					current !== UNCATEGORIZED_FOLDER_FILTER &&
					!this.cachedFolders.some((folder) => folder.id === current)
				) {
					dropdown.addOption(current, `Folder ${current.slice(0, 8)}...`);
				}
				dropdown.setValue(current).onChange(async (value) => {
					this.plugin.settings.folderFilter = value;
					await this.plugin.saveSettings();
				});
			})
			.addExtraButton((button) => {
				button
					.setIcon('refresh-cw')
					.setTooltip('Refresh folder list')
					.onClick(async () => {
						try {
							const client = this.plugin.createClient();
							this.cachedFolders = await client.listFolders();
							this.statusOk = true;
							this.statusMessage = `Loaded ${this.cachedFolders.length} folders.`;
						} catch (error) {
							this.statusOk = false;
							this.statusMessage =
								error instanceof Error ? error.message : 'Could not load folders.';
						}
						this.display();
					});
			});

		new Setting(containerEl).setName('Transcripts').setHeading();

		new Setting(containerEl)
			.setName('Include timestamps')
			.setDesc('Include segment timestamps in synced transcripts.')
			.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.includeTimestamps).onChange(async (value) => {
					this.plugin.settings.includeTimestamps = value;
					await this.plugin.saveSettings();
				}),
			);

		new Setting(containerEl)
			.setName('Include speaker names')
			.setDesc('Include speaker labels when diarization is available.')
			.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.includeSpeakerNames).onChange(async (value) => {
					this.plugin.settings.includeSpeakerNames = value;
					await this.plugin.saveSettings();
				}),
			);

		new Setting(containerEl)
			.setName('Sync AI summaries')
			.setDesc('Include saved AI summaries at the top of each note when available.')
			.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.syncAiSummaries).onChange(async (value) => {
					this.plugin.settings.syncAiSummaries = value;
					await this.plugin.saveSettings();
				}),
			);

		new Setting(containerEl).setName('Notes').setHeading();

		new Setting(containerEl)
			.setName('Filename template')
			.setDesc('Supported placeholders: {{date}}, {{title}}, {{language}}, and {{id}}.')
			.addText((text) =>
				text
					.setPlaceholder('{{date}} - {{title}}')
					.setValue(this.plugin.settings.filenameTemplate)
					.onChange(async (value) => {
						this.plugin.settings.filenameTemplate = value.trim() || '{{date}} - {{title}}';
						await this.plugin.saveSettings();
					}),
			);

		new Setting(containerEl)
			.setName('Overwrite existing notes')
			.setDesc('Off by default to preserve manual edits and annotations in synced notes.')
			.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.overwriteExisting).onChange(async (value) => {
					this.plugin.settings.overwriteExisting = value;
					await this.plugin.saveSettings();
				}),
			);
	}
}

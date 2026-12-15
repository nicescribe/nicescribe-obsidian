import { Notice, PluginSettingTab, type App, type SettingDefinitionItem } from 'obsidian';
import type NiceScribePlugin from './main';
import {
	DEFAULT_SETTINGS,
	UNCATEGORIZED_FOLDER_FILTER,
	type NiceScribeFolder,
	type NiceScribeSettings,
} from './types';

const FOLDER_REFRESH_ERROR_COPY = 'Couldn’t load folders. Check your connection and try again.';
const FOLDER_REFRESH_NOTICE_COPY = 'NiceScribe: folders updated.';
const FOLDER_REFRESH_NOTICE_MS = 2_000;

export class NiceScribeSettingTab extends PluginSettingTab {
	private readonly plugin: NiceScribePlugin;
	private cachedFolders: NiceScribeFolder[] = [];
	private folderError = '';
	private isRefreshingFolders = false;

	constructor(app: App, plugin: NiceScribePlugin) {
		super(app, plugin);
		this.plugin = plugin;
		plugin.register(
			this.plugin.oauth.onChange(() => {
				if (this.plugin.oauth.getStatus() !== 'connected') {
					this.folderError = '';
				}
				this.update();
			}),
		);
	}

	override getControlValue(key: string): unknown {
		return this.plugin.settings[key as keyof NiceScribeSettings];
	}

	override async setControlValue(key: string, value: unknown): Promise<void> {
		switch (key) {
			case 'targetFolder':
				this.plugin.settings.targetFolder =
					typeof value === 'string' && value.trim() ? value.trim() : DEFAULT_SETTINGS.targetFolder;
				break;
			case 'filenameTemplate':
				this.plugin.settings.filenameTemplate =
					typeof value === 'string' && value.trim()
						? value.trim()
						: DEFAULT_SETTINGS.filenameTemplate;
				break;
			case 'includeTimestamps':
				if (typeof value === 'boolean') {
					this.plugin.settings.includeTimestamps = value;
				}
				break;
			case 'includeSpeakerNames':
				if (typeof value === 'boolean') {
					this.plugin.settings.includeSpeakerNames = value;
				}
				break;
			case 'syncAiSummaries':
				if (typeof value === 'boolean') {
					this.plugin.settings.syncAiSummaries = value;
				}
				break;
			case 'overwriteExisting':
				if (typeof value === 'boolean') {
					this.plugin.settings.overwriteExisting = value;
				}
				break;
			default:
				return;
		}
		await this.plugin.saveSettings();
	}

	override getSettingDefinitions(): SettingDefinitionItem[] {
		const authStatus = this.plugin.oauth.getStatus();
		const accountEmail = this.plugin.oauth.getAccountEmail();
		const isReconnectRequired = authStatus === 'reconnect_required';

		const accountDesc: string | DocumentFragment =
			authStatus === 'disconnected'
				? 'Connect your NiceScribe account to sync transcripts, upload vault media, and transcribe YouTube links.'
				: authStatus === 'connecting'
					? 'Finish signing in to NiceScribe in your browser, then return to Obsidian.'
					: authStatus === 'connected'
						? createFragment((frag) => {
								frag.appendText(
									accountEmail ? `Connected as ${accountEmail}. ` : 'Connected to NiceScribe. ',
								);
								frag.createEl('a', {
									text: 'Manage connected apps',
									href: `${this.plugin.oauth.origin}/app/account`,
								});
							})
						: 'Your NiceScribe session expired or was disconnected. Reconnect to continue syncing and transcribing.';

		return [
			{
				name: 'Account',
				desc: accountDesc,
				aliases: ['connect', 'disconnect', 'sign in', 'login', 'oauth'],
				render: (setting) => {
					setting.descEl.toggleClass('nicescribe-status-warning', isReconnectRequired);
					if (authStatus === 'disconnected') {
						setting.addButton((button) => {
							button
								.setButtonText('Connect')
								.setCta()
								.onClick(() => {
									void this.plugin.startOAuthConnect();
								});
						});
					} else if (authStatus === 'connecting') {
						setting.addButton((button) => {
							button.setButtonText('Cancel').onClick(() => {
								this.plugin.cancelOAuthConnect();
							});
						});
					} else if (authStatus === 'connected') {
						setting.addButton((button) => {
							button.setButtonText('Disconnect').onClick(() => {
								this.cachedFolders = [];
								this.folderError = '';
								this.plugin.disconnectAccount();
							});
						});
					} else {
						setting.addButton((button) => {
							button
								.setButtonText('Reconnect')
								.setCta()
								.onClick(() => {
									void this.plugin.startOAuthConnect();
								});
						});
					}
				},
			},
			{
				name: 'Target folder',
				desc: 'Vault folder where synced transcript notes are created.',
				control: {
					type: 'text',
					key: 'targetFolder',
					placeholder: DEFAULT_SETTINGS.targetFolder,
					defaultValue: DEFAULT_SETTINGS.targetFolder,
				},
			},
			{
				name: 'Folder filter',
				desc: 'Optionally restrict sync to a single NiceScribe folder.',
				render: (setting) => {
					if (this.folderError && !isReconnectRequired) {
						setting.descEl.createDiv({
							cls: 'nicescribe-status mod-warning',
							text: this.folderError,
						});
					}
					setting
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
							dropdown
								.setValue(current)
								.setDisabled(isReconnectRequired)
								.onChange(async (value) => {
									this.plugin.settings.folderFilter = value;
									await this.plugin.saveSettings();
								});
						})
						.addExtraButton((button) => {
							button.extraSettingsEl?.addClass('nicescribe-refresh-button');
							button
								.setIcon('refresh-cw')
								.setTooltip('Refresh folder list')
								.setDisabled(isReconnectRequired || this.isRefreshingFolders)
								.onClick(async () => {
									if (this.isRefreshingFolders || this.plugin.oauth.getStatus() === 'reconnect_required') {
										return;
									}
									this.isRefreshingFolders = true;
									this.folderError = '';
									this.update();
									try {
										const client = this.plugin.createClient();
										this.cachedFolders = await client.listFolders();
										new Notice(FOLDER_REFRESH_NOTICE_COPY, FOLDER_REFRESH_NOTICE_MS);
									} catch {
										if (this.plugin.oauth.getStatus() === 'reconnect_required') {
											this.folderError = '';
										} else {
											this.folderError = FOLDER_REFRESH_ERROR_COPY;
										}
									} finally {
										this.isRefreshingFolders = false;
										this.update();
									}
								});
						});
				},
			},
			{
				type: 'group',
				heading: 'Transcripts',
				items: [
					{
						name: 'Include timestamps',
						desc: 'Include segment timestamps in synced transcripts.',
						control: {
							type: 'toggle',
							key: 'includeTimestamps',
							defaultValue: DEFAULT_SETTINGS.includeTimestamps,
						},
					},
					{
						name: 'Include speaker names',
						desc: 'Include speaker labels when diarization is available.',
						control: {
							type: 'toggle',
							key: 'includeSpeakerNames',
							defaultValue: DEFAULT_SETTINGS.includeSpeakerNames,
						},
					},
					{
						name: 'Sync AI summaries',
						desc: 'Include saved AI summaries at the top of each note when available.',
						control: {
							type: 'toggle',
							key: 'syncAiSummaries',
							defaultValue: DEFAULT_SETTINGS.syncAiSummaries,
						},
					},
				],
			},
			{
				type: 'group',
				heading: 'Notes',
				items: [
					{
						name: 'Filename template',
						desc: 'Supported placeholders: {{date}}, {{title}}, {{language}}, and {{id}}.',
						control: {
							type: 'text',
							key: 'filenameTemplate',
							placeholder: DEFAULT_SETTINGS.filenameTemplate,
							defaultValue: DEFAULT_SETTINGS.filenameTemplate,
						},
					},
					{
						name: 'Overwrite existing notes',
						desc: 'Off by default to preserve manual edits and annotations in synced notes.',
						control: {
							type: 'toggle',
							key: 'overwriteExisting',
							defaultValue: DEFAULT_SETTINGS.overwriteExisting,
						},
					},
				],
			},
		];
	}
}

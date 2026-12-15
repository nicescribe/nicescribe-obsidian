import { beforeEach, describe, expect, it, vi } from 'vitest';

const { notices } = vi.hoisted(() => ({
	notices: [] as Array<{ message: string; duration?: number }>,
}));

vi.mock('obsidian', () => {
	class Notice {
		constructor(message: string, duration?: number) {
			notices.push({ message, duration });
		}
	}
	class PluginSettingTab {
		app: unknown;
		plugin: unknown;
		updateCount = 0;
		constructor(app: unknown, plugin: unknown) {
			this.app = app;
			this.plugin = plugin;
		}
		update(): void {
			this.updateCount += 1;
		}
		getControlValue(): unknown {
			return undefined;
		}
		setControlValue(): void {}
		getSettingDefinitions(): unknown[] {
			return [];
		}
	}
	return { Notice, PluginSettingTab };
});

import type { SettingDefinitionGroup, SettingDefinitionRender } from 'obsidian';
import { NiceScribeSettingTab } from '../src/settings';
import { DEFAULT_SETTINGS, UNCATEGORIZED_FOLDER_FILTER, type NiceScribeSettings } from '../src/types';

function installCreateFragmentStub(): void {
	(globalThis as unknown as { createFragment: (cb: (frag: unknown) => void) => unknown }).createFragment = (cb) => {
		const parts: string[] = [];
		const links: Array<{ text: string; href: string }> = [];
		const frag = {
			appendText(text: string) {
				parts.push(text);
			},
			createEl(_tag: string, opts: { text: string; href: string }) {
				links.push(opts);
				parts.push(opts.text);
				return opts;
			},
			get textContent() {
				return parts.join('');
			},
			links,
		};
		cb(frag);
		return frag;
	};
}

function makePlugin(authStatus: 'disconnected' | 'connecting' | 'connected' | 'reconnect_required' = 'disconnected') {
	let status = authStatus;
	const listeners = new Set<() => void>();
	const cleanups: (() => void)[] = [];
	const settings: NiceScribeSettings = { ...DEFAULT_SETTINGS, syncedIds: {}, pendingTranscriptions: [] };
	const saveSettings = vi.fn(async () => undefined);
	const listFolders = vi.fn(async () => [{ id: 'fld-1', name: 'Interviews', fileCount: 3 }]);
	const plugin = {
		settings,
		saveSettings,
		register: vi.fn((cb: () => void) => cleanups.push(cb)),
		startOAuthConnect: vi.fn(async () => undefined),
		cancelOAuthConnect: vi.fn(),
		disconnectAccount: vi.fn(() => {
			status = 'disconnected';
			for (const fn of [...listeners]) fn();
		}),
		createClient: vi.fn(() => ({ listFolders })),
		oauth: {
			origin: 'https://nicescribe.com',
			getStatus: () => status,
			getAccountEmail: () => (status === 'connected' ? 'alice@example.com' : null),
			onChange: (fn: () => void) => {
				listeners.add(fn);
				return () => listeners.delete(fn);
			},
		},
	};
	return {
		plugin,
		cleanups,
		listFolders,
		setStatus(next: typeof status) {
			status = next;
			for (const fn of [...listeners]) fn();
		},
	};
}

function renderFolderFilterRow(tab: NiceScribeSettingTab) {
	const folderDef = tab.getSettingDefinitions()[2] as SettingDefinitionRender;
	const options: Record<string, string> = {};
	const descDivs: Array<{ cls: string; text: string }> = [];
	let dropdownDisabled = false;
	let buttonDisabled = false;
	let onRefresh: (() => Promise<void>) | null = null;
	const setting = {
		descEl: {
			createDiv: (opts: { cls: string; text: string }) => {
				descDivs.push(opts);
			},
		},
		addDropdown(cb: (dropdown: unknown) => void) {
			const dropdown = {
				addOption(value: string, label: string) {
					options[value] = label;
					return dropdown;
				},
				setValue() {
					return dropdown;
				},
				setDisabled(disabled: boolean) {
					dropdownDisabled = disabled;
					return dropdown;
				},
				onChange() {
					return dropdown;
				},
			};
			cb(dropdown);
			return setting;
		},
		addExtraButton(cb: (button: unknown) => void) {
			const button = {
				setIcon: () => button,
				setTooltip: () => button,
				setDisabled(disabled: boolean) {
					buttonDisabled = disabled;
					return button;
				},
				onClick: (fn: () => Promise<void>) => {
					onRefresh = fn;
					return button;
				},
			};
			cb(button);
			return setting;
		},
	};
	folderDef.render(setting as never, {} as never);
	return { options, descDivs, dropdownDisabled, buttonDisabled, onRefresh };
}

describe('NiceScribeSettingTab (declarative settings API)', () => {
	beforeEach(() => {
		notices.length = 0;
		installCreateFragmentStub();
	});

	it('defines declarative top-level settings and Transcripts / Notes groups without display()', () => {
		const { plugin } = makePlugin('connected');
		const tab = new NiceScribeSettingTab({} as never, plugin as never);

		expect(Object.prototype.hasOwnProperty.call(NiceScribeSettingTab.prototype, 'display')).toBe(false);

		const defs = tab.getSettingDefinitions();
		expect(defs).toHaveLength(5);

		const [account, targetFolder, folderFilter, transcriptsGroup, notesGroup] = defs;
		expect((account as SettingDefinitionRender).name).toBe('Account');
		expect(((account as SettingDefinitionRender).desc as unknown as { textContent: string }).textContent).toBe(
			'Connected as alice@example.com. Manage connected apps',
		);
		expect(targetFolder).toMatchObject({
			name: 'Target folder',
			control: { type: 'text', key: 'targetFolder', defaultValue: 'NiceScribe' },
		});
		expect((folderFilter as SettingDefinitionRender).name).toBe('Folder filter');

		expect(transcriptsGroup).toMatchObject({
			type: 'group',
			heading: 'Transcripts',
		});
		expect((transcriptsGroup as SettingDefinitionGroup).items?.map((item) => item.name)).toEqual([
			'Include timestamps',
			'Include speaker names',
			'Sync AI summaries',
		]);

		expect(notesGroup).toMatchObject({
			type: 'group',
			heading: 'Notes',
		});
		expect((notesGroup as SettingDefinitionGroup).items?.map((item) => item.name)).toEqual([
			'Filename template',
			'Overwrite existing notes',
		]);
	});

	it('subscribes to OAuth changes via plugin.register and calls update()', () => {
		const { plugin, cleanups, setStatus } = makePlugin('disconnected');
		const tab = new NiceScribeSettingTab({} as never, plugin as never) as NiceScribeSettingTab & {
			updateCount: number;
		};

		expect(plugin.register).toHaveBeenCalledTimes(1);
		expect(tab.updateCount).toBe(0);

		setStatus('connecting');
		expect(tab.updateCount).toBe(1);

		cleanups[0]?.();
		setStatus('connected');
		expect(tab.updateCount).toBe(1);
	});

	it('reads and persists trimmed/fallback values via getControlValue and setControlValue', async () => {
		const { plugin } = makePlugin('connected');
		const tab = new NiceScribeSettingTab({} as never, plugin as never);

		expect(tab.getControlValue('targetFolder')).toBe('NiceScribe');
		await tab.setControlValue('targetFolder', '  Meetings  ');
		expect(plugin.settings.targetFolder).toBe('Meetings');

		await tab.setControlValue('targetFolder', '   ');
		expect(plugin.settings.targetFolder).toBe('NiceScribe');

		await tab.setControlValue('filenameTemplate', '   ');
		expect(plugin.settings.filenameTemplate).toBe('{{date}} - {{title}}');

		await tab.setControlValue('includeTimestamps', false);
		expect(plugin.settings.includeTimestamps).toBe(false);
		expect(plugin.saveSettings).toHaveBeenCalledTimes(4);
	});

	it('updates folder options silently on success (2s Notice, no persistent text) and disables refresh while in-flight', async () => {
		let resolveFolders!: (value: Array<{ id: string; name: string; fileCount: number }>) => void;
		const { plugin, listFolders } = makePlugin('connected');
		listFolders.mockImplementation(
			() =>
				new Promise((resolve) => {
					resolveFolders = resolve;
				}),
		);
		const tab = new NiceScribeSettingTab({} as never, plugin as never) as NiceScribeSettingTab & {
			updateCount: number;
		};

		const initial = renderFolderFilterRow(tab);
		expect(initial.options['']).toBe('All folders');
		expect(initial.options[UNCATEGORIZED_FOLDER_FILTER]).toBe('Uncategorized only');
		expect(initial.descDivs).toHaveLength(0);
		expect(initial.dropdownDisabled).toBe(false);
		expect(initial.buttonDisabled).toBe(false);

		const refreshPromise = initial.onRefresh?.();
		const whileLoading = renderFolderFilterRow(tab);
		expect(whileLoading.buttonDisabled).toBe(true);

		resolveFolders([{ id: 'fld-1', name: 'Interviews', fileCount: 3 }]);
		await refreshPromise;

		const afterRefresh = renderFolderFilterRow(tab);
		expect(afterRefresh.options['fld-1']).toBe('Interviews (3)');
		expect(afterRefresh.descDivs).toHaveLength(0);
		expect(afterRefresh.buttonDisabled).toBe(false);
		expect(notices).toEqual([{ message: 'NiceScribe: folders updated.', duration: 2_000 }]);
	});

	it('shows an inline warning below Folder filter on non-401 refresh failure', async () => {
		const { plugin, listFolders } = makePlugin('connected');
		listFolders.mockRejectedValueOnce(new Error('Network offline'));
		const tab = new NiceScribeSettingTab({} as never, plugin as never);

		const initial = renderFolderFilterRow(tab);
		await initial.onRefresh?.();

		const afterError = renderFolderFilterRow(tab);
		expect(afterError.descDivs).toEqual([
			{
				cls: 'nicescribe-status mod-warning',
				text: 'Couldn’t load folders. Check your connection and try again.',
			},
		]);
		expect(afterError.dropdownDisabled).toBe(false);
		expect(afterError.buttonDisabled).toBe(false);
		expect(notices).toHaveLength(0);
	});

	it('clears inline folder errors and disables dropdown + refresh button on 401 / reconnect_required, restoring after reconnect', async () => {
		const { plugin, listFolders, setStatus } = makePlugin('connected');
		listFolders.mockRejectedValueOnce(new Error('Temporary error'));
		const tab = new NiceScribeSettingTab({} as never, plugin as never);

		// Seed an inline error first
		await renderFolderFilterRow(tab).onRefresh?.();
		expect(renderFolderFilterRow(tab).descDivs).toHaveLength(1);

		// Simulate 401 triggering reconnect_required during refresh
		listFolders.mockImplementationOnce(async () => {
			setStatus('reconnect_required');
			throw new Error('Unauthorized');
		});
		await renderFolderFilterRow(tab).onRefresh?.();

		const reconnectState = renderFolderFilterRow(tab);
		expect(reconnectState.descDivs).toHaveLength(0);
		expect(reconnectState.dropdownDisabled).toBe(true);
		expect(reconnectState.buttonDisabled).toBe(true);

		// Reconnecting re-enables both controls with no lingering error
		setStatus('connected');
		const reconnected = renderFolderFilterRow(tab);
		expect(reconnected.descDivs).toHaveLength(0);
		expect(reconnected.dropdownDisabled).toBe(false);
		expect(reconnected.buttonDisabled).toBe(false);
	});

	it('toggles nicescribe-status-warning on Account descEl when entering and leaving reconnect_required', () => {
		const { plugin, setStatus } = makePlugin('reconnect_required');
		const tab = new NiceScribeSettingTab({} as never, plugin as never);
		const classes = new Set<string>();
		const makeAccountSetting = () => {
			const setting = {
				descEl: {
					toggleClass(cls: string, force: boolean) {
						if (force) classes.add(cls);
						else classes.delete(cls);
					},
				},
				addButton(cb: (btn: unknown) => void) {
					const btn = {
						setButtonText: () => btn,
						setCta: () => btn,
						onClick: () => btn,
					};
					cb(btn);
					return setting;
				},
			};
			return setting;
		};

		(tab.getSettingDefinitions()[0] as SettingDefinitionRender).render(makeAccountSetting() as never, {} as never);
		expect(classes.has('nicescribe-status-warning')).toBe(true);

		setStatus('connected');
		(tab.getSettingDefinitions()[0] as SettingDefinitionRender).render(makeAccountSetting() as never, {} as never);
		expect(classes.has('nicescribe-status-warning')).toBe(false);
	});
});

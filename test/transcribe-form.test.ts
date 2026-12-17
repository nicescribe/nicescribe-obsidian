import { describe, expect, it, vi } from 'vitest';

vi.mock('obsidian', () => ({ requestUrl: vi.fn(), normalizePath: (p: string) => p }));

import {
	fileRowState,
	formatFileSize,
	isOverUploadLimit,
	linkRowState,
	rememberedSource,
	TranscribeFormState,
	uploadLimitBytes,
} from '../src/transcribe-form';
import { DEFAULT_SETTINGS } from '../src/types';

const MB = 1024 * 1024;
const file = (name: string, size: number) => ({
	name,
	path: `media/${name}`,
	extension: name.split('.').pop() ?? '',
	stat: { size },
});

describe('Transcribe dialog state', () => {
	it('remembers the last source, defaulting to Link', () => {
		expect(rememberedSource('file')).toBe('file');
		expect(rememberedSource('link')).toBe('link');
		expect(rememberedSource(undefined)).toBe('link');
		expect(rememberedSource('youtube')).toBe('link');
		expect(DEFAULT_SETTINGS.lastSource).toBe('link');
		expect(new TranscribeFormState({ ...DEFAULT_SETTINGS, lastSource: 'file' }).source).toBe('file');
	});

	it('keeps language, speakers and other inputs when switching source', () => {
		const state = new TranscribeFormState({ ...DEFAULT_SETTINGS, lastLanguage: 'fr', lastSpeakers: 'auto' });
		state.url = 'https://youtu.be/dQw4w9WgXcQ';
		state.speakers = '4';
		state.autoImport = false;
		state.setSource('file');
		state.file = file('a.m4a', 10);
		state.setSource('link');
		expect(state.language).toBe('fr');
		expect(state.speakers).toBe('4');
		expect(state.autoImport).toBe(false);
		expect(state.url).toBe('https://youtu.be/dQw4w9WgXcQ');
		state.setSource('file');
		expect(state.file?.name).toBe('a.m4a');
	});

	it('formats file sizes in 1024 steps with one decimal', () => {
		expect(formatFileSize(512)).toBe('0.5 KB');
		expect(formatFileSize(1536)).toBe('1.5 KB');
		expect(formatFileSize(13_002_342)).toBe('12.4 MB');
		expect(formatFileSize(1.5 * 1024 * MB)).toBe('1.5 GB');
	});

	it('applies the audio or video limit by extension', () => {
		expect(uploadLimitBytes('m4a')).toBe(100 * MB);
		expect(uploadLimitBytes('MP4')).toBe(500 * MB);
		expect(uploadLimitBytes('flv')).toBe(500 * MB);
		expect(uploadLimitBytes('rm')).toBe(500 * MB);
		expect(uploadLimitBytes('rmvb')).toBe(500 * MB);
		expect(isOverUploadLimit(file('a.m4a', 100 * MB))).toBe(false);
		expect(isOverUploadLimit(file('a.m4a', 100 * MB + 1))).toBe(true);
		expect(isOverUploadLimit(file('a.mp4', 200 * MB))).toBe(false);
		expect(isOverUploadLimit(file('a.mov', 501 * MB))).toBe(true);
	});

	it('describes the File row in each state', () => {
		expect(fileRowState(null)).toEqual({
			kind: 'empty',
			desc: 'Choose an audio or video file from this vault.',
			button: 'Choose file',
			warning: false,
		});
		expect(fileRowState(file('meeting.m4a', 13_002_342))).toEqual({
			kind: 'selected',
			desc: 'meeting.m4a · 12.4 MB',
			button: 'Change',
			warning: false,
		});
		expect(fileRowState(file('big.wav', 150 * MB))).toEqual({
			kind: 'tooLarge',
			desc: 'big.wav is 150.0 MB. Audio can be up to 100 MB, video up to 500 MB.',
			button: 'Change',
			warning: true,
		});
		const long = fileRowState(file(`${'x'.repeat(50)}.m4a`, 10));
		expect(long.desc).toBe(`${'x'.repeat(39)}… · 0.0 KB`);
	});

	it('validates public links and only flags invalid input after the field loses focus', () => {
		expect(linkRowState('', true)).toEqual({
			kind: 'empty',
			desc: 'YouTube, Google Drive, Dropbox, Facebook, X, or any public audio or video link.',
			warning: false,
		});
		expect(linkRowState('https://www.youtube.com/watch?v=dQw4w9WgXcQ', true).kind).toBe('valid');
		expect(linkRowState('https://www.dropbox.com/scl/fi/abc/clip.mp3?dl=0', true).kind).toBe('valid');
		expect(linkRowState('https://example.com/podcast.mp3', true).kind).toBe('valid');
		expect(linkRowState('not a link', false)).toEqual({
			kind: 'invalid',
			desc: 'YouTube, Google Drive, Dropbox, Facebook, X, or any public audio or video link.',
			warning: false,
		});
		expect(linkRowState('not a link', true)).toEqual({
			kind: 'invalid',
			desc: 'Enter a public http or https link.',
			warning: true,
		});
		expect(linkRowState('http://127.0.0.1/internal.mp3', true).kind).toBe('invalid');
	});

	it('enables Transcribe only for a valid link or an allowed file', () => {
		const state = new TranscribeFormState(DEFAULT_SETTINGS);
		expect(state.canSubmit()).toBe(false);
		state.url = 'not a link';
		expect(state.canSubmit()).toBe(false);
		state.url = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
		expect(state.canSubmit()).toBe(true);
		state.setSource('file');
		expect(state.canSubmit()).toBe(false);
		state.file = file('big.m4a', 101 * MB);
		expect(state.canSubmit()).toBe(false);
		expect(state.submission()).toBeNull();
		state.file = file('ok.m4a', MB);
		expect(state.canSubmit()).toBe(true);
	});

	it('preselects a right-clicked file and starts on File', () => {
		const picked = file('meeting.m4a', MB);
		const state = new TranscribeFormState({ ...DEFAULT_SETTINGS, lastSource: 'link' }, { file: picked });
		expect(state.source).toBe('file');
		expect(state.file).toBe(picked);
		expect(state.canSubmit()).toBe(true);
	});

	it('builds the submission with the chosen options', () => {
		const state = new TranscribeFormState({ ...DEFAULT_SETTINGS, lastLanguage: 'zh', lastSpeakers: 'auto' });
		state.url = ' https://youtu.be/dQw4w9WgXcQ ';
		state.title = '  ';
		expect(state.submission()).toEqual({
			source: 'link',
			url: 'https://youtu.be/dQw4w9WgXcQ',
			title: undefined,
			options: { language: 'zh', speakers: 'auto', translate: false, restore_audio: false },
			autoImport: true,
		});
		state.language = '';
		state.speakers = 'off';
		expect(state.options()).toEqual({ language: null, speakers: 'off', translate: false, restore_audio: false });
	});
});

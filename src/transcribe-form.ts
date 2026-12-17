import { rememberedLanguage, rememberedSpeakers } from './languages';
import { truncateName } from './progress';
import {
	isPublicHttpUrl,
	MAX_AUDIO_UPLOAD_BYTES,
	MAX_VIDEO_UPLOAD_BYTES,
	mediaKindForExtension,
	type NiceScribeSettings,
	type NiceScribeTranscriptionOptions,
	type TranscribeSource,
} from './types';

/** Longest vault file name shown in the File row before it is cut with `…`. */
export const MAX_FILE_ROW_NAME_LENGTH = 40;

/** User-facing copy for the Transcribe dialog. */
export const FORM_COPY = {
	command: 'Transcribe link or file',
	fileMenu: 'Transcribe with NiceScribe',
	title: 'Transcribe',
	sourceName: 'Source',
	sourceLink: 'Link',
	sourceFile: 'File in vault',
	linkName: 'Link',
	linkDesc: 'YouTube, Google Drive, Dropbox, Facebook, X, or any public audio or video link.',
	linkPlaceholder: 'https://youtube.com/watch?v=…',
	linkInvalid: 'Enter a public http or https link.',
	titleName: 'Title',
	titleDesc: 'Optional display name for the created transcript.',
	titlePlaceholder: 'Leave blank to use the source title',
	fileName: 'File',
	fileEmpty: 'Choose an audio or video file from this vault.',
	fileChoose: 'Choose file',
	fileChange: 'Change',
	fileTooLarge: (name: string, size: string) =>
		`${name} is ${size}. Audio can be up to 100 MB, video up to 500 MB.`,
	pickerPlaceholder: 'Search audio and video files…',
	pickerEmpty: 'No audio or video files in this vault.',
	cancel: 'Cancel',
	submit: 'Transcribe',
} as const;

/** The parts of a vault file the dialog needs; a TFile satisfies it. */
export interface TranscribeFileRef {
	name: string;
	path: string;
	extension: string;
	stat: { size: number };
}

export function rememberedSource(stored: unknown): TranscribeSource {
	return stored === 'file' ? 'file' : 'link';
}

/** Size with 1024 steps and one decimal, e.g. `12.4 MB`. */
export function formatFileSize(bytes: number): string {
	const units = ['KB', 'MB', 'GB'] as const;
	let value = Math.max(0, bytes) / 1024;
	let unit = 0;
	while (value >= 1024 && unit < units.length - 1) {
		value /= 1024;
		unit += 1;
	}
	return `${value.toFixed(1)} ${units[unit]}`;
}

export function uploadLimitBytes(extension: string): number {
	return mediaKindForExtension(extension) === 'video' ? MAX_VIDEO_UPLOAD_BYTES : MAX_AUDIO_UPLOAD_BYTES;
}

export function isOverUploadLimit(file: Pick<TranscribeFileRef, 'extension' | 'stat'>): boolean {
	return file.stat.size > uploadLimitBytes(file.extension);
}

export type FileRowState =
	| { kind: 'empty'; desc: string; button: string; warning: false }
	| { kind: 'selected' | 'tooLarge'; desc: string; button: string; warning: boolean };

export function fileRowState(file: TranscribeFileRef | null): FileRowState {
	if (!file) {
		return { kind: 'empty', desc: FORM_COPY.fileEmpty, button: FORM_COPY.fileChoose, warning: false };
	}
	const name = truncateName(file.name, MAX_FILE_ROW_NAME_LENGTH);
	const size = formatFileSize(file.stat.size);
	if (isOverUploadLimit(file)) {
		return { kind: 'tooLarge', desc: FORM_COPY.fileTooLarge(name, size), button: FORM_COPY.fileChange, warning: true };
	}
	return { kind: 'selected', desc: `${name} · ${size}`, button: FORM_COPY.fileChange, warning: false };
}

export type LinkRowState = { kind: 'empty' | 'valid' | 'invalid'; desc: string; warning: boolean };

/** The invalid message only appears once the field has lost focus (`touched`). */
export function linkRowState(url: string, touched: boolean): LinkRowState {
	const trimmed = url.trim();
	if (!trimmed) {
		return { kind: 'empty', desc: FORM_COPY.linkDesc, warning: false };
	}
	if (isPublicHttpUrl(trimmed)) {
		return { kind: 'valid', desc: FORM_COPY.linkDesc, warning: false };
	}
	return touched
		? { kind: 'invalid', desc: FORM_COPY.linkInvalid, warning: true }
		: { kind: 'invalid', desc: FORM_COPY.linkDesc, warning: false };
}

export type TranscribeSubmission =
	| {
			source: 'link';
			url: string;
			title: string | undefined;
			options: NiceScribeTranscriptionOptions;
			autoImport: boolean;
	  }
	| {
			source: 'file';
			file: TranscribeFileRef;
			options: NiceScribeTranscriptionOptions;
			autoImport: boolean;
	  };

/** Everything the Transcribe dialog shows, kept apart from the DOM so it can be tested. */
export class TranscribeFormState {
	source: TranscribeSource;
	url = '';
	title = '';
	linkTouched = false;
	file: TranscribeFileRef | null;
	language: string;
	speakers: string;
	autoImport = true;

	constructor(settings: Pick<NiceScribeSettings, 'lastSource' | 'lastLanguage' | 'lastSpeakers'>, preset?: {
		file?: TranscribeFileRef;
	}) {
		this.file = preset?.file ?? null;
		this.source = preset?.file ? 'file' : rememberedSource(settings.lastSource);
		this.language = rememberedLanguage(settings.lastLanguage);
		this.speakers = rememberedSpeakers(settings.lastSpeakers);
	}

	/** Switching source keeps every other choice (language, speakers, link, file). */
	setSource(source: TranscribeSource): void {
		this.source = source;
	}

	linkRow(): LinkRowState {
		return linkRowState(this.url, this.linkTouched);
	}

	fileRow(): FileRowState {
		return fileRowState(this.file);
	}

	canSubmit(): boolean {
		if (this.source === 'link') {
			return this.linkRow().kind === 'valid';
		}
		return this.fileRow().kind === 'selected';
	}

	options(): NiceScribeTranscriptionOptions {
		const speakers: NiceScribeTranscriptionOptions['speakers'] =
			this.speakers === 'auto' ? 'auto' : /^[2-8]$/.test(this.speakers) ? Number(this.speakers) : 'off';
		return {
			language: this.language || null,
			speakers,
			translate: false,
			restore_audio: false,
		};
	}

	submission(): TranscribeSubmission | null {
		if (!this.canSubmit()) {
			return null;
		}
		if (this.source === 'link') {
			return {
				source: 'link',
				url: this.url.trim(),
				title: this.title.trim() || undefined,
				options: this.options(),
				autoImport: this.autoImport,
			};
		}
		return { source: 'file', file: this.file!, options: this.options(), autoImport: this.autoImport };
	}
}

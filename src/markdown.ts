import { isMediaExtension, NICESCRIBE_ORIGIN, type NiceScribeAiState, type NiceScribeFile } from './types';

/** Formats milliseconds as `m:ss` or `h:mm:ss` (matching NiceScribe's Markdown export). */
export function formatClockTime(ms: number): string {
	const totalSeconds = Math.max(0, Math.floor(ms / 1000));
	const hours = Math.floor(totalSeconds / 3600);
	const minutes = Math.floor((totalSeconds % 3600) / 60);
	const seconds = totalSeconds % 60;
	if (hours > 0) {
		return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
	}
	return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

export function formatDurationLabel(durationMs: number | null): string | null {
	if (durationMs === null || durationMs <= 0) {
		return null;
	}
	const totalSeconds = Math.round(durationMs / 1000);
	if (totalSeconds < 60) {
		return `${totalSeconds} sec`;
	}
	const minutes = Math.round(totalSeconds / 60);
	return `${minutes} min`;
}

/** Zero-padded `HH:MM:SS` used by the note `duration` property and the note header line. */
export function formatDurationClock(durationMs: number | null): string | null {
	if (durationMs === null || !Number.isFinite(durationMs) || durationMs <= 0) {
		return null;
	}
	const totalSeconds = Math.max(1, Math.round(durationMs / 1000));
	const pad = (n: number) => String(n).padStart(2, '0');
	return `${pad(Math.floor(totalSeconds / 3600))}:${pad(Math.floor((totalSeconds % 3600) / 60))}:${pad(totalSeconds % 60)}`;
}

/**
 * Local `YYYY-MM-DDTHH:mm` (no seconds, zone, or milliseconds) so Obsidian
 * auto-detects the property as Date & time on every release (its inferred-type
 * regex rejects `:ss`, and `Plugin#registerPropertyType` is 1.16+ only).
 * Returns null for unparsable input.
 */
export function formatLocalDateTime(iso: string, date: Date = new Date(iso)): string | null {
	if (Number.isNaN(date.getTime())) {
		return null;
	}
	const pad = (n: number) => String(n).padStart(2, '0');
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

const PUBLIC_FALLBACK_ORIGIN = 'https://nicescribe.com';

/** Public NiceScribe origin for note links: the build origin, but never a loopback host. */
export function publicNoteOrigin(origin: string = NICESCRIBE_ORIGIN): string {
	try {
		const url = new URL(origin);
		if (url.protocol !== 'https:' || ['localhost', '127.0.0.1', '[::1]', '::1'].includes(url.hostname)) {
			return PUBLIC_FALLBACK_ORIGIN;
		}
		return url.origin;
	} catch {
		return PUBLIC_FALLBACK_ORIGIN;
	}
}

const FILE_PATH_ID = /\/app\/f\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[/?#]|$)/i;

/** Extracts the NiceScribe file id from a `/app/f/<uuid>` link on any host. */
export function niceScribeIdFromUrl(raw: unknown): string | null {
	if (typeof raw !== 'string' || !raw.trim()) {
		return null;
	}
	let pathname: string;
	try {
		pathname = new URL(raw.trim()).pathname;
	} catch {
		return null;
	}
	const match = FILE_PATH_ID.exec(decodeURIComponent(pathname));
	return match?.[1]?.toLowerCase() ?? null;
}

/**
 * Finds the NiceScribe file id a note was imported from: `url` (current format), then the legacy
 * `nicescribe_id` / `nicescribe_url` properties so notes imported by earlier builds are not duplicated.
 */
export function niceScribeIdFromFrontmatter(frontmatter: Record<string, unknown> | null | undefined): string | null {
	if (!frontmatter) {
		return null;
	}
	const fromUrl = niceScribeIdFromUrl(frontmatter.url);
	if (fromUrl) {
		return fromUrl;
	}
	const legacyId = frontmatter.nicescribe_id;
	if (typeof legacyId === 'string' && legacyId.trim()) {
		return legacyId.trim().toLowerCase();
	}
	return niceScribeIdFromUrl(frontmatter.nicescribe_url);
}

/** Replaces characters disallowed in Obsidian / cross-platform filenames. */
export function sanitizeFilename(raw: string): string {
	const cleaned = raw
		.normalize('NFC')
		.replace(/[\\/:*?"<>|#^[\]\r\n\t]+/g, ' ')
		.replace(/\s+/g, ' ')
		.replace(/^[. ]+|[. ]+$/g, '')
		.slice(0, 120)
		.trim();
	return cleaned || 'Untitled transcript';
}

export function formatDatePrefix(isoString: string | null | undefined): string {
	if (!isoString) {
		return new Date().toISOString().slice(0, 10);
	}
	const match = /^(\d{4}-\d{2}-\d{2})/.exec(isoString);
	if (match?.[1]) {
		return match[1];
	}
	const parsed = new Date(isoString);
	if (Number.isNaN(parsed.getTime())) {
		return new Date().toISOString().slice(0, 10);
	}
	return parsed.toISOString().slice(0, 10);
}

/** Builds a safe `.md` filename from a template such as `{{date}} - {{title}}`. */
/** Drops a trailing audio/video extension (`.m4a`, `.MP4`, …) from a display name; other suffixes stay. */
export function stripMediaExtension(name: string): string {
	const match = /^(.+)\.([A-Za-z0-9]+)$/.exec(name.trim());
	if (!match || !isMediaExtension(match[2] ?? '')) {
		return name;
	}
	return match[1] ?? name;
}

export function formatTranscriptFilename(template: string, file: NiceScribeFile): string {
	const effectiveTemplate = template.trim() || '{{date}} - {{title}}';
	const date = formatDatePrefix(file.completedAt ?? file.createdAt);
	const title = sanitizeFilename(stripMediaExtension(file.name));
	const language = sanitizeFilename(file.language ?? 'unknown');
	const shortId = file.id.slice(0, 8);

	const expanded = effectiveTemplate
		.replace(/\{\{\s*date\s*\}\}/gi, date)
		.replace(/\{\{\s*title\s*\}\}/gi, title)
		.replace(/\{\{\s*language\s*\}\}/gi, language)
		.replace(/\{\{\s*id\s*\}\}/gi, shortId);

	const withoutExt = expanded.replace(/\.md$/i, '');
	const safe = sanitizeFilename(withoutExt);
	return `${safe}.md`;
}

/**
 * Strips the leading `# Title` and optional `Speakers: ...` header emitted by
 * NiceScribe's `format=md` export so the body sits cleanly under `## Transcript`.
 */
export function stripNiceScribeExportHeader(rawMarkdown: string): string {
	const normalized = rawMarkdown.replace(/\r\n/g, '\n').trim();
	if (!normalized) {
		return '';
	}
	const lines = normalized.split('\n');
	let index = 0;

	if (lines[index]?.startsWith('# ')) {
		index += 1;
		while (index < lines.length && lines[index]?.trim() === '') {
			index += 1;
		}
		if (lines[index]?.startsWith('Speakers: ')) {
			index += 1;
			while (index < lines.length && lines[index]?.trim() === '') {
				index += 1;
			}
		}
	}

	return lines.slice(index).join('\n').trim();
}

function yamlString(value: string): string {
	return JSON.stringify(value.replace(/[\r\n]+/g, ' '));
}

export function extractSummaryContent(aiState: NiceScribeAiState | null | undefined): {
	summary: string | null;
	detailedSummary: string | null;
} {
	if (!aiState?.outputs) {
		return { summary: null, detailedSummary: null };
	}
	const summary = aiState.outputs.summary?.status === 'done'
		? aiState.outputs.summary.content.trim() || null
		: null;
	const detailedSummary = aiState.outputs.detailed_summary?.status === 'done'
		? aiState.outputs.detailed_summary.content.trim() || null
		: null;
	return { summary, detailedSummary };
}

export interface RenderNoteParams {
	file: NiceScribeFile;
	transcriptMarkdown: string;
	aiState?: NiceScribeAiState | null;
	includeAiSummary: boolean;
	/** Origin for the note's `url` link; defaults to the build origin (never loopback). */
	publicOrigin?: string;
}

export function renderTranscriptNote(params: RenderNoteParams): string {
	const { file, transcriptMarkdown, aiState, includeAiSummary } = params;
	const fileUrl = `${publicNoteOrigin(params.publicOrigin)}/app/f/${encodeURIComponent(file.id)}`;
	const duration = formatDurationClock(file.durationMs);
	const transcribed = formatLocalDateTime(file.completedAt ?? file.createdAt);

	const frontmatterLines = ['---'];
	if (duration) {
		frontmatterLines.push(`duration: ${yamlString(duration)}`);
	}
	if (file.speakerCount !== null && file.speakerCount > 0) {
		frontmatterLines.push(`speakers: ${file.speakerCount}`);
	}
	if (transcribed) {
		frontmatterLines.push(`transcribed: ${transcribed}`);
	}
	frontmatterLines.push(`url: ${yamlString(fileUrl)}`, 'tags:', '  - nicescribe', '---');

	// No `# Title` line: Obsidian already shows the note's file name as its title.
	const sections: string[] = [frontmatterLines.join('\n')];

	if (includeAiSummary) {
		const { summary, detailedSummary } = extractSummaryContent(aiState);
		if (summary) {
			sections.push('', '## Summary', '', summary);
		}
		if (detailedSummary && detailedSummary !== summary) {
			sections.push('', summary ? '## Detailed summary' : '## Summary', '', detailedSummary);
		}
	}

	const body = stripNiceScribeExportHeader(transcriptMarkdown);
	sections.push('', '## Transcript', '', body || '_No speech detected._', '');

	return sections.join('\n');
}

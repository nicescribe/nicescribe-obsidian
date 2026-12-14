/**
 * Source languages NiceScribe can transcribe. Mirrors `TRANSCRIPTION_LANGUAGES` in the NiceScribe
 * monorepo (`packages/core/src/languages.ts`); keep both lists in sync.
 */
export const TRANSCRIPTION_LANGUAGES = [
	'af', 'am', 'ar', 'as', 'az', 'ba', 'be', 'bg', 'bn', 'bo', 'br', 'bs', 'ca', 'cs', 'cy', 'da', 'de', 'el', 'en', 'es',
	'et', 'eu', 'fa', 'fi', 'fo', 'fr', 'gl', 'gu', 'ha', 'haw', 'he', 'hi', 'hr', 'ht', 'hu', 'hy', 'id', 'is', 'it', 'ja',
	'jw', 'ka', 'kk', 'km', 'kn', 'ko', 'la', 'lb', 'ln', 'lo', 'lt', 'lv', 'mg', 'mi', 'mk', 'ml', 'mn', 'mr', 'ms', 'mt',
	'my', 'ne', 'nl', 'nn', 'no', 'oc', 'pa', 'pl', 'ps', 'pt', 'ro', 'ru', 'sa', 'sd', 'si', 'sk', 'sl', 'sn', 'so', 'sq',
	'sr', 'su', 'sv', 'sw', 'ta', 'te', 'tg', 'th', 'tk', 'tl', 'tr', 'tt', 'uk', 'ur', 'uz', 'vi', 'yi', 'yo', 'zh',
] as const;

/** Whisper uses `jw` for Javanese; `Intl.DisplayNames` expects `jv`. */
const DISPLAY_CODES: Record<string, string> = { jw: 'jv' };

/** Names some ICU builds lack. */
const FALLBACK_NAMES: Record<string, string> = { ba: 'Bashkir', bo: 'Tibetan' };

export interface LanguageOption {
	value: string;
	label: string;
}

/** Transcription languages labelled in `locale` and sorted by label. */
export function transcriptionLanguageOptions(locale = 'en'): LanguageOption[] {
	let names: Intl.DisplayNames | null = null;
	try {
		names = new Intl.DisplayNames([locale], { type: 'language', fallback: 'none' });
	} catch {
		names = null;
	}
	const collator = new Intl.Collator(locale);
	return TRANSCRIPTION_LANGUAGES.map((value) => ({
		value,
		label: names?.of(DISPLAY_CODES[value] ?? value) ?? FALLBACK_NAMES[value] ?? value,
	})).sort((a, b) => collator.compare(a.label, b.label));
}

/** A remembered language if it is still offered, otherwise `''` (Detect automatically). */
export function rememberedLanguage(stored: unknown): string {
	return typeof stored === 'string' && (TRANSCRIPTION_LANGUAGES as readonly string[]).includes(stored) ? stored : '';
}

export const SPEAKER_CHOICES = ['off', 'auto', '2', '3', '4', '5', '6', '7', '8'] as const;

/** A remembered speaker choice if it is still offered, otherwise `'off'`. */
export function rememberedSpeakers(stored: unknown): string {
	return typeof stored === 'string' && (SPEAKER_CHOICES as readonly string[]).includes(stored) ? stored : 'off';
}

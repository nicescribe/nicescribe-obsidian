import { requestUrl, type RequestUrlParam, type RequestUrlResponse } from 'obsidian';
import { NiceScribeOAuthError } from './oauth';
import {
	isPublicHttpUrl,
	MAX_AUDIO_UPLOAD_BYTES,
	MAX_VIDEO_UPLOAD_BYTES,
	mediaKindForExtension,
	NICESCRIBE_ORIGIN,
	UNCATEGORIZED_FOLDER_FILTER,
	type NiceScribeAiState,
	type NiceScribeFile,
	type NiceScribeFileListResponse,
	type NiceScribeFolder,
	type NiceScribeMeResponse,
	type NiceScribeSearchResponse,
	type NiceScribeTranscriptionOptions,
	type NiceScribeUpload,
} from './types';

const SIGN_PARTS_BATCH_SIZE = 100;

export type RequestUrlFn = (request: RequestUrlParam) => Promise<RequestUrlResponse>;

export interface AccessTokenProvider {
	getAccessToken(forceRefresh?: boolean): Promise<string>;
	recoverFromUnauthorized?(failedAccessToken: string): Promise<string | null>;
	markReconnectRequired?(): void;
}

export class NiceScribeApiError extends Error {
	readonly status: number;
	readonly code?: string;
	readonly retryAfterSeconds?: number;

	constructor(message: string, status: number, code?: string, retryAfterSeconds?: number) {
		super(message);
		this.name = 'NiceScribeApiError';
		this.status = status;
		this.code = code;
		this.retryAfterSeconds = retryAfterSeconds;
	}
}

function getHeaderCaseInsensitive(headers: Record<string, string>, name: string): string | undefined {
	const target = name.toLowerCase();
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() === target) {
			return value;
		}
	}
	return undefined;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => {
		window.setTimeout(resolve, ms);
	});
}

function extensionOfFilename(name: string): string {
	const index = name.lastIndexOf('.');
	return index >= 0 ? name.slice(index + 1).toLowerCase() : '';
}

function classifyMediaKind(name: string, contentType: string): 'audio' | 'video' {
	const mime = contentType.trim().toLowerCase();
	if (mime.startsWith('audio/')) {
		return 'audio';
	}
	if (mime.startsWith('video/')) {
		return 'video';
	}
	return mediaKindForExtension(extensionOfFilename(name));
}

export interface NiceScribeClientOptions {
	auth: AccessTokenProvider;
	baseUrl?: string;
	requester?: RequestUrlFn;
	sleepFn?: (ms: number) => Promise<void>;
}

export class NiceScribeClient {
	private readonly auth: AccessTokenProvider;
	readonly baseUrl: string;
	private readonly requester: RequestUrlFn;
	private readonly sleepFn: (ms: number) => Promise<void>;

	constructor(options: NiceScribeClientOptions) {
		this.auth = options.auth;
		this.baseUrl = (options.baseUrl ?? NICESCRIBE_ORIGIN).trim().replace(/\/+$/, '') || NICESCRIBE_ORIGIN;
		this.requester = options.requester ?? requestUrl;
		this.sleepFn = options.sleepFn ?? sleep;
	}

	private buildUrl(path: string, query?: Record<string, string | number | boolean | undefined>): string {
		const params = new URLSearchParams();
		if (query) {
			for (const [key, value] of Object.entries(query)) {
				if (value !== undefined && value !== '') {
					params.set(key, String(value));
				}
			}
		}
		const qs = params.toString();
		return `${this.baseUrl}${path}${qs ? `?${qs}` : ''}`;
	}

	private parseErrorBody(response: RequestUrlResponse): { code?: string; message?: string } {
		try {
			const data = response.json as { error?: { code?: string; message?: string } } | undefined;
			return {
				code: data?.error?.code,
				message: data?.error?.message,
			};
		} catch {
			return {};
		}
	}

	private async resolveToken(): Promise<string> {
		try {
			return await this.auth.getAccessToken();
		} catch (error) {
			if (error instanceof NiceScribeOAuthError) {
				throw new NiceScribeApiError(error.message, error.status, error.code);
			}
			throw error;
		}
	}

	private async request(
		path: string,
		options: {
			method?: 'GET' | 'POST' | 'DELETE';
			query?: Record<string, string | number | boolean | undefined>;
			body?: unknown;
			headers?: Record<string, string>;
		} = {},
		attempt = 0,
		hasRefreshedOn401 = false,
	): Promise<RequestUrlResponse> {
		const token = await this.resolveToken();
		const method = options.method ?? 'GET';
		const headers: Record<string, string> = {
			Authorization: `Bearer ${token}`,
			...(options.headers ?? {}),
		};
		let serializedBody: string | undefined;
		if (options.body !== undefined) {
			headers['Content-Type'] = 'application/json';
			serializedBody = JSON.stringify(options.body);
		}

		const response = await this.requester({
			url: this.buildUrl(path, options.query),
			method,
			headers,
			body: serializedBody,
			throw: false,
		});

		if (response.status === 401) {
			if (!hasRefreshedOn401 && this.auth.recoverFromUnauthorized) {
				try {
					const freshToken = await this.auth.recoverFromUnauthorized(token);
					if (freshToken) {
						return this.request(path, options, attempt, true);
					}
				} catch (error) {
					if (error instanceof NiceScribeOAuthError) {
						throw new NiceScribeApiError(error.message, error.status, error.code);
					}
					throw error;
				}
			}
			this.auth.markReconnectRequired?.();
			throw new NiceScribeApiError(
				'Your NiceScribe connection expired or was disconnected. Reconnect in plugin settings.',
				401,
				'reconnect_required',
			);
		}

		if (response.status === 429) {
			const retryHeader = getHeaderCaseInsensitive(response.headers, 'retry-after');
			const retrySeconds = retryHeader ? Number.parseInt(retryHeader, 10) : NaN;
			const waitSeconds = Number.isFinite(retrySeconds) && retrySeconds > 0 ? Math.min(retrySeconds, 60) : 5;
			if (attempt < 1) {
				await this.sleepFn(waitSeconds * 1000);
				return this.request(path, options, attempt + 1, hasRefreshedOn401);
			}
			throw new NiceScribeApiError(
				`Rate limit reached (429). Retry after ${waitSeconds} seconds.`,
				429,
				'rate_limited',
				waitSeconds,
			);
		}

		if (response.status >= 200 && response.status < 300) {
			return response;
		}

		const { code, message } = this.parseErrorBody(response);
		if (response.status === 402 && code === 'quota_exceeded') {
			throw new NiceScribeApiError(
				message ?? 'Monthly transcription quota exceeded. Upgrade or add a top-up pack in NiceScribe.',
				402,
				'quota_exceeded',
			);
		}
		if (response.status === 402 && code === 'too_long') {
			throw new NiceScribeApiError(
				message ?? 'Media duration exceeds your NiceScribe plan limit.',
				402,
				'too_long',
			);
		}
		if ((response.status === 400 || response.status === 422) && code === 'unsupported_link') {
			throw new NiceScribeApiError(
				message ?? 'This link is not supported. Use a public audio, video, or media page link.',
				response.status,
				'unsupported_link',
			);
		}
		if (response.status === 403) {
			throw new NiceScribeApiError(
				message ?? 'Your NiceScribe connection does not have permission for this action.',
				403,
				code ?? 'insufficient_scope',
			);
		}
		if (response.status === 404) {
			throw new NiceScribeApiError(message ?? 'Resource not found.', 404, code ?? 'not_found');
		}
		if (response.status === 409 && code === 'transcription_in_progress') {
			throw new NiceScribeApiError(
				message ?? 'Your plan’s active transcription limit has been reached. Wait for one to finish and try again.',
				409,
				'transcription_in_progress',
			);
		}
		if (response.status === 409) {
			throw new NiceScribeApiError(message ?? 'Transcript is not ready yet.', 409, code ?? 'not_ready');
		}
		if (response.status === 503 && (code === 'app_disabled' || code === 'app_create_disabled')) {
			throw new NiceScribeApiError(
				message ?? 'This NiceScribe feature is temporarily unavailable. Try again later.',
				503,
				code,
			);
		}

		throw new NiceScribeApiError(
			message ?? `NiceScribe request failed with status ${response.status}.`,
			response.status,
			code,
		);
	}

	async getMe(): Promise<NiceScribeMeResponse> {
		const response = await this.request('/api/v1/me');
		return response.json as NiceScribeMeResponse;
	}

	async listFiles(params: {
		status?: 'ready' | 'processing' | 'failed';
		folderFilter?: string;
		sort?: 'createdAt' | 'name' | 'duration' | 'status';
		dir?: 'asc' | 'desc';
		page?: number;
	} = {}): Promise<NiceScribeFileListResponse> {
		const query: Record<string, string | number | boolean | undefined> = {
			status: params.status,
			sort: params.sort,
			dir: params.dir,
			page: params.page ?? 1,
		};
		if (params.folderFilter === UNCATEGORIZED_FOLDER_FILTER) {
			query.view = 'uncategorized';
		} else if (params.folderFilter) {
			query.folder = params.folderFilter;
		}
		const response = await this.request('/api/v1/files', { query });
		return response.json as NiceScribeFileListResponse;
	}

	async getFile(fileId: string): Promise<NiceScribeFile> {
		const response = await this.request(`/api/v1/files/${encodeURIComponent(fileId)}`);
		const data = response.json as { file: NiceScribeFile };
		return data.file;
	}

	async getTranscriptMarkdown(
		fileId: string,
		options: { timestamps: boolean; speakerNames: boolean },
	): Promise<string> {
		const response = await this.request(`/api/v1/files/${encodeURIComponent(fileId)}/transcript`, {
			query: {
				format: 'md',
				timestamps: options.timestamps,
				speakerNames: options.speakerNames,
			},
		});
		return response.text;
	}

	async listFolders(): Promise<NiceScribeFolder[]> {
		const response = await this.request('/api/v1/folders');
		const data = response.json as { folders?: NiceScribeFolder[] };
		return Array.isArray(data.folders) ? data.folders : [];
	}

	async getFileAi(fileId: string): Promise<NiceScribeAiState | null> {
		try {
			const response = await this.request(`/api/v1/files/${encodeURIComponent(fileId)}/ai`);
			return response.json as NiceScribeAiState;
		} catch (error) {
			if (error instanceof NiceScribeApiError && (error.status === 404 || error.status === 403)) {
				return null;
			}
			throw error;
		}
	}

	async search(query: string, cursor?: string): Promise<NiceScribeSearchResponse> {
		const response = await this.request('/api/v1/search', {
			query: {
				q: query.trim(),
				cursor,
			},
		});
		return response.json as NiceScribeSearchResponse;
	}

	async createUpload(params: {
		name: string;
		size: number;
		contentType: string;
		source?: 'upload' | 'recording';
	}): Promise<NiceScribeUpload> {
		const response = await this.request('/api/v1/uploads', {
			method: 'POST',
			body: {
				name: params.name,
				size: params.size,
				contentType: params.contentType,
				source: params.source ?? 'upload',
			},
		});
		const data = response.json as { upload: NiceScribeUpload };
		return data.upload;
	}

	async signUploadParts(
		uploadId: string,
		partNumbers: number[],
	): Promise<Array<{ partNumber: number; url: string }>> {
		const response = await this.request(`/api/v1/uploads/${encodeURIComponent(uploadId)}/parts`, {
			method: 'POST',
			body: { partNumbers },
		});
		const data = response.json as { parts?: Array<{ partNumber: number; url: string }> };
		return Array.isArray(data.parts) ? data.parts : [];
	}

	async completeUpload(uploadId: string): Promise<NiceScribeUpload> {
		const response = await this.request(`/api/v1/uploads/${encodeURIComponent(uploadId)}/complete`, {
			method: 'POST',
			body: {},
		});
		const data = response.json as { upload: NiceScribeUpload };
		return data.upload;
	}

	async abortUpload(uploadId: string): Promise<void> {
		await this.request(`/api/v1/uploads/${encodeURIComponent(uploadId)}`, {
			method: 'DELETE',
		});
	}

	/** Uploads a raw byte slice directly to a presigned storage URL without sending NiceScribe auth headers. */
	async putPresignedPart(url: string, chunk: ArrayBuffer): Promise<void> {
		const response = await this.requester({
			url,
			method: 'PUT',
			body: chunk,
			throw: false,
		});
		if (response.status < 200 || response.status >= 300) {
			throw new NiceScribeApiError(
				`Upload part transfer failed with status ${response.status}.`,
				response.status,
				'part_upload_failed',
			);
		}
	}

	async createFileFromUpload(params: {
		uploadId: string;
		name?: string;
		folderId?: string | null;
		options?: Partial<NiceScribeTranscriptionOptions>;
	}): Promise<NiceScribeFile> {
		const body: Record<string, unknown> = {
			uploadId: params.uploadId,
			options: {
				language: params.options?.language ?? null,
				speakers: params.options?.speakers ?? 'off',
				translate: params.options?.translate ?? false,
				restore_audio: params.options?.restore_audio ?? false,
			},
		};
		if (params.name?.trim()) {
			body.name = params.name.trim();
		}
		if (params.folderId) {
			body.folderId = params.folderId;
		}
		const response = await this.request('/api/v1/files', {
			method: 'POST',
			body,
		});
		const data = response.json as { file: NiceScribeFile };
		return data.file;
	}

	async createFileFromUrl(params: {
		url: string;
		name?: string;
		folderId?: string | null;
		options?: Partial<NiceScribeTranscriptionOptions>;
	}): Promise<NiceScribeFile> {
		const cleanUrl = params.url.trim();
		if (!isPublicHttpUrl(cleanUrl)) {
			throw new NiceScribeApiError(
				'Enter a public http or https link.',
				400,
				'unsupported_link',
			);
		}
		const body: Record<string, unknown> = {
			url: cleanUrl,
			options: {
				language: params.options?.language ?? null,
				speakers: params.options?.speakers ?? 'off',
				translate: params.options?.translate ?? false,
				restore_audio: params.options?.restore_audio ?? false,
			},
		};
		if (params.name?.trim()) {
			body.name = params.name.trim();
		}
		if (params.folderId) {
			body.folderId = params.folderId;
		}
		const response = await this.request('/api/v1/files', {
			method: 'POST',
			body,
		});
		const data = response.json as { file: NiceScribeFile };
		return data.file;
	}

	async createFileFromYouTubeUrl(params: {
		url: string;
		name?: string;
		folderId?: string | null;
		options?: Partial<NiceScribeTranscriptionOptions>;
	}): Promise<NiceScribeFile> {
		return this.createFileFromUrl(params);
	}

	/**
	 * Pre-checks official-app size caps, uploads binary media via NiceScribe's multipart upload
	 * endpoints, and queues transcription. Aborts the upload if any part transfer or completion fails.
	 */
	async uploadAndTranscribe(params: {
		name: string;
		/** Name shown in NiceScribe; defaults to `name`. The upload itself keeps `name` and its extension. */
		displayName?: string;
		data: ArrayBuffer;
		contentType: string;
		folderId?: string | null;
		options?: Partial<NiceScribeTranscriptionOptions>;
	}): Promise<NiceScribeFile> {
		if (params.data.byteLength < 1) {
			throw new NiceScribeApiError('Cannot upload an empty media file.', 400, 'invalid_size');
		}
		const mediaKind = classifyMediaKind(params.name, params.contentType);
		const maxBytes = mediaKind === 'video' ? MAX_VIDEO_UPLOAD_BYTES : MAX_AUDIO_UPLOAD_BYTES;
		if (params.data.byteLength > maxBytes) {
			const limitMb = Math.round(maxBytes / (1024 * 1024));
			throw new NiceScribeApiError(
				`${mediaKind === 'video' ? 'Video' : 'Audio'} files uploaded from Obsidian must be ${limitMb} MB or smaller. Upload larger files on nicescribe.com.`,
				400,
				'file_too_large',
			);
		}

		const upload = await this.createUpload({
			name: params.name,
			size: params.data.byteLength,
			contentType: params.contentType,
			source: 'upload',
		});

		try {
			for (let startPart = 1; startPart <= upload.partCount; startPart += SIGN_PARTS_BATCH_SIZE) {
				const endPart = Math.min(upload.partCount, startPart + SIGN_PARTS_BATCH_SIZE - 1);
				const partNumbers: number[] = [];
				for (let n = startPart; n <= endPart; n += 1) {
					partNumbers.push(n);
				}

				const parts = await this.signUploadParts(upload.id, partNumbers);
				if (parts.length !== partNumbers.length) {
					throw new NiceScribeApiError(
						`Expected ${partNumbers.length} signed upload URLs but received ${parts.length}.`,
						500,
						'invalid_parts',
					);
				}

				for (const part of parts) {
					const offset = (part.partNumber - 1) * upload.partSize;
					const end = Math.min(offset + upload.partSize, params.data.byteLength);
					const slice = params.data.slice(offset, end);
					await this.putPresignedPart(part.url, slice);
				}
			}

			await this.completeUpload(upload.id);
		} catch (error) {
			try {
				await this.abortUpload(upload.id);
			} catch {
				// Best-effort cleanup; propagate the original failure.
			}
			throw error;
		}

		return this.createFileFromUpload({
			uploadId: upload.id,
			name: params.displayName ?? params.name,
			folderId: params.folderId,
			options: params.options,
		});
	}
}

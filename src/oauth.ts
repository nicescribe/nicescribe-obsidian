import { requestUrl, type App, type RequestUrlParam, type RequestUrlResponse } from 'obsidian';
import {
	NICESCRIBE_ORIGIN,
	OAUTH_CLIENT_ID,
	OAUTH_ISSUER_PATH,
	OAUTH_REDIRECT_PATH,
	OAUTH_RESOURCE_PATH,
	OAUTH_SCOPES,
	type NiceScribeMeResponse,
} from './types';

export const SECRET_STORAGE_KEY = 'nicescribe-oauth-session';
export const PENDING_AUTH_STORAGE_KEY = 'nicescribe-oauth-pending';
export const PENDING_AUTH_TTL_MS = 10 * 60 * 1000;
const ACCESS_TOKEN_REFRESH_MARGIN_MS = 60 * 1000;

export type AuthConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'reconnect_required';

export interface OAuthSession {
	accessToken: string;
	refreshToken: string;
	expiresAt: number;
	accountEmail?: string | null;
	accountPlan?: string | null;
}

export interface PendingOAuthFlow {
	state: string;
	codeVerifier: string;
	createdAt: number;
}

export interface OAuthStorageAdapter {
	getSecret(id: string): string | null;
	setSecret(id: string, value: string): void;
	loadPending(): PendingOAuthFlow | null;
	savePending(flow: PendingOAuthFlow | null): void;
}

export type OAuthRequestFn = (request: RequestUrlParam) => Promise<RequestUrlResponse>;

export class NiceScribeOAuthError extends Error {
	readonly code: string;
	readonly status: number;

	constructor(message: string, code: string, status = 401) {
		super(message);
		this.name = 'NiceScribeOAuthError';
		this.code = code;
		this.status = status;
	}
}

export function createObsidianOAuthStorage(app: App): OAuthStorageAdapter {
	return {
		getSecret(id: string): string | null {
			return app.secretStorage.getSecret(id);
		},
		setSecret(id: string, value: string): void {
			app.secretStorage.setSecret(id, value);
		},
		loadPending(): PendingOAuthFlow | null {
			const raw: unknown = app.loadLocalStorage(PENDING_AUTH_STORAGE_KEY);
			if (!raw || typeof raw !== 'object') {
				return null;
			}
			const candidate = raw as Partial<PendingOAuthFlow>;
			if (
				typeof candidate.state !== 'string' ||
				typeof candidate.codeVerifier !== 'string' ||
				typeof candidate.createdAt !== 'number'
			) {
				return null;
			}
			return {
				state: candidate.state,
				codeVerifier: candidate.codeVerifier,
				createdAt: candidate.createdAt,
			};
		},
		savePending(flow: PendingOAuthFlow | null): void {
			app.saveLocalStorage(PENDING_AUTH_STORAGE_KEY, flow);
		},
	};
}

function bytesToBase64Url(bytes: Uint8Array): string {
	let binary = '';
	for (const byte of bytes) {
		binary += String.fromCharCode(byte);
	}
	return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function generateRandomBase64Url(byteLength = 32): string {
	const bytes = new Uint8Array(byteLength);
	crypto.getRandomValues(bytes);
	return bytesToBase64Url(bytes);
}

export async function computePkceChallenge(verifier: string): Promise<string> {
	const data = new TextEncoder().encode(verifier);
	const digest = await crypto.subtle.digest('SHA-256', data);
	return bytesToBase64Url(new Uint8Array(digest));
}

function parseStoredSession(raw: string | null): OAuthSession | null {
	if (!raw || !raw.trim()) {
		return null;
	}
	try {
		const parsed = JSON.parse(raw) as Partial<OAuthSession>;
		if (
			typeof parsed.accessToken !== 'string' ||
			!parsed.accessToken ||
			typeof parsed.refreshToken !== 'string' ||
			!parsed.refreshToken ||
			typeof parsed.expiresAt !== 'number'
		) {
			return null;
		}
		return {
			accessToken: parsed.accessToken,
			refreshToken: parsed.refreshToken,
			expiresAt: parsed.expiresAt,
			accountEmail: typeof parsed.accountEmail === 'string' ? parsed.accountEmail : null,
			accountPlan: typeof parsed.accountPlan === 'string' ? parsed.accountPlan : null,
		};
	} catch {
		return null;
	}
}

export interface OAuthCallbackResult {
	ok: boolean;
	cancelled?: boolean;
	ignored?: boolean;
	email?: string | null;
	error?: string;
}

export interface NiceScribeOAuthManagerOptions {
	storage: OAuthStorageAdapter;
	origin?: string;
	requester?: OAuthRequestFn;
	now?: () => number;
}

export class NiceScribeOAuthManager {
	readonly origin: string;
	private readonly storage: OAuthStorageAdapter;
	private readonly requester: OAuthRequestFn;
	private readonly now: () => number;
	private readonly listeners = new Set<() => void>();
	private reconnectRequired = false;
	private refreshInFlight: Promise<string> | null = null;

	constructor(options: NiceScribeOAuthManagerOptions) {
		this.origin = (options.origin ?? NICESCRIBE_ORIGIN).replace(/\/+$/, '');
		this.storage = options.storage;
		this.requester = options.requester ?? requestUrl;
		this.now = options.now ?? (() => Date.now());
	}

	get redirectUri(): string {
		return `${this.origin}${OAUTH_REDIRECT_PATH}`;
	}

	get resource(): string {
		return `${this.origin}${OAUTH_RESOURCE_PATH}`;
	}

	get issuer(): string {
		return `${this.origin}${OAUTH_ISSUER_PATH}`;
	}

	onChange(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	private emitChange(): void {
		for (const listener of [...this.listeners]) {
			try {
				listener();
			} catch {
				// Listener failure should never break auth state updates.
			}
		}
	}

	getSession(): OAuthSession | null {
		return parseStoredSession(this.storage.getSecret(SECRET_STORAGE_KEY));
	}

	private writeSession(session: OAuthSession): void {
		this.storage.setSecret(SECRET_STORAGE_KEY, JSON.stringify(session));
	}

	private clearSession(): void {
		this.storage.setSecret(SECRET_STORAGE_KEY, '');
	}

	private getActivePendingFlow(): PendingOAuthFlow | null {
		const pending = this.storage.loadPending();
		if (!pending) {
			return null;
		}
		if (this.now() - pending.createdAt > PENDING_AUTH_TTL_MS) {
			this.storage.savePending(null);
			return null;
		}
		return pending;
	}

	getStatus(): AuthConnectionStatus {
		if (this.getActivePendingFlow()) {
			return 'connecting';
		}
		if (this.getSession()) {
			return 'connected';
		}
		if (this.reconnectRequired) {
			return 'reconnect_required';
		}
		return 'disconnected';
	}

	isConnected(): boolean {
		return this.getSession() !== null;
	}

	getAccountEmail(): string | null {
		return this.getSession()?.accountEmail ?? null;
	}

	/** Creates a single-use PKCE authorization request and persists state/verifier in device-local storage. */
	async beginAuthorization(): Promise<string> {
		const state = generateRandomBase64Url(32);
		const codeVerifier = generateRandomBase64Url(48);
		const codeChallenge = await computePkceChallenge(codeVerifier);

		this.reconnectRequired = false;
		this.storage.savePending({
			state,
			codeVerifier,
			createdAt: this.now(),
		});
		this.emitChange();

		const params = new URLSearchParams({
			response_type: 'code',
			client_id: OAUTH_CLIENT_ID,
			redirect_uri: this.redirectUri,
			scope: OAUTH_SCOPES,
			resource: this.resource,
			code_challenge: codeChallenge,
			code_challenge_method: 'S256',
			state,
		});
		return `${this.origin}/api/auth/oauth2/authorize?${params.toString()}`;
	}

	cancelAuthorization(): void {
		this.storage.savePending(null);
		this.emitChange();
	}

	/** Local-only disconnect: clears device tokens and any pending authorization state. */
	disconnectLocal(): void {
		this.storage.savePending(null);
		this.clearSession();
		this.reconnectRequired = false;
		this.emitChange();
	}

	markReconnectRequired(): void {
		this.clearSession();
		this.reconnectRequired = true;
		this.emitChange();
	}

	/** Handles `obsidian://nicescribe-auth?...` callbacks from the first-party HTTPS relay page. */
	async handleProtocolCallback(params: Record<string, string | undefined>): Promise<OAuthCallbackResult> {
		const rawPending = this.storage.loadPending();
		if (!rawPending) {
			return { ok: false, ignored: true, error: 'No pending NiceScribe sign-in found.' };
		}
		if (this.now() - rawPending.createdAt > PENDING_AUTH_TTL_MS) {
			this.storage.savePending(null);
			this.emitChange();
			return { ok: false, error: 'Sign-in link expired. Start connecting again in plugin settings.' };
		}
		const state = params.state?.trim() ?? '';
		if (!state || state !== rawPending.state) {
			// Ignore mismatched callbacks without clobbering the active pending authorization.
			return { ok: false, ignored: true, error: 'Authorization state did not match.' };
		}

		// Single-use: consume the pending state + PKCE verifier immediately once matched.
		this.storage.savePending(null);

		const iss = params.iss?.trim();
		if (iss && iss.replace(/\/+$/, '') !== this.issuer) {
			this.emitChange();
			return { ok: false, error: 'Unexpected authorization server issuer.' };
		}

		const oauthError = params.error?.trim();
		if (oauthError) {
			this.emitChange();
			if (oauthError === 'access_denied') {
				return { ok: false, cancelled: true };
			}
			return { ok: false, error: 'NiceScribe sign-in could not be completed. Try again.' };
		}

		const code = params.code?.trim();
		if (!code) {
			this.emitChange();
			return { ok: false, error: 'Missing authorization code.' };
		}

		const body = new URLSearchParams({
			grant_type: 'authorization_code',
			client_id: OAUTH_CLIENT_ID,
			code,
			code_verifier: rawPending.codeVerifier,
			redirect_uri: this.redirectUri,
			resource: this.resource,
		}).toString();

		const tokenResponse = await this.requester({
			url: `${this.origin}/api/auth/oauth2/token`,
			method: 'POST',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
			body,
			throw: false,
		});

		if (tokenResponse.status < 200 || tokenResponse.status >= 300) {
			this.emitChange();
			return { ok: false, error: 'Could not complete NiceScribe sign-in. Try connecting again.' };
		}

		const tokenData = tokenResponse.json as {
			access_token?: string;
			refresh_token?: string;
			expires_in?: number;
		};
		if (!tokenData.access_token || !tokenData.refresh_token) {
			this.emitChange();
			return { ok: false, error: 'NiceScribe did not return a complete OAuth session.' };
		}

		const expiresInSeconds =
			typeof tokenData.expires_in === 'number' && tokenData.expires_in > 0 ? tokenData.expires_in : 900;
		const session: OAuthSession = {
			accessToken: tokenData.access_token,
			refreshToken: tokenData.refresh_token,
			expiresAt: this.now() + expiresInSeconds * 1000,
			accountEmail: null,
			accountPlan: null,
		};

		try {
			const meResponse = await this.requester({
				url: `${this.origin}/api/v1/me`,
				method: 'GET',
				headers: { Authorization: `Bearer ${session.accessToken}` },
				throw: false,
			});
			if (meResponse.status >= 200 && meResponse.status < 300) {
				const me = meResponse.json as NiceScribeMeResponse;
				session.accountEmail = me.user?.email ?? null;
				session.accountPlan = me.user?.plan ?? null;
			}
		} catch {
			// Best-effort profile fetch; connection still succeeds even if /me transiently fails.
		}

		this.reconnectRequired = false;
		this.writeSession(session);
		this.emitChange();
		return { ok: true, email: session.accountEmail };
	}

	/** Returns a fresh access token, refreshing proactively in a single flight when nearing expiry. */
	async getAccessToken(forceRefresh = false): Promise<string> {
		const session = this.getSession();
		if (!session) {
			if (this.reconnectRequired) {
				throw new NiceScribeOAuthError(
					'Your NiceScribe connection expired or was disconnected. Reconnect in plugin settings.',
					'reconnect_required',
					401,
				);
			}
			throw new NiceScribeOAuthError(
				'Connect your NiceScribe account in plugin settings first.',
				'not_connected',
				401,
			);
		}
		if (!forceRefresh && session.expiresAt - this.now() > ACCESS_TOKEN_REFRESH_MARGIN_MS) {
			return session.accessToken;
		}
		return this.refreshAccessTokenSingleFlight();
	}

	/**
	 * Serializes refresh requests so concurrent 401s or expiring requests never reuse a rotated
	 * refresh token (the server enforces `refreshTokenReuseInterval = 0`).
	 */
	async refreshAccessTokenSingleFlight(): Promise<string> {
		if (this.refreshInFlight) {
			return this.refreshInFlight;
		}
		const promise = this.performRefresh().finally(() => {
			if (this.refreshInFlight === promise) {
				this.refreshInFlight = null;
			}
		});
		this.refreshInFlight = promise;
		return promise;
	}

	private async performRefresh(): Promise<string> {
		const latest = this.getSession();
		if (!latest?.refreshToken) {
			this.markReconnectRequired();
			throw new NiceScribeOAuthError(
				'Your NiceScribe connection expired or was disconnected. Reconnect in plugin settings.',
				'reconnect_required',
				401,
			);
		}

		const body = new URLSearchParams({
			grant_type: 'refresh_token',
			client_id: OAUTH_CLIENT_ID,
			refresh_token: latest.refreshToken,
			resource: this.resource,
		}).toString();

		const response = await this.requester({
			url: `${this.origin}/api/auth/oauth2/token`,
			method: 'POST',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
			body,
			throw: false,
		});

		if (response.status >= 200 && response.status < 300) {
			const payload = response.json as {
				access_token?: string;
				refresh_token?: string;
				expires_in?: number;
			};
			if (!payload.access_token) {
				throw new NiceScribeOAuthError('Token refresh response was missing access_token.', 'refresh_failed', 502);
			}
			const expiresInSeconds =
				typeof payload.expires_in === 'number' && payload.expires_in > 0 ? payload.expires_in : 900;
			const updated: OAuthSession = {
				accessToken: payload.access_token,
				refreshToken: payload.refresh_token ?? latest.refreshToken,
				expiresAt: this.now() + expiresInSeconds * 1000,
				accountEmail: latest.accountEmail ?? null,
				accountPlan: latest.accountPlan ?? null,
			};
			this.reconnectRequired = false;
			this.writeSession(updated);
			return updated.accessToken;
		}

		let oauthErrorCode = '';
		try {
			const errorJson = response.json as { error?: string } | undefined;
			oauthErrorCode = errorJson?.error ?? '';
		} catch {
			// Ignore malformed error body.
		}

		if (
			response.status === 400 ||
			response.status === 401 ||
			oauthErrorCode === 'invalid_grant' ||
			oauthErrorCode === 'invalid_token' ||
			oauthErrorCode === 'unauthorized_client'
		) {
			this.markReconnectRequired();
			throw new NiceScribeOAuthError(
				'Your NiceScribe connection expired or was disconnected. Reconnect in plugin settings.',
				'reconnect_required',
				401,
			);
		}

		throw new NiceScribeOAuthError(
			`Could not refresh NiceScribe session (HTTP ${response.status}).`,
			'refresh_failed',
			response.status,
		);
	}

	/**
	 * Handles a 401 from a NiceScribe resource route: uses a newer token if another caller already
	 * refreshed, otherwise attempts one single-flight refresh; returns null if reconnection is needed.
	 */
	async recoverFromUnauthorized(failedAccessToken: string): Promise<string | null> {
		const current = this.getSession();
		if (current && current.accessToken !== failedAccessToken) {
			return current.accessToken;
		}
		try {
			return await this.refreshAccessTokenSingleFlight();
		} catch (error) {
			if (error instanceof NiceScribeOAuthError && error.code === 'reconnect_required') {
				return null;
			}
			throw error;
		}
	}
}

/**
 * OAuth2 Authorization Code + PKCE for a public client (no secret).
 * Flow + endpoints per yoto.dev/authentication/headless-cli-auth.
 *
 * INVARIANT (CLAUDE.md #1): refresh tokens are single-use. The caller MUST
 * persist the returned refresh token (atomically) BEFORE using the new access
 * token. This module only performs the network exchange; persistence is the
 * tokenStore's job, and the spike wires them in the correct order.
 */
import { AUDIENCE, AUTHORIZE_URL, REDIRECT_URI, SCOPES, TOKEN_REFRESH_BUFFER_SECONDS, TOKEN_URL } from '../settings.ts';
import { type StoredTokens, TokenStore } from './tokenStore.ts';

export interface TokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in?: number;
  token_type?: string;
  scope?: string;
}

/** Build the authorize URL the user opens in a browser. */
export function buildAuthorizeUrl(opts: {
  clientId: string;
  challenge: string;
  state: string;
  scope?: string;
}): string {
  const params = new URLSearchParams({
    audience: AUDIENCE,
    response_type: 'code',
    client_id: opts.clientId,
    scope: opts.scope ?? SCOPES,
    code_challenge: opts.challenge,
    code_challenge_method: 'S256',
    redirect_uri: REDIRECT_URI,
    state: opts.state,
  });
  return `${AUTHORIZE_URL}?${params.toString()}`;
}

async function postToken(body: Record<string, string>): Promise<TokenResponse> {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body).toString(),
  });
  if (!res.ok) {
    // Never log the body of a successful token response; an error body is safe
    // and is the only way to see Auth0's reason (invalid_grant, etc.).
    const text = await res.text().catch(() => '');
    throw new Error(`token endpoint ${res.status}: ${text}`);
  }
  return (await res.json()) as TokenResponse;
}

/** Exchange an authorization code (+ PKCE verifier) for tokens. */
export function exchangeCode(opts: {
  clientId: string;
  code: string;
  verifier: string;
}): Promise<TokenResponse> {
  return postToken({
    grant_type: 'authorization_code',
    client_id: opts.clientId,
    code: opts.code,
    code_verifier: opts.verifier,
    redirect_uri: REDIRECT_URI,
  });
}

/** Redeem a single-use refresh token for a fresh access + refresh token. */
export function refresh(opts: {
  clientId: string;
  refreshToken: string;
}): Promise<TokenResponse> {
  return postToken({
    grant_type: 'refresh_token',
    client_id: opts.clientId,
    refresh_token: opts.refreshToken,
  });
}

/**
 * Decode a JWT's `exp` (seconds since epoch) without verifying the signature —
 * we only use it to schedule proactive refreshes. Returns null if unparseable.
 */
export function jwtExpiry(accessToken: string): number | null {
  const parts = accessToken.split('.');
  if (parts.length < 2 || !parts[1]) {
    return null;
  }
  try {
    const json = Buffer.from(parts[1], 'base64url').toString('utf8');
    const payload = JSON.parse(json) as { exp?: number };
    return typeof payload.exp === 'number' ? payload.exp : null;
  } catch {
    return null;
  }
}

type Logger = (msg: string) => void;

/**
 * Owns the live token lifecycle for one Yoto account.
 *
 * Single refresh path, serialized by a promise mutex so concurrent callers
 * (e.g. several MQTT clients all hitting an expired token at once) cannot
 * double-spend the single-use refresh token. (CLAUDE.md #1 — "All refreshes go
 * through the mutex in auth/oauthClient.ts. Never add a second refresh path.")
 */
export class AuthSession {
  private tokens: StoredTokens | null;
  private refreshing: Promise<string> | null = null;

  constructor(
    private readonly clientId: string,
    private readonly store: TokenStore,
    private readonly log: Logger = () => {},
  ) {
    this.tokens = store.load();
  }

  get isLinked(): boolean {
    return this.tokens !== null;
  }

  /** Persist a fresh token set (refresh token written BEFORE it is used). */
  setTokens(res: TokenResponse): void {
    this.tokens = {
      access_token: res.access_token,
      refresh_token: res.refresh_token,
      obtained_at: Date.now(),
    };
    this.store.save(this.tokens); // atomic; rotated refresh token now durable
  }

  /** Complete first-time linking from an authorization code. */
  async linkWithCode(code: string, verifier: string): Promise<void> {
    const res = await exchangeCode({ clientId: this.clientId, code, verifier });
    this.setTokens(res);
    this.log('linked: tokens stored');
  }

  /**
   * Return a valid access token, refreshing proactively if it expires within
   * the buffer window. All refreshes funnel through one in-flight promise.
   */
  async getAccessToken(): Promise<string> {
    if (!this.tokens) {
      throw new Error('not linked: run the auth flow first');
    }
    const exp = jwtExpiry(this.tokens.access_token);
    const now = Math.floor(Date.now() / 1000);
    if (exp !== null && exp - now > TOKEN_REFRESH_BUFFER_SECONDS) {
      return this.tokens.access_token;
    }
    return this.doRefresh();
  }

  /** Force a refresh now (used on reactive 401s). Shares the same mutex. */
  forceRefresh(): Promise<string> {
    return this.doRefresh();
  }

  private doRefresh(): Promise<string> {
    if (this.refreshing) {
      return this.refreshing;
    }
    this.refreshing = (async () => {
      const current = this.tokens;
      if (!current) {
        throw new Error('not linked');
      }
      this.log('refreshing access token');
      const res = await refresh({
        clientId: this.clientId,
        refreshToken: current.refresh_token,
      });
      this.setTokens(res); // persist rotated refresh token BEFORE returning AT
      return res.access_token;
    })();
    // Clear the mutex once settled, regardless of outcome.
    this.refreshing.finally(() => {
      this.refreshing = null;
    }).catch(() => {});
    return this.refreshing;
  }
}

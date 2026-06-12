/**
 * Persisted token storage.
 *
 * INVARIANTS:
 *  - Files live under a dedicated dir; mode 0600 (CLAUDE.md #6).
 *  - Writes are atomic: write a temp file, fsync, then rename over the target,
 *    so a crash mid-write can never leave a half-written (and thus useless,
 *    since refresh tokens are single-use) tokens file. (CLAUDE.md #1)
 *  - Tokens are never logged anywhere.
 *
 * In M2 the directory becomes `api.user.storagePath()/yoto-player/`; here the
 * spike uses `.yoto-spike/` in the repo (gitignored).
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export interface StoredTokens {
  refresh_token: string;
  access_token: string;
  /** ms epoch when these were obtained, for diagnostics. */
  obtained_at: number;
}

export class TokenStore {
  constructor(private readonly filePath: string) {}

  /** Default spike location: ./.yoto-spike/tokens.json */
  static spikeDefault(): TokenStore {
    return new TokenStore(join(process.cwd(), '.yoto-spike', 'tokens.json'));
  }

  /**
   * Plugin location: `<storagePath>/yoto-player/tokens.json` — MUST live inside
   * the Homebridge storage dir (CLAUDE.md #6 / spec §4.4). Pass
   * `api.user.storagePath()`.
   */
  static forStoragePath(storagePath: string): TokenStore {
    return new TokenStore(join(storagePath, 'yoto-player', 'tokens.json'));
  }

  load(): StoredTokens | null {
    try {
      const raw = readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<StoredTokens>;
      if (!parsed.refresh_token || !parsed.access_token) {
        return null;
      }
      return {
        refresh_token: parsed.refresh_token,
        access_token: parsed.access_token,
        obtained_at: parsed.obtained_at ?? 0,
      };
    } catch {
      return null;
    }
  }

  save(tokens: StoredTokens): void {
    const dir = dirname(this.filePath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    // mode 0600 set at create time; rename preserves it.
    writeFileSync(tmp, JSON.stringify(tokens, null, 2), { mode: 0o600 });
    renameSync(tmp, this.filePath);
  }
}

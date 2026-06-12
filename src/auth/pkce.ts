/**
 * PKCE (RFC 7636) helpers using node:crypto — no third-party dependency.
 */
import { createHash, randomBytes } from 'node:crypto';

/** base64url without padding, per RFC 7636 §A. */
function base64url(buf: Buffer): string {
  return buf
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

/** A high-entropy code verifier (43–128 chars). 32 random bytes → 43 chars. */
export function generateVerifier(): string {
  return base64url(randomBytes(32));
}

/** S256 challenge = base64url(SHA-256(verifier)). */
export function challengeFromVerifier(verifier: string): string {
  return base64url(createHash('sha256').update(verifier).digest());
}

export interface PkcePair {
  verifier: string;
  challenge: string;
}

export function generatePkcePair(): PkcePair {
  const verifier = generateVerifier();
  return { verifier, challenge: challengeFromVerifier(verifier) };
}

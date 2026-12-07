// Liens d'accès valables 7 jours — logique pure, partagée par manage-users
// (émission) et redeem-access-link (consommation). Testée en vitest :
// tests/unit/access-link.test.js. Table : migration 20261207000003.
//
// Aucun enjeu de paie.

/** Durée de validité, à compter de l'envoi (demande de Jérémie, 07/12/2026). */
export const ACCESS_LINK_TTL_DAYS = 7;
const TTL_MS = ACCESS_LINK_TTL_DAYS * 24 * 60 * 60 * 1000;

/** Paramètre d'URL porté par le lien de l'email. */
export const ACCESS_LINK_PARAM = 'acces';

/** Jeton : 32 octets aléatoires en base64url, soit 43 caractères. */
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

export type AccessLinkKind = 'invite' | 'recovery';
export type AccessLinkStatus = 'ok' | 'unknown' | 'replaced' | 'used' | 'expired';

export interface AccessLinkRow {
  expires_at: string;
  used_at: string | null;
  revoked_at: string | null;
}

/** Expiration = instant d'émission + 7 jours, à la milliseconde près. */
export function accessLinkExpiry(sentAt: Date): Date {
  return new Date(sentAt.getTime() + TTL_MS);
}

export function isAccessToken(token: unknown): token is string {
  return typeof token === 'string' && TOKEN_RE.test(token);
}

function base64url(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Empreinte SHA-256 en hexadécimal : seule forme stockée en base. */
export async function hashAccessToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function newAccessToken(): Promise<{ token: string; hash: string }> {
  const token = base64url(crypto.getRandomValues(new Uint8Array(32)));
  return { token, hash: await hashAccessToken(token) };
}

/** Lien mis dans l'email. */
export function accessLinkUrl(appUrl: string, token: string): string {
  const url = new URL(appUrl);
  url.searchParams.set(ACCESS_LINK_PARAM, token);
  return url.toString();
}

/**
 * Pourquoi un lien n'est pas (ou plus) utilisable. Ordre voulu : un lien
 * remplacé par un renvoi le dit d'abord — c'est la cause à corriger
 * (« utilisez le dernier email »), même s'il est aussi expiré.
 */
export function accessLinkStatus(row: AccessLinkRow | null | undefined, now: Date): AccessLinkStatus {
  if (!row) return 'unknown';
  if (row.revoked_at) return 'replaced';
  if (row.used_at) return 'used';
  const exp = Date.parse(row.expires_at);
  if (!Number.isFinite(exp) || exp <= now.getTime()) return 'expired';
  return 'ok';
}

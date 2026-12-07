import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  ACCESS_LINK_TTL_DAYS,
  ACCESS_LINK_PARAM,
  accessLinkExpiry,
  accessLinkStatus,
  accessLinkUrl,
  hashAccessToken,
  isAccessToken,
  newAccessToken,
} from '../../supabase/functions/_shared/access-link.ts';

const SQL = readFileSync('supabase/migrations/20261207000003_access_links.sql', 'utf8');

describe('durée de validité', () => {
  it('7 jours exactement à compter de l’envoi, heure comprise', () => {
    expect(ACCESS_LINK_TTL_DAYS).toBe(7);
    const sent = new Date('2026-12-07T13:03:08.520Z');
    expect(accessLinkExpiry(sent).toISOString()).toBe('2026-12-14T13:03:08.520Z');
  });

  it('ne dépend pas du changement d’heure (durée, pas date civile)', () => {
    // Passage à l'heure d'été en France le 28/03/2027 : 7 × 24 h pile.
    const sent = new Date('2027-03-25T09:00:00Z');
    expect(accessLinkExpiry(sent).getTime() - sent.getTime()).toBe(7 * 24 * 3600 * 1000);
  });
});

describe('jeton', () => {
  it('43 caractères base64url, deux jetons jamais égaux', async () => {
    const a = await newAccessToken();
    const b = await newAccessToken();
    expect(isAccessToken(a.token)).toBe(true);
    expect(a.token).not.toBe(b.token);
    expect(a.hash).not.toBe(b.hash);
  });

  it('l’empreinte stockée est le SHA-256 hexadécimal du jeton, jamais le jeton', async () => {
    const { token, hash } = await newAccessToken();
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).toBe(await hashAccessToken(token));
    expect(hash).not.toContain(token);
    // Vecteur connu : SHA-256("abc")
    expect(await hashAccessToken('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  it('la base refuse toute autre forme que l’empreinte', () => {
    expect(SQL).toMatch(/token_hash\s+text\s+not null unique check \(token_hash ~ '\^\[0-9a-f\]\{64\}\$'\)/);
  });

  it('rejette ce qui n’est pas un jeton', () => {
    for (const bad of [undefined, null, '', 'abc', 'x'.repeat(42), 'x'.repeat(44), `${'x'.repeat(42)}=`, 12]) {
      expect(isAccessToken(bad)).toBe(false);
    }
  });
});

describe('lien de l’email', () => {
  it('pointe sur l’application avec ?acces=', () => {
    const t = 'A'.repeat(43);
    expect(ACCESS_LINK_PARAM).toBe('acces');
    expect(accessLinkUrl('https://jtechserge.github.io/amivetpulse/', t)).toBe(
      `https://jtechserge.github.io/amivetpulse/?acces=${t}`
    );
  });
});

describe('accessLinkStatus', () => {
  const now = new Date('2026-12-10T10:00:00Z');
  const fresh = { expires_at: '2026-12-14T13:03:08Z', used_at: null, revoked_at: null };

  it('valable', () => {
    expect(accessLinkStatus(fresh, now)).toBe('ok');
  });

  it('inconnu', () => {
    expect(accessLinkStatus(null, now)).toBe('unknown');
    expect(accessLinkStatus(undefined, now)).toBe('unknown');
  });

  it('déjà utilisé (usage unique)', () => {
    expect(accessLinkStatus({ ...fresh, used_at: '2026-12-08T08:00:00Z' }, now)).toBe('used');
  });

  it('expiré à l’instant même de l’expiration', () => {
    expect(accessLinkStatus(fresh, new Date('2026-12-14T13:03:08Z'))).toBe('expired');
    expect(accessLinkStatus(fresh, new Date('2026-12-14T13:03:07.999Z'))).toBe('ok');
    expect(accessLinkStatus({ ...fresh, expires_at: 'n’importe quoi' }, now)).toBe('expired');
  });

  it('remplacé par un renvoi : dit en premier, même expiré ou utilisé', () => {
    const revoked = { ...fresh, revoked_at: '2026-12-09T08:00:00Z' };
    expect(accessLinkStatus(revoked, now)).toBe('replaced');
    expect(accessLinkStatus({ ...revoked, expires_at: '2026-12-01T00:00:00Z' }, now)).toBe('replaced');
  });
});

describe('migration access_links', () => {
  it('aucun accès client', () => {
    expect(SQL).toMatch(/alter table access_links enable row level security;/);
    expect(SQL).toMatch(/revoke all on table access_links from anon, authenticated;/);
    expect(SQL).not.toMatch(/create policy/i);
    expect(SQL).not.toMatch(/\bgrant\s/i);
  });

  it('suit la suppression du compte', () => {
    expect(SQL).toMatch(/user_id\s+uuid\s+not null references auth\.users\(id\) on delete cascade/);
  });

  it('deux sortes de lien seulement', () => {
    expect(SQL).toMatch(/kind in \('invite', 'recovery'\)/);
  });
});

describe('Edge Functions — contrat', () => {
  const MANAGE = readFileSync('supabase/functions/manage-users/index.ts', 'utf8');
  const REDEEM = readFileSync('supabase/functions/redeem-access-link/index.ts', 'utf8');

  it('manage-users n’envoie plus jamais un lien Supabase (24 h) par email', () => {
    expect(MANAGE).not.toMatch(/properties\.action_link/);
    // Invitation et renvoi passent tous deux par le lien de 7 jours.
    expect(MANAGE.match(/accessLink: await issueAccessLink\(/g)).toHaveLength(2);
  });

  it('un renvoi annule le lien inutilisé précédent avant d’en créer un', () => {
    const fn = MANAGE.slice(MANAGE.indexOf('async function issueAccessLink'));
    expect(fn.indexOf("update({ revoked_at:")).toBeGreaterThan(-1);
    expect(fn.indexOf("update({ revoked_at:")).toBeLessThan(fn.indexOf('.insert({'));
  });

  it('redeem consomme en une seule requête conditionnelle (usage unique, non remplacé, non expiré)', () => {
    expect(REDEEM).toMatch(
      /\.update\(\{ used_at: nowIso \}\)\s*\.eq\('token_hash', hash\)\s*\.is\('used_at', null\)\s*\.is\('revoked_at', null\)\s*\.gt\('expires_at', nowIso\)/
    );
  });

  it('redeem rend le lien si le lien Supabase n’a pas pu être fabriqué', () => {
    expect(REDEEM).toMatch(/update\(\{ used_at: null \}\)\.eq\('token_hash', hash\)/);
  });
});

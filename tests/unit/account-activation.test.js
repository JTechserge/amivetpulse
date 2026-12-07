import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { activationState, activationTooltip, PASSWORD_LOGIN_TRACKING_SINCE } from '../../src/lib/account-activation.js';

const BEFORE = '2026-11-20T09:00:00Z';
const AFTER = '2026-12-10T09:00:00Z';

describe('activationState', () => {
  it('✅ dès qu’une connexion par mot de passe est constatée', () => {
    expect(activationState({ has_password: true, last_sign_in_at: AFTER, first_password_login_at: AFTER })).toBe(
      'active'
    );
  });

  it('⏳ invité dont le lien n’a jamais servi', () => {
    expect(activationState({ has_password: false, last_sign_in_at: null })).toBe('invited');
    expect(activationState({})).toBe('invited');
  });

  it('⚠️ lien ouvert (ou consommé par un filtre de messagerie) sans mot de passe', () => {
    expect(activationState({ has_password: false, last_sign_in_at: AFTER })).toBe('link_used');
  });

  it('🔑 mot de passe choisi, pas encore de connexion avec depuis le début du suivi', () => {
    expect(activationState({ has_password: true, last_sign_in_at: AFTER })).toBe('password_set');
    // Mot de passe posé sans aucune ouverture de session
    expect(activationState({ has_password: true, last_sign_in_at: null })).toBe('password_set');
  });

  it('☑️ compte actif avant le suivi : on ne prétend pas savoir', () => {
    expect(activationState({ has_password: true, last_sign_in_at: BEFORE })).toBe('legacy');
  });

  it('a besoin d’un has_password strictement vrai (absent = pas de mot de passe)', () => {
    expect(activationState({ last_sign_in_at: BEFORE })).toBe('link_used');
  });

  it('ignore une date illisible au lieu de la tenir pour une connexion', () => {
    expect(activationState({ has_password: false, last_sign_in_at: 'pas une date' })).toBe('invited');
    expect(activationState({ has_password: true, first_password_login_at: 'xx' })).toBe('password_set');
  });

  it('le suivi commence le 07/12/2026', () => {
    expect(PASSWORD_LOGIN_TRACKING_SINCE).toBe('2026-12-07T00:00:00Z');
  });
});

describe('activationTooltip', () => {
  it('donne la date de première connexion par mot de passe pour un compte actif', () => {
    expect(activationTooltip({ has_password: true, first_password_login_at: '2026-12-10T09:00:00Z' })).toBe(
      'Connecté avec son mot de passe — première connexion par mot de passe le 10/12/2026'
    );
  });

  it('donne la date d’invitation pour un invité', () => {
    expect(activationTooltip({ invited_at: '2026-12-01T10:00:00Z' })).toBe(
      'Le lien d’invitation n’a jamais été utilisé — invité le 01/12/2026'
    );
  });

  it('donne la dernière connexion sinon, et rien si elle manque', () => {
    expect(activationTooltip({ has_password: false, last_sign_in_at: '2026-12-08T22:30:00Z' })).toBe(
      'Lien ouvert ou consommé sans mot de passe : renvoyer l’invitation (Modifier) — dernière connexion le 08/12/2026'
    );
    expect(activationTooltip({ has_password: true })).toBe('Pas encore connecté avec son mot de passe');
  });
});

describe('migration 20261207000001 — activation des comptes', () => {
  const SQL = readFileSync(
    new URL('../../supabase/migrations/20261207000001_account_activation.sql', import.meta.url),
    'utf8'
  );
  const flat = SQL.replace(/--[^\n]*/g, '').replace(/\s+/g, ' ');

  it('record_password_login vérifie la méthode « password » dans le JWT, côté serveur', () => {
    expect(flat).toContain(`auth.jwt() -> 'amr' @> '[{"method": "password"}]'::jsonb`);
  });

  it('record_password_login n’écrit que la ligne de l’appelant, et une seule fois', () => {
    expect(flat).toContain('where id = auth.uid() and first_password_login_at is null');
  });

  it('record_password_login est fermée à anon et ouverte aux comptes connectés', () => {
    expect(flat).toContain('revoke all on function record_password_login() from public, anon');
    expect(flat).toContain('grant execute on function record_password_login() to authenticated');
  });

  it('account_auth_status est réservée au service_role et ne renvoie jamais le hash', () => {
    expect(flat).toContain('revoke all on function account_auth_status() from public, anon, authenticated');
    expect(flat).toContain('grant execute on function account_auth_status() to service_role');
    const body = flat.slice(
      flat.indexOf('function account_auth_status()'),
      flat.indexOf('revoke all on function account_auth_status')
    );
    // encrypted_password n'apparaît que dans le test booléen, jamais en sortie.
    expect(body).toContain(`coalesce(u.encrypted_password, '') <> '' as has_password`);
    expect(body.match(/encrypted_password/g)).toHaveLength(1);
  });

  it('les fonctions SECURITY DEFINER figent leur search_path', () => {
    const definers = flat.match(/security definer set search_path = [^ ]+ [^ ]+/gi) || [];
    expect(definers).toEqual([
      'security definer set search_path = public, pg_temp',
      'security definer set search_path = public, pg_temp',
    ]);
  });
});

describe('authRecordPasswordLogin — ne bloque jamais la connexion', () => {
  it('appelle la RPC avec le jeton de la session mot de passe', async () => {
    const { authRecordPasswordLogin } = await import('../../src/auth.js');
    const calls = [];
    const ok = await authRecordPasswordLogin('jeton-test', async (url, opts) => {
      calls.push({ url, opts });
      return { ok: true };
    });
    expect(ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toMatch(/\/rest\/v1\/rpc\/record_password_login$/);
    expect(calls[0].opts.method).toBe('POST');
    expect(calls[0].opts.headers.Authorization).toBe('Bearer jeton-test');
  });

  it('avale une panne réseau au lieu de la propager', async () => {
    const { authRecordPasswordLogin } = await import('../../src/auth.js');
    await expect(
      authRecordPasswordLogin('jeton-test', async () => {
        throw new TypeError('Failed to fetch');
      })
    ).resolves.toBe(false);
  });

  it('rend false sur une réponse serveur en erreur (migration absente : 404)', async () => {
    const { authRecordPasswordLogin } = await import('../../src/auth.js');
    await expect(authRecordPasswordLogin('jeton-test', async () => ({ ok: false, status: 404 }))).resolves.toBe(false);
  });

  it('la page de connexion ne l’attend pas avant d’entrer dans l’application', () => {
    const src = readFileSync(new URL('../../src/login.js', import.meta.url), 'utf8');
    expect(src).toContain('void authRecordPasswordLogin(session?.access_token);');
    expect(src).not.toMatch(/await\s+authRecordPasswordLogin/);
  });
});

import { describe, it, expect, vi, afterEach } from 'vitest';
import { signInErrorMessage } from '../../src/lib/auth-errors.js';
import { authSignIn } from '../../src/auth.js';

describe('message de refus de connexion', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('authSignIn affiche un message clair pour un mauvais mot de passe', async () => {
    vi.stubGlobal('fetch', async () => ({
      ok: false,
      status: 400,
      json: async () => ({ code: 400, error_code: 'invalid_credentials', msg: 'Invalid login credentials' }),
    }));
    await expect(authSignIn('a@b.fr', 'x')).rejects.toThrow('Email ou mot de passe incorrect.');
  });
  it('trop de tentatives, même sans code', () => {
    expect(signInErrorMessage(429)).toContain('Trop de tentatives');
  });
  it('code inconnu : texte de Supabase, sinon le statut', () => {
    expect(signInErrorMessage(400, { error_code: 'autre', msg: 'Détail' })).toBe('Détail');
    expect(signInErrorMessage(500)).toBe('Erreur 500');
  });
});

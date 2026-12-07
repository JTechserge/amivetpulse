import { describe, it, expect, vi } from 'vitest';
import {
  ACCESS_LINK_PARAM,
  accessLinkMessage,
  isSafeActionLink,
  redeemAccessLink,
} from '../../src/lib/access-link.js';
import { ACCESS_LINK_PARAM as EDGE_PARAM } from '../../supabase/functions/_shared/access-link.ts';

const AUTH = 'https://ubowqtowyqmpraoxbaoo.supabase.co/auth/v1/';
const FN = 'https://ubowqtowyqmpraoxbaoo.supabase.co/functions/v1/';
const GOOD = `${AUTH}verify?token=abc&type=invite&redirect_to=https%3A%2F%2Fjtechserge.github.io%2Famivetpulse%2F`;

const reply = (body) => vi.fn().mockResolvedValue({ json: () => Promise.resolve(body) });

describe('paramètre d’URL', () => {
  it('identique côté application et côté Edge', () => {
    expect(ACCESS_LINK_PARAM).toBe(EDGE_PARAM);
  });
});

describe('isSafeActionLink', () => {
  it('n’accepte que l’endpoint verify du projet Supabase', () => {
    expect(isSafeActionLink(GOOD, AUTH)).toBe(true);
    for (const bad of [
      'https://evil.example/auth/v1/verify?x',
      'https://ubowqtowyqmpraoxbaoo.supabase.co/auth/v1/token',
      'https://ubowqtowyqmpraoxbaoo.supabase.co.evil.example/auth/v1/verify',
      'javascript:alert(1)',
      '',
      null,
    ]) {
      expect(isSafeActionLink(bad, AUTH)).toBe(false);
    }
  });
});

describe('redeemAccessLink', () => {
  const opts = (fetchImpl) => ({ functionsUrl: FN, authUrl: AUTH, anonKey: 'anon', fetchImpl });

  it('appelle redeem-access-link avec le jeton', async () => {
    const f = reply({ ok: true, action_link: GOOD });
    await redeemAccessLink('T', opts(f));
    expect(f).toHaveBeenCalledWith(`${FN}redeem-access-link`, expect.objectContaining({ method: 'POST' }));
    expect(JSON.parse(f.mock.calls[0][1].body)).toEqual({ token: 'T' });
  });

  it('rend le lien Supabase à suivre', async () => {
    expect(await redeemAccessLink('T', opts(reply({ ok: true, action_link: GOOD })))).toEqual({
      ok: true,
      actionLink: GOOD,
    });
  });

  it('refuse de suivre un lien qui ne mène pas à Supabase', async () => {
    const r = await redeemAccessLink('T', opts(reply({ ok: true, action_link: 'https://evil.example/' })));
    expect(r).toEqual({ ok: false, reason: 'error' });
  });

  it('transmet la raison du refus', async () => {
    for (const reason of ['expired', 'replaced', 'used', 'unknown', 'rate_limited']) {
      expect(await redeemAccessLink('T', opts(reply({ ok: false, reason })))).toEqual({ ok: false, reason });
    }
  });

  it('ne lève jamais : réseau coupé ou réponse illisible', async () => {
    expect(await redeemAccessLink('T', opts(vi.fn().mockRejectedValue(new Error('offline'))))).toEqual({
      ok: false,
      reason: 'error',
    });
    const garbage = vi.fn().mockResolvedValue({ json: () => Promise.reject(new Error('x')) });
    expect(await redeemAccessLink('T', opts(garbage))).toEqual({ ok: false, reason: 'error' });
  });
});

describe('accessLinkMessage', () => {
  it('un message distinct par cause, qui dit quoi faire', () => {
    expect(accessLinkMessage('expired')).toMatch(/7 jours/);
    expect(accessLinkMessage('replaced')).toMatch(/dernier email/);
    expect(accessLinkMessage('used')).toMatch(/connectez-vous/);
    const all = ['expired', 'replaced', 'used', 'unknown', 'rate_limited', 'error'].map(accessLinkMessage);
    expect(new Set(all).size).toBe(all.length);
  });

  it('cause inconnue ou piégée → message générique', () => {
    expect(accessLinkMessage('nimporte')).toBe(accessLinkMessage('error'));
    expect(accessLinkMessage('__proto__')).toBe(accessLinkMessage('error'));
    expect(accessLinkMessage(undefined)).toBe(accessLinkMessage('error'));
  });
});

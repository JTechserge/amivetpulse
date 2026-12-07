import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  canSeePresence,
  buildPresenceRequest,
  presenceList,
  presenceLabel,
  presenceSummary,
  presenceReliable,
} from '../../src/lib/presence.js';

const REST = 'https://exemple.supabase.co/rest/v1/';

describe('canSeePresence', () => {
  it('réservé au rôle réel admin', () => {
    expect(canSeePresence({ role: 'admin' })).toBe(true);
    for (const role of ['vet', 'asv', 'vet_employe', undefined]) {
      expect(canSeePresence({ role })).toBe(false);
    }
    expect(canSeePresence(null)).toBe(false);
    expect(canSeePresence(undefined)).toBe(false);
  });
});

describe('buildPresenceRequest', () => {
  it('aucun envoi sans jeton', () => {
    expect(buildPresenceRequest({ restUrl: REST, anonKey: 'k', accessToken: null })).toBeNull();
    expect(buildPresenceRequest({ restUrl: REST, anonKey: 'k', accessToken: '' })).toBeNull();
  });

  it('signal ordinaire : RPC touch_presence, jeton de l’utilisateur, pas de keepalive', () => {
    const r = buildPresenceRequest({ restUrl: REST, anonKey: 'anon', accessToken: 'jwt' });
    expect(r.url).toBe('https://exemple.supabase.co/rest/v1/rpc/touch_presence');
    expect(r.init.method).toBe('POST');
    expect(r.init.keepalive).toBe(false);
    expect(r.init.headers.Authorization).toBe('Bearer jwt');
    expect(r.init.headers.apikey).toBe('anon');
    expect(JSON.parse(r.init.body)).toEqual({ p_leaving: false });
  });

  it('départ : keepalive pour survivre à la fermeture de la page', () => {
    const r = buildPresenceRequest({ restUrl: REST, anonKey: 'anon', accessToken: 'jwt', leaving: true });
    expect(r.init.keepalive).toBe(true);
    expect(JSON.parse(r.init.body)).toEqual({ p_leaving: true });
  });

  it('le corps ne porte jamais d’identité : elle vient du JWT', () => {
    const r = buildPresenceRequest({ restUrl: REST, anonKey: 'anon', accessToken: 'jwt', leaving: true });
    expect(Object.keys(JSON.parse(r.init.body))).toEqual(['p_leaving']);
  });

  it('les paramètres correspondent à la signature SQL de touch_presence', () => {
    const sql = readFileSync('supabase/migrations/20261207000002_user_presence.sql', 'utf8');
    expect(sql).toMatch(/function touch_presence\(p_leaving boolean default false\)/);
    expect(sql).toMatch(
      /function online_users\(\)\s*returns table\(user_id uuid, display_name text, role text, last_seen_at timestamptz, sessions integer\)/
    );
  });
});

describe('presenceList', () => {
  const rows = [
    { user_id: 'u-zoe', display_name: 'Zoé', sessions: 1 },
    { user_id: 'u-admin', display_name: 'Jérémie', sessions: 2 },
    { user_id: 'u-emilie', display_name: 'Émilie', sessions: 2 },
    { user_id: 'u-anon', display_name: null, sessions: 1 },
  ];

  it('retire l’admin lui-même, trie à la française', () => {
    expect(presenceList(rows, 'u-admin').map((p) => p.name)).toEqual(['Compte sans nom', 'Émilie', 'Zoé']);
  });

  it('compte les appareils, 1 par défaut', () => {
    const list = presenceList(rows, 'u-admin');
    expect(list.find((p) => p.id === 'u-emilie').sessions).toBe(2);
    expect(list.find((p) => p.id === 'u-zoe').sessions).toBe(1);
    expect(presenceList([{ user_id: 'x', display_name: 'X' }], null)[0].sessions).toBe(1);
  });

  it('ignore les réponses inattendues', () => {
    expect(presenceList(null, 'a')).toEqual([]);
    expect(presenceList({ error: 'x' }, 'a')).toEqual([]);
    expect(presenceList([null, {}, { display_name: 'Sans id' }], 'a')).toEqual([]);
  });
});

describe('presenceLabel / presenceSummary', () => {
  it('mentionne les appareils multiples', () => {
    expect(presenceLabel({ name: 'Marie', sessions: 1 })).toBe('Marie');
    expect(presenceLabel({ name: 'Marie', sessions: 3 })).toBe('Marie (3 appareils)');
  });

  it('liste les personnes présentes', () => {
    const rows = [
      { user_id: 'b', display_name: 'Paul', sessions: 1 },
      { user_id: 'a', display_name: 'Marie', sessions: 2 },
      { user_id: 'admin', display_name: 'Moi', sessions: 1 },
    ];
    expect(presenceSummary(rows, 'admin')).toBe('Application ouverte (2) : Marie (2 appareils), Paul');
  });

  it('personne d’autre que l’admin', () => {
    expect(presenceSummary([{ user_id: 'admin', display_name: 'Moi' }], 'admin')).toBe(
      "Personne d'autre n'a l'application ouverte"
    );
  });

  it('un échec de lecture n’est jamais affiché comme « personne »', () => {
    expect(presenceSummary(null, 'admin')).toBe('Application ouverte : information indisponible');
  });

  it('signal de l’admin absent de la liste (claim session_id manquant, réseau) : jamais « personne »', () => {
    expect(presenceSummary([], 'admin')).toBe('Application ouverte : information indisponible');
    expect(presenceSummary([{ user_id: 'b', display_name: 'Paul' }], 'admin')).toBe(
      'Application ouverte : information indisponible'
    );
  });

  it('presenceReliable exige la ligne de l’admin', () => {
    expect(presenceReliable([{ user_id: 'admin' }], 'admin')).toBe(true);
    expect(presenceReliable([], 'admin')).toBe(false);
    expect(presenceReliable(null, 'admin')).toBe(false);
    expect(presenceReliable({ error: 'x' }, 'admin')).toBe(false);
  });
});

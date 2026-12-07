import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

// Lot 2 du chantier présence/activation. La migration n'a pas été jouée à
// blanc sur la prod (refusé le 07/12/2026) : ces tests portent sur le texte SQL.
const SQL = readFileSync(
  new URL('../../supabase/migrations/20261207000002_user_presence.sql', import.meta.url),
  'utf8'
);
const flat = SQL.replace(/--[^\n]*/g, '').replace(/\s+/g, ' ');

function functionBody(name) {
  const start = flat.indexOf(`create or replace function ${name}(`);
  if (start < 0) throw new Error(`${name} introuvable`);
  const open = flat.indexOf('$$', start);
  return flat.slice(open, flat.indexOf('$$', open + 2) + 2);
}

describe('user_presence — table', () => {
  it('une ligne par session, effacée avec le compte', () => {
    expect(flat).toContain('primary key (user_id, session_id)');
    expect(flat).toContain('references auth.users(id) on delete cascade');
  });

  it('RLS activée et aucune politique : aucun accès direct', () => {
    expect(flat).toContain('alter table user_presence enable row level security');
    expect(flat).not.toMatch(/create policy/i);
  });

  it('ne garde aucun historique au-delà d’un jour', () => {
    expect(functionBody('touch_presence')).toContain(
      "delete from user_presence where last_seen_at < now() - interval '1 day'"
    );
  });
});

describe('touch_presence — signal de chaque application ouverte', () => {
  const body = () => functionBody('touch_presence');

  it('tire l’utilisateur et la session du JWT, jamais d’un paramètre', () => {
    expect(body()).toContain("auth.jwt() ->> 'session_id'");
    expect(body()).toContain('values (auth.uid(), sid, now())');
    expect(flat).toContain('create or replace function touch_presence(p_leaving boolean default false)');
  });

  it('un départ n’efface que sa propre session', () => {
    expect(body()).toContain('delete from user_presence where user_id = auth.uid() and session_id = sid');
  });

  it('ignore un appel sans utilisateur ou sans session au lieu d’échouer', () => {
    expect(body()).toContain('if auth.uid() is null then return;');
    expect(body()).toContain('if sid is null then return;');
  });

  it('est fermée à anon', () => {
    expect(flat).toContain('revoke all on function touch_presence(boolean) from public, anon');
    expect(flat).toContain('grant execute on function touch_presence(boolean) to authenticated');
  });
});

describe('online_users — lecture admin', () => {
  const body = () => functionBody('online_users');

  it('refuse tout rôle réel autre qu’admin, via get_my_role()', () => {
    expect(body()).toContain("if get_my_role() is distinct from 'admin' then raise exception");
  });

  it('ne lit pas user_profiles pour décider du droit (récursion RLS, 20240515000001)', () => {
    const guard = body().slice(0, body().indexOf('return query'));
    expect(guard).not.toContain('user_profiles');
  });

  it('ne montre que les sessions vues dans les 60 dernières secondes', () => {
    expect(body()).toContain("where p.last_seen_at > now() - interval '60 seconds'");
  });

  it('est fermée à anon', () => {
    expect(flat).toContain('revoke all on function online_users() from public, anon');
  });

  it('les fonctions SECURITY DEFINER de la présence figent leur search_path', () => {
    for (const name of ['touch_presence', 'online_users']) {
      const at = flat.indexOf(`function ${name}(`);
      const decl = flat.slice(at, flat.indexOf('$$', at));
      expect(decl, name).toContain('security definer set search_path = public, pg_temp');
    }
  });
});

describe('verify_security_invariants — remplacée sans rien perdre', () => {
  const PREVIOUS = readFileSync(
    new URL('../../supabase/migrations/20260816000002_feedback_invariants_purge.sql', import.meta.url),
    'utf8'
  );
  const bodyOf = (sql) => {
    const i = sql.indexOf('CREATE OR REPLACE FUNCTION verify_security_invariants()');
    const a = sql.indexOf('AS $$', i) + 5;
    return sql.slice(a, sql.indexOf('$$;', a));
  };

  it('reprend à l’identique le corps précédent (vérifié égal à la prod par md5 le 07/12/2026)', () => {
    expect(bodyOf(SQL).startsWith(bodyOf(PREVIOUS).trimEnd())).toBe(true);
  });

  it('ajoute les contrôles de la présence et de l’activation des comptes', () => {
    for (const invariant of [
      'user_presence — RLS activée, aucune politique',
      'touch_presence — fermée à anon',
      'online_users — fermée à anon, garde admin',
      'account_auth_status — réservée au service_role',
      'record_password_login — fermée à anon',
    ]) {
      expect(bodyOf(SQL)).toContain(`'${invariant}'`);
    }
  });

  it('reste exécutable par authenticated (scripts/verify-prod.mjs)', () => {
    expect(SQL).toContain('GRANT EXECUTE ON FUNCTION verify_security_invariants() TO authenticated;');
  });
});

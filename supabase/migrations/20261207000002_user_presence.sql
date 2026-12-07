-- Présence « application ouverte » — encart réservé à l'admin (lot 2 du
-- chantier présence/activation, décision de Jérémie du 07/12/2026 : rafraîchi
-- toutes les ~25 s, sans bibliothèque temps réel).
--
-- Une ligne PAR SESSION (clé user_id + session_id du JWT) : un même compte
-- ouvert sur le téléphone et sur le poste de l'accueil ne passe pas « hors
-- ligne » quand l'un des deux se met en arrière-plan.
--
-- Données minimales, sans historique : la dernière heure de signal de chaque
-- session ouverte. Les lignes de plus d'un jour sont effacées à chaque signal.
-- Finalité et information de l'équipe : docs/SECURITE.md. L'équipe doit être
-- prévenue AVANT la mise en ligne du front qui envoie le signal.
--
-- Aucun accès direct à la table : RLS activée, aucune politique. Tout passe
-- par deux fonctions SECURITY DEFINER dont l'identité vient du JWT.
-- Aucun enjeu de paie : ne touche ni heures, ni congés, ni signatures.

create table if not exists user_presence (
  user_id      uuid        not null references auth.users(id) on delete cascade,
  session_id   uuid        not null,
  last_seen_at timestamptz not null default now(),
  primary key (user_id, session_id)
);

alter table user_presence enable row level security;

-- 1. Signal envoyé par chaque application ouverte et visible (~25 s), et
--    départ immédiat (p_leaving) à la mise en arrière-plan ou à la déconnexion.
--    Ni l'utilisateur ni la session ne sont des paramètres : ils viennent du JWT.
create or replace function touch_presence(p_leaving boolean default false)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  sid uuid;
begin
  if auth.uid() is null then
    return;
  end if;
  begin
    sid := nullif(auth.jwt() ->> 'session_id', '')::uuid;
  exception when others then
    sid := null;
  end;
  if sid is null then
    return;
  end if;
  if p_leaving then
    delete from user_presence where user_id = auth.uid() and session_id = sid;
  else
    insert into user_presence (user_id, session_id, last_seen_at)
    values (auth.uid(), sid, now())
    on conflict (user_id, session_id) do update set last_seen_at = excluded.last_seen_at;
  end if;
  delete from user_presence where last_seen_at < now() - interval '1 day';
end $$;

revoke all on function touch_presence(boolean) from public, anon;
grant execute on function touch_presence(boolean) to authenticated;

-- 2. Lecture par l'admin seul (rôle réel, via get_my_role() — jamais de
--    lecture directe de user_profiles dans une politique : récursion RLS,
--    cf. 20240515000001). Fenêtre de 60 s : deux signaux manqués de suite.
create or replace function online_users()
returns table(user_id uuid, display_name text, role text, last_seen_at timestamptz, sessions integer)
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  if get_my_role() is distinct from 'admin' then
    raise exception 'Accès réservé à l''administrateur' using errcode = '42501';
  end if;
  return query
    select p.user_id, up.display_name, up.role, max(p.last_seen_at), count(*)::integer
      from user_presence p
      left join user_profiles up on up.id = p.user_id
     where p.last_seen_at > now() - interval '60 seconds'
     group by p.user_id, up.display_name, up.role
     order by up.display_name;
end $$;

revoke all on function online_users() from public, anon;
grant execute on function online_users() to authenticated;

-- ─────────────────────────────────────────────────────────────────────────────
-- 3. Invariants de sécurité — reprend À L'IDENTIQUE ceux de 20260816000002
--    (corps vérifié identique à la prod par md5 le 07/12/2026) et ajoute ceux
--    de la présence et de l'activation des comptes (20261207000001).
-- ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION verify_security_invariants()
RETURNS TABLE(invariant TEXT, ok BOOLEAN, detail TEXT)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT
    'block direct writes (planning_data)' AS invariant,
    EXISTS (
      SELECT 1 FROM pg_policies
      WHERE schemaname = 'public'
        AND tablename  = 'planning_data'
        AND policyname = 'block direct writes'
        AND permissive = 'RESTRICTIVE'
    ) AS ok,
    COALESCE(
      (SELECT permissive || ' · cmd=' || cmd || ' · with_check=' || COALESCE(with_check::text,'null')
       FROM pg_policies
       WHERE schemaname='public' AND tablename='planning_data' AND policyname='block direct writes'),
      'POLICY ABSENTE'
    ) AS detail

  UNION ALL
  SELECT
    'fonction check_rate_limit',
    EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
            WHERE n.nspname='public' AND p.proname='check_rate_limit'),
    NULL

  UNION ALL
  SELECT
    'fonction get_calendar_feed_access',
    EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
            WHERE n.nspname='public' AND p.proname='get_calendar_feed_access'),
    NULL

  UNION ALL
  SELECT
    'calendar_sync_tokens.token = NULL partout',
    NOT EXISTS (SELECT 1 FROM calendar_sync_tokens WHERE token IS NOT NULL),
    NULL

  -- ── feedback ──────────────────────────────────────────────────────────────
  UNION ALL
  SELECT
    'feedback — RLS activée',
    COALESCE((SELECT relrowsecurity FROM pg_class
              WHERE oid = 'public.feedback'::regclass), FALSE),
    NULL

  UNION ALL
  SELECT
    'feedback — 5 politiques, toutes limitées à authenticated',
    (SELECT count(*) FROM pg_policies
      WHERE schemaname='public' AND tablename='feedback') = 5
    AND NOT EXISTS (
      SELECT 1 FROM pg_policies
       WHERE schemaname='public' AND tablename='feedback'
         AND NOT (roles @> ARRAY['authenticated']::name[])
    ),
    (SELECT count(*)::text || ' politique(s) : ' || COALESCE(string_agg(policyname, ', '), '—')
       FROM pg_policies WHERE schemaname='public' AND tablename='feedback')

  UNION ALL
  SELECT
    'feedback — aucune politique inconditionnelle',
    NOT EXISTS (
      SELECT 1 FROM pg_policies
       WHERE schemaname='public' AND tablename='feedback'
         AND (btrim(COALESCE(qual,'')) = 'true' OR btrim(COALESCE(with_check,'')) = 'true')
    ),
    COALESCE(
      (SELECT string_agg(policyname, ', ') FROM pg_policies
        WHERE schemaname='public' AND tablename='feedback'
          AND (btrim(COALESCE(qual,'')) = 'true' OR btrim(COALESCE(with_check,'')) = 'true')),
      'aucune'
    )

  UNION ALL
  SELECT
    'feedback — insertion liée à auth.uid() et au statut nouveau',
    EXISTS (
      SELECT 1 FROM pg_policies
       WHERE schemaname='public' AND tablename='feedback' AND cmd='INSERT'
         AND with_check LIKE '%auth.uid()%'
         AND with_check LIKE '%nouveau%'
    ),
    COALESCE(
      (SELECT with_check FROM pg_policies
        WHERE schemaname='public' AND tablename='feedback' AND cmd='INSERT'),
      'POLICY INSERT ABSENTE'
    )

  UNION ALL
  SELECT
    'feedback — purge réservée au service_role',
    EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
             WHERE n.nspname='public' AND p.proname='purge_old_feedback')
    AND NOT has_function_privilege('authenticated', 'public.purge_old_feedback(int)', 'EXECUTE'),
    NULL

  UNION ALL
  SELECT
    'user_presence — RLS activée, aucune politique',
    COALESCE((SELECT c.relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
               WHERE n.nspname='public' AND c.relname='user_presence'), false)
    AND NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='user_presence'),
    NULL

  UNION ALL
  SELECT
    'touch_presence — fermée à anon',
    EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
             WHERE n.nspname='public' AND p.proname='touch_presence')
    AND NOT has_function_privilege('anon', 'public.touch_presence(boolean)', 'EXECUTE'),
    NULL

  UNION ALL
  SELECT
    'online_users — fermée à anon, garde admin',
    EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
             WHERE n.nspname='public' AND p.proname='online_users'
               AND p.prosrc LIKE '%get_my_role() is distinct from ''admin''%')
    AND NOT has_function_privilege('anon', 'public.online_users()', 'EXECUTE'),
    NULL

  UNION ALL
  SELECT
    'account_auth_status — réservée au service_role',
    EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
             WHERE n.nspname='public' AND p.proname='account_auth_status')
    AND NOT has_function_privilege('anon', 'public.account_auth_status()', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'public.account_auth_status()', 'EXECUTE'),
    NULL

  UNION ALL
  SELECT
    'record_password_login — fermée à anon',
    EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
             WHERE n.nspname='public' AND p.proname='record_password_login')
    AND NOT has_function_privilege('anon', 'public.record_password_login()', 'EXECUTE'),
    NULL
$$;
GRANT EXECUTE ON FUNCTION verify_security_invariants() TO authenticated;

notify pgrst, 'reload schema';

-- Vérification après application :
--   select invariant, ok from verify_security_invariants();  -- 14 lignes, toutes ok

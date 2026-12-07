-- Liens d'accès valables 7 jours (invitation et renvoi d'accès) — demande de
-- Jérémie du 07/12/2026.
--
-- Supabase plafonne ses propres liens à 24 h (Email OTP Expiration ≤ 86400 s,
-- garde anti force brute). L'email envoie donc NOTRE lien :
--   https://jtechserge.github.io/amivetpulse/?acces=<jeton>
-- valable 7 jours à compter de l'envoi, à usage unique. À l'ouverture,
-- l'Edge Function redeem-access-link le consomme et fabrique À CET INSTANT un
-- lien Supabase frais, sur lequel l'application redirige aussitôt.
--
-- Le jeton n'est jamais stocké : seule son empreinte SHA-256 l'est. Un renvoi
-- annule (revoked_at) le lien encore inutilisé de la même personne.
-- Logique de décision : supabase/functions/_shared/access-link.ts (testée).
--
-- Aucun accès client : RLS activée, aucune politique, droits retirés à anon et
-- authenticated. Seules les Edge Functions (service_role) y touchent.
-- Aucun enjeu de paie.

create table if not exists access_links (
  id          uuid        primary key default gen_random_uuid(),
  user_id     uuid        not null references auth.users(id) on delete cascade,
  token_hash  text        not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  kind        text        not null check (kind in ('invite', 'recovery')),
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null,
  used_at     timestamptz,
  revoked_at  timestamptz,
  check (expires_at > created_at)
);

create index if not exists access_links_user_id_idx on access_links (user_id);

alter table access_links enable row level security;
revoke all on table access_links from anon, authenticated;

notify pgrst, 'reload schema';

-- Vérifications après application :
--   select relrowsecurity from pg_class where relname = 'access_links';                -- true
--   select count(*) from pg_policies where tablename = 'access_links';                 -- 0
--   select has_table_privilege('anon', 'access_links', 'select'),                      -- false
--          has_table_privilege('authenticated', 'access_links', 'select');             -- false

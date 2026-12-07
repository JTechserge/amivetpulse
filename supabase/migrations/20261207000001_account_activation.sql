-- Activation des comptes — « a-t-il choisi un mot de passe et s'est-il connecté
-- au moins une fois AVEC ? » (demande de Jérémie, 07/12/2026).
--
-- Supabase ne garde pas l'historique des méthodes de connexion : le journal
-- d'audit est vide sur ce projet, et auth.mfa_amr_claims disparaît avec chaque
-- session. Le suivi commence donc ici ; le front l'affiche comme tel
-- (src/lib/account-activation.js, PASSWORD_LOGIN_TRACKING_SINCE).
--
-- À appliquer AVANT de redéployer manage-users et le front qui l'appellent.
-- Aucun enjeu de paie : ne touche ni heures, ni congés, ni signatures.

-- 1. Première connexion par mot de passe constatée.
alter table user_profiles add column if not exists first_password_login_at timestamptz;

-- 2. Appelée par le front juste après un grant_type=password réussi (src/login.js).
--    Le client n'est pas de confiance : la méthode se lit dans le JWT signé
--    (claim amr), pas dans un paramètre. Une session ouverte par un lien
--    d'invitation ou de réinitialisation porte amr « otp » : elle ne compte pas.
create or replace function record_password_login()
returns timestamptz
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  recorded timestamptz;
begin
  if auth.uid() is null then
    return null;
  end if;
  if not coalesce(auth.jwt() -> 'amr' @> '[{"method": "password"}]'::jsonb, false) then
    return null;
  end if;
  update user_profiles set first_password_login_at = now()
   where id = auth.uid() and first_password_login_at is null
   returning first_password_login_at into recorded;
  return recorded;
end $$;

revoke all on function record_password_login() from public, anon;
grant execute on function record_password_login() to authenticated;

-- 3. Lue par manage-users (service_role) pour la liste des collaborateurs.
--    Ne renvoie qu'un booléen : le hash ne sort jamais. Un invité a
--    encrypted_password = '' ; d'autres comptes peuvent avoir NULL.
create or replace function account_auth_status()
returns table(user_id uuid, has_password boolean, invited_at timestamptz, last_sign_in_at timestamptz)
language sql stable security definer set search_path = public, pg_temp as $$
  select u.id,
         coalesce(u.encrypted_password, '') <> '' as has_password,
         u.invited_at,
         u.last_sign_in_at
    from auth.users u
$$;

revoke all on function account_auth_status() from public, anon, authenticated;
grant execute on function account_auth_status() to service_role;

-- 4. Rattrapage : les sessions mot de passe encore ouvertes sont la seule trace
--    disponible. Les comptes sans session vivante restent « actifs avant le
--    suivi » côté front jusqu'à leur prochaine connexion par mot de passe.
update user_profiles p
   set first_password_login_at = s.first_at
  from (
    select ses.user_id, min(c.created_at) as first_at
      from auth.mfa_amr_claims c
      join auth.sessions ses on ses.id = c.session_id
     where c.authentication_method = 'password'
     group by ses.user_id
  ) s
 where p.id = s.user_id
   and p.first_password_login_at is null;

notify pgrst, 'reload schema';

-- Vérifications après application :
--   select has_function_privilege('anon', 'record_password_login()', 'execute'),          -- false
--          has_function_privilege('authenticated', 'record_password_login()', 'execute'), -- true
--          has_function_privilege('authenticated', 'account_auth_status()', 'execute');   -- false
--   select count(*) from user_profiles where first_password_login_at is not null;         -- ≥ 2

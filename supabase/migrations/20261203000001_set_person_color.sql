-- Couleurs des collaborateurs : modifiables par tout compte de la clinique
-- (décision de Jérémie, 03/12/2026). Les policies d'écriture de vet_roster et
-- asv_roster restent réservées aux admin/vet : une policy UPDATE porterait sur
-- toute la ligne, temps de travail compris (paie). Cette fonction n'écrit QUE color.
--
-- À appliquer AVANT de déployer le front qui l'appelle.
create or replace function set_person_color(p_person_id text, p_color text, p_expected_color text)
returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  result jsonb;
begin
  if not exists (select 1 from user_profiles where id = auth.uid()) then
    raise exception 'Compte non autorisé';
  end if;
  if p_color is null or p_color !~ '^#[0-9a-fA-F]{6}$' then
    raise exception 'Couleur invalide';
  end if;

  update asv_roster r set color = p_color
    where r.id = p_person_id and lower(r.color) = lower(p_expected_color)
    returning to_jsonb(r) into result;
  if result is null then
    update vet_roster r set color = p_color, updated_at = now()
      where r.id = p_person_id and lower(r.color) = lower(p_expected_color)
      returning to_jsonb(r) into result;
  end if;
  -- null : personne absente, ou couleur changée entre-temps sur un autre poste.
  return result;
end $$;

revoke all on function set_person_color(text, text, text) from public, anon;
grant execute on function set_person_color(text, text, text) to authenticated;
notify pgrst, 'reload schema';

-- Vérification : anon doit être false, authenticated true.
--   select has_function_privilege('anon', 'set_person_color(text,text,text)', 'execute'),
--          has_function_privilege('authenticated', 'set_person_color(text,text,text)', 'execute');

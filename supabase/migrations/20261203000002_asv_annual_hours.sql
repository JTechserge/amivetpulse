-- Total d'heures annuelles saisi à la main pour une ASV (paie).
-- null = calcul automatique : 1607 h × time_fraction.
-- Maximum 2184 = 52 semaines × 42 h (src/lib/time-fraction.js).
-- Droits inchangés : policies de asv_roster, écriture admin et vet seulement.
--
-- À appliquer AVANT de déployer le front qui écrit cette colonne.
alter table asv_roster add column if not exists annual_hours numeric
  check (annual_hours >= 1 and annual_hours <= 2184);
notify pgrst, 'reload schema';

-- Vérification : toutes les valeurs doivent être null.
--   select id, time_fraction, annual_hours from asv_roster;

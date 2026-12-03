// Années accessibles dans les calendriers « courants » — module pur.
// Règle (Jérémie, 03/12/2026) : chaque 1er décembre, l'année N+1 s'ouvre à la
// saisie dans les vues ASV (mensuelle, hebdomadaire, annuelle). Comme la bascule
// d'année, l'ouverture se déduit de la date du jour à Paris : rien n'est écrit.
// Les verrous (mois clôturé, 15/01) restent ceux de lib/clinic-year.js.

/** L'année `baseYear + 1` est-elle ouverte aux ASV au jour `todayIso` ? */
export function isNextYearOpen(todayIso, baseYear) {
  return todayIso >= `${baseYear}-12-01`;
}

/** Dernière année atteignable ; `opensNextYear` n'est vrai que pour les vues ASV. */
export function lastCalendarYear(todayIso, baseYear, opensNextYear) {
  return opensNextYear && isNextYearOpen(todayIso, baseYear) ? baseYear + 1 : baseYear;
}

/** Avance de `delta` mois, en boucle de janvier `firstYear` à décembre `lastYear`. */
export function shiftMonth({ year, month }, delta, firstYear, lastYear) {
  const span = (lastYear - firstYear + 1) * 12;
  const idx = ((((year - firstYear) * 12 + month + delta) % span) + span) % span;
  return { year: firstYear + Math.floor(idx / 12), month: idx % 12 };
}

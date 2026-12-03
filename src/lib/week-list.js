// Semaine affichée en liste (lundi → samedi) sur téléphone — module pur.
// Dates ISO 'AAAA-MM-JJ', calculées en UTC : aucun effet du changement d'heure.

function addDays(iso, n) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function mondayOf(iso) {
  const dow = new Date(`${iso}T00:00:00Z`).getUTCDay();
  return addDays(iso, -((dow + 6) % 7));
}
const monthOf = (iso) => Number(iso.slice(5, 7)) - 1;

/** Jours affichés : lundi → samedi, limités à l'année de la vue. */
export function weekDaysOf(mondayIso, year) {
  return [0, 1, 2, 3, 4, 5].map((i) => addDays(mondayIso, i)).filter((iso) => iso.startsWith(`${year}-`));
}

/** Lundi à afficher pour un mois : semaine choisie, sinon celle du jour, sinon la première. */
export function mondayFor(year, month, todayIso, currentMonday) {
  const touches = (monday) => weekDaysOf(monday, year).some((iso) => monthOf(iso) === month);
  if (currentMonday && touches(currentMonday)) return currentMonday;
  const todayMonday = mondayOf(todayIso);
  if (touches(todayMonday)) return todayMonday;
  const first = mondayOf(`${year}-${String(month + 1).padStart(2, '0')}-01`);
  return touches(first) ? first : addDays(first, 7);
}

/** Semaine suivante / précédente ; ne bouge pas si elle sort de l'année. */
export function shiftWeek(mondayIso, delta, year) {
  const next = addDays(mondayIso, delta * 7);
  return weekDaysOf(next, year).length ? next : mondayIso;
}

/** Mois (0-11) auquel rattacher la semaine : celui qui a le plus de jours affichés. */
export function mainMonthOf(mondayIso, year) {
  const days = weekDaysOf(mondayIso, year);
  return monthOf(days[Math.min(3, days.length - 1)]);
}

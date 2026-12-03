// Fonctionnalités activables depuis ⚙️ Réglages > Fonctionnalités.
// Réglages partagés par toute la clinique : clés planning_data.slots `feature_<nom>`
// ('true' | 'false', absent = désactivé), écrites par un associé seulement
// (PARTNER_ONLY_KEY_RE dans planning-auth).

export const FEATURE_ESIGNATURE = 'feature_esignature';

/** Seule la valeur explicite 'true' active une fonctionnalité. */
export function isFeatureEnabled(slots, key) {
  return slots?.[key] === 'true';
}

/** Écrit l'état inverse dans `slots` et renvoie le nouvel état. */
export function toggleFeature(slots, key) {
  const next = !isFeatureEnabled(slots, key);
  slots[key] = String(next);
  return next;
}

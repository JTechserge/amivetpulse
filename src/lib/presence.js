/* ================================================================
   Présence « application ouverte » — logique pure (lot 3 du chantier
   présence/activation, 07/12/2026). Côté serveur : migration
   20261207000002 (touch_presence, online_users).

   Aucun enjeu de paie : ne touche ni heures, ni congés, ni signatures.
   ================================================================ */

/**
 * L'encart est réservé au rôle RÉEL d'administrateur : un admin qui consulte
 * l'application « en tant qu'ASV » le garde, une ASV ne le voit jamais.
 * Ne jamais passer ici le rôle effectif (effectiveRole()).
 */
export function canSeePresence(user) {
  return user?.role === 'admin';
}

/**
 * Requête du signal de présence. Le départ (leaving) part en keepalive : il
 * est envoyé au moment où la page passe en arrière-plan ou se ferme, et doit
 * survivre à la fin de la page. L'utilisateur et la session viennent du JWT,
 * jamais du corps.
 * @returns {{url: string, init: RequestInit} | null} null sans jeton.
 */
export function buildPresenceRequest({ restUrl, anonKey, accessToken, leaving = false }) {
  if (!accessToken) return null;
  return {
    url: `${restUrl}rpc/touch_presence`,
    init: {
      method: 'POST',
      keepalive: Boolean(leaving),
      headers: {
        apikey: anonKey,
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ p_leaving: Boolean(leaving) }),
    },
  };
}

/**
 * Personnes à afficher : l'admin lui-même est retiré (il sait qu'il est là,
 * y compris s'il a l'application ouverte sur deux appareils), les lignes sans
 * identifiant sont ignorées, tri alphabétique français.
 */
export function presenceList(rows, selfId) {
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((r) => r && r.user_id && r.user_id !== selfId)
    .map((r) => ({
      id: r.user_id,
      name: (r.display_name || '').trim() || 'Compte sans nom',
      sessions: Number(r.sessions) > 1 ? Number(r.sessions) : 1,
    }))
    .sort((a, b) => a.name.localeCompare(b.name, 'fr'));
}

/** Libellé d'une personne : « Marie », ou « Marie (2 appareils) ». */
export function presenceLabel(person) {
  return person.sessions > 1 ? `${person.name} (${person.sessions} appareils)` : person.name;
}

/**
 * La lecture est-elle digne de foi ? L'admin envoie son propre signal juste
 * avant de lire la liste : s'il n'y figure pas, le signal ne fonctionne pas
 * (réseau, ou claim `session_id` absent du JWT — touch_presence() ignore alors
 * l'appel sans erreur) et la liste des autres ne l'est pas davantage.
 */
export function presenceReliable(rows, selfId) {
  return Array.isArray(rows) && rows.some((r) => r && r.user_id === selfId);
}

/**
 * Texte de l'encart. Texte brut (affiché par textContent, jamais innerHTML).
 * Lecture en échec, ou signal de l'admin absent : on le dit plutôt que
 * d'afficher « personne », qui serait faux.
 */
export function presenceSummary(rows, selfId) {
  if (!presenceReliable(rows, selfId)) return 'Application ouverte : information indisponible';
  const people = presenceList(rows, selfId);
  if (!people.length) return "Personne d'autre n'a l'application ouverte";
  return `Application ouverte (${people.length}) : ${people.map(presenceLabel).join(', ')}`;
}

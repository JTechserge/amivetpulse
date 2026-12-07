/* ================================================================
   État d'activation d'un compte collaborateur — logique pure.

   Sources (fournies par l'action `list` de manage-users) :
   - has_password            : un mot de passe existe (auth.users, jamais le hash) ;
   - last_sign_in_at         : dernière ouverture de session, lien d'invitation compris ;
   - first_password_login_at : première connexion PAR MOT DE PASSE constatée,
                               posée par la RPC record_password_login() qui
                               vérifie la méthode dans le JWT côté serveur.

   Supabase ne conserve pas l'historique des méthodes de connexion : le suivi
   commence avec la migration 20261207000001. Un compte déjà actif avant cette
   date n'a pas forcément de first_password_login_at — d'où l'état « legacy »,
   qui ne prétend pas savoir ce qu'il ne sait pas.
   ================================================================ */

/** Date de mise en place du suivi des connexions par mot de passe. */
export const PASSWORD_LOGIN_TRACKING_SINCE = '2026-12-07T00:00:00Z';

export const ACTIVATION_STATES = Object.freeze({
  active: { icon: '✅', label: 'Activé', hint: 'Connecté avec son mot de passe' },
  legacy: {
    icon: '☑️',
    label: 'Actif avant le suivi',
    hint: 'Mot de passe choisi et connecté avant le suivi : connexion par mot de passe non vérifiable',
  },
  password_set: {
    icon: '🔑',
    label: 'Mot de passe choisi',
    hint: 'Pas encore connecté avec son mot de passe',
  },
  link_used: {
    icon: '⚠️',
    label: 'Mot de passe non choisi',
    hint: 'Lien ouvert ou consommé sans mot de passe : renvoyer l’invitation (Modifier)',
  },
  invited: { icon: '⏳', label: 'Invitation non ouverte', hint: 'Le lien d’invitation n’a jamais été utilisé' },
});

function toTime(value) {
  if (!value) return null;
  const t = Date.parse(value);
  return Number.isNaN(t) ? null : t;
}

/**
 * @param {{has_password?: boolean, last_sign_in_at?: string|null,
 *          first_password_login_at?: string|null}} user
 * @returns {'active'|'legacy'|'password_set'|'link_used'|'invited'}
 */
export function activationState(user) {
  if (toTime(user?.first_password_login_at) !== null) return 'active';
  const lastSignIn = toTime(user?.last_sign_in_at);
  if (user?.has_password === true) {
    if (lastSignIn !== null && lastSignIn < toTime(PASSWORD_LOGIN_TRACKING_SINCE)) return 'legacy';
    return 'password_set';
  }
  return lastSignIn !== null ? 'link_used' : 'invited';
}

/** Date courte jj/mm/aaaa, ou '' si absente ou invalide. */
function shortDate(value) {
  const t = toTime(value);
  if (t === null) return '';
  return new Date(t).toLocaleDateString('fr-FR', { timeZone: 'Europe/Paris' });
}

/**
 * Texte d'infobulle : libellé détaillé + date pertinente. Texte brut, à échapper par l'appelant.
 */
export function activationTooltip(user) {
  const state = activationState(user);
  const { hint } = ACTIVATION_STATES[state];
  let date = '';
  if (state === 'active') date = `première connexion par mot de passe le ${shortDate(user.first_password_login_at)}`;
  else if (state === 'invited') date = user?.invited_at ? `invité le ${shortDate(user.invited_at)}` : '';
  else if (user?.last_sign_in_at) date = `dernière connexion le ${shortDate(user.last_sign_in_at)}`;
  return date ? `${hint} — ${date}` : hint;
}

// Message affiché quand Supabase Auth refuse une connexion.
const MESSAGES = {
  invalid_credentials: 'Email ou mot de passe incorrect.',
  email_not_confirmed: "Adresse email non confirmée : ouvrez le lien de l'email d'invitation.",
  user_banned: 'Ce compte est désactivé — contactez un administrateur.',
  over_request_rate_limit: 'Trop de tentatives — patientez quelques minutes.',
};

/**
 * @param {number} status statut HTTP
 * @param {object} [body] réponse JSON de Supabase (error_code/msg, ou ancien format)
 */
export function signInErrorMessage(status, body = {}) {
  const code = body?.error_code;
  if (Object.hasOwn(MESSAGES, code ?? '')) return MESSAGES[code];
  if (status === 429) return MESSAGES.over_request_rate_limit;
  return body?.msg || body?.error_description || body?.message || `Erreur ${status}`;
}

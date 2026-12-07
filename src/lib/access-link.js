/* ================================================================
   Lien d'accès de 7 jours (?acces=<jeton>) — côté application.
   Chantier du 07/12/2026 ; serveur : supabase/functions/redeem-access-link,
   logique partagée : supabase/functions/_shared/access-link.ts.
   Aucun enjeu de paie.
   ================================================================ */

/** Même valeur que ACCESS_LINK_PARAM côté Edge (verrouillé par un test). */
export const ACCESS_LINK_PARAM = 'acces';

const MESSAGES = {
  expired:
    'Ce lien a expiré : il était valable 7 jours. Demandez à l’administrateur de vous renvoyer votre accès.',
  replaced:
    'Ce lien a été remplacé par un envoi plus récent. Utilisez le dernier email reçu, ou demandez un nouvel envoi.',
  used: 'Ce lien a déjà servi. Si vous avez choisi votre mot de passe, connectez-vous ci-dessous ; sinon, demandez un nouvel envoi.',
  unknown: 'Ce lien n’est pas valide. Vérifiez qu’il a été copié en entier, ou demandez un nouvel envoi.',
  rate_limited: 'Trop de tentatives. Réessayez dans une heure.',
  error: 'Votre lien n’a pas pu être ouvert. Réessayez dans un instant ; si cela persiste, demandez un nouvel envoi.',
};

/** Message affiché sur l'écran de connexion quand le lien n'ouvre pas. */
export function accessLinkMessage(reason) {
  return Object.hasOwn(MESSAGES, reason) ? MESSAGES[reason] : MESSAGES.error;
}

/**
 * La redirection ne vise QUE l'endpoint de vérification de Supabase : une
 * réponse détournée ne doit pas pouvoir envoyer l'utilisateur ailleurs.
 */
export function isSafeActionLink(link, authUrl) {
  if (typeof link !== 'string') return false;
  try {
    const target = new URL(link);
    const expected = new URL(`${authUrl}verify`);
    return target.origin === expected.origin && target.pathname === expected.pathname;
  } catch {
    return false;
  }
}

/**
 * Ouvre le lien auprès du serveur. Ne lève jamais.
 * @returns {Promise<{ok: true, actionLink: string} | {ok: false, reason: string}>}
 */
export async function redeemAccessLink(token, { functionsUrl, authUrl, anonKey, fetchImpl = fetch }) {
  try {
    const res = await fetchImpl(`${functionsUrl}redeem-access-link`, {
      method: 'POST',
      headers: { apikey: anonKey, Authorization: `Bearer ${anonKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    });
    const body = await res.json().catch(() => ({}));
    if (body?.ok === true) {
      return isSafeActionLink(body.action_link, authUrl)
        ? { ok: true, actionLink: body.action_link }
        : { ok: false, reason: 'error' };
    }
    return { ok: false, reason: typeof body?.reason === 'string' ? body.reason : 'error' };
  } catch {
    return { ok: false, reason: 'error' };
  }
}

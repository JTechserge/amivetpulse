// Qui peut gérer les collaborateurs (décision de Jérémie, 03/12/2026) : l'admin et
// les vétérinaires associés. Deux réserves : la suppression définitive (purge) reste
// à l'admin seul ; un associé ne touche pas à un compte admin et n'attribue pas ce rôle, sinon il pourrait se donner lui-même les
// réglages réservés à l'admin.
// MIROIR : supabase/functions/_shared/collaborator-access.ts — tests/unit/collaborator-access.test.js vérifie les deux.

/**
 * @param {string|null|undefined} callerRole
 * @param {{action?: string, targetRoles?: Array<string|null|undefined>, newRole?: string}} [op]
 * @returns {string|null} motif de refus, ou null si autorisé
 */
export function collaboratorRefusal(callerRole, { action, targetRoles = [], newRole } = {}) {
  if (callerRole === 'admin') return null;
  if (callerRole !== 'vet') return "Accès réservé à l'administrateur et aux vétérinaires associés.";
  if (action === 'purge') return "Seul l'administrateur peut supprimer définitivement un collaborateur.";
  if (targetRoles.includes('admin')) return "Seul l'administrateur peut modifier un compte administrateur.";
  if (newRole === 'admin') return "Seul l'administrateur peut attribuer le rôle Admin.";
  return null;
}

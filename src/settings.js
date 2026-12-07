import {
  PEOPLE,
  ASV_PEOPLE,
  allPeople,
  ASV_DEFAULT_COLOR_PALETTE,
  SUPABASE_URL,
  SUPABASE_FUNCTIONS_URL,
  CALENDAR_FEED_URL,
  personOf,
} from './config.js';
import { escapeHTML, slugifyName, colorRejectReason, fmtISO, formatHHMM, formatNum } from './utils.js';
import { store } from './store.js';
import { showToast, applyPersonColorVars, openConfirmModal } from './ui.js';
import { supabaseHeaders, getAuthSession, authUpdatePassword } from './auth.js';
import {
  reindexPresentShades,
  saveASVRosterCache,
  applyASVRosterRow,
  reindexVetPresentShades,
  saveVetRosterCache,
} from './state.js';
import { apiUpsertVetPerson, apiInsertASVPerson, apiPatchASVPerson, apiSetVetColor, apiSetPersonColor } from './api.js';
import {
  asvChangedColumns,
  asvPersonToInsertRow,
  rosterOfflineRefusal,
  rosterVersionRefusal,
} from './lib/asv-roster.js';
import {
  countCollaboratorFootprint,
  requiresSecondConfirmation,
  removalSummaryLines,
  REMOVED_AUTHOR_LABEL,
} from './lib/collaborator-removal.js';
import {
  annualHoursFromFraction,
  annualHoursOf,
  checkedDaySelector,
  dayCheckboxesHtml,
  daySelector,
  fractionFromDays,
  percentForDisplay,
  presetForFraction,
  resolveAnnualHours,
  resolveTimeFraction,
  timeFractionRejectReason,
} from './lib/time-fraction.js';
import { collaboratorRefusal } from './lib/collaborator-access.js';
import { activationState, activationTooltip, ACTIVATION_STATES } from './lib/account-activation.js';
import { FEATURE_ESIGNATURE, isFeatureEnabled, toggleFeature } from './lib/features.js';
import { openNotificationSettingsModal } from './pwa.js';
import { openFeedbackModal } from './feedback.js';
import { renderLoginScreen } from './login.js';
import { renderCalendarView } from './calendar.js';
import { guideSections, renderGuideAppSection, SECTION_META } from '../supabase/functions/_shared/user-guide.js';

// ── Callbacks injectés (fonctions/état restés dans app.js) ──────
let _saveData, _renderCurrentView, _snapshotBeforeChange;
let _canAccessSettings, _effectiveRole, _applyRoleToDOM, _openASVImpersonationPicker;
let _authSignOut, _authRefreshSession, _buildCalViews, _activeCalendarViewKey, _reloadASVRoster;

function setupSettings({
  saveData,
  renderCurrentView,
  snapshotBeforeChange,
  canAccessSettings,
  effectiveRole,
  applyRoleToDOM,
  openASVImpersonationPicker,
  authSignOut,
  authRefreshSession,
  buildCalViews,
  activeCalendarViewKey,
  reloadASVRoster,
}) {
  _saveData = saveData;
  _renderCurrentView = renderCurrentView;
  _snapshotBeforeChange = snapshotBeforeChange;
  _canAccessSettings = canAccessSettings;
  _effectiveRole = effectiveRole;
  _applyRoleToDOM = applyRoleToDOM;
  _openASVImpersonationPicker = openASVImpersonationPicker;
  _authSignOut = authSignOut;
  _authRefreshSession = authRefreshSession;
  _buildCalViews = buildCalViews;
  _activeCalendarViewKey = activeCalendarViewKey;
  _reloadASVRoster = reloadASVRoster;

  // Listener global persistant pour le bouton Se déconnecter.
  // Indépendant de tout re-init du menu, ajouté une seule fois.
  document.addEventListener('click', (e) => {
    if (e.target.closest?.('#action-logout')) {
      document.getElementById('settings-menu')?.classList.remove('open');
      renderLoginScreen();
      authSignOut().catch(console.warn);
    }
  });
}

function uniqueASVId(base) {
  let id = base,
    n = 2;
  while (PEOPLE.some((p) => p.id === id) || ASV_PEOPLE.some((p) => p.id === id)) {
    id = `${base}-${n}`;
    n++;
  }
  return id;
}

function pickDefaultASVColor() {
  const used = allPeople().map((p) => p.color.toLowerCase());
  const free = ASV_DEFAULT_COLOR_PALETTE.find((c) => !used.includes(c.toLowerCase()) && !colorRejectReason(c));
  return free || '#64748B';
}

// ── Écritures de l'effectif partagé ─────────────────────────────
// asv_roster fait foi (v23+). Règles issues de la contre-expertise du
// 25/11/2026 : une personne à la fois, seulement les colonnes modifiées, sous
// contrôle de concurrence optimiste ; hors ligne, refus explicite. Le local
// n'est modifié qu'APRÈS l'accord de la base, à partir de la ligne renvoyée.

function rosterOfflineReason() {
  return rosterOfflineRefusal(typeof navigator !== 'undefined' ? navigator.onLine : undefined);
}

/**
 * Enregistre `changes` (champs en mémoire : color, timeFraction, workingDays,
 * lastName…) sur une ASV. Renvoie null si tout est passé, sinon le motif du
 * refus (déjà affiché). Sur conflit, l'effectif est rechargé depuis la base.
 *
 * `version` = updated_at de la personne AU MOMENT OÙ L'UTILISATEUR A VU SES
 * VALEURS. Une fenêtre ouverte doit passer celle de son ouverture : un
 * rafraîchissement pendant qu'elle est ouverte met `person.updatedAt` à jour
 * alors que les champs affichés sont restés anciens, et la condition ne
 * protégerait plus rien (modification de l'autre poste écrasée sans refus).
 */
async function saveASVPersonChanges(person, changes, version = person.updatedAt) {
  const columns = asvChangedColumns(person, changes);
  if (!Object.keys(columns).length) return null;
  const offline = rosterOfflineReason();
  if (offline) {
    showToast(offline, '⚠️');
    return offline;
  }
  const versionRefusal = rosterVersionRefusal(version, person.short);
  if (versionRefusal) {
    const msg = versionRefusal;
    showToast(msg, '⚠️');
    _reloadASVRoster?.();
    return msg;
  }
  try {
    const row = await apiPatchASVPerson(person.id, version, columns);
    applyASVRosterRow(row);
    applyPersonColorVars();
    return null;
  } catch (e) {
    const msg = e.conflict
      ? `${person.short} a été modifiée entre-temps sur un autre poste : effectif rechargé, refaites la modification.`
      : `Enregistrement de ${person.short} impossible : ${e.message}`;
    showToast(msg, '⚠️');
    if (e.conflict) await _reloadASVRoster?.();
    return msg;
  }
}

/** Couleur d'un vétérinaire, écrite dans vet_roster.color. Même contrat. */
async function saveVetColor(person, color) {
  if (person.color.toLowerCase() === color.toLowerCase()) return null;
  const offline = rosterOfflineReason();
  if (offline) {
    showToast(offline, '⚠️');
    return offline;
  }
  try {
    await apiSetVetColor(person.id, color);
    person.color = color;
    saveVetRosterCache();
    applyPersonColorVars();
    return null;
  } catch (e) {
    const msg = `Couleur de ${person.short} non enregistrée : ${e.message}`;
    showToast(msg, '⚠️');
    return msg;
  }
}

/** Couleur depuis la fenêtre Couleurs, ouverte à tous les rôles. Même contrat. */
async function savePersonColor(person, color, expectedColor) {
  const offline = rosterOfflineReason();
  if (offline) {
    showToast(offline, '⚠️');
    return offline;
  }
  try {
    const row = await apiSetPersonColor(person.id, color, expectedColor);
    if (ASV_PEOPLE.includes(person)) {
      applyASVRosterRow(row);
    } else {
      person.color = color;
      saveVetRosterCache();
    }
    applyPersonColorVars();
    return null;
  } catch (e) {
    const msg = `Couleur de ${person.short} non enregistrée : ${e.message}`;
    showToast(msg, '⚠️');
    if (e.conflict) await _reloadASVRoster?.();
    return msg;
  }
}

/**
 * Crée une ASV dans l'effectif partagé, fraction de temps comprise. Renvoie
 * null si la base refuse : mieux vaut une invitation sans person_id qu'une
 * ligne visible seulement sur ce poste.
 */
async function addASVPerson(name, lastName = '', tf = null) {
  name = (name || '').trim();
  if (!name) return null;
  const offline = rosterOfflineReason();
  if (offline) {
    showToast(offline, '⚠️');
    return null;
  }
  const person = {
    id: uniqueASVId(slugifyName(name)),
    name,
    short: name,
    initial: name.slice(0, 2).toUpperCase(),
    color: pickDefaultASVColor(),
    timeFraction: tf?.fraction ?? 1,
    workingDays: tf?.workingDays ?? null,
    sortOrder: ASV_PEOPLE.reduce((m, p) => Math.max(m, p.sortOrder ?? 0), -1) + 1,
    ...(lastName ? { lastName: lastName.trim() } : {}),
  };
  try {
    const row = await apiInsertASVPerson(asvPersonToInsertRow(person));
    const created = applyASVRosterRow(row);
    applyPersonColorVars();
    return created;
  } catch (e) {
    showToast(`Création de l’ASV impossible : ${e.message}`, '⚠️');
    return null;
  }
}

function uniqueVetId(base) {
  let id = base,
    n = 2;
  while (PEOPLE.some((p) => p.id === id) || ASV_PEOPLE.some((p) => p.id === id)) {
    id = `${base}-${n}`;
    n++;
  }
  return id;
}

/**
 * Crée un vétérinaire salarié dans le roster partagé (partner: false), puis
 * l'ajoute en local. Renvoie null si l'écriture distante échoue : mieux vaut
 * une invitation sans person_id qu'une ligne visible seulement sur ce poste.
 */
async function addVetEmployePerson(name) {
  name = (name || '').trim();
  if (!name) return null;
  const person = {
    id: uniqueVetId(slugifyName(name)),
    name,
    short: name,
    initial: name.slice(0, 2).toUpperCase(),
    color: pickDefaultASVColor(),
    present: null,
    partner: false,
    archived: false,
    sortOrder: PEOPLE.length,
  };
  try {
    await apiUpsertVetPerson(person);
  } catch (e) {
    showToast(`Création du vétérinaire impossible : ${e.message}`, '⚠️');
    return null;
  }
  PEOPLE.push(person);
  reindexVetPresentShades();
  saveVetRosterCache();
  applyPersonColorVars();
  return person;
}

function colorPickerRow(p) {
  return `
    <label style="display:flex;align-items:center;justify-content:space-between;gap:10px;font-size:13px;font-weight:700;color:var(--color-text);">
      ${p.short}
      <input type="color" id="color-input-${p.id}" value="${p.color}" style="width:48px;height:32px;border:1px solid var(--color-border);border-radius:6px;cursor:pointer;padding:2px;background:none;">
    </label>
  `;
}

function openColorPickerModal() {
  const backdrop = document.getElementById('modal-backdrop');
  const box = document.getElementById('modal-box');
  box.className = 'modal-box';
  // eslint-disable-next-line no-unsanitized/property
  box.innerHTML = `
    <h3>🎨 Couleurs des collaborateurs</h3>
    <p>Le vert, le rouge, le bleu foncé, le jaune et le blanc restent réservés aux indicateurs de statut (présent / congé validé / congé en attente / férié / vide).</p>
    <p class="settings-section-label" style="padding:0;margin-bottom:8px;">Vétérinaires</p>
    <div style="display:flex;flex-direction:column;gap:12px;margin-bottom:16px;">
      ${PEOPLE.map(colorPickerRow).join('')}
    </div>
    <p class="settings-section-label" style="padding:0;margin-bottom:8px;">ASV</p>
    <div style="display:flex;flex-direction:column;gap:12px;margin-bottom:6px;">
      ${ASV_PEOPLE.map(colorPickerRow).join('')}
    </div>
    <p id="color-error" style="color:#B91C1C;font-size:12px;display:none;margin:10px 0 0;"></p>
    <div class="modal-actions" style="margin-top:16px;">
      <button class="btn" id="modal-cancel">Annuler</button>
      <button class="btn btn-primary" id="color-save">Appliquer</button>
    </div>
  `;
  backdrop.classList.add('open');
  const close = () => backdrop.classList.remove('open');
  // Ce que l'utilisateur voit : couleur de chaque personne à l'ouverture. Une couleur inchangée depuis l'ouverture ne part pas, même si
  // un rafraîchissement l'a modifiée entre-temps (elle vient d'un autre poste).
  const opened = new Map(allPeople().map((p) => [p.id, { color: p.color }]));
  box.querySelector('#modal-cancel').onclick = close;
  box.querySelector('#color-save').onclick = async () => {
    // Personnes présentes à l'ouverture seulement : une personne arrivée
    // depuis n'a pas de champ dans la fenêtre.
    const all = allPeople().filter((p) => opened.has(p.id) && box.querySelector(`#color-input-${p.id}`));
    const newColors = {};
    all.forEach((p) => {
      newColors[p.id] = box.querySelector(`#color-input-${p.id}`).value;
    });
    const errorEl = box.querySelector('#color-error');
    const reasons = [];
    all.forEach((p) => {
      // Une couleur déjà en place (non modifiée) n'est pas re-validée : on ne pénalise pas
      // les couleurs par défaut existantes, seulement les nouveaux choix.
      if (newColors[p.id].toLowerCase() === p.color.toLowerCase()) return;
      const reason = colorRejectReason(newColors[p.id]);
      if (reason) reasons.push(`${p.short} : ${reason}`);
    });
    for (let i = 0; i < all.length; i++) {
      for (let j = i + 1; j < all.length; j++) {
        const a = all[i],
          b = all[j];
        if (newColors[a.id].toLowerCase() === newColors[b.id].toLowerCase()) {
          reasons.push(`${a.short} et ${b.short} ne peuvent pas avoir la même couleur.`);
        }
      }
    }
    if (reasons.length) {
      errorEl.textContent = reasons.join(' ');
      errorEl.style.display = 'block';
      return;
    }
    // Une écriture par personne modifiée, arrêt au premier refus : les
    // couleurs déjà enregistrées restent, les suivantes ne partent pas.
    const saveBtn = box.querySelector('#color-save');
    saveBtn.disabled = true;
    let failure = null;
    for (const p of all) {
      const color = newColors[p.id];
      const seen = opened.get(p.id);
      if (color.toLowerCase() === seen.color.toLowerCase()) continue;
      failure = await savePersonColor(p, color, seen.color);
      if (failure) break;
    }
    applyPersonColorVars();
    _renderCurrentView();
    if (failure) {
      errorEl.textContent = failure;
      errorEl.style.display = 'block';
      saveBtn.disabled = false;
      return;
    }
    close();
    showToast('Couleurs appliquées', '🎨');
  };
  backdrop.onclick = (e) => {
    if (e.target === backdrop) close();
  };
}

function openChangeMyPasswordModal() {
  const backdrop = document.getElementById('modal-backdrop');
  const box = document.getElementById('modal-box');
  box.className = 'modal-box';
  // eslint-disable-next-line no-unsanitized/property
  box.innerHTML = `
    <h3>🔑 Changer mon mot de passe</h3>
    <p>Choisissez un nouveau mot de passe pour votre compte <strong>${escapeHTML(store.currentUser?.email || '')}</strong>.</p>
    <div style="display:flex;flex-direction:column;gap:10px;">
      <input type="password" id="pwd-new" placeholder="Nouveau mot de passe" autocomplete="new-password">
      <input type="password" id="pwd-confirm" placeholder="Confirmer le nouveau mot de passe" autocomplete="new-password">
    </div>
    <p id="pwd-error" style="color:#B91C1C;font-size:12px;display:none;margin:10px 0 0;"></p>
    <div class="modal-actions" style="margin-top:16px;">
      <button class="btn" id="modal-cancel">Annuler</button>
      <button class="btn btn-primary" id="pwd-save">Enregistrer</button>
    </div>
  `;
  backdrop.classList.add('open');
  const close = () => backdrop.classList.remove('open');
  box.querySelector('#modal-cancel').onclick = close;
  backdrop.onclick = (e) => {
    if (e.target === backdrop) close();
  };
  box.querySelector('#pwd-save').onclick = async () => {
    const next = box.querySelector('#pwd-new').value;
    const conf = box.querySelector('#pwd-confirm').value;
    const errorEl = box.querySelector('#pwd-error');
    const saveBtn = box.querySelector('#pwd-save');
    if (!next || next.length < 8) {
      errorEl.textContent = 'Le mot de passe doit faire au moins 8 caractères.';
      errorEl.style.display = 'block';
      return;
    }
    if (next !== conf) {
      errorEl.textContent = 'Les deux mots de passe ne correspondent pas.';
      errorEl.style.display = 'block';
      return;
    }
    saveBtn.disabled = true;
    try {
      const s = getAuthSession();
      await authUpdatePassword(s.access_token, next);
      close();
      showToast('Mot de passe mis à jour', '🔑');
    } catch (e) {
      errorEl.textContent = 'Erreur : ' + e.message;
      errorEl.style.display = 'block';
      saveBtn.disabled = false;
    }
  };
  box.querySelector('#pwd-new').focus();
}

/**
 * Retire une personne de l'effectif, qu'elle soit ASV ou vétérinaire.
 * Chercher dans les deux rosters est tout l'objet du correctif : une ligne
 * « Sans compte » de vétérinaire salarié n'était cherchée que dans ASV_PEOPLE,
 * donc jamais retirée de nulle part.
 */
function removeFromRosters(personId) {
  if (!personId) return;
  const asvIdx = ASV_PEOPLE.findIndex((p) => p.id === personId);
  if (asvIdx !== -1) {
    ASV_PEOPLE.splice(asvIdx, 1);
    reindexPresentShades();
    // Cache seulement : manage-users a supprimé la ligne asv_roster en
    // dernier, après toutes les données, avant qu'on arrive ici.
    saveASVRosterCache();
    return;
  }
  const vetIdx = PEOPLE.findIndex((p) => p.id === personId);
  if (vetIdx !== -1) {
    PEOPLE.splice(vetIdx, 1);
    reindexVetPresentShades();
    // Cache d'amorçage seulement : la table vet_roster fait foi, et c'est
    // l'Edge Function qui y a supprimé la ligne avant qu'on arrive ici.
    saveVetRosterCache();
  }
}

/**
 * Suppression définitive d'un collaborateur — chemin unique pour toutes les
 * lignes du tableau, avec ou sans compte, ASV ou vétérinaire.
 *
 * Ordre imposé : purge distante d'abord, retrait local ensuite. L'inverse
 * (le comportement historique) retirait la personne de l'écran même quand le
 * serveur refusait, et laissait ses données en base sans plus rien pour les voir.
 */
function confirmAndRemoveCollaborator({ name, personId, userId }) {
  const footprint = countCollaboratorFootprint({
    slots: store.DATA.slots,
    signatureKeys: store.SIGNATURES,
    interviews: store.INTERVIEWS,
    personId,
  });
  const summary = removalSummaryLines(footprint)
    .map((l) => `• ${l}`)
    .join('\n');

  const purge = async () => {
    try {
      if (userId || personId) {
        const res = await fetch(`${SUPABASE_FUNCTIONS_URL}manage-users`, {
          method: 'POST',
          headers: supabaseHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({
            action: 'purge',
            user_id: userId || null,
            person_id: personId || null,
          }),
        });
        if (!res.ok) {
          const e = await res.json().catch(() => ({}));
          throw new Error(e.error || `Erreur ${res.status}`);
        }
      }
      // Recompté ici, pas réutilisé depuis l'ouverture de la fenêtre : le
      // rafraîchissement périodique remplace store.DATA toutes les 25 s, et une
      // demi-journée saisie entre-temps survivrait à la suppression.
      // Les chiffres affichés restent ceux du moment où la question a été posée.
      const { planningKeys } = countCollaboratorFootprint({ slots: store.DATA.slots, personId });
      if (planningKeys.length) {
        planningKeys.forEach((k) => delete store.DATA.slots[k]);
        _saveData(false);
      }
      removeFromRosters(personId);
      showToast(`${name} supprimé(e) définitivement`, '🗑️');
      store.CAL_VIEWS = _buildCalViews();
      renderCalendarView(_activeCalendarViewKey() || 'asv-current');
      openManageUsersModal();
    } catch (e) {
      showToast('Erreur suppression : ' + e.message, '⚠️');
    }
  };

  // Second palier : une feuille d'heures signée est une preuve du temps de
  // travail déclaré et validé. La détruire ne se fait pas d'un seul clic.
  const confirmSigned = () =>
    openConfirmModal({
      title: `⚠️ ${name} a des feuilles d'heures signées`,
      message: `Cette suppression détruit ${
        footprint.signedMonths > 1 ? 'des feuilles d’heures signées' : 'une feuille d’heures signée'
      } — la preuve du temps de travail déclaré et validé.\n\nIl n'existe aucun moyen de les restaurer.`,
      confirmLabel: 'Détruire quand même',
      danger: true,
      onConfirm: purge,
    });

  openConfirmModal({
    title: `⚠️ Suppression définitive de ${name} ?`,
    // Les trois premières lignes sont chiffrées (comptées localement) ; la
    // quatrième ne l'est pas : ces données vivent uniquement côté serveur et
    // les compter exigerait autant de requêtes que de tables. Les taire
    // reviendrait à laisser croire que la suppression s'arrête au planning.
    message: `Seront supprimés, sans retour possible :\n\n${summary}${
      userId ? '\n• Le compte de connexion' : ''
    }\n• Sa ligne dans le planning et le tableau de bord\n• Ses visites médicales, ajustements de CP, prévisionnel signé, accusés de lecture et notifications\n\nSes annonces sont conservées, signées « ${REMOVED_AUTHOR_LABEL} ».`,
    confirmLabel: 'Supprimer définitivement',
    danger: true,
    // openConfirmModal exécute `onConfirm(); close();` (ui.js) : ouvrir le second
    // palier directement le ferait refermer aussitôt par ce `close()`. La
    // micro-tâche le rouvre une fois le gestionnaire de clic terminé.
    onConfirm: requiresSecondConfirmation(footprint) ? () => queueMicrotask(confirmSigned) : purge,
  });
}

function openManageUsersModal() {
  const backdrop = document.getElementById('modal-backdrop');
  const box = document.getElementById('modal-box');
  box.className = 'modal-box modal-box-xl';
  box.innerHTML = `<h3>👥 Gestion des collaborateurs</h3><p class="text-muted" style="font-size:13px;">Chargement…</p>`;
  backdrop.classList.add('open');
  const close = () => backdrop.classList.remove('open');
  backdrop.onclick = (e) => {
    if (e.target === backdrop) close();
  };

  // En local, la liste passe par le relais de vite.config.js (lecture seule).
  const listUrl = import.meta.env.DEV ? '/__dev/collaborateurs' : `${SUPABASE_FUNCTIONS_URL}manage-users`;
  fetch(listUrl, {
    method: 'POST',
    headers: supabaseHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ action: 'list' }),
  })
    .then((r) => r.json())
    .then((data) => {
      if (!data.ok) throw new Error(data.error || 'Erreur');
      const users = data.users;
      const roleLabels = {
        admin: 'Admin',
        vet: 'Vétérinaire associé',
        vet_employe: 'Vétérinaire salarié',
        asv: 'ASV',
      };

      const myRole = store.currentUser?.role;
      const isAdmin = myRole === 'admin';
      const linkedPersonIds = new Set(users.map((u) => u.person_id).filter(Boolean));
      const localOnlyASV = ASV_PEOPLE.filter((p) => !p.archived && !linkedPersonIds.has(p.id));
      const localOnlyVets = PEOPLE.filter(
        (p) =>
          !linkedPersonIds.has(p.id) &&
          !users.some(
            (u) =>
              (u.display_name || '').toLowerCase().includes(p.short.toLowerCase()) ||
              (u.display_name || '').toLowerCase().includes(p.name.toLowerCase())
          )
      );
      const localOnlyPeople = [
        // Personne du roster sans compte : son statut vient du roster (partner),
        // pas d'un rôle utilisateur — d'où le libellé calculé ici.
        ...localOnlyVets.map((p) => ({
          ...p,
          localRole: p.partner === false ? 'vet_employe' : 'vet',
          roleLabel: p.partner === false ? 'Vétérinaire salarié' : 'Vétérinaire associé',
        })),
        ...localOnlyASV.map((p) => ({ ...p, localRole: 'asv', roleLabel: 'ASV' })),
      ];

      const rows = users
        .map((u) => {
          const cp = u.person_id ? personOf(u.person_id) : null;
          const swatch = cp
            ? `<span style="display:inline-block;width:11px;height:11px;border-radius:50%;background:${cp.color};margin-right:6px;vertical-align:middle;flex-shrink:0;"></span>`
            : '';
          // activation_known absent : manage-users ou la migration 20261207000001
          // pas encore déployées — ne rien affirmer.
          const activation = u.activation_known ? ACTIVATION_STATES[activationState(u)] : null;
          const activationCell = activation
            ? `<span title="${escapeHTML(activationTooltip(u))}">${activation.icon} ${escapeHTML(activation.label)}</span>`
            : '<span class="text-muted" title="État d’activation indisponible">—</span>';
          return `<tr>
        <td style="font-weight:600;white-space:nowrap;">${swatch}${escapeHTML(u.display_name || '—')}</td>
        <td style="font-size:12px;color:var(--color-text-muted);">${roleLabels[u.role] || u.role || '—'}</td>
        <td style="font-size:12px;color:var(--color-text-muted);">${escapeHTML(u.email || '—')}</td>
        <td style="font-size:12px;white-space:nowrap;">${activationCell}</td>
        <td style="font-size:12px;text-align:center;">${u.can_edit_vet_calendar ? '✅' : '—'}</td>
        <td style="font-size:12px;text-align:center;">${u.can_edit_all_asv ? '✅' : '—'}</td>
        <td style="white-space:nowrap;">
          ${
            collaboratorRefusal(myRole, { targetRoles: [u.role] })
              ? ''
              : `<button class="btn btn-sm" data-edit-user="${u.id}" style="font-size:11.5px;padding:4px 8px;margin-right:4px;">Modifier</button>
          <button class="btn btn-sm" data-delete-user="${u.id}" data-delete-name="${escapeHTML(u.display_name || u.email || u.id)}" style="font-size:11.5px;padding:4px 8px;color:#B91C1C;border-color:#FCA5A5;" title="Supprimer le compte uniquement">🗑️</button>
          ${isAdmin ? `<button class="btn btn-sm" data-purge-user="${u.id}" data-purge-person="${u.person_id || ''}" data-purge-name="${escapeHTML(u.display_name || u.email || u.id)}" style="font-size:11.5px;padding:4px 8px;margin-left:4px;color:#FFFFFF;background:#B91C1C;border-color:#B91C1C;" title="Suppression définitive — efface toutes les données">💣</button>` : ''}`
          }
        </td>
      </tr>`;
        })
        .join('');

      const localASVRows = localOnlyPeople
        .map(
          (p) => `<tr>
        <td style="font-weight:600;color:var(--color-text-muted);">${escapeHTML(p.short)}</td>
        <td style="font-size:12px;color:var(--color-text-muted);">${p.roleLabel}</td>
        <td style="font-size:12px;color:var(--color-text-muted);font-style:italic;">Sans compte</td>
        <td style="font-size:12px;color:var(--color-text-muted);">—</td>
        <td style="font-size:12px;text-align:center;">—</td>
        <td style="font-size:12px;text-align:center;">—</td>
        <td style="white-space:nowrap;">
          <button class="btn btn-sm" data-prefill-invite="${escapeHTML(p.short)}" data-prefill-role="${p.localRole}" style="font-size:11.5px;padding:4px 8px;">📧 Inviter</button>
          ${isAdmin ? `<button class="btn btn-sm" data-purge-local="${p.id}" data-purge-local-name="${escapeHTML(p.short)}" style="font-size:11.5px;padding:4px 8px;margin-left:4px;color:#FFFFFF;background:#B91C1C;border-color:#B91C1C;" title="Suppression définitive — efface toutes les données">💣</button>` : ''}
        </td>
      </tr>`
        )
        .join('');

      // eslint-disable-next-line no-unsanitized/property
      box.innerHTML = `
      <h3>👥 Gestion des collaborateurs</h3>
      <div style="overflow-x:auto;margin-bottom:16px;">
        <table class="recap-table" style="min-width:600px;">
          <thead><tr>
            <th style="text-align:left;">Nom</th>
            <th style="text-align:left;">Rôle</th>
            <th style="text-align:left;">Email</th>
            <th style="text-align:left;" title="Mot de passe choisi et connexion avec ce mot de passe">Accès</th>
            <th title="Peut modifier le calendrier vétérinaires">Modif. vétos</th>
            <th title="Peut modifier toutes les lignes ASV">Modif. ASV</th>
            <th></th>
          </tr></thead>
          <tbody>${rows + localASVRows || '<tr><td colspan="7" class="text-muted" style="text-align:center;padding:16px;">Aucun collaborateur.</td></tr>'}</tbody>
        </table>
      </div>
      <div style="border-top:1px solid var(--color-border);padding-top:14px;">
        <h4 style="font-size:14px;margin-bottom:10px;">Inviter un collaborateur</h4>
        <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px;align-items:end;margin-bottom:8px;">
          <input type="text" id="invite-name" placeholder="Prénom (affiché)" style="padding:8px 10px;border:1px solid var(--color-border);border-radius:7px;font-size:13px;font-family:inherit;">
          <input type="email" id="invite-email" placeholder="Email" style="padding:8px 10px;border:1px solid var(--color-border);border-radius:7px;font-size:13px;font-family:inherit;">
          <select id="invite-role" style="padding:8px 10px;border:1px solid var(--color-border);border-radius:7px;font-size:13px;font-family:inherit;">
            <option value="vet">Vétérinaire associé</option>
            <option value="vet_employe">Vétérinaire salarié</option>
            <option value="asv">ASV</option>
            ${isAdmin ? '<option value="admin">Admin</option>' : ''}
          </select>
        </div>
        <div id="invite-lastname-row" style="display:none;margin-bottom:8px;">
          <input type="text" id="invite-lastname" placeholder="Nom de famille (facultatif — pour les PDF signés)" style="width:100%;padding:8px 10px;border:1px solid var(--color-border);border-radius:7px;font-size:13px;font-family:inherit;box-sizing:border-box;">
          <label style="display:flex;align-items:center;gap:8px;margin-top:8px;font-size:12.5px;color:var(--color-text-muted);">Date d'arrivée (congés payés au prorata l'année d'arrivée)
            <input type="date" id="invite-arrival" value="${fmtISO(new Date())}" style="padding:6px 8px;border:1px solid var(--color-border);border-radius:7px;font-size:13px;font-family:inherit;">
          </label>
        </div>
        <div id="invite-tf-row" style="display:none;margin-bottom:8px;">
          <label class="text-muted" style="font-size:12px;display:block;margin-bottom:6px;">Temps de travail contractuel</label>
          <div style="display:flex;flex-wrap:wrap;gap:6px;">
            <button type="button" class="invite-tf-btn active" data-tf="full" style="padding:5px 11px;border-radius:6px;border:1px solid var(--color-primary);font-size:12.5px;cursor:pointer;background:var(--color-primary);color:#fff;">Temps plein (100%)</button>
            <button type="button" class="invite-tf-btn" data-tf="three_quarter" style="padding:5px 11px;border-radius:6px;border:1px solid var(--color-border);font-size:12.5px;cursor:pointer;background:var(--color-card);">3/4 temps (75%)</button>
            <button type="button" class="invite-tf-btn" data-tf="half" style="padding:5px 11px;border-radius:6px;border:1px solid var(--color-border);font-size:12.5px;cursor:pointer;background:var(--color-card);">Mi-temps (50%)</button>
            <button type="button" class="invite-tf-btn" data-tf="days" style="padding:5px 11px;border-radius:6px;border:1px solid var(--color-border);font-size:12.5px;cursor:pointer;background:var(--color-card);">Certains jours</button>
          </div>
          <div id="invite-tf-days" style="display:none;flex-wrap:wrap;gap:10px;margin-top:8px;">
            ${dayCheckboxesHtml('invite')}
          </div>
          <p id="invite-tf-summary" class="text-muted" style="font-size:12px;margin:4px 0 0;">${_tfSummaryText(1.0)}</p>
        </div>
        <p id="invite-error" style="color:#B91C1C;font-size:12px;display:none;margin:4px 0 0;"></p>
        <div class="modal-actions" style="margin-top:12px;">
          <button class="btn" id="modal-cancel">Fermer</button>
          <button class="btn btn-primary" id="invite-btn">📧 Envoyer l'invitation</button>
        </div>
      </div>
    `;

      box.querySelector('#modal-cancel').onclick = close;
      backdrop.onclick = (e) => {
        if (e.target === backdrop) close();
      };

      // Wire invite role → show/hide time fraction row
      const inviteRoleSel = box.querySelector('#invite-role');
      const inviteTfRow = box.querySelector('#invite-tf-row');
      const inviteTfSummary = box.querySelector('#invite-tf-summary');
      const inviteLastnameRow = box.querySelector('#invite-lastname-row');
      const updateInviteTf = () => {
        const isAsv = inviteRoleSel.value === 'asv';
        inviteTfRow.style.display = isAsv ? 'block' : 'none';
        inviteLastnameRow.style.display = isAsv ? 'block' : 'none';
      };
      inviteRoleSel.addEventListener('change', updateInviteTf);
      updateInviteTf();
      // Wire invite TF preset buttons
      box.querySelectorAll('.invite-tf-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
          box.querySelectorAll('.invite-tf-btn').forEach((b) => {
            b.classList.remove('active');
            b.style.background = 'var(--color-card)';
            b.style.color = '';
            b.style.borderColor = 'var(--color-border)';
          });
          btn.classList.add('active');
          btn.style.background = 'var(--color-primary)';
          btn.style.color = '#fff';
          btn.style.borderColor = 'var(--color-primary)';
          const tf = btn.dataset.tf;
          box.querySelector('#invite-tf-days').style.display = tf === 'days' ? 'flex' : 'none';
          let fraction = { full: 1.0, three_quarter: 0.75, half: 0.5 }[tf];
          if (tf === 'days') fraction = fractionFromDays(_checkedDays(box, 'invite')).fraction;
          if (inviteTfSummary) inviteTfSummary.textContent = _tfSummaryText(fraction || 1.0);
        });
      });
      box.querySelectorAll(daySelector('invite')).forEach((cb) =>
        cb.addEventListener('change', () => {
          const r = fractionFromDays(_checkedDays(box, 'invite'));
          if (inviteTfSummary) inviteTfSummary.textContent = _tfSummaryText(r.fraction);
        })
      );

      box.querySelectorAll('[data-edit-user]').forEach((btn) => {
        btn.onclick = () => openEditUserModal(btn.dataset.editUser, users, () => openManageUsersModal());
      });
      box.querySelectorAll('[data-delete-user]').forEach((btn) => {
        btn.onclick = () =>
          openConfirmModal({
            title: `Supprimer le compte de ${btn.dataset.deleteName} ?`,
            message: `Le compte sera définitivement supprimé. Cette action est irréversible. Les données de planning restent enregistrées.`,
            confirmLabel: 'Supprimer le compte',
            danger: true,
            onConfirm: async () => {
              try {
                const res = await fetch(`${SUPABASE_FUNCTIONS_URL}manage-users`, {
                  method: 'POST',
                  headers: supabaseHeaders({ 'Content-Type': 'application/json' }),
                  body: JSON.stringify({ action: 'delete', user_id: btn.dataset.deleteUser }),
                });
                if (!res.ok) {
                  const e = await res.json().catch(() => ({}));
                  throw new Error(e.error || `Erreur ${res.status}`);
                }
                showToast(`Compte supprimé`, '🗑️');
                openManageUsersModal();
              } catch (e) {
                showToast('Erreur : ' + e.message, '⚠️');
              }
            },
          });
      });

      // Suppression définitive (admin uniquement) — ligne avec compte
      box.querySelectorAll('[data-purge-user]').forEach((btn) => {
        btn.onclick = () =>
          confirmAndRemoveCollaborator({
            name: btn.dataset.purgeName,
            personId: btn.dataset.purgePerson || null,
            userId: btn.dataset.purgeUser,
          });
      });

      // Pré-remplir le formulaire d'invitation depuis une ligne locale (ASV ou vét)
      box.querySelectorAll('[data-prefill-invite]').forEach((btn) => {
        btn.onclick = () => {
          box.querySelector('#invite-name').value = btn.dataset.prefillInvite;
          box.querySelector('#invite-role').value = btn.dataset.prefillRole || 'asv';
          box.querySelector('#invite-email').focus();
          box.querySelector('#invite-email').scrollIntoView({ behavior: 'smooth', block: 'center' });
        };
      });

      // Suppression définitive (admin uniquement) — ligne sans compte.
      // Même chemin que ci-dessus : c'est de leur divergence que venait le bug.
      box.querySelectorAll('[data-purge-local]').forEach((btn) => {
        btn.onclick = () =>
          confirmAndRemoveCollaborator({
            name: btn.dataset.purgeLocalName,
            personId: btn.dataset.purgeLocal,
            userId: null,
          });
      });

      // Invitation
      box.querySelector('#invite-btn').onclick = async () => {
        const name = box.querySelector('#invite-name').value.trim();
        const email = box.querySelector('#invite-email').value.trim();
        const role = box.querySelector('#invite-role').value;
        const errEl = box.querySelector('#invite-error');
        if (!name || !email) {
          errEl.textContent = 'Nom et email requis.';
          errEl.style.display = 'block';
          return;
        }
        // Valider le temps de travail AVANT d'inviter : l'invitation part sur le
        // réseau et n'est pas rattrapable, alors que la fraction ne s'écrit
        // qu'après. Refuser ici évite un compte créé sans temps de travail.
        const inviteTf = role === 'asv' ? _readInviteTimeFractionUI(box) : null;
        const inviteTfReason = timeFractionRejectReason(inviteTf);
        if (inviteTfReason) {
          errEl.textContent = inviteTfReason;
          errEl.style.display = 'block';
          return;
        }
        box.querySelector('#invite-btn').disabled = true;
        // ASV : la ligne d'effectif est créée AVANT le compte. Dans l'ordre
        // inverse, un INSERT refusé laissait un compte sans person_id, qu'aucun
        // écran ne permet de rattacher ; ici un échec du compte laisse au pire
        // une ligne « Sans compte », visible et invitable ou supprimable.
        const inviteLastName = role === 'asv' ? (box.querySelector('#invite-lastname')?.value || '').trim() : '';
        const existingASV =
          role === 'asv'
            ? ASV_PEOPLE.find(
                (p) => p.name.trim().toLowerCase() === name.trim().toLowerCase() && !linkedPersonIds.has(p.id)
              )
            : null;
        let createdASV = null;
        if (role === 'asv' && !existingASV) {
          // `inviteTf` a été lu ET validé ci-dessus : une fraction nulle
          // n'arrive jamais jusqu'ici.
          createdASV = await addASVPerson(name, inviteLastName, inviteTf);
          if (!createdASV) {
            errEl.textContent = 'Création de l’ASV dans l’effectif refusée : aucun compte créé.';
            errEl.style.display = 'block';
            box.querySelector('#invite-btn').disabled = false;
            return;
          }
        }
        let rosterWarning = null;
        try {
          const res = await fetch(`${SUPABASE_FUNCTIONS_URL}manage-users`, {
            method: 'POST',
            headers: supabaseHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ action: 'invite', email, display_name: name, role }),
          });
          if (!res.ok) {
            const e = await res.json().catch(() => ({}));
            throw new Error(e.error || `Erreur ${res.status}`);
          }
          const inviteData = await res.json();
          // Lier le person_id au compte invité
          if (inviteData.user_id) {
            let personId = null;
            if (role === 'vet') {
              // Vétérinaire : chercher dans PEOPLE par nom
              const vetLocal = PEOPLE.find((p) => name.trim().toLowerCase().includes(p.short.toLowerCase()));
              personId = vetLocal?.id || null;
            } else if (role === 'vet_employe') {
              // Vétérinaire salarié : réutiliser la ligne existante si le nom
              // correspond, sinon en créer une dans le roster partagé — sans quoi
              // il n'aurait pas de ligne de calendrier et ne pourrait pas poser
              // de congé (tout le flux est indexé sur person_id).
              const existingVet = PEOPLE.find((p) => p.short.trim().toLowerCase() === name.trim().toLowerCase());
              const vetPerson = existingVet || (await addVetEmployePerson(name));
              personId = vetPerson?.id || null;
            } else if (role === 'asv') {
              const existing = existingASV;
              const asvPerson = existing || createdASV;
              // Une ASV existante n'est modifiée que sur les colonnes qui
              // changent. Un refus (conflit, effectif pas encore lu) ne bloque
              // pas le rattachement du compte, déjà créé, mais doit se voir :
              // la fraction conservée serait l'ancienne (enjeu de paie).
              if (existing) {
                const changes = {};
                if (inviteLastName) changes.lastName = inviteLastName;
                if (inviteTf) {
                  changes.timeFraction = inviteTf.fraction;
                  changes.workingDays = inviteTf.workingDays;
                }
                const failure = await saveASVPersonChanges(existing, changes);
                if (failure) rosterWarning = failure;
              }
              personId = asvPerson?.id || null;
              // Date d'arrivée d'une nouvelle ASV : sert au prorata des congés payés
              // de son année d'arrivée (à partir de 2027). Stockée dans les données
              // partagées du planning, pas dans l'effectif local du poste.
              const inviteArrival = (box.querySelector('#invite-arrival')?.value || '').trim();
              if (asvPerson && !existing && /^\d{4}-\d{2}-\d{2}$/.test(inviteArrival)) {
                store.DATA.slots[`asv_arrival_${asvPerson.id}`] = inviteArrival;
                _saveData(false);
              }
            }
            if (personId) {
              await fetch(`${SUPABASE_FUNCTIONS_URL}manage-users`, {
                method: 'POST',
                headers: supabaseHeaders({ 'Content-Type': 'application/json' }),
                body: JSON.stringify({ action: 'update', user_id: inviteData.user_id, person_id: personId }),
              }).catch(() => {});
            }
          }
          box.querySelector('#invite-name').value = '';
          box.querySelector('#invite-email').value = '';
          errEl.style.display = 'none';
          box.querySelector('#invite-btn').disabled = false;
          // Compte créé mais email refusé par Brevo : la ligne de planning est
          // liée quand même, l'email se renvoie depuis la fiche du collaborateur.
          if (rosterWarning) {
            showToast(
              `Compte créé, mais le temps de travail de ${name} n'est PAS enregistré (${rosterWarning}). Corrigez-le depuis sa fiche.`,
              '⚠️'
            );
          } else if (inviteData.email_sent === false) {
            showToast(`Compte créé, mais l'email n'est pas parti — renvoyez-le depuis la fiche de ${name}`, '⚠️');
          } else {
            showToast(`Invitation et guide envoyés à ${email}`, '📧');
          }
          openManageUsersModal();
        } catch (e) {
          errEl.textContent = e.message;
          errEl.style.display = 'block';
          box.querySelector('#invite-btn').disabled = false;
        }
      };
    })
    .catch((err) => {
      // fetch lève une TypeError quand le serveur ne peut pas être joint.
      const reason =
        err instanceof TypeError
          ? 'Impossible de charger la liste. Vérifiez votre connexion internet, puis réessayez.'
          : `Impossible de charger la liste : ${err.message}`;
      console.warn(err);
      // eslint-disable-next-line no-unsanitized/property
      box.innerHTML = `<h3>👥 Gestion des collaborateurs</h3><p class="text-muted">${escapeHTML(reason)}</p><div class="modal-actions"><button class="btn" id="modal-cancel">Fermer</button></div>`;
      box.querySelector('#modal-cancel').onclick = close;
    });
}

function buildTimeFractionUI(personId, forRole) {
  if (forRole !== 'asv') return '';
  const p = personOf(personId);
  const cur = p?.timeFraction ?? 1.0;
  const workingDays = p?.workingDays || null;
  const preset = presetForFraction(cur, workingDays);
  const dayChecks = dayCheckboxesHtml('edit', workingDays);
  // Affichage seulement. La valeur enregistrée repasse par resolveTimeFraction,
  // qui rend `cur` intacte si ce pourcentage arrondi n'a pas bougé.
  const customPct = percentForDisplay(cur);
  return `
    <div id="edit-tf-block" style="border-top:1px solid var(--color-border);padding-top:12px;">
      <label class="text-muted" style="font-size:12px;display:block;margin-bottom:8px;">Temps de travail contractuel</label>
      <div style="display:flex;flex-wrap:wrap;gap:6px;margin-bottom:8px;" id="edit-tf-presets">
        <button type="button" class="edit-tf-btn ${preset === 'full' ? 'active' : ''}" data-tf="full" style="padding:5px 11px;border-radius:6px;border:1px solid var(--color-border);font-size:12.5px;cursor:pointer;${preset === 'full' ? 'background:var(--color-primary);color:#fff;border-color:var(--color-primary);' : 'background:var(--color-card);'}">Temps plein (100%)</button>
        <button type="button" class="edit-tf-btn ${preset === 'three_quarter' ? 'active' : ''}" data-tf="three_quarter" style="padding:5px 11px;border-radius:6px;border:1px solid var(--color-border);font-size:12.5px;cursor:pointer;${preset === 'three_quarter' ? 'background:var(--color-primary);color:#fff;border-color:var(--color-primary);' : 'background:var(--color-card);'}">3/4 temps (75%)</button>
        <button type="button" class="edit-tf-btn ${preset === 'half' ? 'active' : ''}" data-tf="half" style="padding:5px 11px;border-radius:6px;border:1px solid var(--color-border);font-size:12.5px;cursor:pointer;${preset === 'half' ? 'background:var(--color-primary);color:#fff;border-color:var(--color-primary);' : 'background:var(--color-card);'}">Mi-temps (50%)</button>
        <button type="button" class="edit-tf-btn ${preset === 'days' ? 'active' : ''}" data-tf="days" style="padding:5px 11px;border-radius:6px;border:1px solid var(--color-border);font-size:12.5px;cursor:pointer;${preset === 'days' ? 'background:var(--color-primary);color:#fff;border-color:var(--color-primary);' : 'background:var(--color-card);'}">Certains jours</button>
        <button type="button" class="edit-tf-btn ${preset === 'custom' ? 'active' : ''}" data-tf="custom" style="padding:5px 11px;border-radius:6px;border:1px solid var(--color-border);font-size:12.5px;cursor:pointer;${preset === 'custom' ? 'background:var(--color-primary);color:#fff;border-color:var(--color-primary);' : 'background:var(--color-card);'}">Personnalisé</button>
      </div>
      <div id="edit-tf-days" style="display:${preset === 'days' ? 'flex' : 'none'};flex-wrap:wrap;gap:10px;margin-bottom:8px;">${dayChecks}</div>
      <div id="edit-tf-custom" style="display:${preset === 'custom' ? 'flex' : 'none'};align-items:center;gap:8px;margin-bottom:4px;">
        <input type="number" id="edit-tf-pct" min="10" max="100" step="5" value="${customPct}" style="width:80px;padding:6px 8px;border:1px solid var(--color-border);border-radius:6px;font-size:13px;">
        <span style="font-size:13px;">% du temps plein</span>
      </div>
      <p id="edit-tf-summary" class="text-muted" style="font-size:12px;margin:2px 0 8px;">${_tfSummaryText(cur)}</p>
      <label class="text-muted" for="edit-annual-hours" style="font-size:12px;display:block;margin-bottom:4px;">Total des heures annuelles</label>
      <div style="display:flex;flex-wrap:wrap;align-items:center;gap:8px;">
        <input type="text" inputmode="decimal" id="edit-annual-hours" data-manual="${p?.annualHours != null ? '1' : ''}" value="${_annualInputValue(annualHoursOf(p))}" style="width:100px;padding:6px 8px;border:1px solid var(--color-border);border-radius:6px;font-size:13px;">
        <span style="font-size:13px;">h/an</span>
        <button type="button" class="btn" id="edit-annual-auto" style="font-size:12px;">Revenir au calcul automatique</button>
      </div>
      <p id="edit-annual-hint" class="text-muted" style="font-size:12px;margin:4px 0 0;"></p>
    </div>`;
}

function _annualInputValue(hours) {
  return String(Math.round(hours * 100) / 100).replace('.', ',');
}

/**
 * Le total annuel à enregistrer : { hours, error }. hours null = calcul
 * automatique. Un total affiché mais jamais tapé n'est pas une saisie : sans
 * cela, enregistrer une simple couleur figerait la valeur calculée arrondie.
 */
function _readAnnualHoursUI(box) {
  const input = box.querySelector('#edit-annual-hours');
  if (!input?.dataset.manual) return { hours: null, error: null };
  return resolveAnnualHours(input.value);
}

function _tfSummaryText(fraction) {
  const q = { weekly: Math.round(35 * fraction * 100) / 100, annual: Math.round(1607 * fraction * 10) / 10 };
  return `→ ${formatHHMM(q.weekly)}/semaine · ${formatNum(q.annual)}h/an`;
}

/**
 * Les jours cochés d'une modale. `scope` est OBLIGATOIRE ('invite' ou 'edit') :
 * les deux modales ont des classes distinctes, et lire celles de l'autre ne rend
 * jamais rien — donc une fraction de 0. Un scope absent ou faux jette.
 */
function _checkedDays(box, scope) {
  return [...box.querySelectorAll(checkedDaySelector(scope))].map((cb) => parseInt(cb.dataset.day));
}

function wireTimeFractionUI(box, personId) {
  if (!box.querySelector('#edit-tf-block')) return;
  const annualInput = box.querySelector('#edit-annual-hours');
  const refreshAnnualHint = () => {
    const manual = !!annualInput.dataset.manual;
    const { hours, error } = _readAnnualHoursUI(box);
    const hint = box.querySelector('#edit-annual-hint');
    box.querySelector('#edit-annual-auto').style.display = manual ? '' : 'none';
    hint.style.color = error ? '#B91C1C' : '';
    const fraction = hours !== null ? hours / annualHoursFromFraction(1) : _readTimeFractionUI(box, personId)?.fraction;
    if (fraction != null) box.querySelector('#edit-tf-summary').textContent = _tfSummaryText(fraction);
    if (error) hint.textContent = error;
    else if (hours === null)
      hint.textContent = 'Calcul automatique selon le temps de travail. Tapez une valeur pour la remplacer.';
    else
      hint.textContent =
        'Valeur manuelle : utilisée dans tous les calculs. Choisir un temps de travail ci-dessus la remplace.';
  };
  // Choisir un temps de travail revient au total calculé ; on peut ensuite le retaper.
  const setAutoAnnual = (fraction) => {
    annualInput.dataset.manual = '';
    annualInput.value = _annualInputValue(annualHoursFromFraction(fraction));
    refreshAnnualHint();
  };
  annualInput.addEventListener('input', () => {
    annualInput.dataset.manual = '1';
    refreshAnnualHint();
  });
  box.querySelector('#edit-annual-auto').addEventListener('click', () => {
    const r = _readTimeFractionUI(box, personId);
    setAutoAnnual(r?.fraction ?? personOf(personId)?.timeFraction);
  });
  refreshAnnualHint();
  const updateSummary = () => {
    const r = _readTimeFractionUI(box, personId);
    if (!r) return;
    box.querySelector('#edit-tf-summary').textContent = _tfSummaryText(r.fraction);
    setAutoAnnual(r.fraction);
  };
  box.querySelectorAll('.edit-tf-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      box.querySelectorAll('.edit-tf-btn').forEach((b) => {
        b.classList.remove('active');
        b.style.background = 'var(--color-card)';
        b.style.color = '';
        b.style.borderColor = 'var(--color-border)';
      });
      btn.classList.add('active');
      btn.style.background = 'var(--color-primary)';
      btn.style.color = '#fff';
      btn.style.borderColor = 'var(--color-primary)';
      const tf = btn.dataset.tf;
      box.querySelector('#edit-tf-days').style.display = tf === 'days' ? 'flex' : 'none';
      box.querySelector('#edit-tf-custom').style.display = tf === 'custom' ? 'flex' : 'none';
      updateSummary();
    });
  });
  box.querySelectorAll(daySelector('edit')).forEach((cb) => cb.addEventListener('change', updateSummary));
  box.querySelector('#edit-tf-pct')?.addEventListener('input', updateSummary);
}

/**
 * Lit le bloc « temps de travail » et rend { fraction, workingDays }, ou null si
 * aucun preset n'est actif. Passe par resolveTimeFraction : la valeur courante de
 * la personne est rendue INTACTE si l'écran n'a pas bougé, au lieu d'être
 * réécrite depuis son affichage arrondi. Voir src/lib/time-fraction.js.
 */
function _readTimeFractionUI(box, personId) {
  const active = box.querySelector('.edit-tf-btn.active');
  if (!active) return null;
  const p = personId ? personOf(personId) : null;
  return resolveTimeFraction({
    preset: active.dataset.tf,
    percentValue: box.querySelector('#edit-tf-pct')?.value,
    checkedDays: _checkedDays(box, 'edit'),
    currentFraction: p?.timeFraction,
    currentWorkingDays: p?.workingDays ?? null,
  });
}

/**
 * Idem pour la modale d'INVITATION. Personne neuve : aucune valeur courante à
 * préserver, et pas de saisie au pourcentage dans cette modale (quatre presets
 * seulement). Scope 'invite' — lire les cases de l'ÉDITION ici rendrait une
 * liste vide, donc une fraction 0.
 */
function _readInviteTimeFractionUI(box) {
  const active = box.querySelector('.invite-tf-btn.active');
  if (!active) return null;
  return resolveTimeFraction({
    preset: active.dataset.tf,
    checkedDays: _checkedDays(box, 'invite'),
  });
}

function openEditUserModal(userId, users, onBack) {
  const user = users.find((u) => u.id === userId);
  if (!user) return;
  const box = document.getElementById('modal-box');
  box.className = 'modal-box';
  const isAdmin = store.currentUser?.role === 'admin';
  const personId = user.person_id;
  // Valeurs vues à l'ouverture (voir saveASVPersonChanges) : la version sert
  // au contrôle de concurrence, la couleur à ne renvoyer qu'un vrai changement.
  const openedPerson = personId ? personOf(personId) : null;
  const opened = { updatedAt: openedPerson?.updatedAt ?? null, color: openedPerson?.color ?? '' };

  // eslint-disable-next-line no-unsanitized/property
  box.innerHTML = `
    <h3>Modifier ${escapeHTML(user.display_name || user.email || 'collaborateur')}</h3>
    <div style="display:flex;flex-direction:column;gap:12px;margin-bottom:16px;">
      <div>
        <label class="text-muted" style="font-size:12px;display:block;margin-bottom:4px;">Nom affiché / prénom</label>
        <input type="text" id="edit-display-name" value="${escapeHTML(user.display_name || '')}" style="width:100%;padding:8px 10px;border:1px solid var(--color-border);border-radius:7px;font-size:13px;font-family:inherit;box-sizing:border-box;">
      </div>
      ${
        personId && user.role === 'asv'
          ? `<div>
        <label class="text-muted" style="font-size:12px;display:block;margin-bottom:4px;">Nom de famille (facultatif — pour les PDF signés)</label>
        <input type="text" id="edit-lastname" value="${escapeHTML(personOf(personId)?.lastName || '')}"
          placeholder="ex. Martin"
          style="width:100%;padding:8px 10px;border:1px solid var(--color-border);border-radius:7px;font-size:13px;font-family:inherit;box-sizing:border-box;">
      </div>`
          : ''
      }
      <div>
        <label class="text-muted" style="font-size:12px;display:block;margin-bottom:4px;">Adresse email</label>
        <input type="email" id="edit-email" value="${escapeHTML(user.email || '')}" style="width:100%;padding:8px 10px;border:1px solid var(--color-border);border-radius:7px;font-size:13px;font-family:inherit;box-sizing:border-box;">
      </div>
      <div>
        <label class="text-muted" style="font-size:12px;display:block;margin-bottom:4px;">Rôle</label>
        <select id="edit-role" style="width:100%;padding:8px 10px;border:1px solid var(--color-border);border-radius:7px;font-size:13px;font-family:inherit;">
          <option value="vet" ${user.role === 'vet' ? 'selected' : ''}>Vétérinaire associé</option>
          <option value="vet_employe" ${user.role === 'vet_employe' ? 'selected' : ''}>Vétérinaire salarié</option>
          <option value="asv" ${user.role === 'asv' ? 'selected' : ''}>ASV</option>
          ${isAdmin ? `<option value="admin" ${user.role === 'admin' ? 'selected' : ''}>Admin</option>` : ''}
        </select>
      </div>
      <div>
        <label class="text-muted" style="font-size:12px;display:block;margin-bottom:8px;">Droits de modification des plannings</label>
        <label style="font-size:13px;display:flex;align-items:center;gap:8px;margin-bottom:6px;">
          <input type="checkbox" id="edit-vet-cal" ${user.can_edit_vet_calendar ? 'checked' : ''}>
          Peut modifier le planning vétérinaires
        </label>
        <label style="font-size:13px;display:flex;align-items:center;gap:8px;">
          <input type="checkbox" id="edit-all-asv" ${user.can_edit_all_asv ? 'checked' : ''}>
          Peut modifier toutes les lignes ASV
        </label>
      </div>
      ${buildTimeFractionUI(personId, user.role)}
      ${
        personId
          ? `<div>
        <label class="text-muted" style="font-size:12px;display:block;margin-bottom:8px;">Couleur dans le planning</label>
        <div style="display:flex;align-items:center;gap:12px;">
          <input type="color" id="edit-person-color" value="${escapeHTML(personOf(personId)?.color || '#888888')}"
            style="width:48px;height:32px;border:1px solid var(--color-border);border-radius:6px;cursor:pointer;padding:2px;background:none;">
          <span style="font-size:12px;color:var(--color-text-muted);">Éviter le vert, rouge, bleu foncé, jaune et blanc (réservés aux statuts)</span>
        </div>
        <p id="edit-color-error" style="color:#B91C1C;font-size:12px;display:none;margin:4px 0 0;"></p>
      </div>`
          : ''
      }
      <div style="border-top:1px solid var(--color-border);padding-top:12px;">
        <label class="text-muted" style="font-size:12px;display:block;margin-bottom:8px;">Accès au compte</label>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button class="btn" id="edit-send-invite" style="font-size:12px;">📧 Renvoyer l'invitation</button>
          <button class="btn" id="edit-send-reset" style="font-size:12px;">🔑 Réinitialiser le mot de passe</button>
          ${personId ? `<button class="btn" id="edit-reset-profile" style="font-size:12px;color:#B91C1C;border-color:#FCA5A5;" title="Vider les données de planning de ce profil">🗑️ Réinitialiser le profil</button>` : ''}
        </div>
        <p id="edit-access-msg" style="font-size:12px;margin:6px 0 0;display:none;"></p>
      </div>
    </div>
    <p id="edit-error" style="color:#B91C1C;font-size:12px;display:none;margin-bottom:8px;"></p>
    <div class="modal-actions">
      <button class="btn" id="edit-back">← Retour</button>
      <button class="btn btn-primary" id="edit-save">Enregistrer</button>
    </div>
  `;

  wireTimeFractionUI(box, personId);

  box.querySelector('#edit-back').onclick = () => onBack();
  box.querySelector('#edit-save').onclick = async () => {
    const displayName = box.querySelector('#edit-display-name').value.trim();
    const email = box.querySelector('#edit-email').value.trim();
    const role = box.querySelector('#edit-role').value;
    const canVet = box.querySelector('#edit-vet-cal').checked;
    const canAsv = box.querySelector('#edit-all-asv').checked;
    const errEl = box.querySelector('#edit-error');
    if (!displayName) {
      errEl.textContent = 'Le nom est requis.';
      errEl.style.display = 'block';
      return;
    }
    // Valider la couleur avant d'envoyer
    const colorInput = box.querySelector('#edit-person-color');
    const colorErrEl = box.querySelector('#edit-color-error');
    if (colorInput && personId) {
      const reason = colorRejectReason(colorInput.value);
      if (reason) {
        if (colorErrEl) {
          colorErrEl.textContent = reason;
          colorErrEl.style.display = 'block';
        }
        return;
      }
    }
    // Même garde qu'à l'invitation, et pour la même raison : la mise à jour part
    // sur le réseau avant que la fraction soit écrite en local.
    const tfResult = role === 'asv' && personId ? _readTimeFractionUI(box, personId) : null;
    const annual = _readAnnualHoursUI(box);
    const tfReason = timeFractionRejectReason(tfResult) ?? (tfResult ? annual.error : null);
    if (tfReason) {
      errEl.textContent = tfReason;
      errEl.style.display = 'block';
      return;
    }
    box.querySelector('#edit-save').disabled = true;
    try {
      // Effectif d'abord : c'est l'écriture qui peut être refusée pour
      // conflit (autre poste) ou hors ligne. Refusée, rien n'est envoyé au
      // compte et la fenêtre reste ouverte.
      const rosterPerson = personId ? personOf(personId) : null;
      if (rosterPerson && ASV_PEOPLE.includes(rosterPerson)) {
        const changes = {};
        if (colorInput && colorInput.value.toLowerCase() !== opened.color.toLowerCase()) {
          changes.color = colorInput.value;
        }
        if (role === 'asv') {
          const lastNameInput = box.querySelector('#edit-lastname');
          if (lastNameInput !== null) changes.lastName = lastNameInput.value.trim() || null;
          if (tfResult) {
            changes.timeFraction = tfResult.fraction;
            changes.workingDays = tfResult.workingDays;
            changes.annualHours = annual.hours;
          }
        }
        const failure = await saveASVPersonChanges(rosterPerson, changes, opened.updatedAt);
        if (failure) throw new Error(failure);
      } else if (rosterPerson && colorInput && colorInput.value.toLowerCase() !== opened.color.toLowerCase()) {
        const failure = await saveVetColor(rosterPerson, colorInput.value);
        if (failure) throw new Error(failure);
      }
      const payload = {
        action: 'update',
        user_id: userId,
        display_name: displayName,
        role,
        can_edit_vet_calendar: canVet,
        can_edit_all_asv: canAsv,
      };
      if (email && email !== user.email) payload.email = email;
      const res = await fetch(`${SUPABASE_FUNCTIONS_URL}manage-users`, {
        method: 'POST',
        headers: supabaseHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const e = await res.json().catch(() => ({}));
        throw new Error(e.error || `Erreur ${res.status}`);
      }
      showToast('Collaborateur mis à jour', '✅');
      // Les quotas affichés derrière la fenêtre doivent suivre tout de suite.
      _renderCurrentView();
      onBack();
    } catch (e) {
      errEl.textContent = e.message;
      errEl.style.display = 'block';
      box.querySelector('#edit-save').disabled = false;
    }
  };

  // Réinitialisation du profil (admin uniquement) — supprime le compte Supabase (email + auth)
  // mais conserve la ligne planning et toutes les données saisies.
  // Résultat : la personne revient à l'état "Sans compte" avec bouton "Inviter".
  box.querySelector('#edit-reset-profile')?.addEventListener('click', () => {
    openConfirmModal({
      title: `Réinitialiser le compte de ${user.display_name || user.email || 'ce collaborateur'} ?`,
      message: `Le compte Supabase (email, mot de passe, accès à l'app) sera supprimé.\n\nLes données de planning et la ligne dans le calendrier restent intactes.\n\nVous pourrez ensuite inviter un nouvel email sur ce profil.\n\nCette action est irréversible.`,
      confirmLabel: 'Supprimer le compte',
      danger: true,
      onConfirm: async () => {
        try {
          const res = await fetch(`${SUPABASE_FUNCTIONS_URL}manage-users`, {
            method: 'POST',
            headers: supabaseHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ action: 'delete', user_id: userId }),
          });
          if (!res.ok) {
            const e = await res.json().catch(() => ({}));
            throw new Error(e.error || `Erreur ${res.status}`);
          }
          showToast(`Compte de ${user.display_name || user.email || 'ce profil'} supprimé — planning conservé`, '✅');
          onBack();
        } catch (e) {
          showToast('Erreur : ' + e.message, '⚠️');
        }
      },
    });
  });

  const sendAccessEmail = async (type) => {
    const msgEl = box.querySelector('#edit-access-msg');
    msgEl.style.display = 'none';
    box.querySelector('#edit-send-invite').disabled = true;
    box.querySelector('#edit-send-reset').disabled = true;
    try {
      let res = await fetch(`${SUPABASE_FUNCTIONS_URL}manage-users`, {
        method: 'POST',
        headers: supabaseHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ action: 'send_access_email', user_id: userId, type }),
      });
      if (res.status === 401) {
        await _authRefreshSession();
        res = await fetch(`${SUPABASE_FUNCTIONS_URL}manage-users`, {
          method: 'POST',
          headers: supabaseHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ action: 'send_access_email', user_id: userId, type }),
        });
      }
      if (!res.ok) {
        const e = await res.json().catch(() => ({}));
        throw new Error(e.error || `Erreur ${res.status}`);
      }
      const d = await res.json();
      msgEl.style.color = 'var(--color-primary)';
      msgEl.textContent = `Email envoyé à ${d.email || user.email}`;
      msgEl.style.display = 'block';
    } catch (e) {
      msgEl.style.color = '#B91C1C';
      msgEl.textContent = 'Erreur : ' + e.message;
      msgEl.style.display = 'block';
    } finally {
      box.querySelector('#edit-send-invite').disabled = false;
      box.querySelector('#edit-send-reset').disabled = false;
    }
  };
  box.querySelector('#edit-send-invite').onclick = () => sendAccessEmail('invite');
  box.querySelector('#edit-send-reset').onclick = () => sendAccessEmail('recovery');
}

const CALENDAR_SYNC_COLORS = ['#0F766E', '#2563EB', '#7C3AED', '#DC2626', '#16A34A', '#EA580C'];
const CALDAV_PUSH_URL = `${SUPABASE_FUNCTIONS_URL}caldav-push`;

async function getCaldavStatus(personId) {
  const res = await fetch(`${SUPABASE_URL}rpc/get_caldav_status`, {
    method: 'POST',
    headers: supabaseHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ p_person_id: personId }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const rows = await res.json();
  return rows[0] || { apple_id: null, calendar_url: null, is_configured: false };
}

async function saveCaldavCredentials(personId, appleId, appPassword, calendarUrl) {
  const res = await fetch(`${SUPABASE_URL}rpc/save_caldav_credentials`, {
    method: 'POST',
    headers: supabaseHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      p_person_id: personId,
      p_apple_id: appleId,
      p_app_password: appPassword,
      p_calendar_url: calendarUrl,
    }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

async function clearCaldavCredentials(personId) {
  const res = await fetch(`${SUPABASE_URL}rpc/clear_caldav_credentials`, {
    method: 'POST',
    headers: supabaseHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ p_person_id: personId }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

async function discoverCaldavCalendars(appleId, appPassword) {
  const res = await fetch(CALDAV_PUSH_URL, {
    method: 'POST',
    headers: supabaseHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ action: 'discover', apple_id: appleId, app_password: appPassword }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data.calendars || [];
}

// Le mot de passe d'application Apple est un secret personnel : depuis le lot 1
// du chantier « surfaces anon », save_caldav_credentials et
// clear_caldav_credentials n'acceptent que le propriétaire du compte
// (20260905000002_caldav_owner_guard.sql). Le bloc d'un collègue est donc rendu
// en lecture seule — afficher des boutons qui répondraient 403 serait mentir à
// l'écran. La lecture du statut, elle, reste ouverte à vet/admin.
function caldavSectionHtml(caldavStatus, isOwner) {
  if (!isOwner) {
    return `
      <div class="caldav-section">
        <div style="font-size:12.5px;font-weight:600;margin-bottom:6px;">📲 Push iCloud (présences)</div>
        <p style="font-size:11.5px;color:var(--color-text-muted);">${
          caldavStatus.is_configured ? `✅ Configuré — ${escapeHTML(caldavStatus.apple_id)}` : 'Non configuré'
        }</p>
        <p style="font-size:11px;color:var(--color-text-muted);margin-top:4px;">Seul le titulaire du compte peut modifier ses identifiants iCloud.</p>
      </div>`;
  }
  if (caldavStatus.is_configured) {
    return `
      <div class="caldav-section">
        <div style="font-size:12.5px;font-weight:600;margin-bottom:6px;">📲 Push iCloud (présences)</div>
        <p style="font-size:11.5px;color:#15803D;margin-bottom:8px;">✅ Configuré — ${escapeHTML(caldavStatus.apple_id)}</p>
        <button type="button" class="btn" data-caldav-edit style="font-size:12px;margin-bottom:4px;width:100%;justify-content:center;">Modifier les identifiants</button>
        <button type="button" class="btn" data-caldav-clear style="font-size:12px;width:100%;justify-content:center;color:#B91C1C;border-color:#FCA5A5;">Désactiver le push iCloud</button>
      </div>`;
  }
  return `
    <div class="caldav-section">
      <div style="font-size:12.5px;font-weight:600;margin-bottom:6px;">📲 Push iCloud (présences)</div>
      <p style="font-size:11px;color:var(--color-text-muted);margin-bottom:8px;">Les jours de présence s'affichent instantanément dans votre calendrier iCloud. Nécessite un <a href="https://appleid.apple.com" target="_blank" style="color:var(--color-primary);">mot de passe d'application Apple</a>.</p>
      <label style="font-size:11.5px;display:block;margin-bottom:2px;">Apple ID</label>
      <input type="email" data-caldav-apple-id placeholder="exemple@icloud.com" style="width:100%;padding:7px 10px;border:1px solid var(--color-border);border-radius:6px;font-size:12px;font-family:inherit;margin-bottom:8px;box-sizing:border-box;">
      <label style="font-size:11.5px;display:block;margin-bottom:2px;">Mot de passe d'application</label>
      <input type="password" data-caldav-app-password placeholder="xxxx-xxxx-xxxx-xxxx" style="width:100%;padding:7px 10px;border:1px solid var(--color-border);border-radius:6px;font-size:12px;font-family:inherit;margin-bottom:8px;box-sizing:border-box;">
      <button type="button" class="btn" data-caldav-discover style="width:100%;justify-content:center;font-size:12px;margin-bottom:8px;">Découvrir mes calendriers iCloud</button>
      <div data-caldav-calendar-picker style="display:none;margin-bottom:8px;">
        <label style="font-size:11.5px;display:block;margin-bottom:2px;">Choisir un calendrier</label>
        <select data-caldav-select style="width:100%;padding:7px 10px;border:1px solid var(--color-border);border-radius:6px;font-size:12px;font-family:inherit;box-sizing:border-box;background:var(--color-surface);"></select>
      </div>
      <div data-caldav-error style="font-size:11.5px;color:#B91C1C;margin-bottom:6px;display:none;"></div>
      <button type="button" class="btn btn-primary" data-caldav-save style="width:100%;justify-content:center;font-size:12px;" disabled>Activer le push iCloud</button>
    </div>`;
}

function wireCaldavSection(sectionEl, person, initialStatus, isOwner) {
  let caldavStatus = initialStatus;

  // Bloc d'un collègue : rendu en lecture seule, aucun contrôle à câbler.
  if (!isOwner) return;

  function refresh(newStatus) {
    caldavStatus = newStatus;
    // eslint-disable-next-line no-unsanitized/property
    sectionEl.innerHTML = caldavSectionHtml(caldavStatus, isOwner);
    wireCaldavSection(sectionEl, person, caldavStatus, isOwner);
  }

  if (caldavStatus.is_configured) {
    sectionEl.querySelector('[data-caldav-edit]').onclick = () => {
      refresh({ is_configured: false, apple_id: null, calendar_url: null });
    };
    sectionEl.querySelector('[data-caldav-clear]').onclick = async () => {
      // Supprime d'abord les événements dans iCloud avant d'effacer les credentials
      try {
        await fetch(CALDAV_PUSH_URL, {
          method: 'POST',
          headers: supabaseHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ action: 'clear', personId: person.id }),
        });
      } catch (e) {
        console.warn('[caldav-clear]', e);
      }
      await clearCaldavCredentials(person.id);
      refresh({ is_configured: false, apple_id: null, calendar_url: null });
      showToast(`Push iCloud de ${person.short} désactivé`, '📲');
    };
    return;
  }

  const appleIdEl = sectionEl.querySelector('[data-caldav-apple-id]');
  const passwordEl = sectionEl.querySelector('[data-caldav-app-password]');
  const discoverBtn = sectionEl.querySelector('[data-caldav-discover]');
  const pickerEl = sectionEl.querySelector('[data-caldav-calendar-picker]');
  const selectEl = sectionEl.querySelector('[data-caldav-select]');
  const errorEl = sectionEl.querySelector('[data-caldav-error]');
  const saveBtn = sectionEl.querySelector('[data-caldav-save]');

  function showError(msg) {
    errorEl.textContent = msg;
    errorEl.style.display = 'block';
  }
  function clearError() {
    errorEl.style.display = 'none';
  }

  discoverBtn.onclick = async () => {
    clearError();
    const appleId = appleIdEl.value.trim();
    const appPassword = passwordEl.value.trim();
    if (!appleId || !appPassword) {
      showError("Renseignez votre Apple ID et le mot de passe d'application.");
      return;
    }
    discoverBtn.disabled = true;
    discoverBtn.textContent = 'Connexion…';
    try {
      const calendars = await discoverCaldavCalendars(appleId, appPassword);
      if (calendars.length === 0) {
        showError('Aucun calendrier trouvé sur ce compte iCloud.');
        return;
      }
      // eslint-disable-next-line no-unsanitized/property
      selectEl.innerHTML = calendars
        .map((c) => `<option value="${escapeHTML(c.url)}">${escapeHTML(c.name)}</option>`)
        .join('');
      pickerEl.style.display = 'block';
      saveBtn.disabled = false;
    } catch (e) {
      showError(e.message || 'Connexion iCloud impossible.');
    } finally {
      discoverBtn.disabled = false;
      discoverBtn.textContent = 'Découvrir mes calendriers iCloud';
    }
  };

  saveBtn.onclick = async () => {
    clearError();
    const appleId = appleIdEl.value.trim();
    const appPassword = passwordEl.value.trim();
    const calendarUrl = selectEl.value;
    if (!appleId || !appPassword || !calendarUrl) {
      showError('Complétez tous les champs.');
      return;
    }
    saveBtn.disabled = true;
    try {
      await saveCaldavCredentials(person.id, appleId, appPassword, calendarUrl);
      refresh({ is_configured: true, apple_id: appleId, calendar_url: calendarUrl });
      showToast(`Push iCloud configuré pour ${person.short}`, '📲');
    } catch {
      showError('Erreur lors de la sauvegarde. Réessayez.');
      saveBtn.disabled = false;
    }
  };
}

async function getCalendarSyncStatus(personId) {
  const res = await fetch(`${SUPABASE_URL}rpc/get_calendar_sync_status`, {
    method: 'POST',
    headers: supabaseHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ p_person_id: personId }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const rows = await res.json();
  return rows[0] || { has_token: false, sync_presence: true, sync_absences: true, color: CALENDAR_SYNC_COLORS[0] };
}

async function generateCalendarSyncToken(personId) {
  const res = await fetch(`${SUPABASE_URL}rpc/generate_calendar_sync_token`, {
    method: 'POST',
    headers: supabaseHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ p_person_id: personId }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function revokeCalendarSyncToken(personId) {
  const res = await fetch(`${SUPABASE_URL}rpc/revoke_calendar_sync_token`, {
    method: 'POST',
    headers: supabaseHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ p_person_id: personId }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

async function updateCalendarSyncPreferences(personId, syncPresence, syncAbsences, color) {
  const res = await fetch(`${SUPABASE_URL}rpc/update_calendar_sync_preferences`, {
    method: 'POST',
    headers: supabaseHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      p_person_id: personId,
      p_sync_presence: syncPresence,
      p_sync_absences: syncAbsences,
      p_color: color,
    }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

function calendarSyncPersonBlockHtml(person) {
  return `
    <div class="card" style="padding:14px 16px;" id="cal-sync-block-${person.id}">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;">
        <span style="font-size:13.5px;font-weight:700;color:${person.color};">${escapeHTML(person.short)}</span>
        <span class="text-muted" id="cal-sync-status-${person.id}" style="font-size:12px;">Chargement…</span>
      </div>
      <div id="cal-sync-body-${person.id}" style="margin-top:10px;"></div>
      <div id="cal-sync-caldav-${person.id}" style="margin-top:12px;padding-top:12px;border-top:1px solid var(--color-border);"></div>
    </div>
  `;
}

function calendarSyncPreferencesHtml(person, status) {
  return `
    <div style="margin-bottom:10px;">
      <label style="display:flex;align-items:center;gap:6px;font-size:12.5px;margin-bottom:4px;">
        <input type="checkbox" data-pref-presence ${status.sync_presence ? 'checked' : ''}> Jours de présence
      </label>
      <label style="display:flex;align-items:center;gap:6px;font-size:12.5px;margin-bottom:8px;">
        <input type="checkbox" data-pref-absences ${status.sync_absences ? 'checked' : ''}> Jours d'absence
      </label>
      <div style="display:flex;align-items:center;gap:6px;margin-bottom:8px;">
        ${CALENDAR_SYNC_COLORS.map(
          (c) => `
          <button type="button" data-pref-color="${c}" aria-label="Couleur ${c}"
            style="width:20px;height:20px;border-radius:50%;background:${c};border:2px solid ${c === status.color ? '#0F172A' : 'transparent'};cursor:pointer;padding:0;"></button>
        `
        ).join('')}
      </div>
      <button type="button" class="btn" data-save-prefs style="width:100%;justify-content:center;font-size:12px;padding:6px;">Enregistrer ces préférences</button>
    </div>
  `;
}

function wireCalendarSyncPreferences(prefsEl, person, status) {
  let selectedColor = status.color;
  prefsEl.querySelectorAll('[data-pref-color]').forEach((btn) => {
    btn.onclick = () => {
      selectedColor = btn.dataset.prefColor;
      prefsEl.querySelectorAll('[data-pref-color]').forEach((b) => {
        b.style.border = `2px solid ${b.dataset.prefColor === selectedColor ? '#0F172A' : 'transparent'}`;
      });
    };
  });
  prefsEl.querySelector('[data-save-prefs]').onclick = async () => {
    const syncPresence = prefsEl.querySelector('[data-pref-presence]').checked;
    const syncAbsences = prefsEl.querySelector('[data-pref-absences]').checked;
    await updateCalendarSyncPreferences(person.id, syncPresence, syncAbsences, selectedColor);
    showToast(`Préférences de ${person.short} enregistrées`, '📅');
  };
}

function renderCalendarSyncPersonBody(box, person, status, link) {
  const active = !!status.has_token;
  const statusEl = box.querySelector(`#cal-sync-status-${person.id}`);
  statusEl.textContent = active ? '✅ Active' : '⬜ Non activée';
  const bodyEl = box.querySelector(`#cal-sync-body-${person.id}`);
  const prefsHtml = calendarSyncPreferencesHtml(person, status);
  if (active) {
    // eslint-disable-next-line no-unsanitized/property
    bodyEl.innerHTML = `
      ${prefsHtml}
      ${
        link
          ? `
        <input type="text" readonly value="${escapeHTML(link)}" style="width:100%;padding:8px 10px;border:1px solid var(--color-border);border-radius:6px;font-size:11.5px;font-family:inherit;margin-bottom:8px;" onclick="this.select();">
        <div class="flex gap-2">
          <button type="button" class="btn" data-copy-link style="flex:1;justify-content:center;font-size:12.5px;">Copier le lien</button>
          <button type="button" class="btn" data-revoke style="flex:1;justify-content:center;font-size:12.5px;color:#B91C1C;border-color:#FCA5A5;">Désactiver</button>
        </div>
      `
          : `
        <p class="text-muted" style="font-size:11.5px;margin-bottom:8px;">Lien actif. Pour afficher et copier l'URL (ex. : ajout sur un nouveau téléphone), régénérez un nouveau lien — l'ancien sera automatiquement invalidé.</p>
        <div class="flex gap-2">
          <button type="button" class="btn btn-primary" data-generate style="flex:1;justify-content:center;font-size:12.5px;">Régénérer le lien</button>
          <button type="button" class="btn" data-revoke style="flex:1;justify-content:center;font-size:12.5px;color:#B91C1C;border-color:#FCA5A5;">Désactiver</button>
        </div>
      `
      }
      <p class="text-muted" style="font-size:11px;margin-top:6px;">Le même lien peut être ajouté à plusieurs téléphones/comptes. "Désactiver" coupe l'accès à tous d'un coup ; les événements déjà ajoutés disparaissent au prochain rafraîchissement automatique de chaque appareil (pas instantané — ni Apple ni Google ne permettent de forcer une suppression immédiate à distance).</p>
    `;
    wireCalendarSyncPreferences(bodyEl, person, status);
    if (link) {
      bodyEl.querySelector('[data-copy-link]').onclick = () => {
        navigator.clipboard?.writeText(link);
        showToast('Lien copié', '📋');
      };
    } else {
      bodyEl.querySelector('[data-generate]').onclick = async () => {
        const token = await generateCalendarSyncToken(person.id);
        const newLink = `${CALENDAR_FEED_URL}?person=${person.id}&token=${token}`;
        renderCalendarSyncPersonBody(box, person, { ...status, has_token: true }, newLink);
        showToast(`Nouveau lien généré pour ${person.short}`, '📅');
      };
    }
    bodyEl.querySelector('[data-revoke]').onclick = async () => {
      await revokeCalendarSyncToken(person.id);
      renderCalendarSyncPersonBody(box, person, { ...status, has_token: false }, '');
      showToast(`Synchronisation de ${person.short} désactivée`, '📅');
    };
  } else {
    // eslint-disable-next-line no-unsanitized/property
    bodyEl.innerHTML = `
      ${prefsHtml}
      <button type="button" class="btn btn-primary" data-generate style="width:100%;justify-content:center;font-size:12.5px;">Générer mon lien</button>
    `;
    wireCalendarSyncPreferences(bodyEl, person, status);
    bodyEl.querySelector('[data-generate]').onclick = async () => {
      const token = await generateCalendarSyncToken(person.id);
      const newLink = `${CALENDAR_FEED_URL}?person=${person.id}&token=${token}`;
      renderCalendarSyncPersonBody(box, person, { ...status, has_token: true }, newLink);
      showToast(`Lien généré pour ${person.short}`, '📅');
    };
  }
}

function openCalendarSyncModal() {
  const backdrop = document.getElementById('modal-backdrop');
  const box = document.getElementById('modal-box');
  box.className = 'modal-box modal-box-wide';
  // eslint-disable-next-line no-unsanitized/property
  box.innerHTML = `
    <h3>📅 Synchronisation calendrier</h3>
    <p>Chaque vétérinaire peut abonner son calendrier iPhone ou Android à son planning Amivet. Une fois le lien ajouté, la mise à jour est automatique (toutes les quelques heures, gérée par le téléphone) — sens unique du planning vers le téléphone.</p>
    <div class="cal-sync-grid">${PEOPLE.map((p) => calendarSyncPersonBlockHtml(p)).join('')}</div>
    <p class="text-muted" style="font-size:11.5px;line-height:1.6;margin-top:14px;">
      <strong>iPhone :</strong> ouvrez le lien copié dans Safari, ou Réglages → Calendrier → Comptes → Ajouter un compte → Autre → Ajouter un calendrier en abonnement. La couleur choisie est reprise automatiquement.<br>
      <strong>Android :</strong> sur calendar.google.com (ordinateur), "Autres agendas" → "À partir de l'URL", collez le lien — il apparaît ensuite automatiquement sur le téléphone via le compte Google synchronisé. Google ne reprend pas toujours la couleur choisie ici : vous pouvez la réajuster vous-même dans Google Agenda si besoin.
    </p>
    <div class="modal-actions" style="margin-top:16px;">
      <button class="btn" id="modal-cancel">Fermer</button>
    </div>
  `;
  backdrop.classList.add('open');
  const close = () => backdrop.classList.remove('open');
  box.querySelector('#modal-cancel').onclick = close;
  backdrop.onclick = (e) => {
    if (e.target === backdrop) close();
  };

  PEOPLE.forEach((person) => {
    // Flux ICS (existant)
    getCalendarSyncStatus(person.id)
      .then((status) => {
        renderCalendarSyncPersonBody(box, person, status, '');
      })
      .catch((e) => {
        box.querySelector(`#cal-sync-status-${person.id}`).textContent = 'Connexion impossible';
        console.warn(e);
      });

    // Push CalDAV (nouveau)
    const caldavEl = box.querySelector(`#cal-sync-caldav-${person.id}`);
    if (caldavEl) {
      const isCaldavOwner = store.currentUser?.person_id === person.id;
      getCaldavStatus(person.id)
        .then((caldavStatus) => {
          // eslint-disable-next-line no-unsanitized/property
          caldavEl.innerHTML = caldavSectionHtml(caldavStatus, isCaldavOwner);
          wireCaldavSection(caldavEl, person, caldavStatus, isCaldavOwner);
        })
        .catch((e) => {
          caldavEl.innerHTML = `<p style="font-size:11.5px;color:var(--color-text-muted);">Push iCloud indisponible</p>`;
          console.warn(e);
        });
    }
  });
}

function buildSettingsMenuHtml() {
  const isVet = _canAccessSettings();
  const isAdmin = store.currentUser?.role === 'admin';
  return `
    <div class="settings-desktop-only">
      <button id="action-colors" role="menuitem">🎨 Couleurs des collaborateurs</button>
    </div>
    ${
      isVet
        ? `
      <button id="action-manage-users" role="menuitem">👥 Gestion des collaborateurs</button>
      <button id="action-feature-esignature" class="settings-feature" role="menuitemcheckbox" aria-checked="false">
        <span>✍️ Signature électronique</span><span class="settings-feature-state"></span>
      </button>
      <hr>
    `
        : ''
    }
    ${
      isAdmin
        ? `
      <div class="settings-desktop-only">
        <button id="action-calendar-sync" role="menuitem">📅 Synchronisation calendrier</button>
        <button id="action-export" role="menuitem">⬇️ Exporter JSON</button>
        <button id="action-import" role="menuitem">⬆️ Importer JSON</button>
        <input type="file" id="import-file-input" accept="application/json" class="hidden" aria-hidden="true">
        <button id="action-toggle-view" role="menuitem">👁 ${store.adminViewMode === 'asv' ? 'Passer en vue Vétérinaires' : 'Passer en vue ASV'}</button>
        <hr>
      </div>
    `
        : ''
    }
    <button id="action-notifications" role="menuitem">🔔 Notifications</button>
    <button id="action-help" role="menuitem">❓ Guide utilisateur & FAQ</button>
    <button id="action-feedback" role="menuitem">🚩 Signaler un problème</button>
    <hr>
    <button id="action-change-password" role="menuitem">🔑 Changer mon mot de passe</button>
    <button id="action-logout" class="danger" role="menuitem">🚪 Se déconnecter</button>
  `;
}

// Relu à chaque ouverture du menu : un autre poste a pu changer le réglage.
function refreshFeatureToggles() {
  const btn = document.getElementById('action-feature-esignature');
  if (!btn) return;
  const on = isFeatureEnabled(store.DATA.slots, FEATURE_ESIGNATURE);
  btn.setAttribute('aria-checked', String(on));
  btn.querySelector('.settings-feature-state').textContent = on ? 'Activée' : 'Désactivée';
}

let _menuAC = null;

function initSettingsMenu() {
  // Annule les listeners de l'appel précédent (évite les doublons sur re-init)
  if (_menuAC) _menuAC.abort();
  _menuAC = new AbortController();
  const signal = _menuAC.signal;

  const toggle = document.getElementById('settings-toggle');
  const menu = document.getElementById('settings-menu');
  // eslint-disable-next-line no-unsanitized/property
  menu.innerHTML = buildSettingsMenuHtml();
  refreshFeatureToggles();

  toggle.addEventListener(
    'click',
    (e) => {
      e.stopPropagation();
      const willOpen = !menu.classList.contains('open');
      if (willOpen) refreshFeatureToggles();
      menu.classList.toggle('open', willOpen);
      toggle.setAttribute('aria-expanded', String(willOpen));
    },
    { signal }
  );
  document.addEventListener(
    'click',
    (e) => {
      if (!menu.contains(e.target) && e.target !== toggle) {
        menu.classList.remove('open');
        toggle.setAttribute('aria-expanded', 'false');
      }
    },
    { signal }
  );

  document.getElementById('action-colors').addEventListener(
    'click',
    () => {
      menu.classList.remove('open');
      openColorPickerModal();
    },
    { signal }
  );

  if (_canAccessSettings()) {
    document.getElementById('action-manage-users').addEventListener(
      'click',
      () => {
        menu.classList.remove('open');
        openManageUsersModal();
      },
      { signal }
    );
    document.getElementById('action-feature-esignature').addEventListener(
      'click',
      () => {
        _snapshotBeforeChange();
        const on = toggleFeature(store.DATA.slots, FEATURE_ESIGNATURE);
        _saveData(false);
        refreshFeatureToggles();
        _renderCurrentView();
        showToast(`Signature électronique ${on ? 'activée' : 'désactivée'}`, '✍️');
      },
      { signal }
    );
  }

  if (store.currentUser?.role === 'admin') {
    document.getElementById('action-calendar-sync').addEventListener(
      'click',
      () => {
        menu.classList.remove('open');
        openCalendarSyncModal();
      },
      { signal }
    );
    document.getElementById('action-export').addEventListener(
      'click',
      () => {
        const blob = new Blob([JSON.stringify(store.DATA, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `amivet_planning_${fmtISO(new Date())}.json`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
        menu.classList.remove('open');
        showToast('Export JSON téléchargé', '⬇️');
      },
      { signal }
    );
    const fileInput = document.getElementById('import-file-input');
    document.getElementById('action-import').addEventListener(
      'click',
      () => {
        menu.classList.remove('open');
        fileInput.click();
      },
      { signal }
    );
    fileInput.addEventListener(
      'change',
      (e) => {
        const file = e.target.files[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = () => {
          try {
            const parsed = JSON.parse(reader.result);
            if (!parsed || typeof parsed.slots !== 'object') throw new Error('Format invalide');
            _snapshotBeforeChange();
            store.DATA = parsed;
            _saveData(false);
            _renderCurrentView();
            showToast('Import réussi', '⬆️');
          } catch {
            showToast('Fichier JSON invalide', '⚠️');
          }
          fileInput.value = '';
        };
        reader.readAsText(file);
      },
      { signal }
    );
    document.getElementById('action-toggle-view').addEventListener(
      'click',
      () => {
        menu.classList.remove('open');
        if (store.adminViewMode === 'asv') {
          store.adminViewMode = 'vet';
          store.adminImpersonatedPersonId = null;
          _applyRoleToDOM();
          initSettingsMenu();
          _renderCurrentView();
          showToast('Retour à la vue Vétérinaires', '👁');
        } else {
          _openASVImpersonationPicker();
        }
      },
      { signal }
    );
  }

  document.getElementById('action-help').addEventListener(
    'click',
    () => {
      menu.classList.remove('open');
      openHelpModal();
    },
    { signal }
  );
  // Hors de tout garde-fou de rôle : une ASV et un vétérinaire salarié doivent
  // pouvoir signaler, et ce sont eux qui rencontrent le plus de blocages.
  document.getElementById('action-feedback').addEventListener(
    'click',
    () => {
      menu.classList.remove('open');
      openFeedbackModal();
    },
    { signal }
  );
  document.getElementById('action-notifications').addEventListener(
    'click',
    () => {
      menu.classList.remove('open');
      openNotificationSettingsModal();
    },
    { signal }
  );
  document.getElementById('action-change-password').addEventListener(
    'click',
    () => {
      menu.classList.remove('open');
      openChangeMyPasswordModal();
    },
    { signal }
  );
}

function openHelpModal() {
  // Contenu : supabase/functions/_shared/user-guide.js, source unique partagée
  // avec l'email d'invitation. Le rôle effectif suit la vue : un admin en vue
  // ASV lit le guide ASV.
  const role = _effectiveRole();
  document.getElementById('help-overlay-root')?.remove();
  const root = document.createElement('div');
  root.id = 'help-overlay-root';

  const navItems = guideSections(role).map((sec) => ({ id: sec.id, label: SECTION_META[sec.id].label, section: sec }));

  // eslint-disable-next-line no-unsanitized/property
  root.innerHTML = `
    <div class="ho-sidebar">
      <div class="ho-sidebar-logo">❓ Guide & FAQ</div>
      <nav class="ho-nav">
        ${navItems.map((n, i) => `<button class="ho-nav-btn${i === 0 ? ' active' : ''}" data-sec="${n.id}">${n.label}</button>`).join('')}
      </nav>
      <div class="ho-sidebar-footer">Amivet PULSE<br><span style="opacity:.5;font-size:11px;">Clinique Vétérinaire</span></div>
    </div>
    <div class="ho-main">
      <div class="ho-topbar">
        <span id="ho-section-label" style="font-size:14px;font-weight:600;color:var(--color-text);"></span>
        <button id="ho-close-btn" class="btn" style="padding:5px 14px;font-size:13px;">✕ Fermer</button>
      </div>
      <div class="ho-content" id="ho-content"></div>
    </div>
  `;
  document.body.appendChild(root);

  const content = root.querySelector('#ho-content');

  function renderSection(item) {
    // Contenu statique du guide : les champs texte sont échappés au rendu.
    // eslint-disable-next-line no-unsanitized/property
    content.innerHTML = renderGuideAppSection(item.section);
    root.querySelector('#ho-section-label').textContent = item.label;
    content.scrollTop = 0;
    content.querySelectorAll('.ho-faq-item').forEach((faqItem) => {
      faqItem.querySelector('.help-faq-q').onclick = function () {
        const open = this.getAttribute('aria-expanded') === 'true';
        this.setAttribute('aria-expanded', String(!open));
        faqItem.querySelector('.help-faq-a').style.display = open ? 'none' : 'block';
        faqItem.querySelector('.help-faq-chevron').textContent = open ? '▾' : '▴';
      };
    });
  }
  renderSection(navItems[0]);

  root.querySelectorAll('.ho-nav-btn').forEach((btn) => {
    btn.onclick = () => {
      root.querySelectorAll('.ho-nav-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      const item = navItems.find((n) => n.id === btn.dataset.sec);
      if (item) renderSection(item);
    };
  });

  const close = () => {
    root.remove();
  };
  root.querySelector('#ho-close-btn').onclick = close;
  document.addEventListener('keydown', function esc(e) {
    if (e.key === 'Escape') {
      close();
      document.removeEventListener('keydown', esc);
    }
  });
}

export {
  setupSettings,
  openManageUsersModal,
  openEditUserModal,
  openColorPickerModal,
  openChangeMyPasswordModal,
  openCalendarSyncModal,
  buildSettingsMenuHtml,
  initSettingsMenu,
  openHelpModal,
};

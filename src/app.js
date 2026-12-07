import {
  PEOPLE,
  ASV_PEOPLE,
  isVetPerson,
  SLOTS,
  STORAGE_KEY,
  SYNC_BASELINE_KEY,
  VIEW_STATE_KEY,
  AUTH_SESSION_KEY,
  ASV_ROSTER_KEY,
  ASV_LEGACY_CHECKED_KEY,
  SUPABASE_URL,
  SUPABASE_AUTH_URL,
  SUPABASE_ANON_KEY,
  SUPABASE_FUNCTIONS_URL,
  getCurrentYear,
  personOf,
} from './config.js';
import { escapeHTML, fmtISO, daysInMonth, isoWeekday, isSunday, holidayName, getWeekMondayDate } from './utils.js';
import { getAuthSession, saveAuthSession, supabaseHeaders } from './auth.js';
import { loadASVRoster, loadVetRosterCache, applyVetRosterRows, applyASVRosterRows } from './state.js';
import { compareLegacyRoster } from './lib/asv-roster.js';
import { ACCESS_LINK_PARAM, accessLinkMessage, redeemAccessLink } from './lib/access-link.js';
import { canSeePresence, buildPresenceRequest, presenceSummary, presenceReliable } from './lib/presence.js';
import { showToast, showSavedToast, openConfirmModal, applyPersonColorVars } from './ui.js';
import { pushChangesToSupabase, syncFromSupabase, fetchVetRoster, fetchASVRoster } from './api.js';
import {
  buildPatch,
  applyPatch,
  resolveSyncBaseline,
  isPermanentRejection,
  dropLockedKeys,
} from './lib/planning-auth.js';
import { store } from './store.js';
import { setupLogin, renderLoginScreen, renderSetPasswordScreen } from './login.js';
import { initServiceWorker, showIOSInstallTip, updatePwaOfflineBanner } from './pwa.js';
import { loadAnnouncements, renderAnnounces } from './announcements.js';
import { setupSignatures, loadSignatures, openSignConfirmModal } from './signatures.js';
import { loadForecastSignatures, openForecastSignConfirmModal } from './forecast-signatures.js';
import { isASVPerson, setSlotState, setSlotLabel } from './slots.js';
import { setupAnnualView, renderAnnualViewForGroup } from './annual-view.js';
import { setupForecast, renderForecastPage } from './forecast.js';
import { setupDashboard, renderDashboard, setDashSubTab, countPendingLeaveRequests } from './dashboard.js';
import { setupWeekView, renderWeekViewASV } from './week-view.js';
import {
  setupCalendar,
  renderCalendarView,
  openDaySidebar,
  buildLegendColors,
  buildLegendToggle,
  initCalendarInteractions,
  changeMonth,
  goToToday,
} from './calendar.js';
import { setupSettings, initSettingsMenu } from './settings.js';
import { setupMobileUI } from './mobile.js';
import { setupIdleTimeout } from './idle-timeout.js';
/* ================================================================
   AMIVET PLANNING — Application JS (vanilla ES2022, sans dépendance)
   ================================================================ */

/* ----------------------------------------------------------------
   1. CONSTANTES & ÉTAT GLOBAL
   ---------------------------------------------------------------- */

// Réglages (couleurs associés/ASV, gestion collaborateurs, synchro calendrier, aide) → src/settings.js

// État de navigation par vue calendrier (mois affiché courant par année)
const today = new Date();

// ----------------------------------------------------------------
// Année "courante" / "prévisionnelle" — calculées (voir syncClinicYear) : la bascule
// se fait d'elle-même à la date de bascule, sans action ni retouche du code.
// ----------------------------------------------------------------

// Cal state + store.CAL_VIEWS → store.js (see initCalState() below)
function buildCalViews() {
  const cy = getCurrentYear();
  return {
    'vets-current': {
      year: cy,
      baseYear: cy,
      people: PEOPLE,
      navState: store.calStateCurrent,
      todayNav: true,
      forecast: false,
      label: 'Vétérinaires',
      containerId: 'vets-sub-calendar',
      printable: false,
    },
    'vets-forecast': {
      year: cy + 1,
      people: PEOPLE,
      navState: store.calStateForecast,
      todayNav: false,
      forecast: true,
      label: 'Vétérinaires',
      containerId: 'vets-sub-forecast',
      printable: false,
    },
    'asv-current': {
      year: cy,
      baseYear: cy,
      opensNextYear: true, // N+1 ouverte chaque 1er décembre (lib/calendar-window.js)
      people: ASV_PEOPLE,
      navState: store.calStateAsvCurrent,
      todayNav: true,
      forecast: false,
      label: 'ASV',
      containerId: 'asv-sub-calendar',
      printable: true,
    },
    'asv-forecast': {
      year: cy + 1,
      people: ASV_PEOPLE,
      navState: store.calStateAsvForecast,
      todayNav: false,
      forecast: true,
      label: 'ASV',
      containerId: 'asv-sub-forecast',
      printable: true,
    },
  };
}
function initCalState() {
  const cy = getCurrentYear();
  const m = today.getFullYear() === cy ? today.getMonth() : 0;
  store.calStateCurrent.month = m;
  store.calStateAsvCurrent.month = m;
  store.CAL_VIEWS = buildCalViews();
  store.dashState.year = cy;
}
const GROUP_VIEWS = {
  vets: {
    label: 'Vétérinaires',
    calendarViewKey: 'vets-current',
    forecastViewKey: 'vets-forecast',
    calendarContainer: 'vets-sub-calendar',
    annualContainer: 'vets-sub-annual',
    forecastContainer: 'vets-sub-forecast',
  },
  asv: {
    label: 'ASV',
    calendarViewKey: 'asv-current',
    forecastViewKey: 'asv-forecast',
    calendarContainer: 'asv-sub-calendar',
    annualContainer: 'asv-sub-annual',
    forecastContainer: 'asv-sub-forecast',
  },
};

initCalState();

// Verrou par mot de passe (protection légère) des onglets sensibles. Le mot de passe
// lui-même n'existe nulle part dans ce code source (public sur GitHub) : il est stocké
// sous forme de hash dans Supabase, vérifié via des fonctions RPC qui ne renvoient que
// vrai/faux (voir supabase-schema-3-password-security.sql).

// ----------------------------------------------------------------
// Bascule d'année — calculée, jamais exécutée (lib/clinic-year.js)
// ----------------------------------------------------------------
// getCurrentYear() se déduit de la date du jour à Paris (règle fixe de
// lib/clinic-year.js). À chaque rendu, si l'année calculée a changé (passage de
// la date de bascule), les vues sont reconstruites :
// le prévisionnel devient le calendrier courant, l'année suivante est proposée
// en prévisionnel. Rien n'est écrit, l'opération est idempotente.
function syncClinicYear() {
  const cy = getCurrentYear();
  if (store.CAL_VIEWS?.['vets-current']?.baseYear === cy) return;
  const m = today.getFullYear() === cy ? today.getMonth() : 0;
  store.calStateCurrent.month = m;
  store.calStateAsvCurrent.month = m;
  store.calStateForecast.month = 0;
  store.calStateAsvForecast.month = 0;
  store.CAL_VIEWS = buildCalViews();
  store.dashState.year = cy;
}

const UNDO_MAX = 30;
function snapshotBeforeChange() {
  store.UNDO_STACK.push(JSON.stringify(store.DATA.slots));
  if (store.UNDO_STACK.length > UNDO_MAX) store.UNDO_STACK.shift();
  updateUndoButtons();
}
function undoLastAction() {
  if (store.UNDO_STACK.length === 0) return;
  store.DATA.slots = JSON.parse(store.UNDO_STACK.pop());
  saveData(false);
  renderCurrentView();
  updateUndoButtons();
  showToast('Dernière action annulée', '↩️');
}
function updateUndoButtons() {
  document.querySelectorAll('.undo-btn').forEach((btn) => {
    btn.disabled = store.UNDO_STACK.length === 0;
  });
}

/* ----------------------------------------------------------------
   4. PERSISTANCE (localStorage + synchronisation Supabase partagée)
   ---------------------------------------------------------------- */

// ----------------------------------------------------------------
// Authentification — état global et gestion de session
// ----------------------------------------------------------------

// ----------------------------------------------------------------
// État global — Annonces
// ----------------------------------------------------------------

function clearAuthSession() {
  sessionStorage.removeItem(AUTH_SESSION_KEY);
  store.currentUser = null;
}

// ----------------------------------------------------------------
// Fonctions d'authentification (Supabase Auth REST)
// ----------------------------------------------------------------
async function authSignOut() {
  const s = getAuthSession();
  // Départ immédiat de l'encart de présence, tant que le jeton est encore là.
  await sendPresence(true);
  removePresenceBar();
  if (s?.access_token) {
    await fetch(`${SUPABASE_AUTH_URL}logout`, {
      method: 'POST',
      headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${s.access_token}` },
    }).catch(() => {});
  }
  clearAuthSession();
  // Purger le DYNAMIC_CACHE pour ne pas laisser les données RH lisibles
  // depuis le cache SW sur un poste partagé après déconnexion.
  if (navigator.serviceWorker?.controller) {
    navigator.serviceWorker.controller.postMessage({ type: 'PURGE_DYNAMIC_CACHE' });
  }
}
async function authRefreshSession() {
  const s = getAuthSession();
  if (!s?.refresh_token) {
    clearAuthSession();
    return null;
  }
  const res = await fetch(`${SUPABASE_AUTH_URL}token?grant_type=refresh_token`, {
    method: 'POST',
    headers: { apikey: SUPABASE_ANON_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ refresh_token: s.refresh_token }),
  });
  if (!res.ok) {
    clearAuthSession();
    return null;
  }
  const session = await res.json();
  saveAuthSession(session);
  return session;
}
async function loadCurrentUser() {
  const s = getAuthSession();
  if (!s?.access_token) return null;
  // Vérifier le token Supabase Auth
  let authRes = await fetch(`${SUPABASE_AUTH_URL}user`, {
    headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${s.access_token}` },
  });
  if (authRes.status === 401) {
    const refreshed = await authRefreshSession();
    if (!refreshed) return null;
    authRes = await fetch(`${SUPABASE_AUTH_URL}user`, {
      headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${refreshed.access_token}` },
    });
  }
  if (!authRes.ok) return null;
  const authUser = await authRes.json();
  // Charger le profil depuis user_profiles
  const profRes = await fetch(`${SUPABASE_URL}user_profiles?id=eq.${authUser.id}&select=*`, {
    headers: supabaseHeaders(),
  });
  if (!profRes.ok) return null;
  const profiles = await profRes.json();
  if (!profiles.length) return null;
  const p = profiles[0];
  store.currentUser = {
    id: authUser.id,
    email: authUser.email,
    role: p.role,
    person_id: p.person_id,
    display_name: p.display_name,
    can_edit_vet_calendar: p.can_edit_vet_calendar,
    can_edit_all_asv: p.can_edit_all_asv,
    can_edit_asv_calendar: p.can_edit_asv_calendar,
  };
  return store.currentUser;
}

// ----------------------------------------------------------------
// Helpers de permissions
// ----------------------------------------------------------------
function effectiveRole() {
  if (!store.currentUser) return null;
  if (store.currentUser.role === 'admin') return store.adminViewMode === 'asv' ? 'asv' : 'vet';
  return store.currentUser.role;
}
// Listes blanches : tout rôle non énuméré (dont 'vet_employe') est exclu par
// construction. Un vétérinaire salarié n'accède ni au tableau de bord ni aux
// réglages, exactement comme une ASV.
function canAccessDashboard() {
  const r = effectiveRole();
  return r === 'vet' || r === 'admin';
}
function canAccessSettings() {
  return store.currentUser?.role === 'admin' || store.currentUser?.role === 'vet';
}
function canEditSlot(personId) {
  if (!store.currentUser) return false;
  const asvPerson = ASV_PEOPLE.find((p) => p.id === personId);
  if (asvPerson?.archived) return false;
  const vetPerson = PEOPLE.find((p) => p.id === personId);
  if (vetPerson?.archived) return false;
  const role = effectiveRole();
  if (role === 'vet') return true;
  if (role === 'vet_employe') {
    // Calendrier vétérinaire uniquement. Le planning ASV reste fermé tant que
    // can_edit_asv_calendar n'est pas activé (flag prévu pour plus tard).
    if (isASVPerson(personId)) return store.currentUser.can_edit_asv_calendar === true;
    return isVetPerson(personId);
  }
  if (role === 'asv') {
    const isImpersonating = store.currentUser.role === 'admin' && store.adminViewMode === 'asv';
    const myId = isImpersonating ? store.adminImpersonatedPersonId : store.currentUser.person_id;
    if (isASVPerson(personId)) {
      // En impersonation : strictement la ligne de la personne choisie, comme un vrai ASV
      if (isImpersonating) return personId === myId;
      return personId === myId || store.currentUser.can_edit_all_asv === true;
    }
    // Calendrier vétérinaires : jamais modifiable en impersonation
    if (isImpersonating) return false;
    return store.currentUser.can_edit_vet_calendar === true;
  }
  return false;
}

function loadData() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.slots) {
        store.DATA = parsed;
        restoreSyncBaseline(store.DATA.slots);
        return;
      }
    }
  } catch (e) {
    console.warn('Lecture localStorage impossible, ré-initialisation.', e);
  }
  store.DATA = { version: 2, slots: {} };
  setSyncBaseline({});
}
function saveData(showToast = true) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(store.DATA));
  updateDashboardNavBadge();
  _hasDirtyLocalData = true;
  _editSeq++;
  scheduleSupabasePush();
  if (showToast) showSavedToast();
}

// --- Synchronisation Supabase : la base partagée fait foi entre tous les appareils, le
// localStorage ne sert que de cache instantané pour le premier affichage et le hors-ligne.
let _supabasePushTimer = null;
let _hasDirtyLocalData = false; // true tant que localStorage est en avance sur Supabase
let _editSeq = 0; // incrémenté à chaque saveData — détecte les modifications faites pendant un envoi
// Dernier état connu du serveur. Sert de référence pour ne transmettre que les
// clés que CE poste a modifiées : sans lui, envoyer le document entier écrasait
// les modifications enregistrées entre-temps par quelqu'un d'autre.
let _lastSyncedSlots = {};

// La référence doit survivre au rechargement, comme le cache qu'elle décrit.
// Repartir de {} à chaque chargement faisait passer TOUT le cache local pour des
// modifications en attente : elles étaient réappliquées par-dessus l'état
// distant à chaque pull, puis repoussées au serveur — le poste réimposait
// indéfiniment sa version et ne voyait jamais celle des autres.
function setSyncBaseline(slots) {
  _lastSyncedSlots = slots;
  try {
    localStorage.setItem(SYNC_BASELINE_KEY, JSON.stringify(slots));
  } catch (e) {
    console.warn('Référence de synchronisation non persistée.', e);
  }
}

function restoreSyncBaseline(cachedSlots) {
  let stored = null;
  try {
    const raw = localStorage.getItem(SYNC_BASELINE_KEY);
    if (raw) stored = JSON.parse(raw);
  } catch (e) {
    console.warn('Référence de synchronisation illisible, reprise du cache local.', e);
  }
  // Sans référence exploitable, le cache local est réputé déjà synchronisé :
  // on ne revendique aucune modification et le serveur fait foi.
  setSyncBaseline(resolveSyncBaseline(stored, cachedSlots));
}

function scheduleSupabasePush() {
  clearTimeout(_supabasePushTimer);
  // Attend une courte pause après la dernière modification (ex. fin d'un glisser-peindre)
  // pour grouper les écritures plutôt que d'envoyer une requête à chaque case cochée.
  _supabasePushTimer = setTimeout(async () => {
    const pushedSnapshot = { ...store.DATA.slots };
    const changes = buildPatch(_lastSyncedSlots, pushedSnapshot);
    if (Object.keys(changes).length === 0) {
      _hasDirtyLocalData = false;
      return;
    }
    const seqAtPush = _editSeq;
    try {
      await pushChangesToSupabase(changes);
      setSyncBaseline(pushedSnapshot);
      // Ne lever le drapeau que si rien n'a été modifié pendant l'envoi.
      if (_editSeq === seqAtPush) _hasDirtyLocalData = false;
      else scheduleSupabasePush();
    } catch (e) {
      if (e?.status === 423 && e.lockedKeys?.length) {
        // Verrou de fin d'année : seules les clés nommées sont refusées. On les
        // ramène à l'état synchronisé et on renvoie le reste — surtout pas de
        // discardLocal, qui ferait perdre janvier avec décembre.
        console.warn('Clés verrouillées refusées par le serveur.', e.lockedKeys);
        showToast(`Période verrouillée : ${e.lockedKeys.length} modification(s) non enregistrée(s).`, '🔒');
        store.DATA = { version: 2, slots: dropLockedKeys(store.DATA.slots, _lastSyncedSlots, e.lockedKeys) };
        localStorage.setItem(STORAGE_KEY, JSON.stringify(store.DATA));
        renderCurrentView();
        scheduleSupabasePush();
      } else if (isPermanentRejection(e?.status)) {
        // Le serveur a refusé le patch ENTIER et n'a rien appliqué. Le garder en
        // attente le ferait réessayer à chaque modification et réappliquer par
        // dessus l'état distant à chaque pull : une seule clé refusée figeait
        // toute la synchronisation de cet onglet, qui affichait alors un état
        // que personne d'autre ne voyait. On abandonne le patch, on réaligne sur
        // le serveur, et on le dit — l'échec était jusqu'ici silencieux alors
        // que saveData avait déjà affiché « Sauvegardé ».
        console.warn('Modification refusée par le serveur, réalignement.', e);
        showToast(`Modification refusée : ${e.message}`, '⛔');
        _hasDirtyLocalData = false;
        await pullRemotePlanning({ discardLocal: true });
      } else {
        console.warn('Synchronisation Supabase impossible, données conservées en local.', e);
      }
    }
  }, 900);
}
// Signatures électroniques mensuelles (feuille de présence ASV) : un cache local simple
// (clé "personId|year|month") rechargé au démarrage et après chaque signature/annulation —
// pas besoin de la sophistication du sync push/pull de planning_data, ces écritures sont
// rares et ponctuelles (quelques-unes par mois, pas par clic).
/* signatures.js — signatureKey, isMonthSigned, loadSignatures, signMonth, revokeSignature */

async function loadInterviews() {
  try {
    const res = await fetch(`${SUPABASE_URL}annual_interviews?select=*`, { headers: supabaseHeaders() });
    if (!res.ok) return;
    store.INTERVIEWS = await res.json();
  } catch (e) {
    console.warn('Entretiens inaccessibles.', e);
  }
}

// Notifie le nombre de demandes de congé ASV en attente directement sur l'onglet "Tableau
// de bord", visible depuis n'importe quelle page de l'app (pas seulement quand on y est).
function updateDashboardNavBadge() {
  const el = document.getElementById('dash-nav-badge');
  const n = countPendingLeaveRequests();
  if (el) {
    el.textContent = n > 0 ? String(n) : '';
    el.className = n > 0 ? 'nav-badge' : '';
  }
  if ('setAppBadge' in navigator) {
    if (n > 0) navigator.setAppBadge(n).catch(() => {});
    else navigator.clearAppBadge().catch(() => {});
  }
}

// ----------------------------------------------------------------
/* announcements.js — annonceViewerId, loadAnnouncements, renderAnnounces, etc. */

/* slots.js — slotKey, labelKey, getSlotState/setSlotState, etc. */

/* ----------------------------------------------------------------
   5. DONNÉES DE DÉMONSTRATION
   ---------------------------------------------------------------- */
// Marque une plage de jours (bornes incluses) comme absente avec un motif, pour une personne donnée
function seedAbsenceRange(personId, fromISO, toISO, label) {
  let d = new Date(fromISO + 'T00:00:00');
  const end = new Date(toISO + 'T00:00:00');
  while (d <= end) {
    if (!isSunday(d)) {
      const iso = fmtISO(d);
      SLOTS.forEach((slot) => {
        setSlotState(iso, personId, slot, 'absent');
        setSlotLabel(iso, personId, slot, label);
      });
    }
    d = new Date(d.getTime() + 86400000);
  }
}

function _seedDemoData() {
  // --- 2026 : données réelles (issues du planning Excel de la clinique) ---
  // Janvier à août : présence par défaut Lu-Sa pour les deux associés (les jours fériés
  // restent vides, comme dans le fichier source, qui ne contient pas non plus de données
  // au-delà du mois d'août 2026 — sept./oct./nov./déc. ne sont donc pas pré-remplis).
  for (let month = 0; month <= 7; month++) {
    const nbDays = daysInMonth(2026, month);
    for (let day = 1; day <= nbDays; day++) {
      const date = new Date(2026, month, day);
      const iso = fmtISO(date);
      if (isSunday(date) || holidayName(iso)) continue;
      setSlotState(iso, 'david', 'M', 'present');
      setSlotState(iso, 'david', 'AM', 'present');
      setSlotState(iso, 'stephane', 'M', 'present');
      setSlotState(iso, 'stephane', 'AM', 'present');
    }
  }
  // Congés et événements identifiés sur le planning d'origine
  seedAbsenceRange('david', '2026-01-12', '2026-01-16', 'Perche');
  seedAbsenceRange('david', '2026-01-26', '2026-01-31', 'Ski');
  seedAbsenceRange('david', '2026-02-09', '2026-02-13', 'Perche');
  seedAbsenceRange('stephane', '2026-05-01', '2026-05-02', 'Événement familial');
  seedAbsenceRange('stephane', '2026-05-13', '2026-05-14', 'Événement familial');
  seedAbsenceRange('david', '2026-05-19', '2026-05-23', 'Congés');
  seedAbsenceRange('stephane', '2026-06-19', '2026-06-20', 'Congés');
  seedAbsenceRange('stephane', '2026-06-24', '2026-06-28', 'Congés');
  seedAbsenceRange('stephane', '2026-10-10', '2026-10-11', 'Congés');

  // --- 2027 : janvier (prévisionnel) ---
  const nbDaysJan2027 = daysInMonth(2027, 0);
  for (let day = 1; day <= nbDaysJan2027; day++) {
    const date = new Date(2027, 0, day);
    if (isSunday(date)) continue;
    const iso = fmtISO(date);
    const wd = isoWeekday(date);
    if (wd <= 3) {
      setSlotState(iso, 'david', 'M', 'present');
      setSlotState(iso, 'david', 'AM', 'present');
    } else if (wd === 4) {
      setSlotState(iso, 'david', 'M', 'absent');
      setSlotState(iso, 'david', 'AM', 'absent');
    }
    if (wd >= 1 && wd <= 4) {
      setSlotState(iso, 'stephane', 'M', 'present');
      setSlotState(iso, 'stephane', 'AM', 'present');
    } else if (wd === 0) {
      setSlotState(iso, 'stephane', 'M', 'absent');
      setSlotState(iso, 'stephane', 'AM', 'absent');
    }
  }
  ['2027-01-12', '2027-01-13', '2027-01-14'].forEach((iso) => {
    setSlotState(iso, 'stephane', 'M', 'absent');
    setSlotLabel(iso, 'stephane', 'M', 'Formation chirurgie');
    setSlotState(iso, 'stephane', 'AM', 'absent');
    setSlotLabel(iso, 'stephane', 'AM', 'Formation chirurgie');
  });
  // --- 2027 : semaine de congés David en février ---
  for (let day = 8; day <= 12; day++) {
    const date = new Date(2027, 1, day);
    if (isSunday(date)) continue;
    const iso = fmtISO(date);
    setSlotState(iso, 'david', 'M', 'absent');
    setSlotLabel(iso, 'david', 'M', 'Vacances hiver');
    setSlotState(iso, 'david', 'AM', 'absent');
    setSlotLabel(iso, 'david', 'AM', 'Vacances hiver');
  }
  saveData(false);
}

/* ----------------------------------------------------------------
   8. MENU RÉGLAGES (export / import / reset)
   ---------------------------------------------------------------- */

function openResetYearModal(year, isForecast) {
  const label = isForecast ? `prévisionnel ${year}` : `année courante ${year}`;
  openConfirmModal({
    title: `Réinitialiser le ${label} ?`,
    message: `Toutes les présences, absences${isForecast ? '' : ', commentaires'} et heures saisies pour ${year} seront définitivement supprimées. Cette action est irréversible.`,
    confirmLabel: `Réinitialiser ${year}`,
    onConfirm: () => {
      snapshotBeforeChange();
      Object.keys(store.DATA.slots)
        .filter((k) => k.startsWith(`${year}-`))
        .forEach((k) => delete store.DATA.slots[k]);
      saveData();
      renderCurrentView();
      showToast(`${year} réinitialisé`, '🗑️');
    },
  });
}

/* ----------------------------------------------------------------
   9. NAVIGATION ENTRE ONGLETS
   ---------------------------------------------------------------- */
let currentView = 'vets';
const VIEW_RENDERERS = {}; // rempli plus loin par chaque module de vue

function switchView(viewId) {
  currentView = viewId;
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    const active = btn.dataset.view === viewId;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-current', active ? 'page' : 'false');
  });
  document.querySelectorAll('.view-section').forEach((sec) => {
    sec.classList.toggle('hidden', sec.id !== `view-${viewId}`);
  });
  renderCurrentView();
  saveViewState();
}
// Renvoie l'id du conteneur DOM de la sous-page actuellement sélectionnée pour ce groupe.
function _activeSubContainer(group) {
  const g = GROUP_VIEWS[group];
  const sub = store.subNavState[group];
  if (sub === 'calendar') return g.calendarContainer;
  if (sub === 'forecast') return g.forecastContainer;
  return g.annualContainer;
}
// Seul point d'entrée qui décide si le contenu réel peut s'afficher ou s'il faut montrer
// le verrou — aussi bien pour un onglet simple (tableau de bord) que pour un onglet groupé
// (vétérinaires), où le verrou doit s'afficher À L'INTÉRIEUR de la sous-page active sans
// détruire la sous-navigation (sub-nav) ni les autres sous-pages masquées.
function renderCurrentView() {
  syncClinicYear();
  const isForecastSubPage =
    (currentView === 'vets' && store.subNavState.vets === 'forecast') ||
    (currentView === 'asv' && store.subNavState.asv === 'forecast');
  document.body.classList.toggle('forecast-theme', isForecastSubPage);
  if (currentView === 'dashboard' && !canAccessDashboard()) {
    switchView('vets');
    return;
  }
  const renderer = VIEW_RENDERERS[currentView];
  if (renderer) renderer();
}

// Sous-pages "Calendrier mensuel" / "Vue annuelle" / "Prévisionnel" au sein d'un onglet
// groupé. Appelée uniquement une fois l'accès autorisé par renderCurrentView (jamais
// directement quand le groupe est protégé et verrouillé).
function renderGroupSubPage(group) {
  const g = GROUP_VIEWS[group];
  const sub = store.subNavState[group];
  if (sub === 'calendar') renderCalendarView(g.calendarViewKey);
  else if (sub === 'forecast') {
    if (group === 'asv') {
      const container = document.getElementById(g.forecastContainer);
      renderForecastPage(container, store.CAL_VIEWS[g.forecastViewKey].year);
    } else {
      renderCalendarView(g.forecastViewKey);
    }
  } else if (sub === 'week' && group === 'asv') renderWeekViewASV();
  else renderAnnualViewForGroup(group);
}
function switchSubPage(group, subKey) {
  const g = GROUP_VIEWS[group];
  store.subNavState[group] = subKey;
  document.querySelectorAll(`#${group}-sub-nav .sub-tab`).forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.sub === subKey);
  });
  document.getElementById(g.calendarContainer).classList.toggle('hidden', subKey !== 'calendar');
  document.getElementById(g.annualContainer).classList.toggle('hidden', subKey !== 'annual');
  document.getElementById(g.forecastContainer).classList.toggle('hidden', subKey !== 'forecast');
  const weekEl = document.getElementById('asv-sub-week');
  if (weekEl) weekEl.classList.toggle('hidden', !(group === 'asv' && subKey === 'week'));
  renderCurrentView();
  saveViewState();
}

/* ================================================================
   VUE SEMAINE ASV — saisie horaire personnelle
   ================================================================ */
// Génère une fenêtre d'impression du planning hebdomadaire d'une ASV avec cadre de signature
// Impression mensuelle — une fiche par ASV sélectionnée, tout le mois

// Popup de sélection ASV avant impression mensuelle

// Mémorise l'onglet et la sous-page affichés pour qu'un rechargement de page (F5) rouvre
// la même vue plutôt que de revenir systématiquement sur "Vétérinaires". Purement
// cosmétique : ne contient aucune donnée du planning, donc pas besoin de Supabase ici.
function saveViewState() {
  try {
    localStorage.setItem(
      VIEW_STATE_KEY,
      JSON.stringify({
        currentView,
        subNavState: store.subNavState,
        annualYearState: store.annualYearState,
        dashSubTab: store.dashSubState.tab,
      })
    );
  } catch {
    /* stockage indisponible : tant pis, on retombera sur la vue par défaut */
  }
}
// Renvoie l'id de vue à restaurer (ou null si rien de valide n'a été sauvegardé), et
// restaure au passage les sous-pages mémorisées dans les états globaux correspondants.
function loadViewState() {
  try {
    const raw = localStorage.getItem(VIEW_STATE_KEY);
    if (!raw) return null;
    const saved = JSON.parse(raw);
    if (saved.subNavState) Object.assign(store.subNavState, saved.subNavState);
    if (saved.annualYearState) Object.assign(store.annualYearState, saved.annualYearState);
    if (saved.dashSubTab) store.dashSubState.tab = saved.dashSubTab;
    return saved.currentView || null;
  } catch {
    return null;
  }
}
function initNav() {
  document.getElementById('main-nav').addEventListener('click', (e) => {
    const btn = e.target.closest('.nav-tab');
    if (btn) switchView(btn.dataset.view);
  });
  document.querySelectorAll('.sub-nav').forEach((nav) => {
    const group = nav.id.replace('-sub-nav', '');
    nav.addEventListener('click', (e) => {
      const btn = e.target.closest('.sub-tab');
      if (btn) switchSubPage(group, btn.dataset.sub);
    });
  });
}

/* ----------------------------------------------------------------
   10. RACCOURCIS CLAVIER
   ---------------------------------------------------------------- */
// Renvoie la clé store.CAL_VIEWS du calendrier mensuel actuellement affiché, ou null si la vue
// courante n'est pas un calendrier (ex. tableau de bord, sous-page "Vue annuelle"...).
function activeCalendarViewKey() {
  const g = GROUP_VIEWS[currentView];
  if (!g) return null;
  const sub = store.subNavState[currentView];
  if (sub === 'calendar') return g.calendarViewKey;
  if (sub === 'forecast') return g.forecastViewKey;
  return null;
}
function initKeyboardShortcuts() {
  document.addEventListener('keydown', (e) => {
    if (e.target.matches && e.target.matches('input, textarea')) return;
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      undoLastAction();
      return;
    }
    const viewKey = activeCalendarViewKey();
    if (!viewKey) return;
    if (e.key === 'ArrowLeft') {
      changeMonth(viewKey, -1);
    } else if (e.key === 'ArrowRight') {
      changeMonth(viewKey, 1);
    } else if (e.key.toLowerCase() === 't' && store.CAL_VIEWS[viewKey].todayNav) {
      goToToday(viewKey);
    }
  });
}

/* ================================================================
   11-13. VUE CALENDRIER + INTERACTIONS → src/calendar.js
   VUE SEMAINE ASV + IMPRESSION → src/week-view.js
   ================================================================ */

VIEW_RENDERERS['vets'] = () => renderGroupSubPage('vets');
VIEW_RENDERERS['asv'] = () => renderGroupSubPage('asv');
VIEW_RENDERERS['annonces'] = renderAnnounces;
/* announcements.js — renderAnnounces, openAnnouncementModal */

/* ================================================================
   14. TABLEAU DE BORD → dashboard.js
   15. VUE ANNUELLE (heatmap) → annual-view.js
   16. INITIALISATION GÉNÉRALE (ci-dessous)
   ================================================================ */

function renderImpersonationBanner() {
  const banner = document.getElementById('impersonation-banner');
  if (!banner) return;
  if (store.currentUser?.role === 'admin' && store.adminViewMode === 'asv' && store.adminImpersonatedPersonId) {
    const p = personOf(store.adminImpersonatedPersonId);
    banner.classList.remove('hidden');
    // eslint-disable-next-line no-unsanitized/property
    banner.innerHTML = `
      <span>👁 Mode aperçu</span>
      <span style="display:inline-flex;align-items:center;gap:6px;">
        <span style="width:10px;height:10px;border-radius:50%;background:${p?.color || '#fff'};display:inline-block;"></span>
        Vue de <strong>${escapeHTML(p?.short || store.adminImpersonatedPersonId)}</strong>
      </span>
      <button class="imp-back" id="imp-back-btn">← Retour à ma vue</button>
    `;
    document.getElementById('imp-back-btn').onclick = () => {
      store.adminViewMode = 'vet';
      store.adminImpersonatedPersonId = null;
      applyRoleToDOM();
      initSettingsMenu();
      renderCurrentView();
      showToast('Retour à la vue Vétérinaires', '👁');
    };
  } else {
    banner.classList.add('hidden');
    banner.innerHTML = '';
  }
}

// Applique les classes CSS de rôle sur <body> et met à jour la bannière d'impersonation.
function applyRoleToDOM() {
  document.body.classList.toggle('role-asv', effectiveRole() === 'asv');
  document.body.classList.toggle('role-vet', effectiveRole() !== 'asv');
  // Masquage du tableau de bord piloté par la permission plutôt que par le rôle :
  // couvre l'ASV, l'admin en vue ASV et le vétérinaire salarié d'une seule règle.
  document.body.classList.toggle('no-dashboard', !canAccessDashboard());
  renderImpersonationBanner();
}

function openASVImpersonationPicker() {
  const backdrop = document.getElementById('modal-backdrop');
  const box = document.getElementById('modal-box');
  box.className = 'modal-box';
  // eslint-disable-next-line no-unsanitized/property
  box.innerHTML = `
    <h3>👁 Vue ASV — choisir</h3>
    <p>Sélectionnez l'ASV dont vous souhaitez voir l'expérience :</p>
    <div style="display:flex;flex-direction:column;gap:8px;margin-bottom:16px;">
      ${ASV_PEOPLE.map(
        (p) => `
        <button type="button" class="btn" data-pick-asv="${p.id}"
          style="justify-content:flex-start;gap:10px;border-color:${p.color};">
          <span style="width:10px;height:10px;border-radius:50%;background:${p.color};display:inline-block;"></span>
          ${escapeHTML(p.short)}
        </button>
      `
      ).join('')}
    </div>
    <div class="modal-actions"><button class="btn" id="modal-cancel">Annuler</button></div>
  `;
  backdrop.classList.add('open');
  const close = () => backdrop.classList.remove('open');
  box.querySelector('#modal-cancel').onclick = close;
  backdrop.onclick = (e) => {
    if (e.target === backdrop) close();
  };
  box.querySelectorAll('[data-pick-asv]').forEach((btn) => {
    btn.onclick = () => {
      store.adminImpersonatedPersonId = btn.dataset.pickAsv;
      store.adminViewMode = 'asv';
      close();
      applyRoleToDOM();
      initSettingsMenu();
      if (currentView === 'dashboard') switchView('vets');
      else renderCurrentView();
      showToast(`Vue ASV : ${personOf(store.adminImpersonatedPersonId)?.short}`, '👁');
    };
  });
}

function initApp() {
  store.weekNavState.mondayISO = fmtISO(getWeekMondayDate(today));
  applyRoleToDOM();
  loadASVRoster();
  loadVetRosterCache();
  // Les couleurs viennent des effectifs (asv_roster / vet_roster) : plus de
  // surcharge locale `amivet_person_colors` depuis la v23.
  applyPersonColorVars();
  // Rafraîchir le token toutes les 45 min pour éviter les 401 après expiration
  setInterval(() => authRefreshSession(), 45 * 60 * 1000);
  loadData();
  initNav();
  initSettingsMenu();
  initKeyboardShortcuts();
  initCalendarInteractions();
  updateDashboardNavBadge();
  const restoredView = loadViewState();
  switchSubPage('vets', store.subNavState.vets);
  switchSubPage('asv', store.subNavState.asv);
  const startView = !canAccessDashboard() && restoredView === 'dashboard' ? 'vets' : restoredView;
  switchView(VIEW_RENDERERS[startView] ? startView : 'vets');
  refreshData();
  presenceTick();
  document.getElementById('login-overlay').classList.add('hidden');
  // Ouvrir le modal de confirmation si l'utilisateur vient d'un lien de signature email
  if (store.pendingSignToken) {
    const token = store.pendingSignToken;
    store.pendingSignToken = null;
    openSignConfirmModal(token);
  }
  if (store.pendingForecastSignToken) {
    const token = store.pendingForecastSignToken;
    store.pendingForecastSignToken = null;
    openForecastSignConfirmModal(token);
  }
  handlePwaShortcutAction();
}

async function init() {
  // Charger les effectifs dès le démarrage (indépendant de l'auth) : garantit que
  // localStorage est peuplé même sur l'écran de connexion, et que les rosters sont
  // prêts quel que soit le chemin d'entrée (login, recovery, invite).
  loadASVRoster();
  loadVetRosterCache();
  // Callback de réinitialisation de mot de passe : Supabase envoie le token dans le hash URL
  const hash = new URLSearchParams(window.location.hash.replace(/^#/, ''));
  const query = new URLSearchParams(window.location.search);
  const type = hash.get('type') || query.get('type');
  const accessToken = hash.get('access_token') || query.get('access_token');
  if ((type === 'recovery' || type === 'invite') && accessToken) {
    renderSetPasswordScreen(accessToken, type === 'invite');
    return;
  }

  // Lien d'accès de 7 jours reçu par email (?acces=<jeton>) : le serveur le
  // consomme et rend un lien Supabase frais, qui revient ici avec le jeton de
  // session dans le hash (branche ci-dessus). Le paramètre est retiré de l'URL
  // tout de suite : un rechargement ne doit pas rejouer un lien à usage unique.
  const accessLinkToken = query.get(ACCESS_LINK_PARAM);
  if (accessLinkToken) {
    const cleanUrl = new URL(window.location.href);
    cleanUrl.searchParams.delete(ACCESS_LINK_PARAM);
    history.replaceState({}, '', cleanUrl.toString());
    const opened = await redeemAccessLink(accessLinkToken, {
      functionsUrl: SUPABASE_FUNCTIONS_URL,
      authUrl: SUPABASE_AUTH_URL,
      anonKey: SUPABASE_ANON_KEY,
    });
    if (opened.ok) {
      window.location.replace(opened.actionLink);
      return;
    }
    renderLoginScreen(accessLinkMessage(opened.reason));
    return;
  }

  // Lien de signature reçu par email (?sign=UUID) — stocker le token avant l'auth,
  // puis le traiter dans initApp() une fois l'utilisateur identifié.
  const signToken = query.get('sign');
  if (signToken) {
    store.pendingSignToken = signToken;
    const cleanUrl = new URL(window.location.href);
    cleanUrl.searchParams.delete('sign');
    history.replaceState({}, '', cleanUrl.toString());
  }

  // Lien de signature prévisionnel (?sign-forecast=UUID)
  const forecastSignToken = query.get('sign-forecast');
  if (forecastSignToken) {
    store.pendingForecastSignToken = forecastSignToken;
    const cleanUrl = new URL(window.location.href);
    cleanUrl.searchParams.delete('sign-forecast');
    history.replaceState({}, '', cleanUrl.toString());
  }

  const session = getAuthSession();
  if (!session) {
    renderLoginScreen();
    return;
  }
  const user = await loadCurrentUser();
  if (!user) {
    clearAuthSession();
    renderLoginScreen();
    return;
  }
  initApp();
}
document.addEventListener('DOMContentLoaded', init);

/* login.js — renderLoginScreen, renderForgotPasswordScreen, renderSetPasswordScreen */

/* ================================================================
   PWA — fonctions SW, install, push → src/pwa.js
   ================================================================ */

function refreshData() {
  pullRemotePlanning();
  loadVetRoster();
  loadASVRosterRemote();
  loadSignatures();
  loadForecastSignatures();
  loadInterviews();
  loadAnnouncements();
}

// Récupère l'état distant et le fusionne avec les modifications locales non
// encore envoyées, au lieu de les écraser. C'est ce qui permet de rafraîchir
// même quand une sauvegarde est en attente : les modifications de l'autre poste
// arrivent sans faire disparaître les nôtres.
// discardLocal : après un refus définitif du serveur, les modifications locales
// en attente n'ont aucune chance d'être acceptées — les conserver figerait cet
// onglet sur un état qu'il ne pourra jamais enregistrer.
function pullRemotePlanning({ discardLocal = false } = {}) {
  return syncFromSupabase().then((remoteSlots) => {
    if (remoteSlots === null) return false;
    const localChanges = discardLocal ? {} : buildPatch(_lastSyncedSlots, store.DATA.slots);
    setSyncBaseline({ ...remoteSlots });
    const merged = Object.keys(localChanges).length ? applyPatch(remoteSlots, localChanges) : remoteSlots;
    const changedSinceRender = JSON.stringify(merged) !== JSON.stringify(store.DATA.slots);
    store.DATA = { version: 2, slots: merged };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(store.DATA));
    if (changedSinceRender) {
      renderCurrentView();
      updateDashboardNavBadge();
    }
    return changedSinceRender;
  });
}

// Rafraîchissement périodique : sans lui, deux personnes avec leurs onglets
// ouverts côte à côte ne voient jamais les modifications de l'autre. On ne
// sollicite le serveur que si l'onglet est visible.
const REMOTE_POLL_MS = 25_000;
setInterval(() => {
  if (document.visibilityState === 'visible' && store.currentUser) {
    pullRemotePlanning();
    presenceTick();
  }
}, REMOTE_POLL_MS);

// ----------------------------------------------------------------
// Présence « application ouverte » (chantier présence/activation, lot 3).
// Chaque application ouverte ET visible signale sa session au même rythme que
// le rafraîchissement des données ; elle s'en retire dès qu'elle passe en
// arrière-plan, se ferme ou se déconnecte. Seul l'admin (rôle réel) lit la
// liste, dans un encart en pied de page. Logique pure : src/lib/presence.js.
// ----------------------------------------------------------------
function sendPresence(leaving = false) {
  const req = buildPresenceRequest({
    restUrl: SUPABASE_URL,
    anonKey: SUPABASE_ANON_KEY,
    accessToken: getAuthSession()?.access_token,
    leaving,
  });
  if (!req) return Promise.resolve();
  return fetch(req.url, req.init).catch(() => {});
}

async function fetchOnlineUsers() {
  try {
    const res = await fetch(`${SUPABASE_URL}rpc/online_users`, {
      method: 'POST',
      headers: supabaseHeaders({ 'Content-Type': 'application/json' }),
      body: '{}',
    });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

function removePresenceBar() {
  document.getElementById('presence-bar')?.remove();
  document.body.classList.remove('has-presence-bar');
}

function renderPresenceBar(rows) {
  let bar = document.getElementById('presence-bar');
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'presence-bar';
    bar.setAttribute('role', 'status');
    document.body.appendChild(bar);
    document.body.classList.add('has-presence-bar');
  }
  const text = presenceSummary(rows, store.currentUser.id);
  bar.textContent = text;
  bar.title = text;
  bar.classList.toggle('presence-unknown', !presenceReliable(rows, store.currentUser.id));
}

async function presenceTick() {
  if (!store.currentUser || document.visibilityState !== 'visible') return;
  await sendPresence();
  if (!canSeePresence(store.currentUser)) {
    removePresenceBar();
    return;
  }
  const rows = await fetchOnlineUsers();
  // Déconnexion ou changement de compte pendant la requête : ne rien afficher.
  if (!canSeePresence(store.currentUser)) {
    removePresenceBar();
    return;
  }
  renderPresenceBar(rows);
}

document.addEventListener('visibilitychange', () => {
  if (!store.currentUser) return;
  if (document.visibilityState === 'hidden') sendPresence(true);
  else presenceTick();
});
window.addEventListener('pagehide', () => {
  if (store.currentUser) sendPresence(true);
});

// Le roster vétérinaire est partagé (table vet_roster) : on le rafraîchit à
// chaque cycle de données pour qu'une embauche saisie sur un poste apparaisse
// sur les autres. En cas d'échec réseau, le cache local reste en place.
function loadVetRoster() {
  fetchVetRoster().then((rows) => {
    if (rows && applyVetRosterRows(rows)) {
      applyPersonColorVars();
      renderCurrentView();
    }
  });
}

// L'effectif ASV est partagé (table asv_roster) depuis la v23. Même cycle que
// vet_roster : une réponse vide ou en échec laisse le cache en place.
// Renvoie une promesse pour que Réglages puisse recharger après un conflit.
function loadASVRosterRemote() {
  return fetchASVRoster().then((rows) => {
    if (!rows || !applyASVRosterRows(rows)) return false;
    applyPersonColorVars();
    renderCurrentView();
    warnLegacyASVRosterDrift(rows);
    return true;
  });
}

// Premier démarrage de la v23 sur un poste : l'effectif historique de ce
// poste (clé `amivet_asv_roster`, laissée intacte pour un retour arrière) est
// comparé à la base. En cas d'écart on AVERTIT, on ne pousse jamais rien :
// l'effectif de référence a été inséré depuis le poste principal, un autre
// poste peut porter un effectif périmé. Réservé à qui peut corriger (Réglages).
function warnLegacyASVRosterDrift(rows) {
  if (!canAccessSettings() || localStorage.getItem(ASV_LEGACY_CHECKED_KEY)) return;
  const markChecked = () => localStorage.setItem(ASV_LEGACY_CHECKED_KEY, new Date().toISOString());
  let legacy;
  try {
    legacy = JSON.parse(localStorage.getItem(ASV_ROSTER_KEY) || 'null');
  } catch {
    legacy = null;
  }
  const diffs = Array.isArray(legacy) ? compareLegacyRoster(legacy, rows) : [];
  if (!diffs.length) {
    markChecked();
    return;
  }
  // Non marqué tant que le message n'a pas été lu : fermer la fenêtre sans
  // confirmer le fait revenir au prochain démarrage. Jamais par-dessus une
  // fenêtre ouverte (fiche en cours d'édition) : il reviendra au cycle suivant.
  if (document.getElementById('modal-backdrop')?.classList.contains('open')) return;
  openConfirmModal({
    title: 'Effectif ASV : écart avec l’ancien effectif de ce poste',
    message:
      `${diffs.join(' ; ')}. ` +
      'L’effectif partagé en base fait foi et rien n’a été envoyé depuis ce poste. ' +
      'Vérifiez ces personnes dans Réglages et corrigez-les si besoin.',
    confirmLabel: 'J’ai noté',
    danger: false,
    onConfirm: markChecked,
  });
}

function refreshAllPwaData() {
  refreshData();
}
// Navigation vers le prévisionnel d'une ASV depuis le tableau de bord
window.addEventListener('app:show-forecast', (e) => {
  const { pid } = e.detail;
  if (store.forecastPageState) store.forecastPageState.currentPid = pid;
  switchView('asv');
  switchSubPage('asv', 'forecast');
});

window.addEventListener('online', () => {
  updatePwaOfflineBanner();
  refreshAllPwaData();
});
window.addEventListener('offline', updatePwaOfflineBanner);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) refreshAllPwaData();
});

/* ---------------- Raccourcis manifest + navigation au clic sur une notification ---------------- */
function navigateForNotificationType(type) {
  if (typeof store.currentUser === 'undefined' || !store.currentUser) return;
  switch (type) {
    case 'leave_request':
    case 'leave_approved':
    case 'leave_rejected':
      if (canAccessDashboard()) {
        switchView('dashboard');
        setDashSubTab('requests');
        renderDashboard();
      }
      break;
    case 'medical_visit':
      if (canAccessDashboard()) {
        switchView('dashboard');
        setDashSubTab('stats');
        renderDashboard();
      }
      break;
    case 'interview':
      if (canAccessDashboard()) {
        switchView('dashboard');
        setDashSubTab('interviews');
        renderDashboard();
      }
      break;
    case 'announcement':
      switchView('annonces');
      break;
  }
}
function handlePwaShortcutAction() {
  const params = new URLSearchParams(window.location.search);
  const action = params.get('action');
  if (!action) return;
  const cleanUrl = new URL(window.location.href);
  cleanUrl.searchParams.delete('action');
  cleanUrl.searchParams.delete('source');
  history.replaceState({}, '', cleanUrl.toString());

  if (action === 'new-leave') {
    // Pas de formulaire dédié pour une nouvelle demande : on amène l'ASV sur son
    // calendrier, où peindre une absence crée automatiquement la demande en attente.
    switchView('asv');
    switchSubPage('asv', 'calendar');
  } else if (action === 'week-view') {
    switchView('asv');
    switchSubPage('asv', 'week');
  } else {
    navigateForNotificationType(
      {
        'dashboard-requests': 'leave_request',
        'dashboard-medical': 'medical_visit',
        'dashboard-interviews': 'interview',
        announcements: 'announcement',
      }[action]
    );
  }
}

/* push subscriptions + notification settings → pwa.js */

/* ---------------- Amorçage ---------------- */
setupSettings({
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
  reloadASVRoster: loadASVRosterRemote,
});
setupCalendar({
  snapshotBeforeChange,
  saveData,
  switchSubPage,
  canEditSlot,
  undoLastAction,
  getCurrentView: () => currentView,
});
setupWeekView({
  saveData,
  snapshotBeforeChange,
  renderCurrentView,
  canEditSlot,
  effectiveRole,
  switchSubPage,
  updateUndoButtons,
});
setupLogin({ loadCurrentUser, initApp });
setupSignatures({ onLoaded: renderCurrentView, renderCalendarView });
setupAnnualView({
  switchSubPage,
  switchView,
  openDaySidebar,
  saveViewState,
  buildLegendColors,
  buildLegendToggle,
  GROUP_VIEWS,
  saveData,
  snapshotBeforeChange,
});
setupForecast({ saveData, snapshotBeforeChange, canEditSlot });
setupDashboard({
  openResetYearModal,
  saveViewState,
  canEditSlot,
  effectiveRole,
  snapshotBeforeChange,
  saveData,
  renderCurrentView,
  openDaySidebar,
  loadInterviews,
});
VIEW_RENDERERS['dashboard'] = renderDashboard;
initServiceWorker(navigateForNotificationType);
setTimeout(showIOSInstallTip, 4000);
updatePwaOfflineBanner();

setupMobileUI({ switchView, switchSubPage });

setupIdleTimeout({
  timeoutMs: 5 * 60 * 1000,
  onTimeout: async () => {
    if (!getAuthSession()) return;
    await authSignOut();
    renderLoginScreen();
  },
});

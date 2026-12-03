import { PEOPLE, isVetPerson, SLOTS, SLOT_LABELS, MONTH_NAMES, SUPABASE_FUNCTIONS_URL, personOf } from './config.js';
import { weekDaysOf, mondayFor, shiftWeek, mainMonthOf } from './lib/week-list.js';
import { WEEKLY_MAX_HOURS } from './lib/pay-constants.js';
import {
  escapeHTML,
  hexToRgba,
  fmtISO,
  daysInMonth,
  isoWeekday,
  isSunday,
  holidayName,
  formatHHMM,
  signedHHMM,
  roundTo15min,
  formatFR,
  getWeekMondayDate,
} from './utils.js';
import { store } from './store.js';
import { showToast } from './ui.js';
import { supabaseHeaders } from './auth.js';
import { triggerPushNotification } from './pwa.js';
import { isMonthSigned, getSignatureDetail, openSigningLinkModal } from './signatures.js';
import { FEATURE_ESIGNATURE, isFeatureEnabled } from './lib/features.js';
import {
  isASVPerson,
  requiresLeaveApproval,
  isWithinNextTwoWeeks,
  isPersonWorkingDay,
  getSlotState,
  setSlotState,
  getSlotLabel,
  setSlotLabel,
  getDayComment,
  setDayComment,
  hasDayComment,
  cycleState,
  getLeaveDecision,
  setLeaveDecision,
  getLeaveDecisionComment,
  getChangeDecision,
  setChangeDecision,
  getOvertimeHours,
  setOvertimeHours,
  shiftTypeKey,
  getShiftType,
  getSlotShiftType,
  setSlotShiftType,
  getDayNominal,
  getDayAllOtH,
  getDayDeficitH,
  setPlusMins,
  setMinusMins,
  setDayNote,
  getOvertimeNote,
  setOvertimeNote,
  isClinicClosed,
  setClinicClosed,
  isClinicSlotClosed,
  setClinicSlotClosed,
  getClinicEarlyClose,
  setClinicEarlyClose,
  isMonthClosed,
  setMonthClosed,
  isCurrentUserPartner,
  getForecastWeek,
} from './slots.js';
import { parseForecastHours, forecastDelta, forecastMonthTotal } from './lib/forecast-delta.js';
import { isShiftAllowedOnSlot, SHIFT_SLOT_MESSAGE } from './lib/shift-rules.js';
import { mergeHalfDayRanges, formatHalfDayRange } from './lib/notification-batch.js';
import { lastCalendarYear, shiftMonth } from './lib/calendar-window.js';
import { parisTodayIso } from './lib/clinic-year.js';
import { computeLeaveBlocks } from './leave-blocks.js';
import { getWeekAlerts, computeWeekTotalHours, renderWeekViewASV, openMonthPrintPopup } from './week-view.js';

// État "aujourd'hui" local au module (équivalent au const today d'app.js — même jour au chargement).
const today = new Date();

// ── Callbacks injectés (fonctions/état restés dans app.js) ──────
let _snapshotBeforeChange, _saveData, _switchSubPage, _canEditSlot, _undoLastAction, _getCurrentView;

function setupCalendar({ snapshotBeforeChange, saveData, switchSubPage, canEditSlot, undoLastAction, getCurrentView }) {
  _snapshotBeforeChange = snapshotBeforeChange;
  _saveData = saveData;
  _switchSubPage = switchSubPage;
  _canEditSlot = canEditSlot;
  _undoLastAction = undoLastAction;
  _getCurrentView = getCurrentView;
}

// Calendrier courant : la navigation couvre l'année écoulée et l'année courante
// (cfg.baseYear - 1 … cfg.baseYear), plus l'année suivante pour les ASV dès le
// 1er décembre (cfg.opensNextYear, lib/calendar-window.js). Après la bascule, décembre reste atteignable
// pour finir les feuilles ASV pendant le délai de grâce, puis en consultation une
// fois verrouillé (isMonthClosed). Prévisionnel : une seule année, en boucle.
function changeMonth(viewKey, delta) {
  const cfg = store.CAL_VIEWS[viewKey];
  if (cfg.baseYear) {
    const first = cfg.baseYear - 1;
    const last = lastCalendarYear(parisTodayIso(), cfg.baseYear, cfg.opensNextYear === true);
    const next = shiftMonth({ year: cfg.year, month: cfg.navState.month }, delta, first, last);
    cfg.year = next.year;
    cfg.navState.month = next.month;
  } else {
    const m = cfg.navState.month + delta;
    cfg.navState.month = ((m % 12) + 12) % 12;
  }
  renderCalendarView(viewKey);
}

function goToToday(viewKey) {
  const cfg = store.CAL_VIEWS[viewKey];
  const ty = today.getFullYear();
  // Bascule en décembre (ex. lundi 28/12/2026 pour 2027) : « aujourd'hui »
  // tombe dans l'année écoulée, qui reste dans la fenêtre de navigation.
  if (cfg.baseYear && (ty === cfg.baseYear || ty === cfg.baseYear - 1)) cfg.year = ty;
  cfg.navState.month = ty === cfg.year ? today.getMonth() : 0;
  renderCalendarView(viewKey);
}

function cellRenderInfo(iso, personId, slot) {
  const person = personOf(personId);
  const state = getSlotState(iso, personId, slot);
  const label = state === 'absent' ? getSlotLabel(iso, personId, slot) : '';
  const decision =
    state === 'absent' && requiresLeaveApproval(personId) ? getLeaveDecision(iso, personId, slot) || 'pending' : null;
  const changeDecision = isASVPerson(personId) ? getChangeDecision(iso, personId, slot) : null;
  let style = '';
  let html = '';
  let title = label;
  let stateClass = state;
  if (state === 'present') {
    if (isASVPerson(personId)) {
      const shType = getSlotShiftType(iso, personId, slot);
      if (shType === 'F') {
        stateClass = 'closing';
        html = `<span style="font-size:7.5px;font-weight:800;">F</span>`;
        title = slot === 'M' ? 'Fermeture — Mat. (9h→13h)' : 'Fermeture — A-m. (15h→19h15)';
      } else if (shType === 'D') {
        stateClass = 'demi';
        html = `<span style="font-size:7.5px;font-weight:800;">D</span>`;
        title = slot === 'M' ? 'Demi-j. — Mat. (9h→13h)' : 'Demi-j. — A-m. (15h→19h)';
      } else {
        stateClass = 'opening';
        html = `<span style="font-size:7.5px;font-weight:800;">O</span>`;
        title = slot === 'M' ? 'Ouverture — Mat. (8h30→13h)' : 'Ouverture — A-m. (15h→19h)';
      }
    } else {
      style = `background:${person.present.bg};border-color:${person.present.border};color:${person.present.text};`;
      html = `<span class="cell-mark">✓</span>`;
    }
  } else if (state === 'absent') {
    const lc = label.toLowerCase().trim();
    if (lc === 'maladie' || lc === 'arrêt maladie' || lc === 'arrêt') {
      stateClass = 'sick';
      html = `<span class="cell-mark">🤒</span>${label ? ' ' + escapeHTML(label) : ''}`;
      title = `Arrêt maladie${label ? ' — ' + label : ''}`;
    } else if (lc === 'accident du travail' || lc === 'accident') {
      stateClass = 'accident';
      html = `<span class="cell-mark">🤕</span>`;
      title = 'Accident du travail';
    } else if (lc === 'repos' || lc === 'repos planifié' || lc === 'non travaillé') {
      stateClass = 'off';
      html = label ? escapeHTML(label) : '<span class="cell-mark">—</span>';
      title = 'Repos planifié';
    } else if (decision === 'pending') {
      stateClass = 'leave-pending';
      html = `${label ? escapeHTML(label) + ' ' : ''}<span class="cell-mark">⏳</span>`;
      title = `${label ? label + ' — ' : ''}En attente de validation`;
    } else if (decision === 'rejected') {
      stateClass = 'leave-rejected';
      html = `<span class="cell-mark">⚠️</span> Voir vétérinaire`;
      const comment = getLeaveDecisionComment(iso, personId, slot);
      title = `Congé refusé — merci de vous rapprocher d'un vétérinaire${comment ? ' — ' + comment : ''}`;
    } else {
      if (decision === 'approved') stateClass = 'leave-approved';
      html = label ? escapeHTML(label) : `<span class="cell-mark">✈</span>`;
      if (decision === 'approved') {
        html = `<span class="cell-mark">✓</span> ${html}`;
        title = `${label ? label + ' — ' : ''}Congé approuvé`;
      }
    }
  } else if (state === 'medical') {
    stateClass = 'medical';
    html = `<span class="cell-mark">🏥</span>`;
    title = "Visite médicale d'entreprise";
  } else {
    style = `border-left:3px solid ${hexToRgba(person.color, 0.4)};`;
  }
  // Surcharge violet : modification urgente en attente de validation vétérinaire
  if (changeDecision === 'pending') {
    stateClass = 'change-pending';
    html =
      html ||
      (state === 'present'
        ? `<span style="font-size:7.5px;font-weight:800;">${getShiftType(iso, personId) === 'F' ? 'F' : 'O'}</span>`
        : '<span class="cell-mark">●</span>');
    title = (title ? title + ' — ' : '') + "Modification en attente d'approbation";
  } else if (changeDecision === 'rejected') {
    stateClass = 'change-rejected';
    html = (html || '') + '<span class="cell-mark" style="font-size:8px;">⚠️</span>';
    title = (title ? title + ' — ' : '') + 'Modification refusée — contacter un vétérinaire';
  }
  return { state, label, decision, changeDecision, style, html, title, stateClass };
}

function cellAriaLabel(iso, personId, slot) {
  const person = personOf(personId);
  const { state, label, decision, stateClass } = cellRenderInfo(iso, personId, slot);
  let stateTxt;
  if (state === 'present') stateTxt = 'présent';
  else if (state === 'absent') {
    if (stateClass === 'sick') stateTxt = `arrêt maladie${label ? ' — ' + label : ''}`;
    else if (stateClass === 'accident') stateTxt = 'accident du travail';
    else if (stateClass === 'off') stateTxt = 'repos planifié';
    else if (decision === 'pending') stateTxt = `demande de congé en attente${label ? ' — ' + label : ''}`;
    else if (decision === 'rejected') stateTxt = 'demande de congé refusée — voir un vétérinaire';
    else if (decision === 'approved') stateTxt = `congé approuvé${label ? ' — ' + label : ''}`;
    else stateTxt = `absent${label ? ' — ' + label : ''}`;
  } else if (state === 'medical') stateTxt = "visite médicale d'entreprise";
  else stateTxt = 'non renseigné';
  return `${person.short}, ${SLOT_LABELS[slot]}, ${stateTxt}. Cliquer pour changer.`;
}

function updateCellDOM(cellEl) {
  const { date: iso, person: personId, slot } = cellEl.dataset;
  const info = cellRenderInfo(iso, personId, slot);
  cellEl.className = `cal-cell state-${info.stateClass}`;
  cellEl.style.cssText = info.style;
  // eslint-disable-next-line no-unsanitized/property
  cellEl.innerHTML = info.html;
  cellEl.setAttribute('aria-label', cellAriaLabel(iso, personId, slot));
  cellEl.title = info.title || '';
}

// Clinique fermée sur ce créneau : aucune saisie, ni vétérinaire ni ASV.
function refuseIfClosed(iso, slot) {
  if (slot ? !isClinicSlotClosed(iso, slot) : !isClinicClosed(iso)) return false;
  showToast('Clinique fermée — saisie impossible', '🏥');
  return true;
}

// Légende repliable : masquée par défaut, état commun à toutes les vues.
function buildLegendToggle(contentHtml) {
  const open = store.legendOpen;
  return `
    <div class="legend-wrap">
      <button type="button" class="btn btn-sm legend-toggle" aria-expanded="${open}">${open ? 'Masquer la légende' : 'Afficher la légende'}</button>
      <div class="legend"${open ? '' : ' hidden'}>${contentHtml}</div>
    </div>`;
}

// Outils du calendrier vétérinaire des associés (le salarié a son propre jeu).
function isVetPartnerTools() {
  return store.currentUser?.role === 'admin' || store.currentUser?.role === 'vet';
}
function activeVetTool() {
  return isVetPartnerTools() ? store.vetPaintMode : null;
}

function updateHalfDOM(halfEl) {
  const { date: iso, person: personId, slot } = halfEl.dataset;
  if (isClinicSlotClosed(iso, slot) && isVetPerson(personId)) {
    halfEl.className = `cal-wg-half cal-wg-half-clinic-closed${activeVetTool() === 'closure' ? ' clinic-closed-editable' : ''}`;
    halfEl.style.cssText = '';
    halfEl.textContent = '';
    halfEl.title = 'Clinique fermée';
    return;
  }
  const info = cellRenderInfo(iso, personId, slot);
  const [y, m] = iso.split('-').map(Number);
  const locked = isMonthSigned(personId, y, m - 1);
  const noEdit = !_canEditSlot(personId);
  const lockCls = locked ? ' cal-wg-half-locked' : noEdit ? ' cal-wg-half-readonly' : '';
  const stateCls = info.stateClass ? ` cal-wg-half-${info.stateClass}` : '';
  halfEl.className = `cal-wg-half${stateCls}${lockCls}`;
  halfEl.style.cssText = info.style || '';
  // eslint-disable-next-line no-unsanitized/property
  halfEl.innerHTML = info.html || (slot === 'M' ? 'Mat.' : 'A-m.');
  halfEl.title = info.title || '';
  halfEl.setAttribute('aria-label', cellAriaLabel(iso, personId, slot));
}

function buildCalendarToolbar(viewKey) {
  const cfg = store.CAL_VIEWS[viewKey];
  const monthLabel = `${MONTH_NAMES[cfg.navState.month]} ${cfg.year}`;
  const todayBtn = cfg.todayNav
    ? `<button class="btn btn-sm" id="cal-today-${viewKey}" aria-label="Revenir au mois actuel">📍 Aujourd'hui</button>`
    : '';
  const hasASV = cfg.people && cfg.people.some((p) => isASVPerson(p.id));
  const isCurrentUserASV = store.currentUser?.role === 'asv';
  // Barre d'outils sur le calendrier vétérinaire : réservée au vétérinaire
  // salarié. Les associés gardent la vue inchangée (clic cyclique vide →
  // présent → absent), d'où la condition sur le rôle et non sur la vue.
  const isVetEmployeToolbar = !hasASV && store.currentUser?.role === 'vet_employe';
  // « Vider le mois » efface le mois de TOUTES les personnes affichées : réservé
  // aux associés et à l'admin. Un salarié ne doit pas pouvoir purger le planning
  // de la clinique, sur aucun des deux onglets.
  const canClearMonth = !isCurrentUserASV && store.currentUser?.role !== 'vet_employe';
  if (isVetEmployeToolbar && !VET_EMPLOYE_PAINT_MODES.includes(store.calMonthPaintMode)) {
    // Le mode par défaut ('opening') n'existe pas dans son jeu d'outils réduit.
    store.calMonthPaintMode = 'presence';
  }
  // Verrou des feuilles ASV (clôture manuelle ou verrou de fin d'année, lib/clinic-year.js).
  // Seul un associé le lève ou modifie un mois verrouillé — même règle que save-planning.
  const isPartner = isCurrentUserPartner();
  const monthClosed = hasASV && isMonthClosed(cfg.year, cfg.navState.month);
  const paintBar = hasASV
    ? `
    <div class="cal-paint-bar" id="cal-paint-bar-${viewKey}"${monthClosed && !isPartner ? ' style="opacity:0.4;pointer-events:none;" title="Mois clôturé"' : ''}>
      <span style="font-size:11px;font-weight:600;color:var(--color-text-muted);">Outil :</span>
      <button class="paint-tool${store.calMonthPaintMode === 'opening' ? ' active' : ''}" data-paint="opening" title="Ouverture — le matin uniquement (8h30→13h)">🟢 Ouverture</button>
      <button class="paint-tool${store.calMonthPaintMode === 'closing' ? ' active' : ''}" data-paint="closing" title="Fermeture — l’après-midi uniquement (15h→19h15)">🌿 Fermeture</button>
      <button class="paint-tool${store.calMonthPaintMode === 'demi' ? ' active' : ''}" data-paint="demi" title="Demi-journée — Mat. 9h→13h | A-m. 15h→19h">🩷 Demi-j.</button>
      <button class="paint-tool${store.calMonthPaintMode === 'conge' ? ' active' : ''}" data-paint="conge" title="Demande de congé (validation vétérinaires)">🔵 Congé</button>
      <button class="paint-tool${store.calMonthPaintMode === 'maladie' ? ' active' : ''}" data-paint="maladie" title="Arrêt maladie (direct, sans approbation)">🤒 Maladie</button>
      <button class="paint-tool${store.calMonthPaintMode === 'accident' ? ' active' : ''}" data-paint="accident" title="Accident du travail (direct, sans approbation)">🤕 Accident</button>
      <button class="paint-tool paint-tool-erase${store.calMonthPaintMode === 'erase' ? ' active' : ''}" data-paint="erase" title="Gomme — efface la case">🧹 Gomme</button>
    </div>`
    : isVetEmployeToolbar
      ? `
    <div class="cal-paint-bar" id="cal-paint-bar-${viewKey}">
      <span style="font-size:11px;font-weight:600;color:var(--color-text-muted);">Outil :</span>
      <button class="paint-tool${store.calMonthPaintMode === 'presence' ? ' active' : ''}" data-paint="presence" title="Jour travaillé — une case vide vaut repos">✅ Présence</button>
      <button class="paint-tool${store.calMonthPaintMode === 'conge' ? ' active' : ''}" data-paint="conge" title="Demande de congé (validation des associés)">🔵 Congé</button>
      <button class="paint-tool${store.calMonthPaintMode === 'maladie' ? ' active' : ''}" data-paint="maladie" title="Arrêt maladie (direct, sans approbation)">🤒 Maladie</button>
      <button class="paint-tool${store.calMonthPaintMode === 'accident' ? ' active' : ''}" data-paint="accident" title="Accident du travail (direct, sans approbation)">🤕 Accident</button>
      <button class="paint-tool paint-tool-erase${store.calMonthPaintMode === 'erase' ? ' active' : ''}" data-paint="erase" title="Gomme — efface la case (retour au repos)">🧹 Gomme</button>
    </div>`
      : isVetPartnerTools()
        ? `
    <div class="cal-paint-bar" id="cal-paint-bar-${viewKey}">
      <span style="font-size:11px;font-weight:600;color:var(--color-text-muted);">Outil :</span>
      ${[
        ['presence', '✅ Présence', 'Présence — cliquer ou glisser sur les demi-journées'],
        ['absence', '🏖️ Absence', 'Absence — cliquer ou glisser sur les demi-journées'],
        [
          'closure',
          '🏥 Clinique fermée',
          'Fermeture de la clinique — cliquer sur une demi-journée fermée pour la rouvrir',
        ],
      ]
        .map(
          ([mode, label, title]) =>
            `<button class="paint-tool${store.vetPaintMode === mode ? ' active' : ''}" data-vet-paint="${mode}" aria-pressed="${store.vetPaintMode === mode}" title="${title}. Recliquer sur l’outil pour le désactiver.">${label}</button>`
        )
        .join('')}
    </div>`
        : '';
  return `
    <div class="cal-sticky-bar">
    <div class="cal-toolbar">
      <div class="cal-month-nav">
        <button class="btn-icon" id="cal-prev-${viewKey}" aria-label="Mois précédent">←</button>
        <div class="cal-month-label">${monthLabel}${monthClosed ? ' <span class="badge-month-closed" title="Mois clôturé — modifiable par les associés seulement">🔒</span>' : ''}</div>
        <button class="btn-icon" id="cal-next-${viewKey}" aria-label="Mois suivant">→</button>
        ${todayBtn}
      </div>
      ${cfg.forecast ? '<div class="forecast-banner">⚠️ Vue prévisionnelle — données indicatives non confirmées</div>' : ''}
      <div class="cal-toolbar-actions">
        <button class="btn-icon undo-btn" id="cal-undo-${viewKey}" aria-label="Annuler la dernière action" title="Annuler la dernière action (Cmd/Ctrl+Z)" ${store.UNDO_STACK.length === 0 ? 'disabled' : ''}>↩️</button>
        ${canClearMonth ? `<button class="btn btn-sm btn-danger" id="cal-clear-month-${viewKey}" aria-label="Vider le mois affiché">🗑️ Vider le mois</button>` : ''}
        ${hasASV && isPartner ? `<button class="btn btn-sm${monthClosed ? ' btn-success' : ''}" id="cal-lock-month-${viewKey}" title="${monthClosed ? 'Réouvrir le mois pour les ASV' : 'Clôturer le mois — bloque les modifications ASV'}">${monthClosed ? '🔓 Réouvrir' : '🔒 Clôturer'}</button>` : ''}
        ${cfg.printable ? `<button class="btn btn-sm" id="cal-print-${viewKey}" title="Imprimer les fiches mensuelles ASV">🖨️ Imprimer</button>` : ''}
      </div>
    </div>
    ${paintBar}
    </div>
  `;
}

// ── Calendrier vétérinaire sur téléphone : semaine en liste ou mois en aperçu ──
// Les cases sont des .cal-wg-half ordinaires : saisie, droits et couleurs sont
// ceux de la grille. L'ordinateur n'utilise jamais ce rendu.
const PHONE_QUERY = window.matchMedia?.('(max-width:767px)');
const WEEKDAY_SHORT = ['Lun', 'Mar', 'Mer', 'Jeu', 'Ven', 'Sam'];

function usesPhoneList(viewKey) {
  return (viewKey.startsWith('vets') || viewKey === 'asv-current') && PHONE_QUERY?.matches === true;
}
function phoneMode(viewKey) {
  return viewKey === 'asv-current' ? asvPhoneMode() : store.vetPhoneMode;
}
// Associé : l'équipe d'abord. ASV : sa propre semaine.
function asvPhoneMode() {
  return store.asvPhoneMode || (isOwnASVView() ? 'person' : 'team');
}
function ownASVId() {
  const impersonating = store.currentUser?.role === 'admin' && store.adminViewMode === 'asv';
  return impersonating ? store.adminImpersonatedPersonId : store.currentUser?.person_id;
}
function isOwnASVView() {
  const id = ownASVId();
  return !!id && isASVPerson(id);
}
function currentVetMonday(viewKey) {
  const cfg = store.CAL_VIEWS[viewKey];
  const monday = mondayFor(cfg.year, cfg.navState.month, fmtISO(today), store.vetWeekMonday[viewKey] || null);
  store.vetWeekMonday[viewKey] = monday;
  return monday;
}
function shiftVetWeek(viewKey, delta) {
  const cfg = store.CAL_VIEWS[viewKey];
  const monday = currentVetMonday(viewKey);
  const next = shiftWeek(monday, delta, cfg.year);
  if (next === monday) {
    // Bout d'année : même passage que la navigation par mois.
    cfg.navState.month = delta > 0 ? 11 : 0;
    store.vetWeekMonday[viewKey] = null;
    changeMonth(viewKey, delta);
    return;
  }
  store.vetWeekMonday[viewKey] = next;
  cfg.navState.month = mainMonthOf(next, cfg.year);
  renderCalendarView(viewKey);
}

function vetListHalf(iso, person, slot) {
  const closed = isClinicSlotClosed(iso, slot);
  const [y, m] = iso.split('-').map(Number);
  const locked = isMonthSigned(person.id, y, m - 1);
  const noEdit = !_canEditSlot(person.id);
  const closureTool = activeVetTool() === 'closure';
  const info = cellRenderInfo(iso, person.id, slot);
  const stateCls = closed
    ? ` cal-wg-half-clinic-closed${closureTool ? ' clinic-closed-editable' : ''}`
    : info.stateClass
      ? ` cal-wg-half-${info.stateClass}`
      : '';
  const lockCls = locked ? ' cal-wg-half-locked' : noEdit ? ' cal-wg-half-readonly' : '';
  const isBlocked = locked || noEdit || (closed && !closureTool);
  const title = closed ? 'Clinique fermée' : info.title || '';
  return `<div class="cal-wg-half${stateCls}${lockCls}" data-date="${iso}" data-person="${person.id}" data-slot="${slot}" ${isBlocked ? 'data-action="locked"' : ''} style="${closed ? '' : info.style || ''}" tabindex="${isBlocked ? '-1' : '0'}" role="button" title="${escapeHTML(title)}" aria-label="${cellAriaLabel(iso, person.id, slot)}">${closed ? '' : info.html || (slot === 'M' ? 'Mat.' : 'A-m.')}</div>`;
}

function buildPhoneList(viewKey) {
  return viewKey === 'asv-current' ? buildASVList(viewKey) : buildVetList(viewKey);
}

function buildVetList(viewKey) {
  const cfg = store.CAL_VIEWS[viewKey];
  const { year, people } = cfg;
  const month = cfg.navState.month;
  const isMonth = store.vetPhoneMode === 'month';
  const todayISO = fmtISO(today);
  const canClear = isVetPartnerTools();
  const partner = isVetPartnerTools();
  const days = weekDaysOf(currentVetMonday(viewKey), year);
  if (store.currentUser?.role === 'vet_employe' && !VET_EMPLOYE_PAINT_MODES.includes(store.calMonthPaintMode)) {
    store.calMonthPaintMode = 'presence';
  }
  const shortDay = (iso) => new Date(`${iso}T00:00:00`).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' });
  const last = days[days.length - 1];
  const weekLabel =
    days[0].slice(0, 7) === last.slice(0, 7)
      ? `${Number(days[0].slice(8))} – ${shortDay(last)}`
      : `${shortDay(days[0])} – ${shortDay(last)}`;

  const tools = partner
    ? [
        ['presence', '✅ Présence'],
        ['absence', '🏖️ Absence'],
        ['closure', '🏥 Fermée'],
      ]
        .map(
          ([mode, label]) =>
            `<button class="paint-tool${store.vetPaintMode === mode ? ' active' : ''}" data-vet-paint="${mode}" aria-pressed="${store.vetPaintMode === mode}">${label}</button>`
        )
        .join('')
    : store.currentUser?.role === 'vet_employe'
      ? [
          ['presence', '✅ Présence'],
          ['conge', '🔵 Congé'],
          ['maladie', '🤒 Maladie'],
          ['accident', '🤕 Accident'],
          ['erase', '🧹 Gomme'],
        ]
          .map(
            ([mode, label]) =>
              `<button class="paint-tool${store.calMonthPaintMode === mode ? ' active' : ''}" data-paint="${mode}">${label}</button>`
          )
          .join('')
      : '';

  const header = `
    <div class="cal-sticky-bar vw-bar">
      ${cfg.forecast ? '<div class="forecast-banner">⚠️ Vue prévisionnelle — données indicatives non confirmées</div>' : ''}
      <div class="vw-nav">
        <button class="btn-icon" data-vw-nav="-1" aria-label="${isMonth ? 'Mois précédent' : 'Semaine précédente'}">←</button>
        <div class="vw-title">${isMonth ? `${MONTH_NAMES[month]} ${year}` : weekLabel}</div>
        <button class="btn-icon" data-vw-nav="1" aria-label="${isMonth ? 'Mois suivant' : 'Semaine suivante'}">→</button>
        ${cfg.todayNav ? `<button class="btn-icon" data-vw-today aria-label="Revenir à aujourd'hui">📍</button>` : ''}
        <details class="vw-more">
          <summary class="btn-icon" aria-label="Autres actions">⋯</summary>
          <div class="vw-menu">
            <button class="btn btn-sm" id="cal-undo-${viewKey}" ${store.UNDO_STACK.length === 0 ? 'disabled' : ''}>↩️ Annuler la dernière action</button>
            ${canClear ? `<button class="btn btn-sm btn-danger" id="cal-clear-month-${viewKey}">🗑️ Vider ${MONTH_NAMES[month].toLowerCase()} ${year}</button>` : ''}
          </div>
        </details>
      </div>
      <div class="vw-seg">
        <button data-vw-mode="week" aria-pressed="${!isMonth}">Semaine</button>
        <button data-vw-mode="month" aria-pressed="${isMonth}">Mois</button>
      </div>
      ${!isMonth && tools ? `<div class="vw-tools">${tools}</div>` : ''}
    </div>`;

  if (isMonth) {
    const lead = isoWeekday(new Date(year, month, 1));
    let cells = WEEKDAY_SHORT.map((d) => `<div class="vw-mh">${d}</div>`).join('');
    if (lead < 6) cells += '<div class="vw-md"></div>'.repeat(lead);
    for (let d = 1; d <= daysInMonth(year, month); d++) {
      const date = new Date(year, month, d);
      if (isSunday(date)) continue;
      const iso = fmtISO(date);
      const minis = people
        .map((p) =>
          SLOTS.map((slot) => {
            const closed = isClinicSlotClosed(iso, slot);
            const info = cellRenderInfo(iso, p.id, slot);
            const cls = closed ? 'clinic-closed' : info.stateClass;
            return `<i class="cal-wg-half-${cls || 'empty'}" style="${closed ? '' : info.style || ''}"></i>`;
          }).join('')
        )
        .join('');
      cells += `<button class="vw-md${iso === todayISO ? ' vw-today' : ''}${isoWeekday(date) === 5 ? ' vw-sat' : ''}${holidayName(iso) ? ' vw-holiday' : ''}" data-vw-open="${iso}" aria-label="Ouvrir la semaine du ${formatFR(iso)}">${d}${hasDayComment(iso) ? ' 💬' : ''}<span class="vw-mini">${minis}</span></button>`;
    }
    return `${header}<div class="vw-month">${cells}</div>`;
  }

  const rows = days
    .map((iso) => {
      const wd = isoWeekday(new Date(`${iso}T00:00:00`));
      const early = getClinicEarlyClose(iso);
      const hName = holidayName(iso);
      const cls = `${wd === 5 ? ' vw-sat' : ''}${hName ? ' vw-holiday' : ''}${iso === todayISO ? ' vw-today' : ''}`;
      const marks = [
        hName ? escapeHTML(hName) : '',
        early ? `⏰ ${escapeHTML(early)}` : '',
        hasDayComment(iso) ? '💬' : '',
      ]
        .filter(Boolean)
        .join(' ');
      const halves = people
        .map((p) => `<div class="vw-pair">${SLOTS.map((slot) => vetListHalf(iso, p, slot)).join('')}</div>`)
        .join('');
      return `<div class="vw-row${cls}"><button class="vw-day" data-vw-day="${iso}" aria-label="Options du ${formatFR(iso)}">${WEEKDAY_SHORT[wd]} ${Number(iso.slice(8))}<small>${marks}</small></button>${halves}</div>`;
    })
    .join('');
  const names = people
    .map((p) => `<div class="vw-name" style="color:${p.color};">${escapeHTML(p.short)}</div>`)
    .join('');
  return `${header}<div class="vw-list" style="--vw-people:${people.length}"><div class="vw-row vw-head"><span></span>${names}</div>${rows}</div>`;
}

const ASV_STATE_LABELS = {
  opening: 'Ouverture',
  closing: 'Fermeture',
  demi: 'Demi-j.',
  sick: 'Maladie',
  accident: 'Accident',
};

function asvListHalf(iso, person, slot) {
  if (!isPersonWorkingDay(person.id, new Date(`${iso}T00:00:00`)))
    return '<div class="cal-wg-half cal-wg-half-nonworking" aria-hidden="true"></div>';
  const closed = isClinicSlotClosed(iso, slot);
  const [y, m] = iso.split('-').map(Number);
  const locked = isMonthSigned(person.id, y, m - 1);
  const noEdit = !_canEditSlot(person.id);
  const info = cellRenderInfo(iso, person.id, slot);
  const stateCls = !closed && info.stateClass ? ` cal-wg-half-${info.stateClass}` : '';
  const lockCls = closed
    ? ' cal-wg-half-clinic-closed'
    : locked
      ? ' cal-wg-half-locked'
      : noEdit
        ? ' cal-wg-half-readonly'
        : '';
  const isBlocked = closed || locked || noEdit;
  const pendingShift =
    info.stateClass === 'change-pending' && getSlotState(iso, person.id, slot) === 'present'
      ? { O: 'Ouverture', F: 'Fermeture', D: 'Demi-j.' }[getSlotShiftType(iso, person.id, slot)]
      : '';
  const text = closed
    ? ''
    : pendingShift
      ? `${pendingShift} ⏳`
      : ASV_STATE_LABELS[info.stateClass] || info.html || (slot === 'M' ? 'Mat.' : 'A-m.');
  return `<div class="cal-wg-half${stateCls}${lockCls}" data-date="${iso}" data-person="${person.id}" data-slot="${slot}" ${isBlocked ? 'data-action="locked"' : ''} style="${closed ? '' : info.style || ''}" tabindex="${isBlocked ? '-1' : '0'}" role="button" title="${escapeHTML(closed ? 'Clinique fermée' : info.title || '')}" aria-label="${cellAriaLabel(iso, person.id, slot)}">${text}</div>`;
}

function buildASVList(viewKey) {
  const cfg = store.CAL_VIEWS[viewKey];
  const { year, people } = cfg;
  const month = cfg.navState.month;
  const mode = asvPhoneMode();
  const isMonth = mode === 'month';
  const todayISO = fmtISO(today);
  const monday = currentVetMonday(viewKey);
  const days = weekDaysOf(monday, year);
  const isPartner = isCurrentUserPartner();
  const role = store.currentUser?.role;
  const monthClosed = isMonthClosed(year, month);
  const canClear = role !== 'asv' && role !== 'vet_employe';
  const person =
    people.find((p) => p.id === store.asvPhonePerson) || people.find((p) => p.id === ownASVId()) || people[0];
  if (!person) return '<p>Aucune ASV.</p>';
  const day = days.includes(store.asvPhoneDay) ? store.asvPhoneDay : days.includes(todayISO) ? todayISO : days[0];
  const shortDay = (iso) => new Date(`${iso}T00:00:00`).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' });
  const last = days[days.length - 1];
  const weekLabel =
    days[0].slice(0, 7) === last.slice(0, 7)
      ? `${Number(days[0].slice(8))} – ${shortDay(last)}`
      : `${shortDay(days[0])} – ${shortDay(last)}`;
  const wdOf = (iso) => isoWeekday(new Date(`${iso}T00:00:00`));

  const chips =
    mode === 'team'
      ? days
          .map(
            (iso) =>
              `<button data-vw-date="${iso}" aria-pressed="${iso === day}">${WEEKDAY_SHORT[wdOf(iso)]} ${Number(iso.slice(8))}</button>`
          )
          .join('')
      : people
          .map(
            (p) =>
              `<button data-vw-person="${p.id}" aria-pressed="${p.id === person.id}" style="${p.id === person.id ? `background:${hexToRgba(p.color, 0.15)};border-color:${p.color};` : ''}color:${p.color};">${escapeHTML(p.short)}</button>`
          )
          .join('');
  const canPaint = people.some((p) => _canEditSlot(p.id));
  const closedForUser = monthClosed && !isPartner;
  const tools = [
    ['opening', '🟢 Ouv.'],
    ['closing', '🌿 Ferm.'],
    ['demi', '🩷 Demi-j.'],
    ['conge', '🔵 Congé'],
    ['maladie', '🤒 Maladie'],
    ['accident', '🤕 Accident'],
    ['erase', '🧹 Gomme'],
  ]
    .map(
      ([t, label]) =>
        `<button class="paint-tool${store.calMonthPaintMode === t ? ' active' : ''}" data-paint="${t}">${label}</button>`
    )
    .join('');

  const header = `
    <div class="cal-sticky-bar vw-bar">
      <div class="vw-nav">
        <button class="btn-icon" data-vw-nav="-1" aria-label="${isMonth ? 'Mois précédent' : 'Semaine précédente'}">←</button>
        <div class="vw-title">${isMonth ? `${MONTH_NAMES[month]} ${year}` : weekLabel}${monthClosed ? ' <span title="Mois clôturé">🔒</span>' : ''}</div>
        <button class="btn-icon" data-vw-nav="1" aria-label="${isMonth ? 'Mois suivant' : 'Semaine suivante'}">→</button>
        ${cfg.todayNav ? `<button class="btn-icon" data-vw-today aria-label="Revenir à aujourd'hui">📍</button>` : ''}
        <details class="vw-more">
          <summary class="btn-icon" aria-label="Autres actions">⋯</summary>
          <div class="vw-menu">
            <button class="btn btn-sm" id="cal-undo-${viewKey}" ${store.UNDO_STACK.length === 0 ? 'disabled' : ''}>↩️ Annuler la dernière action</button>
            ${isPartner ? `<button class="btn btn-sm" id="cal-lock-month-${viewKey}">${monthClosed ? '🔓 Réouvrir' : '🔒 Clôturer'} ${MONTH_NAMES[month].toLowerCase()} ${year}</button>` : ''}
            ${canClear ? `<button class="btn btn-sm btn-danger" id="cal-clear-month-${viewKey}">🗑️ Vider ${MONTH_NAMES[month].toLowerCase()} ${year}</button>` : ''}
          </div>
        </details>
      </div>
      <div class="vw-seg">
        <button data-vw-mode="team" aria-pressed="${mode === 'team'}">Équipe</button>
        <button data-vw-mode="person" aria-pressed="${mode === 'person'}">Par ASV</button>
        <button data-vw-mode="month" aria-pressed="${isMonth}">Mois</button>
      </div>
      <div class="vw-chips">${chips}</div>
      ${!isMonth && canPaint ? `<div class="vw-tools vw-tools-asv"${closedForUser ? ' style="opacity:0.4;pointer-events:none;"' : ''}>${tools}</div>` : ''}
    </div>`;

  if (isMonth) {
    const lead = isoWeekday(new Date(year, month, 1));
    let cells = WEEKDAY_SHORT.map((d) => `<div class="vw-mh">${d}</div>`).join('');
    if (lead < 6) cells += '<div class="vw-md"></div>'.repeat(lead);
    for (let d = 1; d <= daysInMonth(year, month); d++) {
      const date = new Date(year, month, d);
      if (isSunday(date)) continue;
      const iso = fmtISO(date);
      const minis = SLOTS.map((slot) => {
        const closed = isClinicSlotClosed(iso, slot);
        const off = !isPersonWorkingDay(person.id, date);
        const info = cellRenderInfo(iso, person.id, slot);
        const cls = off ? 'nonworking' : closed ? 'clinic-closed' : info.stateClass;
        return `<i class="cal-wg-half-${cls || 'empty'}" style="${closed || off ? '' : info.style || ''}"></i>`;
      }).join('');
      cells += `<button class="vw-md${iso === todayISO ? ' vw-today' : ''}${isoWeekday(date) === 5 ? ' vw-sat' : ''}${holidayName(iso) ? ' vw-holiday' : ''}" data-vw-open="${iso}" aria-label="Ouvrir la semaine du ${formatFR(iso)}">${d}${hasDayComment(iso) ? ' 💬' : ''}<span class="vw-mini vw-mini-asv">${minis}</span></button>`;
    }
    return `${header}<div class="vw-month">${cells}</div>${buildMonthTotalBar([person], year, month)}`;
  }

  const marksOf = (iso) => {
    const early = getClinicEarlyClose(iso);
    const hName = holidayName(iso);
    return [hName ? escapeHTML(hName) : '', early ? `⏰ ${escapeHTML(early)}` : '', hasDayComment(iso) ? '💬' : '']
      .filter(Boolean)
      .join(' ');
  };
  const pair = (iso, p) => `<div class="vw-pair">${SLOTS.map((slot) => asvListHalf(iso, p, slot)).join('')}</div>`;
  const [wy, wm, wd] = monday.split('-').map(Number);
  const mondayDate = new Date(wy, wm - 1, wd);
  const sundayISO = fmtISO(new Date(wy, wm - 1, wd + 6));
  const alertBtn = (p) => {
    const als = getWeekAlerts(p.id, sundayISO);
    return als.length
      ? `<button class="week-alert-btn" data-alert-person="${p.id}" data-alerts="${escapeHTML(JSON.stringify(als))}">⚠️ ${als.length}</button>`
      : '';
  };
  let rows;
  if (mode === 'team') {
    const marks = marksOf(day);
    rows =
      (marks ? `<button class="vw-day vw-daynote" data-vw-day="${day}">${marks}</button>` : '') +
      people
        .map(
          (p) =>
            `<div class="vw-row"><div class="vw-day vw-who" style="color:${p.color};">${escapeHTML(p.short)}${alertBtn(p)}</div>${pair(day, p)}</div>`
        )
        .join('');
  } else {
    rows = days
      .map((iso) => {
        const cls = `${wdOf(iso) === 5 ? ' vw-sat' : ''}${holidayName(iso) ? ' vw-holiday' : ''}${iso === todayISO ? ' vw-today' : ''}`;
        return `<div class="vw-row${cls}"><button class="vw-day" data-vw-day="${iso}">${WEEKDAY_SHORT[wdOf(iso)]} ${Number(iso.slice(8))}<small>${marksOf(iso)}</small></button>${pair(iso, person)}</div>`;
      })
      .join('');
    const alert = alertBtn(person);
    if (alert) rows += `<div class="vw-daynote">${alert}</div>`;
  }
  return `${header}<div class="vw-list vw-list-asv" style="--vw-people:1"><div class="vw-row vw-head"><span></span><div class="vw-pair"><div class="vw-name">Matin</div><div class="vw-name">Après-midi</div></div></div>${rows}</div>${buildWeekTotalBar(mode === 'team' ? people : [person], mondayDate)}`;
}

// Toucher un jour : commentaire et fermeture anticipée (lecture seule hors associés).
function openVetDayPopover(iso, viewKey) {
  const backdrop = document.getElementById('popover-backdrop');
  const box = document.getElementById('popover-box');
  const partner = isVetPartnerTools() && viewKey.startsWith('vets');
  const comment = getDayComment(iso);
  const early = getClinicEarlyClose(iso);
  const canEarly = partner && !isClinicClosed(iso);
  // eslint-disable-next-line no-unsanitized/property
  box.innerHTML = `
    <h4>${formatFR(iso)}</h4>
    <p>${comment ? `💬 ${escapeHTML(comment)}` : 'Aucun commentaire.'}</p>
    ${early ? `<p>⏰ Fermeture anticipée à ${escapeHTML(early)}</p>` : ''}
    <div class="popover-actions vw-day-actions">
      ${partner ? '<button class="btn" id="vw-comment">💬 Commentaire</button>' : ''}
      ${canEarly ? '<button class="btn" id="vw-early">⏰ Fermeture anticipée</button>' : ''}
      <button class="btn" id="popover-cancel">Fermer</button>
    </div>`;
  const close = () => backdrop.classList.remove('open');
  box.querySelector('#popover-cancel').onclick = close;
  if (partner) box.querySelector('#vw-comment').onclick = () => openDayCommentPopover(iso, viewKey);
  if (canEarly) box.querySelector('#vw-early').onclick = () => openEarlyClosePopover(iso, viewKey);
  backdrop.onclick = (e) => {
    if (e.target === backdrop) close();
  };
  backdrop.classList.add('open');
}

function clearMonth(viewKey, month, personId) {
  const cfg = store.CAL_VIEWS[viewKey];
  _snapshotBeforeChange();
  const nbDays = daysInMonth(cfg.year, month);
  const targets = personId ? cfg.people.filter((p) => p.id === personId) : cfg.people;
  const asvTargets = targets.filter((p) => isASVPerson(p.id));
  for (let day = 1; day <= nbDays; day++) {
    const iso = fmtISO(new Date(cfg.year, month, day));
    targets.forEach((p) => {
      SLOTS.forEach((slot) => setSlotState(iso, p.id, slot, 'empty'));
      setOvertimeHours(iso, p.id, 0);
    });
    // ASV : efface aussi les compteurs HS/manquants et notes
    asvTargets.forEach((p) => {
      setPlusMins(iso, p.id, 0);
      setMinusMins(iso, p.id, 0);
      setDayNote(iso, p.id, '');
    });
    if (!personId) setDayComment(iso, '');
  }
  _saveData();
  renderCalendarView(viewKey);
  // Si la vue hebdomadaire est affichée, la rafraîchir aussi pour refléter la suppression des TE
  if (store.subNavState.asv === 'week') renderWeekViewASV();
  const who = personId ? personOf(personId).short : cfg.people.map((p) => p.short).join(' et ');
  showToast(`${MONTH_NAMES[month]} ${cfg.year} vidé (${who})`, '🗑️');
}

function openClearMonthModal(viewKey, month) {
  const cfg = store.CAL_VIEWS[viewKey];
  const label = `${MONTH_NAMES[month]} ${cfg.year}`;
  const backdrop = document.getElementById('modal-backdrop');
  const box = document.getElementById('modal-box');
  box.className = 'modal-box';
  const allLabel = cfg.people.map((p) => p.short).join(' + ');
  const hasASV = cfg.people.some((p) => isASVPerson(p.id));
  const asvWarning = hasASV
    ? `<p style="font-size:12px;background:#FEF3C7;border:1px solid #FCD34D;border-radius:6px;padding:8px 10px;color:#92400E;margin:0 0 14px;">⚠️ Les saisies hebdomadaires (heures matin / déjeuner / après-midi) des ASV pour ce mois seront également supprimées.</p>`
    : '';
  // eslint-disable-next-line no-unsanitized/property
  box.innerHTML = `
    <h3>Vider ${label} ?</h3>
    <p>Choisissez ce qui doit être supprimé définitivement pour ${label}. Cette action est irréversible.</p>
    ${asvWarning}
    <div class="modal-actions" style="flex-direction:column;align-items:stretch;">
      <button class="btn btn-danger" id="clear-all" style="justify-content:center;">🗑️ Tout le mois (${allLabel})</button>
      ${cfg.people.map((p) => `<button class="btn btn-danger" data-clear-person="${p.id}" style="justify-content:center;color:${p.color};border-color:${hexToRgba(p.color, 0.4)};">${p.short} uniquement</button>`).join('')}
      <button class="btn" id="modal-cancel" style="justify-content:center;">Annuler</button>
    </div>
  `;
  backdrop.classList.add('open');
  const close = () => backdrop.classList.remove('open');
  box.querySelector('#modal-cancel').onclick = close;
  box.querySelector('#clear-all').onclick = () => {
    clearMonth(viewKey, month);
    close();
  };
  box.querySelectorAll('[data-clear-person]').forEach((btn) => {
    btn.onclick = () => {
      clearMonth(viewKey, month, btn.dataset.clearPerson);
      close();
    };
  });
  backdrop.onclick = (e) => {
    if (e.target === backdrop) close();
  };
}

function _splitMonthIntoHalves(year, month) {
  const nbDays = daysInMonth(year, month);
  const sundays = [];
  for (let day = 1; day < nbDays; day++) {
    if (isSunday(new Date(year, month, day))) sundays.push(day);
  }
  let cut = Math.ceil(nbDays / 2);
  if (sundays.length) {
    cut = sundays.reduce((best, d) => (Math.abs(d - nbDays / 2) < Math.abs(best - nbDays / 2) ? d : best), sundays[0]);
  }
  const half1 = [],
    half2 = [];
  for (let d = 1; d <= nbDays; d++) {
    (d <= cut ? half1 : half2).push(d);
  }
  return [half1, half2].filter((h) => h.length > 0);
}

function propagateLabelAcrossSunday(personId, slots, label) {
  if (!slots.length) return;
  const startDate = new Date(slots[0].iso + 'T00:00:00');
  const dayIsAbsent = (d) => SLOTS.some((s) => getSlotState(fmtISO(d), personId, s) === 'absent');
  // Remonter jour par jour (sauter dimanches) pour trouver le début du run
  let runStart = new Date(startDate);
  for (let d = new Date(startDate.getTime() - 86400000); ; d = new Date(d.getTime() - 86400000)) {
    if (isSunday(d)) continue;
    if (!dayIsAbsent(d)) break;
    runStart = new Date(d);
    if (d.getFullYear() < 2020) break;
  }
  // Avancer jour par jour (sauter dimanches) pour trouver la fin du run
  let runEnd = new Date(startDate);
  for (let d = new Date(startDate.getTime() + 86400000); ; d = new Date(d.getTime() + 86400000)) {
    if (isSunday(d)) continue;
    if (!dayIsAbsent(d)) break;
    runEnd = new Date(d);
    if (d.getFullYear() > 2030) break;
  }
  // Appliquer le label à tous les slots absents du run
  for (let d = new Date(runStart); d <= runEnd; d = new Date(d.getTime() + 86400000)) {
    if (isSunday(d)) continue;
    const iso = fmtISO(d);
    SLOTS.forEach((s) => {
      if (getSlotState(iso, personId, s) === 'absent') setSlotLabel(iso, personId, s, label);
    });
  }
}

// Vide les slots de toutes les personnes pour un jour fermé (présence, congé, label, décision)
function clearDayAllPeople(iso) {
  PEOPLE.forEach((p) => {
    SLOTS.forEach((s) => {
      if (getSlotState(iso, p.id, s) !== 'empty') {
        setSlotState(iso, p.id, s, 'empty');
        setSlotLabel(iso, p.id, s, '');
        setChangeDecision(iso, p.id, s, null);
      }
    });
    delete store.DATA.slots[shiftTypeKey(iso, p.id)];
  });
}

// Efface tous les slots absents du run contigu autour de iso (ignore dimanches)
function eraseFullRun(personId, iso) {
  const startDate = new Date(iso + 'T00:00:00');
  const dayHasAbsent = (d) => SLOTS.some((s) => getSlotState(fmtISO(d), personId, s) === 'absent');
  let runStart = new Date(startDate);
  for (let d = new Date(startDate.getTime() - 86400000); ; d = new Date(d.getTime() - 86400000)) {
    if (isSunday(d)) continue;
    if (!dayHasAbsent(d)) break;
    runStart = new Date(d);
    if (d.getFullYear() < 2020) break;
  }
  let runEnd = new Date(startDate);
  for (let d = new Date(startDate.getTime() + 86400000); ; d = new Date(d.getTime() + 86400000)) {
    if (isSunday(d)) continue;
    if (!dayHasAbsent(d)) break;
    runEnd = new Date(d);
    if (d.getFullYear() > 2030) break;
  }
  for (let d = new Date(runStart); d <= runEnd; d = new Date(d.getTime() + 86400000)) {
    if (isSunday(d)) continue;
    const isoD = fmtISO(d);
    SLOTS.forEach((s) => {
      if (getSlotState(isoD, personId, s) === 'absent') {
        setSlotState(isoD, personId, s, 'empty');
        setSlotLabel(isoD, personId, s, '');
        setChangeDecision(isoD, personId, s, null);
      }
    });
    delete store.DATA.slots[shiftTypeKey(isoD, personId)];
  }
}

// Efface un seul créneau (O/F/D ou maladie/accident) sans toucher les cases contiguës
function eraseSingleSlot(personId, iso, slot) {
  setSlotState(iso, personId, slot, 'empty');
  setChangeDecision(iso, personId, slot, null);
  const otherSlot = slot === 'M' ? 'AM' : 'M';
  if (getSlotState(iso, personId, otherSlot) === 'empty') {
    delete store.DATA.slots[shiftTypeKey(iso, personId)];
  }
}

// Collecte tous les { iso, slot } absents du run contigu autour de iso
function collectRunSlots(personId, iso) {
  const startDate = new Date(iso + 'T00:00:00');
  const dayHasAbsent = (d) => SLOTS.some((s) => getSlotState(fmtISO(d), personId, s) === 'absent');
  let runStart = new Date(startDate);
  for (let d = new Date(startDate.getTime() - 86400000); ; d = new Date(d.getTime() - 86400000)) {
    if (isSunday(d)) continue;
    if (!dayHasAbsent(d)) break;
    runStart = new Date(d);
    if (d.getFullYear() < 2020) break;
  }
  let runEnd = new Date(startDate);
  for (let d = new Date(startDate.getTime() + 86400000); ; d = new Date(d.getTime() + 86400000)) {
    if (isSunday(d)) continue;
    if (!dayHasAbsent(d)) break;
    runEnd = new Date(d);
    if (d.getFullYear() > 2030) break;
  }
  const result = [];
  for (let d = new Date(runStart); d <= runEnd; d = new Date(d.getTime() + 86400000)) {
    if (isSunday(d)) continue;
    const isoD = fmtISO(d);
    SLOTS.forEach((s) => {
      if (getSlotState(isoD, personId, s) === 'absent') result.push({ iso: isoD, slot: s });
    });
  }
  return result;
}

function buildOvertimeRowCells(year, month, days, people) {
  let html = '';
  // Groupe les jours en semaines Mon–Dim. La dernière semaine sans dimanche (fin de mois)
  // n'est pas affichée ici — elle sera montrée dans le mois suivant.
  const weeks = [];
  let currentWeek = [];
  days.forEach((day) => {
    currentWeek.push(day);
    if (isSunday(new Date(year, month, day))) {
      weeks.push(currentWeek);
      currentWeek = [];
    }
  });
  // currentWeek non vide → semaine à cheval sur mois suivant, on n'affiche pas ici

  weeks.forEach((weekDays, weekIndex) => {
    const colspan = weekDays.length * 2;

    // Pour la première semaine à cheval sur le mois précédent : inclure les jours manquants
    let extraDates = [];
    if (weekIndex === 0) {
      const firstDate = new Date(year, month, weekDays[0]);
      const firstWD = isoWeekday(firstDate); // 0=Lun … 6=Dim
      for (let i = firstWD; i > 0; i--) {
        const d = new Date(firstDate.getTime() - i * 86400000);
        if (!isSunday(d)) extraDates.push(d);
      }
    }

    // Calcul par personne : écart net (OT − déficit + ajustement manuel) par jour présent.
    const isPresent = (iso, p) =>
      getSlotState(iso, p.id, 'M') === 'present' || getSlotState(iso, p.id, 'AM') === 'present';
    const personOTs = people.map((p) => {
      let ot = 0;
      extraDates.forEach((d) => {
        const iso = fmtISO(d);
        if (!isSunday(d) && isPresent(iso, p))
          ot += getDayAllOtH(iso, p.id) - getDayDeficitH(iso, p.id) + getOvertimeHours(iso, p.id);
      });
      weekDays.forEach((day) => {
        const date = new Date(year, month, day);
        const iso = fmtISO(date);
        if (!isSunday(date) && isPresent(iso, p))
          ot += getDayAllOtH(iso, p.id) - getDayDeficitH(iso, p.id) + getOvertimeHours(iso, p.id);
      });
      return { person: p, ot: roundTo15min(ot) };
    });

    const weekTotal = roundTo15min(personOTs.reduce((s, e) => s + e.ot, 0));
    const nonZero = personOTs.filter((e) => e.ot !== 0);
    const detail = nonZero
      .map(
        (e) =>
          `<span class="${e.ot < 0 ? 'ot-neg' : 'ot-pos'}">${escapeHTML(e.person.short)} ${signedHHMM(e.ot)}</span>`
      )
      .join('<span class="ot-sep">·</span>');

    // Cellule fusionnée = jours ouvrés uniquement (sans dimanche), + cellule dimanche vide séparée
    const hasSunday = isSunday(new Date(year, month, weekDays[weekDays.length - 1]));
    const workColspan = hasSunday ? (weekDays.length - 1) * 2 : colspan;
    html += `<td class="cal-cell overtime-row-cell" colspan="${workColspan}" aria-label="Heures supp. semaine">
      <div class="ot-week-wrap">
        ${detail ? `<div class="ot-week-detail">${detail}</div>` : ''}
        ${weekTotal !== 0 ? `<div class="ot-week-sum${weekTotal < 0 ? ' ot-week-sum-neg' : ''}">${signedHHMM(weekTotal)}</div>` : ''}
      </div>
    </td>${hasSunday ? '<td class="cal-cell sunday-cell" colspan="2" aria-hidden="true"></td>' : ''}`;
  });
  return html;
}

function buildWeekTotalBar(people, _mondayOfWeek) {
  let otBarHtml = '';
  const isPresentWG = (iso, p) =>
    getSlotState(iso, p.id, 'M') === 'present' || getSlotState(iso, p.id, 'AM') === 'present';
  // Une seule ligne « Total » par semaine : pour chaque ASV, heures réalisées,
  // heures sup / déficit et écart avec le prévisionnel. Tout est calculé sur la
  // semaine complète (lundi → samedi), même à cheval sur deux mois.
  const _mondayISO = fmtISO(_mondayOfWeek);
  const weekEntries = people
    .map((p) => {
      const h = computeWeekTotalHours(p.id, _mondayOfWeek);
      let ot = 0;
      for (let i = 0; i < 6; i++) {
        const iso = fmtISO(
          new Date(_mondayOfWeek.getFullYear(), _mondayOfWeek.getMonth(), _mondayOfWeek.getDate() + i)
        );
        if (isPresentWG(iso, p))
          ot += getDayAllOtH(iso, p.id) - getDayDeficitH(iso, p.id) + getOvertimeHours(iso, p.id);
      }
      const fcast = parseForecastHours(getForecastWeek(p.id, _mondayISO));
      return { person: p, h, ot: roundTo15min(ot), fcast, delta: forecastDelta(h, fcast) };
    })
    .filter((e) => e.h || e.ot || e.delta !== null);
  if (weekEntries.length > 0) {
    const items = weekEntries
      .map((e) => {
        const over = !e.person.saturdayOnly && e.h >= WEEKLY_MAX_HOURS;
        const tip = [
          `${e.person.short} — ${formatHHMM(e.h)} réalisées`,
          e.ot ? `${e.ot > 0 ? 'heures sup' : 'déficit'} ${signedHHMM(e.ot)}` : '',
          e.delta !== null ? `prévu ${formatHHMM(e.fcast)}, écart ${signedHHMM(e.delta)}` : '',
          over ? '⚠️ plafond 42h' : '',
        ]
          .filter(Boolean)
          .join(' · ');
        const otTag = e.ot
          ? `<span class="wk-tag ${e.ot > 0 ? 'wk-tag-sup' : 'wk-tag-def'}">${e.ot > 0 ? 'sup' : 'déf.'} ${signedHHMM(e.ot)}</span>`
          : '';
        return (
          `<span class="wk-item" title="${escapeHTML(tip)}">` +
          `<span class="wk-name" style="color:${e.person.color};">${escapeHTML(e.person.short)}</span>` +
          `<span class="wk-h${over ? ' wk-h-over' : ''}">${formatHHMM(e.h)}${over ? ' ⚠️' : ''}</span>` +
          otTag +
          forecastTagHtml(e.delta) +
          `</span>`
        );
      })
      .join('');
    otBarHtml = `<div class="cal-wg-week-ot wk-total"><span class="wk-total-lbl">Total</span>${items}</div>`;
  }
  return otBarHtml;
}

function buildMonthTotalBar(people, year, month) {
  const nbDays = daysInMonth(year, month);
  let monthTotalHtml = '';
  const monthTotals = people
    .map((p) => {
      let h = 0;
      for (let d = 1; d <= nbDays; d++) {
        const dt = new Date(year, month, d);
        if (isSunday(dt)) continue;
        const iso = fmtISO(dt);
        const isPresent = getSlotState(iso, p.id, 'M') === 'present' || getSlotState(iso, p.id, 'AM') === 'present';
        if (!isPresent) continue;
        h +=
          getDayNominal(iso, p.id) + getDayAllOtH(iso, p.id) - getDayDeficitH(iso, p.id) + getOvertimeHours(iso, p.id);
      }
      const roundedH = Math.round(h * 100) / 100;
      const fcast = forecastMonthTotal((mondayISO) => getForecastWeek(p.id, mondayISO), year, month);
      return { person: p, h: roundedH, fcast, delta: forecastDelta(roundedH, fcast) };
    })
    .filter((e) => e.h > 0 || e.delta !== null);
  if (monthTotals.length > 0) {
    const parts = monthTotals
      .map(
        (e) =>
          `<span class="wk-item"${e.delta !== null ? ` title="Prévu ${formatHHMM(e.fcast)}, écart ${signedHHMM(e.delta)}"` : ''}>` +
          `<span class="wk-name" style="color:${e.person.color};">${escapeHTML(e.person.short)}</span>` +
          `<span class="wk-h">${formatHHMM(e.h)}</span>${forecastTagHtml(e.delta)}</span>`
      )
      .join('');
    monthTotalHtml = `<div class="cal-wg-week-ot cal-month-total-bar wk-total"><span class="cal-month-total-lbl">Total du mois</span>${parts}</div>`;
  }
  return monthTotalHtml;
}

function buildWeekGrid(year, month, people) {
  const nbDays = daysInMonth(year, month);
  const firstWD = isoWeekday(new Date(year, month, 1)); // 0=Lun…6=Dim
  const todayISO = fmtISO(today);
  const isASV = people.length > 0 && isASVPerson(people[0].id);

  // Tableau de semaines : chaque semaine = 7 éléments (null = hors mois, ou numéro de jour)
  const weeks = [];
  let week = new Array(firstWD).fill(null);
  for (let d = 1; d <= nbDays; d++) {
    week.push(d);
    if (week.length === 7) {
      weeks.push(week);
      week = [];
    }
  }
  if (week.length > 0) {
    while (week.length < 7) week.push(null);
    weeks.push(week);
  }

  const DAY_LETTERS = ['Lundi', 'Mardi', 'Mercredi', 'Jeudi', 'Vendredi', 'Samedi', isASV ? 'Alertes' : 'Dimanche'];
  const isVetAdmin = !isASV && (store.currentUser?.role === 'admin' || store.currentUser?.role === 'vet');
  const head = `<div class="cal-wg-head"><div class="cal-wg-dh cal-wg-dh-label" aria-hidden="true"></div>${DAY_LETTERS.map(
    (l, i) =>
      `<div class="cal-wg-dh${i >= 5 ? ' cal-wg-dh-we' : ''}" style="grid-column:span ${i === 6 ? 1 : 2}" ${i === 6 && isASV ? 'title="Motif d\'alerte réglementaire"' : ''}>${l}</div>`
  ).join('')}</div>`;

  const labelColHtml = `<div class="cal-wg-label-spacer" aria-hidden="true"></div>`;

  const legendHtml = isASV
    ? ''
    : `<div class="cal-wg-person-legend">
    ${people.map((p) => `<span class="cal-wg-person-tag" style="background:${hexToRgba(p.color, 0.13)};color:${p.color};border-color:${hexToRgba(p.color, 0.4)};">${p.short}</span>`).join('')}
    <span class="cal-wg-status-tag cal-wg-status-absent">Absent</span>
  </div>`;

  const leaveRuns = {};
  // Outil actif : pas de fusion, pour que chaque demi-journée reste cliquable.
  if (!isASV && !activeVetTool()) {
    const buildRun = (runDays, pid) => {
      // Pas de fusion pour une seule demi-journée isolée
      if (runDays.length === 1 && SLOTS.filter((s) => getSlotState(runDays[0], pid, s) === 'absent').length <= 1)
        return;
      const lbl = getSlotLabel(runDays[0], pid, 'M') || getSlotLabel(runDays[0], pid, 'AM') || '';
      const lc = lbl.toLowerCase();
      const isSick = lc === 'maladie' || lc === 'arrêt maladie' || lc === 'arrêt';
      const isRepos = lc === 'repos' || lc === 'repos planifié' || lc === 'non travaillé';
      const decision =
        !isRepos && !isSick && requiresLeaveApproval(pid)
          ? getLeaveDecision(runDays[0], pid, 'M') || getLeaveDecision(runDays[0], pid, 'AM') || 'pending'
          : null;
      const leaveType = isSick ? 'sick' : isRepos ? 'repos' : decision === 'pending' ? 'pending' : 'conge';
      // Label par défaut pour les runs ≥ 2 jours sans label explicite (ex. congés vétérinaires)
      const displayLabel = lbl || (runDays.length >= 2 && leaveType !== 'pending' ? 'Congé' : '');
      runDays.forEach((ri, i) => {
        const d = parseInt(ri.slice(8, 10), 10);
        const dWD = isoWeekday(new Date(year, month, d));
        // isWeekStart : 1er jour du run OU 1er jour ouvré d'une nouvelle semaine calendaire.
        // On compare l'indice de jour de semaine avec celui du jour précédent du run :
        // si inférieur ou égal → on a franchi un weekend, donc nouvelle semaine.
        // Cette logique fonctionne même quand le lundi n'est pas un jour travaillé (ASV).
        const prevD = i > 0 ? parseInt(runDays[i - 1].slice(8, 10), 10) : null;
        const prevWD = prevD !== null ? isoWeekday(new Date(year, month, prevD)) : null;
        const isWeekStart = i === 0 || dWD <= prevWD;
        // Compte les cellules ouvrées du segment jusqu'au franchissement de semaine suivant
        let weekRunLen = 1;
        if (isWeekStart) {
          for (let j = i + 1; j < runDays.length; j++) {
            const jWD = isoWeekday(new Date(year, month, parseInt(runDays[j].slice(8, 10), 10)));
            const prevJWD = isoWeekday(new Date(year, month, parseInt(runDays[j - 1].slice(8, 10), 10)));
            if (jWD <= prevJWD) break; // franchissement de semaine
            weekRunLen++;
          }
        }
        leaveRuns[pid][ri] = {
          pos: runDays.length === 1 ? 'single' : i === 0 ? 'start' : i === runDays.length - 1 ? 'end' : 'mid',
          label: isWeekStart ? displayLabel : '',
          hasLabel: !!displayLabel,
          leaveType,
          weekRunLen,
          isWeekStart,
        };
      });
    };
    // Détermine la "clé de type" d'une journée absente pour détecter les changements de type
    // entre jours consécutifs et éviter de fusionner des types différents (ex. congé + maladie).
    const dayRunType = (iso, pid) => {
      const lbl = (getSlotLabel(iso, pid, 'M') || getSlotLabel(iso, pid, 'AM') || '').toLowerCase().trim();
      if (lbl === 'repos' || lbl === 'repos planifié' || lbl === 'non travaillé') return 'repos';
      if (lbl === 'maladie' || lbl === 'arrêt maladie' || lbl === 'arrêt') return 'sick';
      if (lbl && lbl !== 'congé') return 'lbl:' + lbl;
      if (requiresLeaveApproval(pid))
        return getLeaveDecision(iso, pid, 'M') || getLeaveDecision(iso, pid, 'AM') || 'pending';
      return 'conge';
    };
    people.forEach((p) => {
      leaveRuns[p.id] = {};
      let runDays = [];
      let runType = null;
      for (let d = 1; d <= nbDays; d++) {
        const dt = new Date(year, month, d);
        if (isoWeekday(dt) === 6) continue;
        const di = fmtISO(dt);
        // Une demi-journée de fermeture interrompt la fusion, sinon le bloc la masquerait.
        const halfClosed = !isClinicClosed(di) && SLOTS.some((s) => isClinicSlotClosed(di, s));
        const isAbs =
          !halfClosed && (getSlotState(di, p.id, 'M') === 'absent' || getSlotState(di, p.id, 'AM') === 'absent');
        if (isAbs) {
          const t = dayRunType(di, p.id);
          if (runDays.length > 0 && t !== runType) {
            buildRun(runDays, p.id);
            runDays = [];
          }
          if (!runDays.length) runType = t;
          runDays.push(di);
        } else if (runDays.length) {
          buildRun(runDays, p.id);
          runDays = [];
          runType = null;
        }
      }
      if (runDays.length) buildRun(runDays, p.id);
    });
  }

  // Carte des blocs fusionnés par personne, calculée une fois pour tout le mois (ASV uniquement)
  const personBlockMaps = isASV ? new Map(people.map((p) => [p.id, computeLeaveBlocks(p.id, year, month)])) : null;

  const weekBlocksHtml = weeks
    .map((weekDays) => {
      // Rangée d'en-têtes : jours seulement (sans bandes de personnes)
      const headerCols = weekDays
        .map((day, wd) => {
          if (day === null)
            return `<div class="cal-wg-day cal-wg-day-empty" aria-hidden="true" style="grid-column:span ${wd === 6 ? 1 : 2}"></div>`;
          const date = new Date(year, month, day);
          const iso = fmtISO(date);
          const isSat = wd === 5,
            isSun = wd === 6;
          const hName = holidayName(iso);
          const comment = getDayComment(iso);
          const hasComment = hasDayComment(iso);
          let dayCls = 'cal-wg-day';
          if (isSat || isSun) dayCls += ' cal-wg-day-we';
          if (isSat) dayCls += ' cal-wg-day-sa';
          if (isSun) dayCls += ' cal-wg-day-su';
          if (hName) dayCls += ' cal-wg-day-holiday';
          if (iso === todayISO) dayCls += ' cal-wg-day-today';
          if (hasComment) dayCls += ' cal-wg-day-has-comment';
          const clinicClosed = !isSun && isClinicClosed(iso);
          if (clinicClosed) dayCls += ' cal-wg-day-clinic-closed';
          const earlyClose = !isSun && !clinicClosed ? getClinicEarlyClose(iso) : '';
          if (earlyClose) dayCls += ' cal-wg-day-early-close';
          // Marqueur de commentaire — visible de tous (ASV comprises), en lecture seule
          // quand l'utilisateur n'a pas le droit d'éditer. Rendu uniquement s'il y a
          // un commentaire ; sinon rien.
          const commentFlag = hasComment
            ? `<span class="cal-wg-comment-flag" role="img" aria-label="Commentaire : ${escapeHTML(comment)}" title="${escapeHTML(comment)}">💬<span class="cal-comment-dot" aria-hidden="true"></span></span>`
            : '';
          const toolsHtml = !isSun
            ? `<div class="cal-wg-tools">
        ${isVetAdmin && !clinicClosed ? `<button class="cal-wg-tool-btn${earlyClose ? ' early-close-active' : ''}" data-early-close="${iso}" title="${earlyClose ? `Fermeture anticipée ${earlyClose} — cliquer pour modifier` : 'Définir une fermeture anticipée'}">⏰${earlyClose ? `<span class="early-close-badge">${earlyClose}</span>` : ''}</button>` : ''}
        ${isVetAdmin ? `<button class="cal-wg-tool-btn${hasComment ? ' has-comment' : ''}" data-action="comment" data-date="${iso}" aria-label="Commentaire du ${day}/${month + 1}" title="${hasComment ? escapeHTML(comment) : 'Ajouter un commentaire'}">💬${hasComment ? '<span class="cal-comment-dot" aria-hidden="true"></span>' : ''}</button>` : commentFlag}
      </div>`
            : `<div class="cal-wg-tools">${commentFlag}</div>`;
          const dayHead = `<div class="cal-wg-day-head">
        <div class="cal-wg-daynum">${day}</div>
        ${hName ? `<div class="cal-wg-holiday-name" title="${escapeHTML(hName)}">${escapeHTML(hName)}</div>` : ''}
        ${toolsHtml}
      </div>`;
          // Survol du jour : le texte du commentaire, sans avoir à viser l'icône 💬.
          const dayTitle = hasComment ? ` title="💬 ${escapeHTML(comment)}"` : '';
          return `<div class="${dayCls}" data-date="${iso}"${dayTitle} style="grid-column:span ${isSun ? 1 : 2}">${dayHead}</div>`;
        })
        .join('');

      // Rangées par personne : cellules fusionnées pour les congés (grid-column: span N)
      const sunDay = weekDays[6];
      const sunISO = sunDay !== null ? fmtISO(new Date(year, month, sunDay)) : null;
      let personRowsHtml = '';
      people.forEach((person) => {
        const locked = isMonthSigned(person.id, year, month);
        const noEdit = !_canEditSlot(person.id);
        const blocked = locked || noEdit;
        const blockTitle = locked ? 'Feuille de présence signée — verrouillée' : noEdit ? 'Lecture seule' : '';
        const archived = person.archived === true;
        const plabel = `<div class="cal-wg-plabel${archived ? ' plabel-archived' : ''}" style="background:${hexToRgba(person.color, 0.15)};color:${person.color};border-left:3px solid ${person.color};" title="${escapeHTML(person.short)}">${escapeHTML(person.short)}</div>`;

        let cells = '';
        let wi = 0;
        while (wi < weekDays.length) {
          const day = weekDays[wi];
          const wd = wi;
          if (day === null) {
            cells += `<div class="cal-wg-pstrip-null" aria-hidden="true" style="grid-column:span ${wd === 6 ? 1 : 2}"></div>`;
            wi++;
            continue;
          }
          const date = new Date(year, month, day);
          const iso = fmtISO(date);
          if (wd === 6) {
            // Dimanche
            if (isASV && sunISO) {
              const als = getWeekAlerts(person.id, sunISO);
              cells +=
                als.length > 0
                  ? `<div class="cal-wg-pstrip" data-person="${person.id}" style="grid-column:span 1;min-height:18px;display:flex;align-items:center;justify-content:center;"><button class="week-alert-btn" data-alert-person="${person.id}" data-alerts="${escapeHTML(JSON.stringify(als))}" title="Cliquer pour voir le détail">⚠️ ${als.length}</button></div>`
                  : `<div class="cal-wg-pstrip" data-person="${person.id}" style="grid-column:span 1;min-height:18px;"></div>`;
            } else {
              cells += `<div class="cal-wg-pstrip" data-person="${person.id}" style="grid-column:span 1"></div>`;
            }
            wi++;
            continue;
          }
          if (isASVPerson(person.id) && !isPersonWorkingDay(person.id, date)) {
            cells += `<div class="cal-wg-pstrip${archived ? ' pstrip-archived' : ''}" data-person="${person.id}" style="grid-column:span 2"><div class="cal-wg-half cal-wg-half-nonworking" aria-hidden="true"></div><div class="cal-wg-half cal-wg-half-nonworking" aria-hidden="true"></div></div>`;
            wi++;
            continue;
          }
          // Fusion ASV : blocs contigus calculés par computeLeaveBlocks
          if (isASV) {
            const bi = personBlockMaps?.get(person.id)?.get(iso);
            if (bi?.segmentStart) {
              const lockCls = locked ? ' cal-wg-half-locked' : noEdit ? ' cal-wg-half-readonly' : '';
              const pstripBgCls =
                {
                  repos: ' pstrip-bg-repos',
                  sick: ' pstrip-bg-sick',
                  accident: ' pstrip-bg-accident',
                  pending: ' pstrip-bg-pending',
                  approved: ' pstrip-bg-approved',
                  rejected: ' pstrip-bg-absent',
                }[bi.visualType] ?? '';
              const startSlot = bi.startSlot ?? SLOTS[0];
              const endSlot = bi.endSlot ?? SLOTS[SLOTS.length - 1];
              const spanHalves = bi.spanHalves ?? bi.spanDays * 2;

              // Jour partiel en début (M travaillé, AM absent) : rendre M séparément (1 demi-col)
              if (startSlot !== SLOTS[0]) {
                const slot = SLOTS[0];
                const info = cellRenderInfo(iso, person.id, slot);
                const stateCls = info.stateClass ? ` cal-wg-half-${info.stateClass}` : '';
                cells += `<div class="cal-wg-pstrip${archived ? ' pstrip-archived' : ''}" data-person="${person.id}" style="grid-column:span 1;position:relative"><div class="cal-wg-half${stateCls}${lockCls}" data-date="${iso}" data-person="${person.id}" data-slot="${slot}" ${blocked ? 'data-action="locked"' : ''} style="${info.style || ''}" tabindex="${blocked ? '-1' : '0'}" role="button" title="${escapeHTML(blocked ? blockTitle : info.title || '')}" aria-label="${cellAriaLabel(iso, person.id, slot)}">${info.html || 'Mat.'}</div></div>`;
              }

              // Bloc fusionné couvrant exactement spanHalves demi-colonnes
              const lblTypeCls =
                { repos: ' lbl-repos', sick: ' lbl-sick', accident: ' lbl-accident' }[bi.visualType] ?? '';
              const lbl = bi.label
                ? `<div class="pstrip-leave-label-merged${lblTypeCls}">${escapeHTML(bi.label)}</div>`
                : bi.visualType === 'pending'
                  ? `<div class="pstrip-leave-label-merged"><span class="cell-mark">⏳</span></div>`
                  : bi.visualType === 'approved'
                    ? `<div class="pstrip-leave-label-merged"><span class="cell-mark">✅</span></div>`
                    : '';
              cells += `<div class="cal-wg-pstrip${archived ? ' pstrip-archived' : ''}${pstripBgCls}" data-person="${person.id}" data-erase-date="${iso}" style="grid-column:span ${spanHalves};position:relative">${lbl}</div>`;

              // Jour partiel en fin (M absent, AM travaillé) : rendre AM séparément (1 demi-col)
              if (endSlot !== SLOTS[SLOTS.length - 1]) {
                const endDayNum = weekDays[wi + bi.spanDays - 1];
                if (endDayNum !== null && endDayNum !== undefined) {
                  const endISO = fmtISO(new Date(year, month, endDayNum));
                  const slot = SLOTS[SLOTS.length - 1];
                  const info = cellRenderInfo(endISO, person.id, slot);
                  const stateCls = info.stateClass ? ` cal-wg-half-${info.stateClass}` : '';
                  cells += `<div class="cal-wg-pstrip${archived ? ' pstrip-archived' : ''}" data-person="${person.id}" style="grid-column:span 1;position:relative"><div class="cal-wg-half${stateCls}${lockCls}" data-date="${endISO}" data-person="${person.id}" data-slot="${slot}" ${blocked ? 'data-action="locked"' : ''} style="${info.style || ''}" tabindex="${blocked ? '-1' : '0'}" role="button" title="${escapeHTML(blocked ? blockTitle : info.title || '')}" aria-label="${cellAriaLabel(endISO, person.id, slot)}">${info.html || 'A-m.'}</div></div>`;
                }
              }

              wi += bi.spanDays;
              continue;
            }
            if (bi && !bi.segmentStart) {
              wi++;
              continue;
            }
          }
          const ri = leaveRuns?.[person.id]?.[iso];
          // Cellules non-isWeekStart absorbées dans le span du isWeekStart
          if (ri && !ri.isWeekStart) {
            wi++;
            continue;
          }
          if (ri && ri.isWeekStart) {
            const span = ri.weekRunLen;
            const lockCls = locked ? ' cal-wg-half-locked' : noEdit ? ' cal-wg-half-readonly' : '';
            const pstripBgCls =
              {
                repos: ' pstrip-bg-repos',
                sick: ' pstrip-bg-sick',
                pending: ' pstrip-bg-pending',
                conge: ' pstrip-bg-absent',
              }[ri.leaveType] ?? ' pstrip-bg-absent';

            // Jour partiel en début : M présent → rendre M séparément avant le bloc fusionné
            let spanOffset = 0;
            if (getSlotState(iso, person.id, 'M') !== 'absent') {
              const info = cellRenderInfo(iso, person.id, 'M');
              const stateCls = info.stateClass ? ` cal-wg-half-${info.stateClass}` : '';
              cells += `<div class="cal-wg-pstrip${archived ? ' pstrip-archived' : ''}" data-person="${person.id}" style="grid-column:span 1;position:relative"><div class="cal-wg-half${stateCls}${lockCls}" data-date="${iso}" data-person="${person.id}" data-slot="M" ${blocked ? 'data-action="locked"' : ''} style="${info.style || ''}" tabindex="${blocked ? '-1' : '0'}" role="button" title="${escapeHTML(blocked ? blockTitle : info.title || '')}" aria-label="${cellAriaLabel(iso, person.id, 'M')}">${info.html || 'Mat.'}</div></div>`;
              spanOffset = 1;
            }

            // Jour partiel en fin : AM présent → rendre AM séparément après le bloc fusionné
            let spanTrim = 0;
            let suffixCell = '';
            const lastWI = wi + span - 1;
            const lastDayNum = lastWI < weekDays.length ? weekDays[lastWI] : null;
            const lastIso =
              lastDayNum !== null && lastDayNum !== undefined ? fmtISO(new Date(year, month, lastDayNum)) : null;
            if (lastIso && lastIso !== iso && getSlotState(lastIso, person.id, 'AM') !== 'absent') {
              const info = cellRenderInfo(lastIso, person.id, 'AM');
              const stateCls = info.stateClass ? ` cal-wg-half-${info.stateClass}` : '';
              suffixCell = `<div class="cal-wg-pstrip${archived ? ' pstrip-archived' : ''}" data-person="${person.id}" style="grid-column:span 1;position:relative"><div class="cal-wg-half${stateCls}${lockCls}" data-date="${lastIso}" data-person="${person.id}" data-slot="AM" ${blocked ? 'data-action="locked"' : ''} style="${info.style || ''}" tabindex="${blocked ? '-1' : '0'}" role="button" title="${escapeHTML(blocked ? blockTitle : info.title || '')}" aria-label="${cellAriaLabel(lastIso, person.id, 'AM')}">${info.html || 'A-m.'}</div></div>`;
              spanTrim = 1;
            }

            const lbl = ri.label
              ? `<div class="pstrip-leave-label-merged lbl-${ri.leaveType}">${escapeHTML(ri.label)}</div>`
              : '';
            // Overlay invisible : cible de clic pour la gomme (même chemin que les cases normales)
            const eraseOverlay = blocked
              ? ''
              : `<div class="cal-wg-half" data-date="${iso}" data-person="${person.id}" data-slot="M" data-vet-erase-overlay="1" style="position:absolute;inset:0;background:transparent;color:transparent;z-index:2;" tabindex="-1" aria-hidden="true"></div>`;
            cells += `<div class="cal-wg-pstrip${archived ? ' pstrip-archived' : ''}${pstripBgCls}" data-person="${person.id}" data-erase-date="${iso}" style="grid-column:span ${span * 2 - spanOffset - spanTrim};position:relative">${eraseOverlay}${lbl}</div>`;
            cells += suffixCell;
            wi += span;
            continue;
          }
          // Cellule normale (présent / vide)
          const closureTool = !isASV && activeVetTool() === 'closure';
          const halves = SLOTS.map((slot) => {
            const isClosed = isClinicSlotClosed(iso, slot);
            const info = cellRenderInfo(iso, person.id, slot);
            const lockCls = isClosed
              ? ` cal-wg-half-clinic-closed${closureTool ? ' clinic-closed-editable' : ''}`
              : locked
                ? ' cal-wg-half-locked'
                : noEdit
                  ? ' cal-wg-half-readonly'
                  : '';
            const stateCls = isClosed ? '' : info.stateClass ? ` cal-wg-half-${info.stateClass}` : '';
            const isBlocked = blocked || (isClosed && !closureTool);
            const title = isClosed
              ? `Clinique fermée${closureTool ? ' — cliquer pour rouvrir' : ''}`
              : blocked
                ? blockTitle
                : info.title || '';
            return `<div class="cal-wg-half${stateCls}${lockCls}" data-date="${iso}" data-person="${person.id}" data-slot="${slot}" ${isBlocked ? 'data-action="locked"' : ''} style="${isClosed ? '' : info.style || ''}" tabindex="${isBlocked ? '-1' : '0'}" role="button" title="${escapeHTML(title)}" aria-label="${cellAriaLabel(iso, person.id, slot)}">${isClosed ? '' : info.html || (slot === 'M' ? 'Mat.' : 'A-m.')}</div>`;
          }).join('');
          cells += `<div class="cal-wg-pstrip${archived ? ' pstrip-archived' : ''}" data-person="${person.id}" style="grid-column:span 2">${halves}</div>`;
          wi++;
        }
        personRowsHtml += plabel + cells;
      });

      // Barre heures ASV : toutes les semaines (y compris la dernière sans dimanche dans ce mois)
      let otBarHtml = '';
      if (isASV) {
        const _firstDay = weekDays.find((d) => d !== null);
        otBarHtml = buildWeekTotalBar(people, getWeekMondayDate(new Date(year, month, _firstDay)));
      }

      return `<div class="cal-wg-week-block"><div class="cal-wg-week">${labelColHtml}${headerCols}${personRowsHtml}</div>${otBarHtml}</div>`;
    })
    .join('');

  let monthTotalHtml = '';
  if (isASV) {
    monthTotalHtml = buildMonthTotalBar(people, year, month);
  }

  return `<div class="cal-wg${isASV ? '' : ' cal-wg--vet'}">${head}${legendHtml}${weekBlocksHtml}</div>${monthTotalHtml}`;
}

// ── Notifications de demandes de congé regroupées ──
// Les demandes sont mises en file par ASV et envoyées 30 s après la dernière
// saisie (ou quand on quitte la page) : une seule notification par suite de
// demi-journées consécutives, au lieu d'une par demi-journée.
const LEAVE_NOTIF_DELAY_MS = 30_000;
const _leaveNotifQueue = new Map(); // personId → { short, items: [{ iso, slot, label, late }] }
let _leaveNotifTimer = null;

function queueLeaveNotification(person, slots, label, late) {
  const entry = _leaveNotifQueue.get(person.id) || { short: person.short, items: [] };
  slots.forEach(({ iso, slot }) => {
    entry.items = entry.items.filter((it) => !(it.iso === iso && it.slot === slot));
    entry.items.push({ iso, slot, label: label || '', late: !!late });
  });
  _leaveNotifQueue.set(person.id, entry);
  clearTimeout(_leaveNotifTimer);
  _leaveNotifTimer = setTimeout(flushLeaveNotifications, LEAVE_NOTIF_DELAY_MS);
}

function flushLeaveNotifications() {
  clearTimeout(_leaveNotifTimer);
  _leaveNotifTimer = null;
  if (typeof triggerPushNotification !== 'function') return _leaveNotifQueue.clear();
  _leaveNotifQueue.forEach(({ short, items }) => {
    mergeHalfDayRanges(items).forEach((range) => {
      const inRange = items.filter((it) => {
        const k = `${it.iso}|${it.slot === 'M' ? 0 : 1}`;
        return (
          k >= `${range.from.iso}|${range.from.slot === 'M' ? 0 : 1}` &&
          k <= `${range.to.iso}|${range.to.slot === 'M' ? 0 : 1}`
        );
      });
      const labels = [...new Set(inRange.map((it) => it.label).filter(Boolean))];
      const late = inRange.some((it) => it.late);
      triggerPushNotification({
        type: 'leave_request',
        title: late ? '⚠️ Demande de congé hors délai' : 'Nouvelle demande de congé',
        body: `${short} — ${formatHalfDayRange(range, formatFR)}${labels.length ? ' · ' + labels.join(', ') : ''}${late ? ' — hors délai 15j' : ''}`,
        targetUsers: ['david', 'stephane'],
        data: { type: 'leave_request' },
      });
    });
  });
  _leaveNotifQueue.clear();
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden' && _leaveNotifQueue.size) flushLeaveNotifications();
});
window.addEventListener('pagehide', () => {
  if (_leaveNotifQueue.size) flushLeaveNotifications();
});

// Pastille « prév. ±XhYY » : écart réalisé − prévisionnel d'un total d'heures ASV.
function forecastTagHtml(delta) {
  if (delta === null) return '';
  const cls = delta === 0 ? 'wk-tag-eq' : delta > 0 ? 'wk-tag-plus' : 'wk-tag-minus';
  return `<span class="wk-tag ${cls}">prév. ${signedHHMM(delta)}</span>`;
}

function buildCalendarGrid(viewKey) {
  const cfg = store.CAL_VIEWS[viewKey];
  const month = cfg.navState.month;
  return buildWeekGrid(cfg.year, month, cfg.people);
}

function buildLegendColors(people = PEOPLE) {
  const hasASV = people.some((p) => isASVPerson(p.id));
  return `
    <div class="legend-row">
      ${
        hasASV
          ? `
        <div class="legend-item"><span class="legend-swatch" style="background:var(--color-opening);border:1.5px solid var(--color-opening-border)"></span><strong>O</strong> — Ouverture (Mat. 8h30→13h | A-m. 15h→19h)</div>
        <div class="legend-item"><span class="legend-swatch" style="background:var(--color-closing);border:1.5px solid var(--color-closing-border)"></span><strong>F</strong> — Fermeture (Mat. 9h→13h | A-m. 15h→19h15)</div>
        <div class="legend-item"><span class="legend-swatch" style="background:var(--color-demi);border:1.5px solid var(--color-demi-border)"></span><strong>D</strong> — Demi-journée (Mat. 9h→13h | A-m. 15h→19h)</div>
        <div class="legend-item"><span class="legend-swatch" style="background:var(--color-sick);border:1.5px solid var(--color-sick-border)"></span>Arrêt maladie 🤒</div>
        <div class="legend-item"><span class="legend-swatch" style="background:var(--color-accident);border:1.5px solid var(--color-accident-border)"></span>Accident du travail 🤕</div>
        <div class="legend-item"><span class="legend-swatch" style="background:var(--color-absent);border:1.5px solid var(--color-absent-border)"></span>Congé validé ✅</div>
        <div class="legend-item"><span class="legend-swatch" style="background:var(--color-leave-pending);border:1.5px solid var(--color-leave-pending-border)"></span>Congé en attente ⏳</div>
        <div class="legend-item"><span class="legend-swatch" style="background:var(--color-leave-rejected);border:1.5px solid var(--color-leave-rejected-border)"></span>Congé refusé ⚠️</div>
      `
          : `
        ${people
          .map(
            (p) => `
          <div class="legend-item"><span class="legend-swatch" style="background:${p.present.bg};border:1.5px solid ${p.present.border}"></span>${p.short} — présent</div>
        `
          )
          .join('')}
        <div class="legend-item"><span class="legend-swatch" style="background:var(--color-absent);border:1.5px solid var(--color-absent-border)"></span>Absent</div>
        <div class="legend-item"><span class="legend-swatch" style="background:var(--color-medical);border:1.5px solid var(--color-medical-border)"></span>Visite médicale 🏥</div>
      `
      }
      <div class="legend-item"><span class="legend-swatch" style="background:var(--color-holiday);border:1.5px solid var(--color-holiday)"></span>Jour férié</div>
      <div class="legend-item"><span class="legend-swatch" style="background:var(--color-sunday);border:1.5px solid var(--color-border)"></span>${hasASV ? 'Dimanche — Alertes semaine' : 'Dimanche (fermé)'}</div>
    </div>
  `;
}

function buildLegend(people = PEOPLE) {
  const hasASV = people.some((p) => isASVPerson(p.id));
  return buildLegendToggle(`
      ${buildLegendColors(people)}
      <div class="legend-row">
        ${
          hasASV
            ? `
          <span class="legend-help-item">🎨 Choisir un <strong>outil</strong> dans la barre ci-dessus puis <strong>cliquer/glisser</strong> les cases</span>
          <span class="legend-help-item">🧹 <strong>Gomme</strong> : efface une case (retour à l'état vide)</span>
          <span class="legend-help-item">🔵 <strong>Congé</strong> : ouvre une demande soumise aux vétérinaires</span>
          <span class="legend-help-item">👆 <strong>Clic droit</strong> (ou appui long) : saisie directe du motif</span>
        `
            : `
          <span class="legend-help-item">🖱️ <strong>Clic</strong> sur une case : fait défiler Vide → Présent → Absent</span>
          <span class="legend-help-item">↔️ <strong>Glisser</strong> le clic sur plusieurs cases : les remplit toutes d'un coup</span>
          <span class="legend-help-item">👆 <strong>Clic droit</strong> (ou appui long) sur une case : ouvre la saisie d'un motif d'absence</span>
          <span class="legend-help-item">🎨 <strong>Outils</strong> Présence / Absence : posent directement l'état choisi ; recliquer sur l'outil pour le désactiver</span>
          <span class="legend-help-item">🏥 <strong>Clinique fermée</strong> : ferme la demi-journée pour tous et efface les saisies vétérinaires ; recliquer sur la case pour rouvrir</span>
          <span class="legend-help-item">⏰ <strong>Fin anticipée</strong> : définit une heure de fermeture anticipée (réduit les heures ASV)</span>
          <span class="legend-help-item">💬 <strong>Note</strong> : ajoute un commentaire sur le jour — une pastille rouge signale les jours commentés, le texte s'affiche au survol</span>
        `
        }
      </div>
  `);
}

function buildSignaturePanelHtml(viewKey) {
  const cfg = store.CAL_VIEWS[viewKey];
  if (viewKey !== 'asv-current') return '';
  if (!isFeatureEnabled(store.DATA.slots, FEATURE_ESIGNATURE)) return '';
  const month = cfg.navState.month;
  const monthLabel = `${MONTH_NAMES[month]} ${cfg.year}`;
  return `
    <div class="card signature-panel" style="margin-top:16px;">
      <h3 style="font-size:14px;margin-bottom:10px;">✍️ Feuille de présence — ${monthLabel}</h3>
      <div class="signature-panel-rows">
        ${cfg.people
          .map((p) => {
            const detail = getSignatureDetail(p.id, cfg.year, month);
            const signedNote = detail
              ? (() => {
                  const signedDate = new Date(detail.signedAt).toLocaleDateString('fr-FR', {
                    day: 'numeric',
                    month: 'long',
                    year: 'numeric',
                  });
                  return `<span class="text-muted" style="font-size:12.5px;">✅ Signé par ${escapeHTML(detail.signedName)} le ${signedDate}</span>`;
                })()
              : '';
            const isOwn = store.currentUser?.person_id === p.id && store.currentUser?.role === 'asv';
            const isAdminOrVet = store.currentUser?.role === 'admin' || store.currentUser?.role === 'vet';
            const asvPendingNote =
              isOwn && !detail
                ? `<span class="text-muted" style="font-size:12px;font-style:italic;">La signature s'effectue via le lien envoyé par email par le vétérinaire.</span>`
                : '';
            const adminBtn =
              isAdminOrVet && !detail
                ? `<button type="button" class="btn" data-admin-request-sign="${p.id}" style="font-size:12.5px;padding:6px 12px;">📧 Demander la signature</button>`
                : '';
            return `<div class="signature-row">
            <span style="color:${p.color};font-weight:700;">${escapeHTML(p.short)}</span>
            ${signedNote}
            ${asvPendingNote}${adminBtn}
          </div>`;
          })
          .join('')}
      </div>
      <p class="text-muted" style="font-size:11px;margin-top:10px;">Une fois signé, le mois est verrouillé pour la personne concernée. Un vétérinaire peut annuler une signature depuis le Tableau de bord si une correction est nécessaire.</p>
    </div>
  `;
}

function buildPrintSignatureStatusHtml(viewKey) {
  const cfg = store.CAL_VIEWS[viewKey];
  if (viewKey !== 'asv-current') return '';
  if (!isFeatureEnabled(store.DATA.slots, FEATURE_ESIGNATURE)) return '';
  const month = cfg.navState.month;
  const parts = cfg.people.map((p) => {
    const detail = getSignatureDetail(p.id, cfg.year, month);
    if (!detail) return `${escapeHTML(p.short)} : non signé`;
    const signedDate = new Date(detail.signedAt).toLocaleDateString('fr-FR', {
      day: 'numeric',
      month: 'long',
      year: 'numeric',
    });
    return `${escapeHTML(p.short)} : signé par ${escapeHTML(detail.signedName)} le ${signedDate}`;
  });
  return `<p class="print-signature-status">✍️ ${parts.join('&nbsp;&nbsp;—&nbsp;&nbsp;')}</p>`;
}

async function adminRequestSignature(viewKey, personId) {
  const cfg = store.CAL_VIEWS[viewKey];
  const month = cfg.navState.month;
  const btn = document.querySelector(`[data-admin-request-sign="${personId}"]`);
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Envoi…';
  }
  try {
    const res = await fetch(`${SUPABASE_FUNCTIONS_URL}request-signature`, {
      method: 'POST',
      headers: supabaseHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        year: cfg.year,
        month,
        person_id: personId,
      }),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || 'Erreur inconnue');
    const person = personOf(personId);
    if (data.email_sent) {
      showToast(`Email de signature envoyé à ${person.short}`, '📧');
      renderCalendarView(viewKey);
    } else {
      openSigningLinkModal(data.signing_link, person.short, data.email_error);
      renderCalendarView(viewKey);
    }
  } catch (e) {
    showToast(`Échec — ${e.message || 'erreur réseau'}`, '❌');
    if (btn) {
      btn.disabled = false;
      btn.textContent = '📧 Demander la signature';
    }
  }
}

async function requestSignatureEmail(viewKey, personId) {
  const cfg = store.CAL_VIEWS[viewKey];
  const month = cfg.navState.month;
  const btn = document.querySelector(`[data-sign-person="${personId}"]`);
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Envoi…';
  }
  try {
    const res = await fetch(`${SUPABASE_FUNCTIONS_URL}request-signature`, {
      method: 'POST',
      headers: supabaseHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        year: cfg.year,
        month,
      }),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || 'Erreur inconnue');
    if (data.email_sent) {
      showToast(`Email de signature envoyé à ${store.currentUser.email}`, '📧');
      renderCalendarView(viewKey);
    } else {
      // Resend ne peut pas envoyer à cet email (plan gratuit) — afficher le lien à copier
      openSigningLinkModal(data.signing_link, store.currentUser.email);
      renderCalendarView(viewKey);
    }
  } catch (e) {
    showToast(`Échec — ${e.message || 'erreur réseau'}`, '❌');
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Signer ma feuille de présence';
    }
  }
}

function openEarlyClosePopover(iso, viewKey) {
  const backdrop = document.getElementById('popover-backdrop');
  const box = document.getElementById('popover-box');
  const current = getClinicEarlyClose(iso);
  // eslint-disable-next-line no-unsanitized/property
  box.innerHTML = `
    <h4>⏰ Fermeture anticipée<br><span class="text-muted" style="font-weight:500;font-size:12px;">${formatFR(iso)}</span></h4>
    <p class="text-muted" style="font-size:12px;margin-bottom:12px;">La clinique ferme plus tôt que d'habitude. Saisissez l'heure de fermeture.</p>
    <label style="font-size:13px;font-weight:600;display:block;margin-bottom:6px;">Heure de fermeture</label>
    <input type="time" id="early-close-time" value="${escapeHTML(current)}" style="padding:8px 10px;border:1px solid var(--color-border);border-radius:6px;font-family:inherit;font-size:14px;width:140px;">
    <div class="popover-actions" style="margin-top:16px;">
      ${current ? `<button class="btn btn-sm btn-danger" id="early-close-remove">Supprimer</button>` : ''}
      <button class="btn" id="popover-cancel">Annuler</button>
      <button class="btn btn-primary" id="popover-save">Enregistrer</button>
    </div>
  `;
  backdrop.classList.add('open');
  const close = () => backdrop.classList.remove('open');
  box.querySelector('#popover-cancel').onclick = close;
  box.querySelector('#popover-save').onclick = () => {
    const t = box.querySelector('#early-close-time').value;
    setClinicEarlyClose(iso, t);
    _saveData();
    renderCalendarView(viewKey);
    close();
  };
  const removeBtn = box.querySelector('#early-close-remove');
  if (removeBtn)
    removeBtn.onclick = () => {
      setClinicEarlyClose(iso, '');
      _saveData();
      renderCalendarView(viewKey);
      close();
    };
  backdrop.onclick = (e) => {
    if (e.target === backdrop) close();
  };
}

function renderCalendarView(viewKey) {
  const cfg = store.CAL_VIEWS[viewKey];
  const container = document.getElementById(cfg.containerId);
  if (!container || !cfg) return;
  // eslint-disable-next-line no-unsanitized/property
  container.innerHTML = `
    ${
      usesPhoneList(viewKey)
        ? buildPhoneList(viewKey)
        : `${buildCalendarToolbar(viewKey)}
    ${buildCalendarGrid(viewKey)}`
    }
    ${buildPrintSignatureStatusHtml(viewKey)}
    ${buildLegend(cfg.people)}
    ${buildSignaturePanelHtml(viewKey)}
  `;
  container.querySelectorAll('[data-sign-person]').forEach((btn) => {
    btn.onclick = () => requestSignatureEmail(viewKey, btn.dataset.signPerson);
  });
  container.querySelectorAll('[data-admin-request-sign]').forEach((btn) => {
    btn.onclick = () => adminRequestSignature(viewKey, btn.dataset.adminRequestSign);
  });
  if (!viewKey.startsWith('asv') && (store.currentUser?.role === 'admin' || store.currentUser?.role === 'vet')) {
    container.querySelectorAll('[data-early-close]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const iso = btn.dataset.earlyClose;
        openEarlyClosePopover(iso, viewKey);
      });
    });
    const { year, navState } = cfg;
    const mnth = navState.month;
    const closeAllBtn = container.querySelector('#close-all-sats');
    const openAllBtn = container.querySelector('#open-all-sats');
    if (closeAllBtn)
      closeAllBtn.addEventListener('click', () => {
        const nb = daysInMonth(year, mnth);
        for (let d = 1; d <= nb; d++) {
          const dt = new Date(year, mnth, d);
          if (dt.getDay() === 6) {
            const isoD = fmtISO(dt);
            setClinicClosed(isoD, true);
            clearDayAllPeople(isoD);
          }
        }
        _saveData();
        renderCalendarView(viewKey);
      });
    if (openAllBtn)
      openAllBtn.addEventListener('click', () => {
        const nb = daysInMonth(year, mnth);
        for (let d = 1; d <= nb; d++) {
          const dt = new Date(year, mnth, d);
          if (dt.getDay() === 6) setClinicClosed(fmtISO(dt), false);
        }
        _saveData();
        renderCalendarView(viewKey);
      });
  }
}

function calViewKeyOfEventTarget(target) {
  const section = target.closest('[data-cal-view]');
  return section ? section.dataset.calView : null;
}

function cycleCellAndSave(cell) {
  const { date: iso, person: personId, slot } = cell.dataset;
  if (refuseIfClosed(iso, slot)) return;
  _snapshotBeforeChange();
  const next = cycleState(getSlotState(iso, personId, slot));
  setSlotState(iso, personId, slot, next);
  updateHalfDOM(cell);
  _saveData();
}

let dragCtx = null;
let lastTouchAt = 0;
let longPressOpened = false; // l'appui en cours vient d'ouvrir une fenêtre
// Jeu d'outils réduit du vétérinaire salarié (pas de postes O/F/D : le
// calendrier vétérinaire ne fait pas de suivi horaire).
const VET_EMPLOYE_PAINT_MODES = ['presence', 'conge', 'maladie', 'accident', 'erase'];

let mergedLPCtx = null; // long-press sur blocs fusionnés (VET overlay ou ASV pstrip)

// Ferme ou rouvre une demi-journée. Fermer efface les saisies vétérinaires du
// créneau ; les plannings ASV (heures) ne sont pas modifiés.
function paintClosure(iso, slot, closed) {
  if (isClinicSlotClosed(iso, slot) === closed) return;
  setClinicSlotClosed(iso, slot, closed);
  if (closed) {
    PEOPLE.forEach((p) => {
      setSlotState(iso, p.id, slot, 'empty');
      setChangeDecision(iso, p.id, slot, null);
    });
    if (isClinicClosed(iso)) setClinicEarlyClose(iso, '');
  }
}

function startDrag(cell, isTouch = false) {
  const { date: iso, person: personId, slot } = cell.dataset;
  const isASVDrag = _getCurrentView() === 'asv' && isASVPerson(personId);
  // Le vétérinaire salarié peint sur le calendrier vétérinaire avec son jeu
  // d'outils réduit. Pour tous les autres rôles, le comportement est inchangé.
  const isVetEmployeDrag =
    store.currentUser?.role === 'vet_employe' && _getCurrentView() === 'vets' && isVetPerson(personId);
  const isToolDrag = isASVDrag || isVetEmployeDrag;
  // Associés : outil du calendrier vétérinaire, ou clic cyclique si aucun.
  const isVetPartnerDrag = isVetPartnerTools() && isVetPerson(personId);
  const vetTool = isVetPartnerDrag ? activeVetTool() : null;
  if (vetTool !== 'closure' && refuseIfClosed(iso, slot)) return;
  // Lot 6 : bloquer les modifications ASV sur un mois clôturé, sauf pour un
  // associé (save-planning les lui accepte, et les refuse à tout autre).
  if (isASVDrag && !isCurrentUserPartner()) {
    const [isoYear, isoMo] = iso.split('-').map(Number);
    if (isMonthClosed(isoYear, isoMo - 1)) {
      showToast('Ce mois est clôturé — modifications ASV bloquées', '🔒');
      return;
    }
  }
  _snapshotBeforeChange();
  let paintValue;
  if (vetTool === 'closure') {
    paintValue = isClinicSlotClosed(iso, slot) ? 'open' : 'closed';
  } else if (vetTool) {
    paintValue = vetTool === 'presence' ? 'present' : 'absent';
    // Liste mobile : retoucher une case déjà remplie par cet outil l'efface.
    if (cell.closest('.vw-list') && getSlotState(iso, personId, slot) === paintValue) paintValue = 'empty';
  } else if (
    isToolDrag &&
    (store.calMonthPaintMode === 'opening' ||
      store.calMonthPaintMode === 'closing' ||
      store.calMonthPaintMode === 'demi' ||
      store.calMonthPaintMode === 'presence')
  ) {
    paintValue = 'present';
    // Liste mobile : retoucher un poste avec le même outil l'efface (comme la gomme).
    const shift = { opening: 'O', closing: 'F', demi: 'D' }[store.calMonthPaintMode];
    if (
      isASVDrag &&
      shift &&
      cell.closest('.vw-list') &&
      getSlotState(iso, personId, slot) === 'present' &&
      getSlotShiftType(iso, personId, slot) === shift
    )
      paintValue = 'empty';
  } else if (
    isToolDrag &&
    (store.calMonthPaintMode === 'conge' ||
      store.calMonthPaintMode === 'maladie' ||
      store.calMonthPaintMode === 'accident')
  ) {
    paintValue = 'absent';
  } else if (isToolDrag && store.calMonthPaintMode === 'erase') {
    paintValue = 'empty';
  } else {
    paintValue = cycleState(getSlotState(iso, personId, slot));
  }
  dragCtx = {
    startCell: cell,
    paintValue,
    personId,
    moved: false,
    cancelled: false,
    touched: new Set(),
    viewKey: calViewKeyOfEventTarget(cell),
    inList: !!cell.closest('.vw-list'),
    // La gomme choisie côté ASV ne s'applique pas au calendrier vétérinaire.
    paintMode: isVetPartnerDrag
      ? vetTool
      : isToolDrag || store.calMonthPaintMode === 'erase'
        ? store.calMonthPaintMode
        : null,
    isTouch,
    vetTool,
    longPressTimer: setTimeout(() => {
      // Fermeture : l'appui long ne doit pas ouvrir la saisie d'un motif d'absence.
      if (dragCtx?.paintMode === 'closure') return;
      if (dragCtx && !dragCtx.moved) {
        dragCtx.cancelled = true;
        longPressOpened = isTouch;
        openAbsenceLabelPopover(cell, true);
        dragCtx = null;
      }
    }, 480),
  };
}

function applyPaint(cell, value) {
  const { date: iso, person: personId, slot } = cell.dataset;
  if (dragCtx.paintMode === 'closure') {
    paintClosure(iso, slot, value === 'closed');
    dragCtx.touched.add(`${iso}|clinic|${slot}`);
    cell
      .closest('[data-cal-view]')
      ?.querySelectorAll(`.cal-wg-half[data-date="${iso}"][data-slot="${slot}"]`)
      .forEach(updateHalfDOM);
    return;
  }
  if (isClinicSlotClosed(iso, slot)) return;
  // Outil congé : ne jamais écraser un arrêt maladie ou un accident du travail déjà posé
  if (dragCtx.paintMode === 'conge') {
    const lc = getSlotLabel(iso, personId, slot).toLowerCase().trim();
    if (
      lc === 'maladie' ||
      lc === 'arrêt maladie' ||
      lc === 'arrêt' ||
      lc === 'accident du travail' ||
      lc === 'accident'
    )
      return;
  }
  // Ouverture uniquement le matin, Fermeture uniquement l'après-midi (tous jours, toutes ASV).
  const paintShift = dragCtx.paintMode === 'opening' ? 'O' : dragCtx.paintMode === 'closing' ? 'F' : null;
  if (paintShift && !isShiftAllowedOnSlot(paintShift, slot)) {
    if (!dragCtx.shiftWarned) {
      dragCtx.shiftWarned = true;
      showToast(SHIFT_SLOT_MESSAGE, '⛔');
    }
    cell.classList.add('cal-wg-half-refused');
    setTimeout(() => cell.classList.remove('cal-wg-half-refused'), 900);
    return;
  }
  dragCtx.touched.add(`${iso}|${personId}|${slot}`);
  const listErase = dragCtx.inList && value === 'empty' && dragCtx.paintMode && dragCtx.paintMode !== 'erase';
  if (listErase) {
    eraseSingleSlot(personId, iso, slot);
  } else if (dragCtx.paintMode === 'opening') {
    setSlotState(iso, personId, slot, 'present');
    setSlotShiftType(iso, personId, slot, 'O');
    store.DATA.slots[shiftTypeKey(iso, personId)] = 'O'; // compat getDayNominal (Lot 2)
  } else if (dragCtx.paintMode === 'closing') {
    setSlotState(iso, personId, slot, 'present');
    setSlotShiftType(iso, personId, slot, 'F');
    store.DATA.slots[shiftTypeKey(iso, personId)] = 'F'; // compat getDayNominal (Lot 2)
  } else if (dragCtx.paintMode === 'demi') {
    setSlotState(iso, personId, slot, 'present');
    setSlotShiftType(iso, personId, slot, 'D');
  } else if (dragCtx.paintMode === 'presence') {
    // Vétérinaire salarié : simple jour travaillé, sans type de poste — le
    // calendrier vétérinaire ne fait pas de suivi horaire. Case vide = repos.
    setSlotState(iso, personId, slot, 'present');
  } else if (dragCtx.paintMode === 'maladie') {
    setSlotState(iso, personId, slot, 'absent');
    setSlotLabel(iso, personId, slot, 'Arrêt maladie');
    setLeaveDecision(iso, personId, slot, null); // pas d'approbation requise
  } else if (dragCtx.paintMode === 'accident') {
    setSlotState(iso, personId, slot, 'absent');
    setSlotLabel(iso, personId, slot, 'Accident du travail');
    setLeaveDecision(iso, personId, slot, null); // pas d'approbation requise
  } else if (dragCtx.paintMode === 'erase') {
    const cellState = getSlotState(iso, personId, slot);
    if (cellState === 'present') {
      // O/F/D → effacer uniquement cette demi-journée
      eraseSingleSlot(personId, iso, slot);
    } else if (cellState === 'absent') {
      const lbl = getSlotLabel(iso, personId, slot).toLowerCase();
      if (lbl.includes('maladie') || lbl.includes('arrêt') || lbl.includes('accident')) {
        // Maladie/accident → pas de fusion, case par case
        eraseSingleSlot(personId, iso, slot);
      } else {
        // Congé → peut être fusionné → effacer tout le run contigu
        eraseFullRun(personId, iso);
      }
    }
    dragCtx.touched.add(`${iso}|${personId}|erase`);
  } else {
    setSlotState(iso, personId, slot, value);
  }
  // Vue mensuelle ASV : toute modification dans les 14 prochains jours → approbation vétérinaire
  if (
    !listErase &&
    dragCtx.paintMode &&
    dragCtx.paintMode !== 'erase' &&
    dragCtx.paintMode !== 'maladie' &&
    dragCtx.paintMode !== 'accident' &&
    isASVPerson(personId) &&
    isWithinNextTwoWeeks(iso)
  ) {
    setChangeDecision(iso, personId, slot, 'pending');
  }
  updateHalfDOM(cell);
}

function enterDragCell(cell) {
  if (!dragCtx || dragCtx.cancelled) return;
  dragCtx.moved = true;
  clearTimeout(dragCtx.longPressTimer);
  // Fermeture au doigt : un appui par case, jamais en faisant défiler la page.
  if (dragCtx.paintMode === 'closure' && dragCtx.isTouch) {
    dragCtx.cancelled = true;
    return;
  }
  // On ignore les cases de l'autre collaborateur : seul celui sélectionné au clic initial
  // peut être peint/fusionné pendant ce glisser.
  if (cell.dataset.person !== dragCtx.personId) return;
  // La case de départ ne reçoit pas de mouseover : avec un outil vétérinaire, la peindre aussi.
  if (dragCtx.vetTool && dragCtx.touched.size === 0) applyPaint(dragCtx.startCell, dragCtx.paintValue);
  applyPaint(cell, dragCtx.paintValue);
}

function endDrag() {
  if (!dragCtx) return;
  clearTimeout(dragCtx.longPressTimer);
  if (!dragCtx.cancelled) {
    if (!dragCtx.moved) applyPaint(dragCtx.startCell, dragCtx.paintValue);
    if (dragCtx.touched.size > 0) {
      _saveData();
      if (dragCtx.viewKey) renderCalendarView(dragCtx.viewKey);
      // Congé uniquement : soumettre aux vétérinaires pour validation
      if (dragCtx.paintMode === 'conge') {
        const slotsArr = Array.from(dragCtx.touched).map((k) => {
          const [iso2, _pid2, slot2] = k.split('|');
          return { iso: iso2, slot: slot2 };
        });
        const pid2 = dragCtx.personId;
        const vk = dragCtx.viewKey;
        setTimeout(() => openAbsenceRangePopover(slotsArr, pid2, vk), 50);
      }
      // Maladie : notification info aux vétérinaires (sans approbation)
      if (dragCtx.paintMode === 'maladie') {
        const person = personOf(dragCtx.personId);
        showToast(
          `Arrêt maladie de ${person?.short || dragCtx.personId} enregistré — les vétérinaires seront notifiés`,
          '🤒'
        );
      }
    }
  }
  dragCtx = null;
}

function openAbsenceLabelPopover(cell, forceAbsent) {
  const { date: iso, person: personId, slot } = cell.dataset;
  const viewKey = calViewKeyOfEventTarget(cell);
  const person = personOf(personId);
  if (refuseIfClosed(iso, slot)) return;
  _snapshotBeforeChange();
  if (forceAbsent && getSlotState(iso, personId, slot) !== 'absent') {
    setSlotState(iso, personId, slot, 'absent');
    updateHalfDOM(cell);
    _saveData(false);
  }
  const currentLabel = getSlotLabel(iso, personId, slot);
  const isASV = requiresLeaveApproval(personId);
  const backdrop = document.getElementById('popover-backdrop');
  const box = document.getElementById('popover-box');
  const quickTags = ['Vacances', 'Formation', 'Congrès', 'Maladie', 'RTT', 'Rendez-vous médical'];
  // eslint-disable-next-line no-unsanitized/property
  box.innerHTML = `
    <h4>${isASV ? 'Demande de congé' : "Motif d'absence"} — ${person.short}, ${SLOT_LABELS[slot]}<br><span class="text-muted" style="font-weight:500;font-size:12px;">${formatFR(iso)}</span></h4>
    ${isASV ? `<p class="text-muted" style="font-size:12px;margin:-4px 0 12px;">Sera soumise aux vétérinaires pour validation.</p>` : ''}
    ${
      isASV
        ? `<div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-bottom:10px;">
      <button type="button" id="popover-sick" style="padding:7px 4px;border:2px solid var(--color-sick-border);background:var(--color-sick);color:var(--color-sick-text);border-radius:var(--radius-btn);font-size:12px;font-weight:700;cursor:pointer;">🤒 Arrêt maladie</button>
      <button type="button" id="popover-accident" style="padding:7px 4px;border:2px solid var(--color-accident-border);background:var(--color-accident);color:var(--color-accident-text);border-radius:var(--radius-btn);font-size:12px;font-weight:700;cursor:pointer;">🤕 Accident du travail</button>
    </div>`
        : ''
    }
    <div class="popover-quicktags">
      ${quickTags.map((t) => `<button type="button" class="quicktag" data-tag="${escapeHTML(t)}">${t}</button>`).join('')}
    </div>
    <input type="text" id="absence-label-input" placeholder="Motif (ex. SKI TIGNES, GRÈCE...)" value="${escapeHTML(currentLabel)}" maxlength="40">
    <div class="popover-actions">
      <button class="btn" id="popover-cancel">Annuler</button>
      <button class="btn btn-primary" id="popover-save">${isASV ? 'Soumettre la demande' : 'Enregistrer'}</button>
    </div>
  `;
  backdrop.classList.add('open');
  const input = box.querySelector('#absence-label-input');
  input.focus();
  input.select();
  box.querySelectorAll('.quicktag').forEach((tag) => {
    tag.addEventListener('click', () => {
      input.value = tag.dataset.tag;
      input.focus();
    });
  });
  const close = () => backdrop.classList.remove('open');
  if (isASV) {
    box.querySelector('#popover-sick').onclick = () => {
      setSlotLabel(iso, personId, slot, 'Maladie');
      propagateLabelAcrossSunday(personId, [{ iso, slot }], 'Maladie');
      _saveData();
      if (viewKey) renderCalendarView(viewKey);
      close();
    };
    box.querySelector('#popover-accident').onclick = () => {
      setSlotLabel(iso, personId, slot, 'Accident du travail');
      setLeaveDecision(iso, personId, slot, null);
      propagateLabelAcrossSunday(personId, [{ iso, slot }], 'Accident du travail');
      _saveData();
      if (viewKey) renderCalendarView(viewKey);
      close();
    };
  }
  box.querySelector('#popover-cancel').onclick = close;
  box.querySelector('#popover-save').onclick = () => {
    const label = input.value.trim();
    // Alerte si modification de planning à moins de 15 jours (congé soumis tardivement)
    const daysBeforeDate = Math.ceil((new Date(iso + 'T00:00:00') - today) / 86400000);
    const isLateRequest = isASV && daysBeforeDate >= 0 && daysBeforeDate < 15;
    if (isLateRequest) showToast(`Modification à ${daysBeforeDate}j — délai réglementaire 15j non respecté`, '⚠️');
    setSlotLabel(iso, personId, slot, label);
    propagateLabelAcrossSunday(personId, [{ iso, slot }], label);
    _saveData();
    if (isASV) queueLeaveNotification(person, [{ iso, slot }], label, isLateRequest);
    if (viewKey) renderCalendarView(viewKey);
    close();
  };
  backdrop.onclick = (e) => {
    if (e.target === backdrop) close();
  };
}

function openAbsenceRangePopover(slots, personId, viewKey) {
  const person = personOf(personId);
  const isASV = requiresLeaveApproval(personId);
  const currentLabel = getSlotLabel(slots[0].iso, personId, slots[0].slot);
  const backdrop = document.getElementById('popover-backdrop');
  const box = document.getElementById('popover-box');
  const quickTags = ['Vacances', 'Formation', 'Congrès', 'Maladie', 'RTT', 'Rendez-vous médical'];
  const fromTxt = formatFR(slots[0].iso);
  const toTxt = formatFR(slots[slots.length - 1].iso);
  // eslint-disable-next-line no-unsanitized/property
  box.innerHTML = `
    <h4>${isASV ? 'Demande de congé' : "Motif d'absence"} — ${person.short}<br><span class="text-muted" style="font-weight:500;font-size:12px;">${fromTxt}${slots.length > 1 ? ' → ' + toTxt : ''}</span></h4>
    ${isASV ? `<p class="text-muted" style="font-size:12px;margin:-4px 0 12px;">Sera soumise aux vétérinaires pour validation.</p>` : ''}
    <div class="popover-quicktags">
      ${quickTags.map((t) => `<button type="button" class="quicktag" data-tag="${escapeHTML(t)}">${t}</button>`).join('')}
    </div>
    <input type="text" id="absence-label-input" placeholder="Motif (ex. SKI TIGNES, GRÈCE...)" value="${escapeHTML(currentLabel)}" maxlength="40">
    ${slots.length > 1 ? `<button type="button" class="btn btn-sm popover-split-btn" id="popover-split">🔓 Défusionner et vider ces ${slots.length} demi-journées</button>` : ''}
    <div class="popover-actions">
      <button class="btn btn-danger" id="popover-clear">Effacer</button>
      <button class="btn" id="popover-cancel">Annuler</button>
      <button class="btn btn-primary" id="popover-save">${isASV ? 'Soumettre la demande' : 'Enregistrer'}</button>
    </div>
  `;
  backdrop.classList.add('open');
  const input = box.querySelector('#absence-label-input');
  input.focus();
  input.select();
  box.querySelectorAll('.quicktag').forEach((tag) => {
    tag.addEventListener('click', () => {
      input.value = tag.dataset.tag;
      input.focus();
    });
  });
  const close = () => backdrop.classList.remove('open');
  box.querySelector('#popover-cancel').onclick = close;
  box.querySelector('#popover-clear').onclick = () => {
    _snapshotBeforeChange();
    slots.forEach(({ iso, slot }) => setSlotState(iso, personId, slot, 'empty'));
    _saveData();
    if (viewKey) renderCalendarView(viewKey);
    close();
  };
  box.querySelector('#popover-save').onclick = () => {
    _snapshotBeforeChange();
    const label = input.value.trim();
    slots.forEach(({ iso, slot }) => setSlotLabel(iso, personId, slot, label));
    propagateLabelAcrossSunday(personId, slots, label);
    _saveData();
    if (isASV) queueLeaveNotification(person, slots, label, false);
    if (viewKey) renderCalendarView(viewKey);
    close();
  };
  const splitBtn = box.querySelector('#popover-split');
  if (splitBtn) {
    splitBtn.onclick = () => {
      _snapshotBeforeChange();
      // La défusion purge entièrement chaque demi-journée (état + motif) plutôt que de
      // les laisser absentes avec le même texte répété sur chaque case éclatée.
      slots.forEach(({ iso, slot }) => setSlotState(iso, personId, slot, 'empty'));
      _saveData();
      if (viewKey) renderCalendarView(viewKey);
      close();
    };
  }
  backdrop.onclick = (e) => {
    if (e.target === backdrop) close();
  };
}

function openDayCommentPopover(iso, viewKey) {
  const backdrop = document.getElementById('popover-backdrop');
  const box = document.getElementById('popover-box');
  const current = getDayComment(iso);
  // eslint-disable-next-line no-unsanitized/property
  box.innerHTML = `
    <h4>💬 Commentaire — ${formatFR(iso)}</h4>
    <textarea id="day-comment-input" rows="3" placeholder="Ex. Réunion fournisseur, journée portes ouvertes...">${escapeHTML(current)}</textarea>
    <div class="popover-actions">
      <button class="btn" id="popover-cancel">Annuler</button>
      <button class="btn btn-primary" id="popover-save">Enregistrer</button>
    </div>
  `;
  backdrop.classList.add('open');
  box.querySelector('#day-comment-input').focus();
  const close = () => backdrop.classList.remove('open');
  box.querySelector('#popover-cancel').onclick = close;
  box.querySelector('#popover-save').onclick = () => {
    _snapshotBeforeChange();
    setDayComment(iso, box.querySelector('#day-comment-input').value.trim());
    _saveData();
    renderCalendarView(viewKey);
    close();
  };
  backdrop.onclick = (e) => {
    if (e.target === backdrop) close();
  };
}

function openOvertimeDayPopover(iso, people, viewKey) {
  const backdrop = document.getElementById('popover-backdrop');
  const box = document.getElementById('popover-box');
  const [y, m] = iso.split('-').map(Number);
  // eslint-disable-next-line no-unsanitized/property
  box.innerHTML = `
    <h4>⏱️ Dépassement horaire<br><span class="text-muted" style="font-weight:500;font-size:12px;">${formatFR(iso)} — en minutes (ex. +45 ou -60)</span></h4>
    <div style="display:flex;flex-direction:column;gap:14px;margin-bottom:14px;">
      ${people
        .map((p) => {
          const signed = isMonthSigned(p.id, y, m - 1);
          const noRight = !_canEditSlot(p.id);
          const readonly = signed || noRight;
          const readonlyTitle = signed ? 'Feuille de présence signée — verrouillée' : 'Lecture seule';
          const existingMins = Math.round(getOvertimeHours(iso, p.id) * 60) || 0;
          const existingNote = getOvertimeNote(iso, p.id);
          const noteDisplay = existingMins < 0 || existingNote ? 'flex' : 'none';
          return `
        <div style="display:flex;flex-direction:column;gap:6px;">
          <label style="display:flex;align-items:center;justify-content:space-between;gap:10px;font-size:13px;font-weight:700;color:var(--color-text);">
            <span><span style="background:${p.color};width:10px;height:10px;border-radius:50%;display:inline-block;margin-right:6px;vertical-align:middle;"></span>${p.short}${signed ? ' 🔒' : ''}</span>
            <span style="display:flex;align-items:center;gap:4px;">
              <input type="number" step="1" data-overtime-popover-input data-person="${p.id}" ${readonly ? `disabled title="${readonlyTitle}"` : ''}
                value="${existingMins || ''}" placeholder="0 min" style="width:90px;padding:7px 9px;border:1px solid var(--color-border);border-radius:6px;font-family:inherit;font-size:13px;${readonly ? 'opacity:0.55;' : ''}">
              <span style="font-size:11px;color:var(--color-text-muted);font-weight:400;">min</span>
            </span>
          </label>
          <div data-note-row="${p.id}" style="display:${noteDisplay};flex-direction:column;gap:4px;padding-left:16px;">
            <label style="font-size:11px;font-weight:600;color:var(--color-danger,#DC2626);">Note obligatoire pour valeur négative :</label>
            <input type="text" data-overtime-note-input data-person="${p.id}" ${readonly ? `disabled` : ''}
              value="${escapeHTML(existingNote)}" placeholder="Ex. départ 18:00 au lieu de 19:00"
              style="padding:6px 9px;border:1px solid var(--color-border);border-radius:6px;font-family:inherit;font-size:12px;width:100%;box-sizing:border-box;${readonly ? 'opacity:0.55;' : ''}">
          </div>
        </div>
      `;
        })
        .join('')}
    </div>
    <div class="popover-actions">
      <button class="btn" id="popover-cancel">Annuler</button>
      <button class="btn btn-primary" id="popover-save">Enregistrer</button>
    </div>
  `;
  backdrop.classList.add('open');
  const close = () => backdrop.classList.remove('open');

  // Afficher/masquer le champ note selon signe de la valeur
  box.querySelectorAll('[data-overtime-popover-input]').forEach((input) => {
    input.addEventListener('input', () => {
      const noteRow = box.querySelector(`[data-note-row="${input.dataset.person}"]`);
      if (noteRow) noteRow.style.display = parseInt(input.value, 10) < 0 ? 'flex' : 'none';
    });
  });

  box.querySelector('#popover-cancel').onclick = close;
  box.querySelector('#popover-save').onclick = () => {
    // Valider les notes obligatoires pour valeurs négatives
    let valid = true;
    box.querySelectorAll('[data-overtime-popover-input]').forEach((input) => {
      if (input.disabled) return;
      const mins = parseInt(input.value, 10);
      if (mins < 0) {
        const noteInput = box.querySelector(`[data-overtime-note-input][data-person="${input.dataset.person}"]`);
        if (!noteInput?.value?.trim()) {
          noteInput?.focus();
          noteInput?.style && (noteInput.style.borderColor = 'var(--color-danger,#DC2626)');
          valid = false;
        }
      }
    });
    if (!valid) return;
    if (refuseIfClosed(iso)) return;
    _snapshotBeforeChange();
    box.querySelectorAll('[data-overtime-popover-input]').forEach((input) => {
      if (input.disabled) return;
      const mins = parseInt(input.value, 10) || 0;
      setOvertimeHours(iso, input.dataset.person, mins / 60);
      const noteInput = box.querySelector(`[data-overtime-note-input][data-person="${input.dataset.person}"]`);
      setOvertimeNote(iso, input.dataset.person, noteInput?.value || '');
    });
    _saveData();
    renderCalendarView(viewKey);
    close();
  };
  backdrop.onclick = (e) => {
    if (e.target === backdrop) close();
  };
}

function sidebarPersonBlock(iso, person) {
  const isASV = requiresLeaveApproval(person.id);
  const [sy, sm] = iso.split('-').map(Number);
  if (isASV && isMonthSigned(person.id, sy, sm - 1)) {
    return `
      <div class="sidebar-person-block">
        <div class="sidebar-person-title"><span class="legend-swatch" style="background:${person.color};width:11px;height:11px;border-radius:50%;display:inline-block;"></span>${person.name}</div>
        <p class="text-muted" style="font-size:12px;margin:8px 0 0;">🔒 Feuille de présence signée pour ce mois — verrouillée. Un vétérinaire peut annuler la signature depuis le Tableau de bord si besoin.</p>
      </div>
    `;
  }
  if (!_canEditSlot(person.id)) {
    // Lecture seule : afficher l'état sans permettre de le modifier
    const stateLabel = (s) => ({ empty: 'Vide', present: 'Présent', absent: isASV ? 'Congé' : 'Absent' })[s] || s;
    return `
      <div class="sidebar-person-block">
        <div class="sidebar-person-title"><span class="legend-swatch" style="background:${person.color};width:11px;height:11px;border-radius:50%;display:inline-block;"></span>${person.name}</div>
        <p class="text-muted" style="font-size:11px;margin:6px 0 8px;">Lecture seule</p>
        ${SLOTS.map((slot) => {
          const state = getSlotState(iso, person.id, slot);
          const label = getSlotLabel(iso, person.id, slot);
          return `<p style="font-size:12.5px;margin:4px 0;"><strong>${SLOT_LABELS[slot]} :</strong> ${stateLabel(state)}${label ? ` — ${escapeHTML(label)}` : ''}</p>`;
        }).join('')}
        ${(() => {
          const h = getOvertimeHours(iso, person.id);
          const mins = Math.round(h * 60);
          const note = getOvertimeNote(iso, person.id);
          if (mins === 0) return '';
          const sign = mins > 0 ? '+' : '';
          return `<p class="text-muted" style="font-size:12px;margin:6px 0 0;">Dépassement : <strong>${sign}${mins} min</strong>${note ? ` — ${escapeHTML(note)}` : ''}</p>`;
        })()}
      </div>
    `;
  }
  return `
    <div class="sidebar-person-block">
      <div class="sidebar-person-title"><span class="legend-swatch" style="background:${person.color};width:11px;height:11px;border-radius:50%;display:inline-block;"></span>${person.name}</div>
      ${SLOTS.map((slot) => {
        const state = getSlotState(iso, person.id, slot);
        const label = getSlotLabel(iso, person.id, slot);
        const decision = state === 'absent' && isASV ? getLeaveDecision(iso, person.id, slot) || 'pending' : null;
        const btnStyle = (s) => {
          if (state !== s) return '';
          if (s === 'present')
            return `background:${person.present.bg};border-color:${person.present.border};color:${person.present.text};`;
          if (s === 'absent')
            return `background:var(--color-absent);border-color:var(--color-absent-border);color:var(--color-absent-text);`;
          return `background:var(--color-secondary);border-color:var(--color-text-muted);color:var(--color-text);`;
        };
        const decisionNote =
          decision === 'pending'
            ? `<p class="text-muted" style="font-size:11.5px;margin:6px 0 0;">⏳ En attente de validation</p>`
            : decision === 'rejected'
              ? `<p style="font-size:11.5px;margin:6px 0 0;color:var(--color-leave-rejected-text);">⚠️ Refusée${getLeaveDecisionComment(iso, person.id, slot) ? ' — ' + escapeHTML(getLeaveDecisionComment(iso, person.id, slot)) : ''}</p>`
              : decision === 'approved'
                ? `<p class="text-muted" style="font-size:11.5px;margin:6px 0 0;">✓ Approuvée</p>`
                : '';
        return `
          <p class="text-muted" style="font-size:11.5px;margin:10px 0 5px;font-weight:700;text-transform:uppercase;letter-spacing:0.03em;">${SLOT_LABELS[slot]}</p>
          <div class="sidebar-state-row">
            ${['empty', 'present', 'absent']
              .map(
                (s) => `
              <button type="button" class="sidebar-state-btn ${state === s ? 'active' : ''}" style="${btnStyle(s)}"
                data-state-btn data-person="${person.id}" data-slot="${slot}" data-state="${s}">
                ${s === 'empty' ? 'Vide' : s === 'present' ? 'Présent' : isASV ? 'Congé' : 'Absent'}
              </button>
            `
              )
              .join('')}
          </div>
          ${state === 'absent' ? `<input type="text" data-label-input data-person="${person.id}" data-slot="${slot}" value="${escapeHTML(label)}" placeholder="Motif">` : ''}
          ${decisionNote}
        `;
      }).join('')}
      ${
        isASV && _canEditSlot(person.id)
          ? `
        <p class="text-muted" style="font-size:11.5px;margin:14px 0 5px;font-weight:700;text-transform:uppercase;letter-spacing:0.03em;">Dépassement horaire (minutes)</p>
        <p class="text-muted" style="font-size:11px;margin:0 0 6px;">+ heures sup &nbsp;/&nbsp; − départ anticipé (note obligatoire si négatif)</p>
        <input type="number" step="1" data-overtime-input data-person="${person.id}"
          value="${Math.round(getOvertimeHours(iso, person.id) * 60) || ''}" placeholder="Ex. +45 ou -60 min">
        <input type="text" data-overtime-note-sidebar data-person="${person.id}"
          value="${escapeHTML(getOvertimeNote(iso, person.id))}" placeholder="Note (obligatoire si négatif)"
          style="margin-top:5px;padding:6px 9px;border:1px solid var(--color-border);border-radius:6px;font-family:inherit;font-size:12px;width:100%;box-sizing:border-box;">
      `
          : isASV
            ? `
        ${(() => {
          const h = getOvertimeHours(iso, person.id);
          const mins = Math.round(h * 60);
          const note = getOvertimeNote(iso, person.id);
          if (mins === 0) return '';
          const sign = mins > 0 ? '+' : '';
          return `<p class="text-muted" style="font-size:12px;margin:10px 0 0;">Dépassement : <strong>${sign}${mins} min</strong>${note ? ` — ${escapeHTML(note)}` : ''} (lecture seule)</p>`;
        })()}
      `
            : ''
      }
    </div>
  `;
}

function openDaySidebar(iso, viewKey) {
  const people = store.CAL_VIEWS[viewKey].people;
  const overlay = document.getElementById('sidebar-overlay');
  const sidebar = document.getElementById('day-sidebar');
  const closeSidebar = () => {
    overlay.classList.remove('open');
    sidebar.classList.remove('open');
  };
  const renderBody = () => {
    // eslint-disable-next-line no-unsanitized/property
    sidebar.innerHTML = `
      <div class="day-sidebar-head">
        <h3>✏️ ${formatFR(iso)}</h3>
        <button class="btn-icon" id="sidebar-close" aria-label="Fermer le panneau">✕</button>
      </div>
      <div class="day-sidebar-body">
        ${people.map((p) => sidebarPersonBlock(iso, p)).join('')}
        <div class="sidebar-person-block">
          <div class="sidebar-person-title">💬 Commentaire de la journée</div>
          <textarea id="sidebar-comment" rows="3" placeholder="Commentaire...">${escapeHTML(getDayComment(iso))}</textarea>
        </div>
      </div>
    `;
    sidebar.querySelector('#sidebar-close').onclick = closeSidebar;
    sidebar.querySelectorAll('[data-state-btn]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const { person: personId, slot, state } = btn.dataset;
        if (state !== 'empty' && refuseIfClosed(iso, slot)) return;
        _snapshotBeforeChange();
        setSlotState(iso, personId, slot, state);
        if (state !== 'absent') setSlotLabel(iso, personId, slot, '');
        _saveData();
        renderBody();
        renderCalendarView(viewKey);
      });
    });
    sidebar.querySelectorAll('[data-label-input]').forEach((input) => {
      input.addEventListener('change', () => {
        _snapshotBeforeChange();
        setSlotLabel(iso, input.dataset.person, input.dataset.slot, input.value.trim());
        _saveData();
        renderCalendarView(viewKey);
      });
    });
    sidebar.querySelectorAll('[data-overtime-input]').forEach((input) => {
      input.addEventListener('change', () => {
        const mins = parseInt(input.value, 10) || 0;
        if (mins !== 0 && refuseIfClosed(iso)) return renderBody();
        const noteInput = sidebar.querySelector(`[data-overtime-note-sidebar][data-person="${input.dataset.person}"]`);
        if (mins < 0 && noteInput && !noteInput.value.trim()) {
          noteInput.focus();
          noteInput.style.borderColor = 'var(--color-danger,#DC2626)';
          return;
        }
        _snapshotBeforeChange();
        setOvertimeHours(iso, input.dataset.person, mins / 60);
        if (noteInput) setOvertimeNote(iso, input.dataset.person, noteInput.value);
        _saveData();
        renderCalendarView(viewKey);
      });
    });
    sidebar.querySelectorAll('[data-overtime-note-sidebar]').forEach((noteInput) => {
      noteInput.addEventListener('change', () => {
        setOvertimeNote(iso, noteInput.dataset.person, noteInput.value);
        _saveData();
      });
    });
    sidebar.querySelector('#sidebar-comment').addEventListener('change', (e) => {
      _snapshotBeforeChange();
      setDayComment(iso, e.target.value.trim());
      _saveData();
      renderCalendarView(viewKey);
    });
  };
  overlay.onclick = closeSidebar;
  renderBody();
  overlay.classList.add('open');
  sidebar.classList.add('open');
}

function initCalendarInteractions() {
  // Rotation ou redimensionnement : repasser de la liste à la grille (et inversement).
  PHONE_QUERY?.addEventListener('change', () => {
    ['vets-current', 'vets-forecast', 'asv-current'].forEach((viewKey) => {
      if (document.querySelector(`[data-cal-view="${viewKey}"] .cal-sticky-bar`)) renderCalendarView(viewKey);
    });
  });
  // Les cases interactives sont désormais des .cal-wg-half (grille-semaine).
  // data-action="locked" bloque tous les handlers pour les mois signés / lecture seule.
  document.addEventListener('mousedown', (e) => {
    const cell = e.target.closest('.cal-wg-half');
    if (cell && !cell.dataset.action) {
      // Overlay VET : clic court = gomme, appui long = popup intitulé
      if (cell.dataset.vetEraseOverlay) {
        if (!_canEditSlot(cell.dataset.person)) return;
        e.preventDefault();
        const personId = cell.dataset.person;
        const iso = cell.dataset.date;
        const vk = calViewKeyOfEventTarget(cell);
        mergedLPCtx = {
          personId,
          iso,
          vk,
          erase: true,
          timer: setTimeout(() => {
            mergedLPCtx = null;
            const runSlots = collectRunSlots(personId, iso);
            if (runSlots.length > 0) openAbsenceRangePopover(runSlots, personId, vk);
          }, 480),
        };
        return;
      }
      if (!_canEditSlot(cell.dataset.person)) return;
      e.preventDefault();
      // Fermeture : ni clic droit, ni clic émulé après un appui (rouvrirait aussitôt).
      if (activeVetTool() === 'closure' && (e.button !== 0 || Date.now() - lastTouchAt < 1000)) return;
      // Liste mobile : le clic émulé après un appui effacerait la saisie.
      if (cell.closest('.vw-list') && (e.button !== 0 || Date.now() - lastTouchAt < 1000)) return;
      startDrag(cell);
      return;
    }
    // Bloc fusionné ASV : clic court en mode gomme = effacer, appui long = popup intitulé
    {
      const pstrip = e.target.closest('.cal-wg-pstrip[data-erase-date]');
      if (pstrip && _canEditSlot(pstrip.dataset.person)) {
        e.preventDefault();
        const personId = pstrip.dataset.person;
        const iso = pstrip.dataset.eraseDate;
        const vk = calViewKeyOfEventTarget(pstrip);
        const eraseMode = store.calMonthPaintMode === 'erase';
        mergedLPCtx = {
          personId,
          iso,
          vk,
          erase: eraseMode,
          timer: setTimeout(() => {
            mergedLPCtx = null;
            const runSlots = collectRunSlots(personId, iso);
            if (runSlots.length > 0) openAbsenceRangePopover(runSlots, personId, vk);
          }, 480),
        };
      }
    }
  });
  document.addEventListener('mouseover', (e) => {
    if (!dragCtx) return;
    const cell = e.target.closest('.cal-wg-half');
    if (cell && !cell.dataset.action && _canEditSlot(cell.dataset.person)) enterDragCell(cell);
  });
  document.addEventListener('mouseup', () => {
    if (mergedLPCtx) {
      clearTimeout(mergedLPCtx.timer);
      const { personId, iso, vk, erase } = mergedLPCtx;
      mergedLPCtx = null;
      if (erase) {
        _snapshotBeforeChange();
        eraseFullRun(personId, iso);
        _saveData();
        if (vk) renderCalendarView(vk);
      }
    }
    endDrag();
  });
  document.addEventListener(
    'touchstart',
    (e) => {
      lastTouchAt = Date.now();
      longPressOpened = false;
      const cell = e.target.closest('.cal-wg-half');
      if (cell && !cell.dataset.action) {
        // Overlay VET : appui court = gomme, appui long = popup intitulé
        if (cell.dataset.vetEraseOverlay) {
          if (!_canEditSlot(cell.dataset.person)) return;
          const personId = cell.dataset.person;
          const iso = cell.dataset.date;
          const vk = calViewKeyOfEventTarget(cell);
          mergedLPCtx = {
            personId,
            iso,
            vk,
            erase: true,
            timer: setTimeout(() => {
              mergedLPCtx = null;
              const runSlots = collectRunSlots(personId, iso);
              if (runSlots.length > 0) openAbsenceRangePopover(runSlots, personId, vk);
            }, 480),
          };
          return;
        }
        if (!_canEditSlot(cell.dataset.person)) return;
        startDrag(cell, true);
        if (dragCtx?.inList) dragCtx.touchStart = { x: e.touches[0].clientX, y: e.touches[0].clientY };
        return;
      }
      // Bloc fusionné ASV : appui court en mode gomme = effacer, appui long = popup intitulé
      {
        const pstrip = e.target.closest('.cal-wg-pstrip[data-erase-date]');
        if (pstrip && _canEditSlot(pstrip.dataset.person)) {
          const personId = pstrip.dataset.person;
          const iso = pstrip.dataset.eraseDate;
          const vk = calViewKeyOfEventTarget(pstrip);
          const eraseMode = store.calMonthPaintMode === 'erase';
          mergedLPCtx = {
            personId,
            iso,
            vk,
            erase: eraseMode,
            timer: setTimeout(() => {
              mergedLPCtx = null;
              const runSlots = collectRunSlots(personId, iso);
              if (runSlots.length > 0) openAbsenceRangePopover(runSlots, personId, vk);
            }, 480),
          };
        }
      }
    },
    { passive: true }
  );
  document.addEventListener(
    'touchmove',
    (e) => {
      if (mergedLPCtx) {
        clearTimeout(mergedLPCtx.timer);
        mergedLPCtx = null;
        return;
      }
      if (!dragCtx) return;
      const touch = e.touches[0];
      // Liste mobile : un doigt qui bouge fait défiler, il ne remplit rien.
      if (dragCtx.touchStart) {
        const { x, y } = dragCtx.touchStart;
        if (Math.hypot(touch.clientX - x, touch.clientY - y) > 10) {
          clearTimeout(dragCtx.longPressTimer);
          dragCtx = null;
        }
        return;
      }
      const el = document.elementFromPoint(touch.clientX, touch.clientY);
      const cell = el && el.closest('.cal-wg-half');
      if (cell && !cell.dataset.action) enterDragCell(cell);
    },
    { passive: true }
  );
  // Le navigateur a pris la main (défilement) : ne rien fermer.
  document.addEventListener('touchcancel', () => {
    if (dragCtx?.paintMode === 'closure' || dragCtx?.inList) {
      clearTimeout(dragCtx.longPressTimer);
      dragCtx = null;
    }
  });
  document.addEventListener('touchend', (e) => {
    lastTouchAt = Date.now();
    // Sans cela, le clic émulé au relâchement tombe sur le fond et referme la fenêtre.
    if (longPressOpened && e.cancelable) e.preventDefault();
    longPressOpened = false;
    if (mergedLPCtx) {
      clearTimeout(mergedLPCtx.timer);
      const { personId, iso, vk, erase } = mergedLPCtx;
      mergedLPCtx = null;
      if (erase) {
        _snapshotBeforeChange();
        eraseFullRun(personId, iso);
        _saveData();
        if (vk) renderCalendarView(vk);
      }
      return;
    }
    endDrag();
  });

  // Double-clic sur une colonne-jour (vue hebdomadaire) ou une cellule mensuelle ASV → vue semaine
  document.addEventListener('dblclick', (e) => {
    // Vue hebdomadaire : colonne-jour entière
    const dayCol = e.target.closest('.cal-wg-day[data-date]');
    if (dayCol && _getCurrentView() === 'asv' && store.subNavState.asv !== 'week') {
      if (!dayCol.classList.contains('cal-wg-day-we')) {
        const iso = dayCol.dataset.date;
        if (iso) {
          store.weekNavState.mondayISO = fmtISO(getWeekMondayDate(new Date(iso + 'T00:00:00')));
          _switchSubPage('asv', 'week');
        }
      }
      return;
    }
    // Vue mensuelle : cellule individuelle avec data-date
    const monthCell = e.target.closest('.cal-cell[data-date]');
    if (
      monthCell &&
      _getCurrentView() === 'asv' &&
      (store.subNavState.asv === 'calendar' || store.subNavState.asv === 'forecast')
    ) {
      if (monthCell.classList.contains('sunday-cell')) return;
      const iso = monthCell.dataset.date;
      if (!iso) return;
      const d = new Date(iso + 'T00:00:00');
      if (d.getDay() === 0) return; // dimanche
      const personId = monthCell.dataset.person;
      if (personId) store.weekNavState.personId = personId;
      store.weekNavState.mondayISO = fmtISO(getWeekMondayDate(d));
      _switchSubPage('asv', 'week');
    }
  });

  document.addEventListener('contextmenu', (e) => {
    // Bloc fusionné VET (overlay) ou ASV (pstrip)
    const overlay = e.target.closest('.cal-wg-half[data-vet-erase-overlay]');
    if (overlay && _canEditSlot(overlay.dataset.person)) {
      e.preventDefault();
      const runSlots = collectRunSlots(overlay.dataset.person, overlay.dataset.date);
      const vk = calViewKeyOfEventTarget(overlay);
      if (runSlots.length > 0) openAbsenceRangePopover(runSlots, overlay.dataset.person, vk);
      return;
    }
    const pstrip = e.target.closest('.cal-wg-pstrip[data-erase-date]');
    if (pstrip && _canEditSlot(pstrip.dataset.person)) {
      e.preventDefault();
      const runSlots = collectRunSlots(pstrip.dataset.person, pstrip.dataset.eraseDate);
      const vk = calViewKeyOfEventTarget(pstrip);
      if (runSlots.length > 0) openAbsenceRangePopover(runSlots, pstrip.dataset.person, vk);
      return;
    }
    const cell = e.target.closest('.cal-wg-half');
    if (!cell || cell.dataset.action) return;
    if (!_canEditSlot(cell.dataset.person)) return;
    e.preventDefault();
    if (!isASVPerson(cell.dataset.person)) return; // VET : clic long uniquement
    if (dragCtx) {
      clearTimeout(dragCtx.longPressTimer);
      dragCtx = null;
    }
    openAbsenceLabelPopover(cell, true);
  });

  document.addEventListener('keydown', (e) => {
    const cell = e.target.closest && e.target.closest('.cal-wg-half');
    if (!cell) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      if (cell.dataset.action) {
        // Case verrouillée : ne rien faire
      } else if (!_canEditSlot(cell.dataset.person)) {
        // Lecture seule
      } else if (activeVetTool() && isVetPerson(cell.dataset.person)) {
        startDrag(cell);
        endDrag();
      } else {
        cycleCellAndSave(cell);
      }
    }
  });

  document.addEventListener('click', (e) => {
    if (!e.target.closest('.legend-toggle')) return;
    store.legendOpen = !store.legendOpen;
    document.querySelectorAll('.legend-wrap').forEach((wrap) => {
      const btn = wrap.querySelector('.legend-toggle');
      btn.textContent = store.legendOpen ? 'Masquer la légende' : 'Afficher la légende';
      btn.setAttribute('aria-expanded', String(store.legendOpen));
      wrap.querySelector('.legend').hidden = !store.legendOpen;
    });
  });

  // Boutons paint-tool (sélection de l'outil de peinture mensuelle)
  document.addEventListener('click', (e) => {
    const paintBtn = e.target.closest('.paint-tool');
    if (paintBtn?.dataset.vetPaint) {
      const mode = paintBtn.dataset.vetPaint;
      store.vetPaintMode = store.vetPaintMode === mode ? null : mode;
      const vk = calViewKeyOfEventTarget(paintBtn);
      if (vk) renderCalendarView(vk);
      return;
    }
    if (paintBtn && paintBtn.dataset.paint) {
      store.calMonthPaintMode = paintBtn.dataset.paint;
      document
        .querySelectorAll('.paint-tool[data-paint]')
        .forEach((b) => b.classList.toggle('active', b.dataset.paint === store.calMonthPaintMode));
      return;
    }
  });

  // Badge d'alertes semaine → popup détail
  document.addEventListener('click', (e) => {
    const alertBtn = e.target.closest('.week-alert-btn');
    if (!alertBtn) return;
    const pid = alertBtn.dataset.alertPerson;
    const als = JSON.parse(alertBtn.dataset.alerts || '[]');
    const person = personOf(pid);
    const backdrop = document.getElementById('popover-backdrop');
    const box = document.getElementById('popover-box');
    // eslint-disable-next-line no-unsanitized/property
    box.innerHTML = `
      <div class="popover-title">⚠️ Alertes semaine — ${escapeHTML(person?.short || pid)}</div>
      <ul style="margin:8px 0 16px;padding-left:20px;font-size:13px;line-height:1.9;">
        ${als.map((a) => `<li style="color:#DC2626;font-weight:600;">${escapeHTML(a)}</li>`).join('')}
      </ul>
      <div class="popover-actions"><button class="btn" id="popover-cancel">Fermer</button></div>
    `;
    backdrop.classList.add('open');
    box.querySelector('#popover-cancel').onclick = () => backdrop.classList.remove('open');
  });

  // Sélection outil semaine (Départ anticipé / H.supp.)
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('.week-tool-btn');
    if (!btn || !btn.dataset.weekTool) return;
    store.weekNavState.weekTool = btn.dataset.weekTool;
    renderWeekViewASV();
  });

  document.addEventListener('click', (e) => {
    const viewKey = calViewKeyOfEventTarget(e.target);
    if (!viewKey) return;

    const vwNav = e.target.closest('[data-vw-nav]');
    if (vwNav) {
      const delta = Number(vwNav.dataset.vwNav);
      return phoneMode(viewKey) === 'month' ? changeMonth(viewKey, delta) : shiftVetWeek(viewKey, delta);
    }
    if (e.target.closest('[data-vw-today]')) {
      store.vetWeekMonday[viewKey] = null;
      store.asvPhoneDay = null;
      return goToToday(viewKey);
    }
    const vwMode = e.target.closest('[data-vw-mode]');
    if (vwMode) {
      if (viewKey === 'asv-current') store.asvPhoneMode = vwMode.dataset.vwMode;
      else store.vetPhoneMode = vwMode.dataset.vwMode;
      return renderCalendarView(viewKey);
    }
    const vwOpen = e.target.closest('[data-vw-open]');
    if (vwOpen) {
      if (viewKey === 'asv-current') {
        store.asvPhoneMode = 'person';
        store.asvPhoneDay = vwOpen.dataset.vwOpen;
      } else store.vetPhoneMode = 'week';
      store.vetWeekMonday[viewKey] = fmtISO(getWeekMondayDate(new Date(`${vwOpen.dataset.vwOpen}T00:00:00`)));
      return renderCalendarView(viewKey);
    }
    const vwPick = e.target.closest('[data-vw-person],[data-vw-date]');
    if (vwPick) {
      if (vwPick.dataset.vwPerson) store.asvPhonePerson = vwPick.dataset.vwPerson;
      else store.asvPhoneDay = vwPick.dataset.vwDate;
      return renderCalendarView(viewKey);
    }
    const vwDay = e.target.closest('[data-vw-day]');
    if (vwDay) return openVetDayPopover(vwDay.dataset.vwDay, viewKey);

    if (e.target.id === `cal-prev-${viewKey}`) return changeMonth(viewKey, -1);
    if (e.target.id === `cal-next-${viewKey}`) return changeMonth(viewKey, 1);
    if (e.target.id === `cal-today-${viewKey}`) return goToToday(viewKey);
    if (e.target.id === `cal-clear-month-${viewKey}`) {
      const cfg2 = store.CAL_VIEWS[viewKey];
      if (isMonthClosed(cfg2.year, cfg2.navState.month)) {
        showToast('Ce mois est clôturé — impossible de vider', '🔒');
        return;
      }
      openClearMonthModal(viewKey, cfg2.navState.month);
      return;
    }
    if (e.target.id === `cal-lock-month-${viewKey}`) {
      if (!isCurrentUserPartner()) return;
      const cfg2 = store.CAL_VIEWS[viewKey];
      const wasClosed = isMonthClosed(cfg2.year, cfg2.navState.month);
      setMonthClosed(cfg2.year, cfg2.navState.month, !wasClosed);
      _saveData();
      renderCalendarView(viewKey);
      showToast(wasClosed ? 'Mois réouvert' : 'Mois clôturé — modifications ASV bloquées', wasClosed ? '🔓' : '🔒');
      return;
    }
    if (e.target.id === `cal-undo-${viewKey}`) return _undoLastAction();
    if (e.target.id === `cal-print-${viewKey}`) return openMonthPrintPopup(viewKey);

    const commentBtn = e.target.closest('[data-action="comment"]');
    if (commentBtn) {
      openDayCommentPopover(commentBtn.dataset.date, viewKey);
      return;
    }

    const overtimeBtn = e.target.closest('[data-action="overtime-day"]');
    if (overtimeBtn) {
      openOvertimeDayPopover(overtimeBtn.dataset.date, store.CAL_VIEWS[viewKey].people, viewKey);
      return;
    }
  });
}

export {
  setupCalendar,
  cellRenderInfo,
  cellAriaLabel,
  updateCellDOM,
  updateHalfDOM,
  buildCalendarGrid,
  buildWeekGrid,
  buildOvertimeRowCells,
  buildLegendColors,
  buildLegend,
  buildLegendToggle,
  renderCalendarView,
  changeMonth,
  goToToday,
  openDaySidebar,
  openAbsenceLabelPopover,
  openAbsenceRangePopover,
  initCalendarInteractions,
  cycleCellAndSave,
  buildCalendarToolbar,
  buildSignaturePanelHtml,
  buildPrintSignatureStatusHtml,
  adminRequestSignature,
  requestSignatureEmail,
  calViewKeyOfEventTarget,
  clearMonth,
  openClearMonthModal,
};

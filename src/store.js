// Shared mutable application state.
// Imported as a live object reference: any module that reads store.DATA
// gets the current value without copying. Reassigning store.DATA replaces
// the object for every consumer simultaneously.
export const store = {
  // Planning data (synced to Supabase + cached in localStorage)
  DATA: { version: 2, slots: {} },

  // Auth
  currentUser: null, // { id, email, role, person_id, display_name, can_edit_vet_calendar, can_edit_all_asv, can_edit_asv_calendar }
  adminViewMode: 'vet', // 'vet' | 'asv' — admin only
  adminImpersonatedPersonId: null,

  // Signatures mensuelles
  SIGNATURES: new Set(),
  signatureDetails: new Map(),
  pendingSignToken: null,

  // Signatures prévisionnel (Supabase-backed)
  forecastSignatures: new Map(),
  pendingForecastSignToken: null,

  // Annual interviews
  INTERVIEWS: [],

  // Announcements
  announcementsCache: {
    list: [],
    reads: new Set(),
    loaded: false,
    filter: 'all',
  },

  // Calendar views (rebuilt each year rollover via buildCalViews())
  // Format: { [viewKey]: { year, people, navState, todayNav, forecast, label, containerId, printable } }
  CAL_VIEWS: null,

  // Nav state objects referenced inside CAL_VIEWS.navState
  // Initialized by initCalState() in app.js after getCurrentYear() is available
  calStateCurrent: { month: 0 },
  calStateForecast: { month: 0 },
  calStateAsvCurrent: { month: 0 },
  calStateAsvForecast: { month: 0 },

  // Dashboard + sub-navigation state
  dashState: { year: 0 }, // year set by initCalState()
  subNavState: { vets: 'calendar', asv: 'calendar' },
  annualYearState: { vets: 'current', asv: 'current' },

  // Undo stack (snapshots of DATA.slots before each user action)
  UNDO_STACK: [],

  // Dashboard sub-tab navigation (tab actif dans le tableau de bord)
  dashSubState: { tab: 'stats' },

  // Vue semaine ASV
  weekNavState: { mondayISO: null, personId: null, weekTool: 'paint' },

  // Outil de peinture actif dans la vue calendrier mensuel ASV
  // Valeurs possibles : 'opening' | 'closing' | 'repos' | 'conge' | 'maladie' | 'erase'
  calMonthPaintMode: 'opening',

  // Outil actif sur le calendrier vétérinaire des associés : 'presence' |
  // 'absence' | 'closure', ou null = clic cyclique vide → présent → absent.
  vetPaintMode: null,
  // Calendrier vétérinaire sur téléphone : 'week' | 'month', et lundi affiché par vue.
  vetPhoneMode: 'week',
  vetWeekMonday: {},
  // Calendrier ASV sur téléphone : 'team' | 'person' | 'month' (null = selon le rôle).
  asvPhoneMode: null,
  asvPhonePerson: null,
  asvPhoneDay: null,

  // Légende sous les calendriers : masquée par défaut, commune à toutes les vues.
  legendOpen: false,
};

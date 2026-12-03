import { describe, it, expect, beforeEach, afterEach } from 'vitest';

const memoryStore = {};
globalThis.localStorage = {
  getItem: (k) => memoryStore[k] ?? null,
  setItem: (k, v) => {
    memoryStore[k] = String(v);
  },
  removeItem: (k) => delete memoryStore[k],
};

const { ASV_PEOPLE, ASV_ROSTER_CACHE_KEY } = await import('../../src/config.js');
const { applyASVRosterRow, saveASVRosterCache } = await import('../../src/state.js');
const { asvChangedColumns, asvPersonToInsertRow, rowToASVPerson } = await import('../../src/lib/asv-roster.js');
const { annualHoursOf, effectiveFractionOf, resolveAnnualHours } = await import('../../src/lib/time-fraction.js');
const { getASVQuota, getASVTimeFraction } = await import('../../src/dashboard-stats.js');

// Enjeu de paie : le total annuel saisi à la main remplace le calcul partout.

describe('annualHoursOf', () => {
  it('sans saisie, calcule depuis la fraction', () => {
    expect(annualHoursOf({ timeFraction: 0.75 })).toBe(1205.25);
    expect(annualHoursOf({ timeFraction: 1, annualHours: null })).toBe(1607);
    expect(annualHoursOf(undefined)).toBe(1607);
  });

  it('la saisie l’emporte sur la fraction', () => {
    expect(annualHoursOf({ timeFraction: 0.75, annualHours: 1250.5 })).toBe(1250.5);
    expect(effectiveFractionOf({ timeFraction: 0.5, annualHours: 1607 })).toBe(1);
  });

  it('sans saisie, la fraction est rendue intacte', () => {
    expect(effectiveFractionOf({ timeFraction: 7 / 33 })).toBe(7 / 33);
  });
});

describe('resolveAnnualHours', () => {
  it('lit point, virgule et espaces', () => {
    expect(resolveAnnualHours('1250.5')).toEqual({ hours: 1250.5, error: null });
    expect(resolveAnnualHours(' 1 250,5 ')).toEqual({ hours: 1250.5, error: null });
    expect(resolveAnnualHours('1 250')).toEqual({ hours: 1250, error: null });
  });

  it('champ vidé = retour au calcul automatique', () => {
    expect(resolveAnnualHours('  ')).toEqual({ hours: null, error: null });
  });

  it.each(['0', '-5', 'abc', '12h30', '2185', '1.2.3', '1e3', '0,001'])('refuse « %s »', (raw) => {
    const r = resolveAnnualHours(raw);
    expect(r.hours).toBeNull();
    expect(r.error).toMatch(/Total annuel/);
  });

  it('accepte le maximum, 52 semaines de 42 h', () => {
    expect(resolveAnnualHours('2184').hours).toBe(2184);
  });
});

describe('lecture et écriture en base', () => {
  const row = { id: 'x', name: 'X', short: 'X', initial: 'X', color: '#000000', time_fraction: 0.75 };

  it('lit annual_hours, même en chaîne ; absente ou null = automatique', () => {
    expect(rowToASVPerson({ ...row, annual_hours: '1250.5' }).annualHours).toBe(1250.5);
    expect(rowToASVPerson({ ...row, annual_hours: null }).annualHours ?? null).toBeNull();
    expect(rowToASVPerson(row).annualHours ?? null).toBeNull();
  });

  it('n’envoie la colonne que si la valeur change', () => {
    expect(asvChangedColumns({}, { annualHours: null })).toEqual({});
    expect(asvChangedColumns({ annualHours: 1250 }, { annualHours: 1250 })).toEqual({});
    expect(asvChangedColumns({}, { annualHours: 1250 })).toEqual({ annual_hours: 1250 });
    expect(asvChangedColumns({ annualHours: 1250 }, { annualHours: null })).toEqual({ annual_hours: null });
  });

  it('une création automatique n’envoie pas la colonne', () => {
    expect(asvPersonToInsertRow({ id: 'x' })).not.toHaveProperty('annual_hours');
  });
});

describe('propagation aux quotas', () => {
  const julie = () => ASV_PEOPLE.find((p) => p.id === 'julie');
  let saved;
  beforeEach(() => {
    saved = { ...julie() };
  });
  afterEach(() => {
    const p = julie();
    for (const k of Object.keys(p)) delete p[k];
    Object.assign(p, saved);
  });

  it('an, mois, semaine et pourcentage suivent la saisie', () => {
    julie().annualHours = 1200;
    const q = getASVQuota('julie');
    expect(q.annual).toBe(1200);
    expect(q.monthly).toBe(100);
    expect(q.weekly).toBeCloseTo((1200 / 1607) * 35, 2);
    expect(getASVTimeFraction('julie')).toBeCloseTo(1200 / 1607, 9);
  });

  it('une personne « samedi uniquement » suit aussi la saisie', () => {
    julie().saturdayOnly = true;
    julie().annualHours = 600;
    expect(getASVQuota('julie').annual).toBe(600);
    expect(getASVQuota('julie').monthly).toBe(50);
  });

  it('la saisie survit au cache local, et s’efface avec la base', () => {
    const base = { id: 'julie', name: 'Julie', short: 'Julie', initial: 'JU', color: '#16A34A', time_fraction: 0.75 };
    applyASVRosterRow({ ...base, annual_hours: 1200 });
    saveASVRosterCache();
    const cached = () => JSON.parse(localStorage.getItem(ASV_ROSTER_CACHE_KEY)).find((p) => p.id === 'julie');
    expect(cached().annualHours).toBe(1200);
    applyASVRosterRow({ ...base, annual_hours: null });
    expect(cached().annualHours ?? null).toBeNull();
    expect(getASVQuota('julie').annual).toBeCloseTo(1205.25, 2);
  });
});

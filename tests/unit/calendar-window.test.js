import { describe, it, expect } from 'vitest';
import { isNextYearOpen, lastCalendarYear, shiftMonth } from '../../src/lib/calendar-window.js';
import { clinicCurrentYear } from '../../src/lib/clinic-year.js';

describe('ouverture de N+1 aux ASV chaque 1er décembre', () => {
  it.each([
    ['2026-11-30', 2026],
    ['2026-12-01', 2027],
    ['2026-12-27', 2027],
    ['2026-12-28', 2027], // bascule : 2027 devient l'année courante
    ['2027-11-30', 2027],
    ['2027-12-01', 2028],
    ['2028-12-01', 2029],
    ['2033-01-01', 2033], // bascule au 31/12/2032 ou avant : pas de 2034
    ['2023-01-01', 2023], // dimanche : encore 2022 côté clinique, 2023 reste ouverte
  ])('au %s, dernière année ASV : %i', (today, expected) => {
    expect(lastCalendarYear(today, clinicCurrentYear(today, {}), true)).toBe(expected);
  });

  it('les autres calendriers restent sur l’année courante', () => {
    expect(lastCalendarYear('2026-12-03', 2026, false)).toBe(2026);
  });

  it('isNextYearOpen : fermé le 30/11, ouvert le 01/12', () => {
    expect(isNextYearOpen('2026-11-30', 2026)).toBe(false);
    expect(isNextYearOpen('2026-12-01', 2026)).toBe(true);
  });
});

describe('navigation mensuelle', () => {
  const dec = { year: 2026, month: 11 };
  it('décembre 2026 → janvier 2027 quand 2027 est ouverte', () => {
    expect(shiftMonth(dec, 1, 2025, 2027)).toEqual({ year: 2027, month: 0 });
  });
  it('2027 fermée : boucle sur janvier 2025, comme avant', () => {
    expect(shiftMonth(dec, 1, 2025, 2026)).toEqual({ year: 2025, month: 0 });
  });
  it('janvier 2027 → décembre 2026', () => {
    expect(shiftMonth({ year: 2027, month: 0 }, -1, 2025, 2027)).toEqual(dec);
  });
  it('les douze mois de 2027 sont atteignables', () => {
    for (let i = 1; i <= 12; i++) expect(shiftMonth(dec, i, 2025, 2027)).toEqual({ year: 2027, month: i - 1 });
  });
});

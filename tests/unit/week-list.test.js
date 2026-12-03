import { describe, it, expect } from 'vitest';
import { weekDaysOf, mondayFor, shiftWeek, mainMonthOf } from '../../src/lib/week-list.js';

describe('liste de la semaine (mobile)', () => {
  it('liste du lundi au samedi, à cheval sur deux mois', () => {
    expect(weekDaysOf('2026-11-30', 2026)).toEqual([
      '2026-11-30',
      '2026-12-01',
      '2026-12-02',
      '2026-12-03',
      '2026-12-04',
      '2026-12-05',
    ]);
  });
  it("ne montre jamais un jour d'une autre année que celle de la vue", () => {
    expect(weekDaysOf('2026-12-28', 2026)).toEqual(['2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31']);
    expect(weekDaysOf('2026-12-28', 2027)).toEqual(['2027-01-01', '2027-01-02']);
  });
  it('ouvre la semaine du jour si le mois affiché est le mois courant', () => {
    expect(mondayFor(2026, 11, '2026-12-03', null)).toBe('2026-11-30');
  });
  it('garde la semaine choisie tant qu’elle touche le mois affiché', () => {
    expect(mondayFor(2026, 11, '2026-12-03', '2026-12-14')).toBe('2026-12-14');
  });
  it('sinon ouvre la première semaine du mois', () => {
    expect(mondayFor(2026, 8, '2026-12-03', '2026-12-14')).toBe('2026-08-31');
  });
  it('saute la semaine réduite à un dimanche', () => {
    // 1er mars 2026 = dimanche
    expect(mondayFor(2026, 2, '2026-12-03', null)).toBe('2026-03-02');
  });
  it('un dimanche, ouvre la semaine qui vient de finir si elle touche le mois', () => {
    expect(mondayFor(2026, 11, '2026-12-06', null)).toBe('2026-11-30');
  });
  it('avance et recule, sans sortir de l’année', () => {
    expect(shiftWeek('2026-11-30', 1, 2026)).toBe('2026-12-07');
    expect(shiftWeek('2026-12-28', 1, 2026)).toBe('2026-12-28');
    expect(shiftWeek('2026-12-28', -1, 2027)).toBe('2026-12-28');
  });
  it('passe le changement d’heure sans décalage', () => {
    expect(shiftWeek('2026-03-23', 1, 2026)).toBe('2026-03-30');
    expect(shiftWeek('2026-10-19', 1, 2026)).toBe('2026-10-26');
  });
  it('rattache une semaine à cheval au mois qui a le plus de jours', () => {
    expect(mainMonthOf('2026-11-30', 2026)).toBe(11);
    expect(mainMonthOf('2026-12-28', 2026)).toBe(11);
    expect(mainMonthOf('2026-12-28', 2027)).toBe(0);
  });
});

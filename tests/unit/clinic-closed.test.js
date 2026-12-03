/**
 * Tests unitaires — Fermeture de la clinique, à la journée ou à la demi-journée.
 * La journée entière garde sa clé historique (<date>_clinic_closed) : le tableau
 * de bord et la vue annuelle ne lisent qu'elle.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { store } from '../../src/store.js';
import { isClinicClosed, setClinicClosed, isClinicSlotClosed, setClinicSlotClosed } from '../../src/slots.js';
import { extractPersonIdFromKey } from '../../src/lib/planning-auth.js';

const ISO = '2026-12-24';

describe('Fermeture de la clinique par demi-journée (src/slots.js)', () => {
  beforeEach(() => {
    store.DATA = { version: 2, slots: {} };
  });

  it('ferme le matin sans fermer l’après-midi ni la journée', () => {
    setClinicSlotClosed(ISO, 'M', true);
    expect(isClinicSlotClosed(ISO, 'M')).toBe(true);
    expect(isClinicSlotClosed(ISO, 'AM')).toBe(false);
    expect(isClinicClosed(ISO)).toBe(false);
  });

  it('deux demi-journées fermées deviennent une journée fermée (clé historique seule)', () => {
    setClinicSlotClosed(ISO, 'M', true);
    setClinicSlotClosed(ISO, 'AM', true);
    expect(store.DATA.slots).toEqual({ [`${ISO}_clinic_closed`]: true });
  });

  it('une journée fermée avec l’ancien bouton ferme les deux demi-journées', () => {
    store.DATA.slots[`${ISO}_clinic_closed`] = true;
    expect(isClinicSlotClosed(ISO, 'M')).toBe(true);
    expect(isClinicSlotClosed(ISO, 'AM')).toBe(true);
  });

  it('rouvrir une demi-journée laisse l’autre fermée', () => {
    setClinicClosed(ISO, true);
    setClinicSlotClosed(ISO, 'AM', false);
    expect(isClinicClosed(ISO)).toBe(false);
    expect(isClinicSlotClosed(ISO, 'M')).toBe(true);
    expect(isClinicSlotClosed(ISO, 'AM')).toBe(false);
  });

  it('rouvrir la journée efface aussi une fermeture de demi-journée', () => {
    setClinicSlotClosed(ISO, 'M', true);
    setClinicClosed(ISO, false);
    expect(store.DATA.slots).toEqual({});
  });

  it('la clé n’est attribuée à aucune personne réelle par le serveur', () => {
    setClinicSlotClosed(ISO, 'M', true);
    expect(Object.keys(store.DATA.slots).map(extractPersonIdFromKey)).toEqual(['clinic']);
  });
});

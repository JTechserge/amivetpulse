import { describe, it, expect, beforeEach } from 'vitest';
import { FEATURE_ESIGNATURE, isFeatureEnabled, toggleFeature } from '../../src/lib/features.js';

describe('fonctionnalités activables', () => {
  let slots;
  beforeEach(() => {
    slots = {};
  });
  it('désactivée tant que rien n’est réglé, ou sans données', () => {
    expect(isFeatureEnabled(slots, FEATURE_ESIGNATURE)).toBe(false);
    expect(isFeatureEnabled(undefined, FEATURE_ESIGNATURE)).toBe(false);
  });
  it('bascule activée puis désactivée', () => {
    expect(toggleFeature(slots, FEATURE_ESIGNATURE)).toBe(true);
    expect(isFeatureEnabled(slots, FEATURE_ESIGNATURE)).toBe(true);
    expect(toggleFeature(slots, FEATURE_ESIGNATURE)).toBe(false);
    expect(isFeatureEnabled(slots, FEATURE_ESIGNATURE)).toBe(false);
  });
  it('ne touche à aucune autre clé du planning', () => {
    slots['2026-12-01_marie_M'] = 'present';
    toggleFeature(slots, FEATURE_ESIGNATURE);
    expect(slots).toEqual({ '2026-12-01_marie_M': 'present', feature_esignature: 'true' });
  });
});

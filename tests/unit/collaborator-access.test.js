import { describe, it, expect } from 'vitest';
import * as front from '../../src/lib/collaborator-access.js';
import * as edge from '../../supabase/functions/_shared/collaborator-access.ts';

describe.each([
  ['front', front],
  ['Edge', edge],
])('gestion des collaborateurs — %s', (_label, { collaboratorRefusal }) => {
  it('admin : tout est permis', () => {
    expect(collaboratorRefusal('admin', { targetRoles: ['admin'], newRole: 'admin' })).toBeNull();
  });
  it('vétérinaire associé : gère tous les comptes non admin', () => {
    expect(collaboratorRefusal('vet')).toBeNull();
    for (const r of ['vet', 'vet_employe', 'asv']) {
      expect(collaboratorRefusal('vet', { targetRoles: [r], newRole: r })).toBeNull();
    }
  });
  it('vétérinaire associé : ni toucher un compte admin, ni attribuer ce rôle', () => {
    expect(collaboratorRefusal('vet', { targetRoles: ['asv', 'admin'] })).toContain('compte administrateur');
    expect(collaboratorRefusal('vet', { targetRoles: ['vet'], newRole: 'admin' })).toContain('rôle Admin');
  });
  it('les autres rôles sont refusés', () => {
    for (const r of ['asv', 'vet_employe', undefined, null]) expect(collaboratorRefusal(r)).toContain('Accès réservé');
  });
});

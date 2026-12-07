// Ouverture d'un lien d'accès de 7 jours (?acces=<jeton>) — chantier du
// 07/12/2026, migration 20261207000003, logique dans _shared/access-link.ts.
//
// Appelée SANS compte, par l'application, au chargement du lien de l'email.
// 1. Consomme le lien de façon atomique : une seule requête qui ne réussit que
//    s'il n'est ni utilisé, ni remplacé par un renvoi, ni expiré.
// 2. Fabrique à cet instant un lien Supabase frais (invite, repli recovery si
//    le compte a déjà été activé) et le renvoie ; l'application y redirige, et
//    l'écran « choisir mon mot de passe » habituel prend la suite.
// Si la fabrication échoue, le lien est rendu (used_at remis à NULL) : une
// panne ne doit pas brûler l'invitation.
//
// Ce qu'un appelant anonyme peut apprendre : le statut d'un jeton qu'il
// possède déjà. Jeton de 256 bits, débit limité par IP.
// Aucun enjeu de paie.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { APP_URL } from '../_shared/email-template.ts';
import { accessLinkStatus, hashAccessToken, isAccessToken, type AccessLinkKind } from '../_shared/access-link.ts';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

const corsHeaders = {
  'Access-Control-Allow-Origin': 'https://jtechserge.github.io',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return json({ ok: false, reason: 'error' }, 405);

  try {
    const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, { auth: { persistSession: false } });

    const clientIp = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown';
    const { data: rlOk } = await admin.rpc('check_rate_limit', {
      p_key: `redeem-access:${clientIp}`,
      p_max: 30,
      p_window_s: 3600,
    });
    if (!rlOk) return json({ ok: false, reason: 'rate_limited' }, 429);

    const { token } = await req.json().catch(() => ({}));
    if (!isAccessToken(token)) return json({ ok: false, reason: 'unknown' });
    const hash = await hashAccessToken(token);

    const nowIso = new Date().toISOString();
    const { data: claimed, error: claimError } = await admin
      .from('access_links')
      .update({ used_at: nowIso })
      .eq('token_hash', hash)
      .is('used_at', null)
      .is('revoked_at', null)
      .gt('expires_at', nowIso)
      .select('user_id, kind');
    if (claimError) throw new Error(claimError.message);

    if (!claimed?.length) {
      const { data: row } = await admin
        .from('access_links')
        .select('expires_at, used_at, revoked_at')
        .eq('token_hash', hash)
        .maybeSingle();
      const status = accessLinkStatus(row, new Date());
      // « ok » ici = un autre onglet vient de le consommer entre les deux lectures.
      return json({ ok: false, reason: status === 'ok' ? 'used' : status });
    }

    const { user_id, kind } = claimed[0] as { user_id: string; kind: AccessLinkKind };
    try {
      const { data: userData, error: userError } = await admin.auth.admin.getUserById(user_id);
      const email = userData?.user?.email;
      if (userError || !email) throw new Error('Compte introuvable.');

      let { data: linkData, error: linkError } = await admin.auth.admin.generateLink({
        type: kind,
        email,
        options: { redirectTo: APP_URL },
      });
      // Un lien d'invitation échoue si le compte a déjà été activé → repli recovery
      if (linkError && kind === 'invite') {
        ({ data: linkData, error: linkError } = await admin.auth.admin.generateLink({
          type: 'recovery',
          email,
          options: { redirectTo: APP_URL },
        }));
      }
      if (linkError || !linkData?.properties?.action_link) throw new Error(linkError?.message || 'Lien non fabriqué.');

      return json({ ok: true, action_link: linkData.properties.action_link });
    } catch (e) {
      await admin.from('access_links').update({ used_at: null }).eq('token_hash', hash);
      throw e;
    }
  } catch (e) {
    console.error('redeem-access-link:', (e as Error).message);
    return json({ ok: false, reason: 'error' }, 500);
  }
});

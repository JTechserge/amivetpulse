import { defineConfig } from 'vite';
import { readFileSync } from 'node:fs';

// Version jointe aux signalements. Elle vient de CACHE_VERSION (public/sw.js),
// seule valeur réellement incrémentée à chaque déploiement — package.json est
// figé à 1.0.0 depuis l'origine et ne dirait rien.
function appVersion() {
  try {
    const sw = readFileSync(new URL('./public/sw.js', import.meta.url), 'utf8');
    return sw.match(/CACHE_VERSION\s*=\s*'([^']+)'/)?.[1] || 'inconnue';
  } catch {
    return 'inconnue';
  }
}

// `npm run dev` seulement. manage-users n'accepte que l'origine de production
// (CORS) : ce relais permet de LIRE la liste des collaborateurs en local. Le
// corps est figé sur `list` : aucun compte réel n'est modifiable par ce chemin.
// Les droits restent vérifiés par la fonction (jeton de l'utilisateur transmis).
function devCollaboratorsList() {
  return {
    name: 'dev-collaborators-list',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use('/__dev/collaborateurs', async (req, res) => {
        res.setHeader('Content-Type', 'application/json');
        try {
          const upstream = await fetch('https://ubowqtowyqmpraoxbaoo.supabase.co/functions/v1/manage-users', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              authorization: req.headers.authorization ?? '',
              apikey: req.headers.apikey ?? '',
            },
            body: JSON.stringify({ action: 'list' }),
          });
          res.statusCode = upstream.status;
          res.end(await upstream.text());
        } catch {
          res.statusCode = 502;
          res.end(JSON.stringify({ error: 'Serveur injoignable' }));
        }
      });
    },
  };
}

export default defineConfig({
  plugins: [devCollaboratorsList()],
  root: 'src',
  base: '/amivetpulse/',
  publicDir: '../public',
  // Exposée via import.meta.env plutôt qu'en global : pas de nouveau nom à
  // déclarer dans eslint.config.js, qui est protégé en écriture.
  define: { 'import.meta.env.VITE_APP_VERSION': JSON.stringify(appVersion()) },
  build: {
    outDir: '../dist',
    emptyOutDir: true,
  },
});

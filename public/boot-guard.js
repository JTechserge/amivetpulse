// Chargé avant l'application, dans un fichier à part car la CSP interdit le code en ligne.
// Évite l'écran de connexion vide : page ancienne dont les fichiers n'existent plus,
// ou démarrage bloqué. N'efface jamais ni session ni saisies.
(function () {
  var STUCK_MS = 12000;
  var RELOAD_GAP_MS = 60000;
  var KEY = 'amivet_boot_reload_at';

  function reload() {
    var url = new URL(location.href);
    url.searchParams.set('r', String(Date.now())); // contourne la page gardée par le navigateur
    location.replace(url.toString());
  }

  function showRetry() {
    var box = document.getElementById('login-content');
    var overlay = document.getElementById('login-overlay');
    if (!box || box.childElementCount || (overlay && overlay.classList.contains('hidden'))) return;
    var text = document.createElement('p');
    text.textContent = "L'application n'a pas pu démarrer.";
    var btn = document.createElement('button');
    btn.id = 'boot-retry';
    btn.type = 'button';
    btn.className = 'btn btn-primary';
    btn.textContent = 'Réessayer';
    btn.onclick = reload;
    box.append(text, btn);
  }

  function whenReady(fn) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', fn);
    else fn();
  }

  window.addEventListener(
    'error',
    function (e) {
      var el = e.target;
      if (!el || el.tagName !== 'SCRIPT') return;
      var last;
      try {
        last = Number(sessionStorage.getItem(KEY)) || 0;
        // Horloge reculée : on considère que l'essai vient d'avoir lieu.
        if (Math.abs(Date.now() - last) > RELOAD_GAP_MS) {
          sessionStorage.setItem(KEY, String(Date.now()));
          reload();
          return;
        }
      } catch {
        // Stockage indisponible : pas de rechargement automatique, il pourrait boucler.
      }
      whenReady(showRetry);
    },
    true
  );

  setTimeout(function () {
    whenReady(showRetry);
  }, STUCK_MS);

  // Retire le paramètre technique de l'adresse.
  var here = new URL(location.href);
  if (here.searchParams.has('r')) {
    here.searchParams.delete('r');
    history.replaceState(history.state, '', here.toString());
  }
})();

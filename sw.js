// Service worker de l'app « Révisions partiels » : notifications et secours hors ligne.
// Réseau d'abord : à chaque ouverture avec du réseau, l'app charge la dernière version publiée.
// La copie en cache ne sert que si le réseau ne répond pas.
const CACHE = 'rv-hors-ligne-v1';
// À l'installation, on garde déjà la page et les fiches : l'app s'ouvre hors ligne dès la première visite.
self.addEventListener('install', (e) => {
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE).then((c) => Promise.all(['./', 'fiches.html', 'manifest.json', 'icon-192.png'].map((u) => c.add(new Request(u, { cache: 'no-cache' })).catch(() => {})))));
});
self.addEventListener('activate', (e) => e.waitUntil(
  caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())
));

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;
  // Les vidéos passent directement par le réseau (lecture par morceaux, pas de copie hors ligne).
  if (new URL(req.url).pathname.includes('/videos/')) return;
  // Fiches de synthèse : la copie en cache s'affiche tout de suite, la version du réseau la remplace en arrière-plan
  // (elle sera visible à l'ouverture suivante).
  if (new URL(req.url).pathname.endsWith('/fiches.html') && req.cache !== 'reload') {
    const maj = fetch(req, { cache: 'no-cache' }).then((rep) => { if (rep.ok) { const c = rep.clone(); caches.open(CACHE).then((x) => x.put(req, c)); } return rep; });
    e.waitUntil(maj.catch(() => {}));
    e.respondWith(caches.match(req, { ignoreSearch: true }).then((r) => r || maj));
    return;
  }
  // Réseau lent (métro, train) : au bout de 4 s, on sert la copie en cache si elle existe ;
  // la réponse du réseau met quand même le cache à jour pour la prochaine ouverture.
  const secours = () => caches.match(req, { ignoreSearch: true }).then((r) => r || (req.mode === 'navigate' ? caches.match('./', { ignoreSearch: true }) : undefined));
  const reseau = fetch(req, { cache: 'no-cache' }).then((rep) => {
    if (rep.ok) { const copie = rep.clone(); caches.open(CACHE).then((c) => c.put(req, copie)); }
    return rep;
  });
  e.waitUntil(reseau.catch(() => {}));
  e.respondWith(new Promise((ok) => {
    let fini = false;
    const t = setTimeout(() => secours().then((r) => { if (r && !fini) { fini = true; ok(r); } }), 4000);
    reseau.then((rep) => { if (!fini) { fini = true; clearTimeout(t); ok(rep); } })
      .catch(() => { clearTimeout(t); secours().then((r) => { if (!fini) { fini = true; ok(r || Response.error()); } }); });
  }));
});

self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (err) { d = {}; }
  e.waitUntil(self.registration.showNotification(d.title || 'Réviser les partiels', {
    body: d.body || "C'est l'heure de ta séance de révision.",
    icon: 'icon-192.png',
    badge: 'icon-192.png',
    tag: 'rv-rappel',
    data: { url: d.url || './' },
  }));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL((e.notification.data && e.notification.data.url) || './', self.registration.scope).href;
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((liste) => {
    for (const c of liste) {
      if (c.url.startsWith(self.registration.scope) && 'focus' in c) { if ('navigate' in c) c.navigate(url); return c.focus(); }
    }
    return self.clients.openWindow(url);
  }));
});

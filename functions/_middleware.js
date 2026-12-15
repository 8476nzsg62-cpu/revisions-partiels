// Porte d'entrée de l'app quand elle est hébergée sur Cloudflare Pages.
// Sans session valide, seuls la page de connexion et les icônes sont servis :
// les fiches, les quiz, les vidéos et le code de l'app restent inaccessibles.
// Liaison requise dans le projet Pages : espace KV « revisions-notifs » sous le nom RV.

const LIBRES = new Set(['/porte', '/porte.html', '/manifest.json', '/icon-180.png', '/icon-192.png', '/icon-512.png', '/favicon.ico', '/LICENSE']);
const SESSION_JOURS = 180;

const lireCookie = (req, nom) => {
  const c = req.headers.get('Cookie') || '';
  const m = c.match(new RegExp('(?:^|;\\s*)' + nom + '=([A-Za-z0-9_-]{20,80})'));
  return m ? m[1] : null;
};
const jeton = () => {
  const b = crypto.getRandomValues(new Uint8Array(24));
  let s = '';
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const json = (o, status, extra) => new Response(JSON.stringify(o), { status: status || 200, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...(extra || {}) } });

export async function onRequest(ctx) {
  const { request: req, env, next } = ctx;
  const url = new URL(req.url);
  const chemin = url.pathname;

  // Ouvrir une session : l'identifiant vient de la connexion faite sur la page porte.
  if (chemin === '/porte/session' && req.method === 'POST') {
    let d = {};
    try { d = await req.json(); } catch { /* corps vide */ }
    const id = String(d.id || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
    const u = id ? await env.RV.get('u:' + id, 'json') : null;
    if (!u || u.off) return json({ erreur: 'compte inconnu ou désactivé' }, 403);
    const t = jeton();
    await env.RV.put('s:' + t, JSON.stringify({ id, cree: new Date().toISOString() }), { expirationTtl: SESSION_JOURS * 86400 });
    return json({ ok: true }, 200, { 'Set-Cookie': `rvs=${t}; Path=/; Max-Age=${SESSION_JOURS * 86400}; Secure; HttpOnly; SameSite=Lax` });
  }
  if (chemin === '/porte/sortie' && req.method === 'POST') {
    const t = lireCookie(req, 'rvs');
    if (t) await env.RV.delete('s:' + t);
    return json({ ok: true }, 200, { 'Set-Cookie': 'rvs=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax' });
  }

  if (LIBRES.has(chemin)) return next();

  const t = lireCookie(req, 'rvs');
  const s = t ? await env.RV.get('s:' + t, 'json') : null;
  let ok = !!s;
  // Pour les pages, on vérifie aussi que le compte n'a pas été désactivé entre-temps.
  if (ok && (req.headers.get('Accept') || '').includes('text/html')) {
    const u = await env.RV.get('u:' + s.id, 'json');
    ok = !!u && !u.off;
  }
  if (ok) {
    const rep = await next();
    const h = new Headers(rep.headers);
    h.set('Cache-Control', 'private, no-cache');
    return new Response(rep.body, { status: rep.status, statusText: rep.statusText, headers: h });
  }

  // Pas de session : une page renvoie vers la connexion, tout le reste est refusé.
  if (req.method === 'GET' && (chemin === '/' || chemin.endsWith('.html') || (req.headers.get('Accept') || '').includes('text/html'))) {
    return Response.redirect(new URL('/porte', url).toString(), 302);
  }
  return new Response('Connexion requise', { status: 401, headers: { 'Cache-Control': 'no-store' } });
}

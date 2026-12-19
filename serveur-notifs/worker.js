// Serveur de notifications push de l'app « Révisions partiels ».
// Cloudflare Worker (format module) avec :
//  - un espace KV lié sous le nom RV (abonnements + clés VAPID) ;
//  - un déclencheur planifié toutes les 15 minutes (*/15 * * * *).
// Aucune clé à copier : la paire VAPID est générée au premier appel et rangée dans le KV.

const APP = 'https://8476nzsg62-cpu.github.io/revisions-partiels/';
const ORIGINES = ['https://8476nzsg62-cpu.github.io'];
// L'app hébergée sur Cloudflare Pages (revisions-….pages.dev) est aussi autorisée.
const autorise = (o) => ORIGINES.includes(o) || /^https:\/\/([a-z0-9-]+\.)?revisions[a-z0-9-]*\.pages\.dev$/.test(o || '');
const PREMIER_PARTIEL = '2027-01-11';
const PUSH_HOTES = /(^|\.)(fcm\.googleapis\.com|push\.apple\.com|push\.services\.mozilla\.com|notify\.windows\.com)$/;

const te = new TextEncoder();
const b64u = (buf) => {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = '';
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const unb64u = (s) => {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
};
const cat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};

async function hkdf(salt, ikm, info, len) {
  const k = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, k, len * 8));
}

// Chiffrement RFC 8291 (aes128gcm). opts.asKeys / opts.salt servent uniquement aux tests.
export async function chiffrer(abo, texte, opts = {}) {
  const uaPublic = unb64u(abo.keys.p256dh);
  const auth = unb64u(abo.keys.auth);
  const as = opts.asKeys || await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', as.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const secret = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, as.privateKey, 256));
  const ikm = await hkdf(auth, secret, cat(te.encode('WebPush: info\0'), uaPublic, asPublic), 32);
  const salt = opts.salt || crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, te.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, te.encode('Content-Encoding: nonce\0'), 12);
  const aes = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const chiffre = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aes, cat(te.encode(texte), new Uint8Array([2]))));
  const entete = new Uint8Array(21);
  entete.set(salt, 0);
  new DataView(entete.buffer).setUint32(16, 4096);
  entete[20] = asPublic.length;
  return cat(entete, asPublic, chiffre);
}

async function clesVapid(env) {
  const deja = await env.RV.get('cfg:vapid', 'json');
  if (deja) return deja;
  const paire = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const cles = {
    publique: b64u(await crypto.subtle.exportKey('raw', paire.publicKey)),
    privee: await crypto.subtle.exportKey('jwk', paire.privateKey),
  };
  await env.RV.put('cfg:vapid', JSON.stringify(cles));
  return cles;
}

async function jetonVapid(cles, endpoint) {
  const aud = new URL(endpoint).origin;
  const enTete = b64u(te.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const corps = b64u(te.encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: APP })));
  const cle = await crypto.subtle.importKey('jwk', cles.privee, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, cle, te.encode(enTete + '.' + corps));
  return `vapid t=${enTete}.${corps}.${b64u(sig)}, k=${cles.publique}`;
}

async function envoyer(env, abo, message) {
  const cles = await clesVapid(env);
  const corps = await chiffrer(abo, JSON.stringify(message));
  return fetch(abo.endpoint, {
    method: 'POST',
    headers: {
      Authorization: await jetonVapid(cles, abo.endpoint),
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: '43200',
      Urgency: 'normal',
    },
    body: corps,
  });
}

const cleAbo = async (endpoint) => 'sub:' + b64u(await crypto.subtle.digest('SHA-256', te.encode(endpoint))).slice(0, 24);

function heureLocale(date, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date).map((x) => [x.type, x.value]));
  return { jour: `${p.year}-${p.month}-${p.day}`, minutes: +p.hour * 60 + +p.minute };
}
const ecart = (a, b) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 864e5);

function message(jour, etat) {
  const j = ecart(jour, PREMIER_PARTIEL);
  const avant = j > 1 ? `J-${j} avant le premier partiel. ` : j === 1 ? 'Premier partiel demain. ' : '';
  let suite = "C'est l'heure de ta séance : ouvre ton programme du jour.";
  if (etat && (etat.b1 > 0 || etat.top)) {
    const cartes = etat.b1 > 0 ? `${etat.b1} carte${etat.b1 > 1 ? 's' : ''} à revoir` : '';
    const prio = etat.top ? `priorité : ${etat.top}` : '';
    suite = [cartes, prio].filter(Boolean).join(', ') + '.';
    suite = suite.charAt(0).toUpperCase() + suite.slice(1);
  }
  return { title: 'Réviser les partiels', body: avant + suite, url: APP + '#planning' };
}


// ---------- Analyse d'un cours par une IA (onglet « Mes cours ») ----------
// Claude (API Anthropic) si le secret ANTHROPIC_API_KEY est défini, sinon Workers AI (liaison AI).
const IA_PAR_JOUR = 40;
const CONSIGNE = `Tu es enseignant en licence professionnelle banque, assurance, finance. À partir du cours fourni, tu prépares le matériel de révision d'un étudiant pour ses partiels.
Règles :
- Reste fidèle au cours. N'invente aucun chiffre, aucune date, aucun article de loi, aucun taux qui n'y figure pas.
- Si le cours contient une erreur évidente (calcul faux, notion inversée), garde l'information du cours et ajoute un point qui commence par « À vérifier : » pour l'expliquer.
- Français clair et précis, phrases courtes, définitions intégrées dans la phrase.
- Réponds uniquement par un objet JSON valide, sans aucun texte avant ou après, de la forme :
{"fiche":[{"titre":"titre de la partie","points":["Notion : explication courte", "..."]}],
 "cles":[["valeur ou formule","ce qu'elle désigne"]],
 "cartes":[["question","réponse","chapitre"]],
 "qcm":[["question",["choix 1","choix 2","choix 3"],0,"explication de la bonne réponse"]]}
Contenu attendu :
- fiche : 3 à 10 parties qui suivent le plan du cours, 3 à 10 points par partie, l'essentiel à retenir ;
- cles : 4 à 12 chiffres, seuils, dates ou formules clés tirés du cours, en privilégiant les règles et formules générales plutôt que les chiffres d'un exemple ;
- cartes : 15 à 60 flashcards qui couvrent tout le cours, une notion par carte, réponses courtes ;
- qcm : 8 à 20 questions à 3 choix, mauvaises réponses plausibles, index (0, 1 ou 2) de la bonne réponse, explication d'une phrase. La liste qcm ne doit jamais être vide.`;

const txt = (v, n) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, n);
function nettoyerIA(o) {
  const arr = (x) => (Array.isArray(x) ? x : []);
  const v = (x, ...noms) => { if (Array.isArray(x)) return undefined; for (const n of noms) if (x && x[n] != null) return x[n]; return undefined; };
  const fiche = arr(o.fiche).slice(0, 12).map((p) => ({ titre: txt(v(p, 'titre', 'title') ?? '', 90), points: arr(v(p, 'points', 'items')).slice(0, 14).map((x) => txt(x, 420)).filter(Boolean) })).filter((p) => p.titre && p.points.length);
  const cles = arr(o.cles).slice(0, 14).map((k) => Array.isArray(k) ? k : [v(k, 'valeur', 'value'), v(k, 'libelle', 'designe', 'label', 'description')]).map((k) => [txt(k[0], 40), txt(k[1], 90)]).filter((k) => k[0] && k[1]);
  const cartes = arr(o.cartes).slice(0, 90).map((k) => Array.isArray(k) ? k : [v(k, 'question', 'q'), v(k, 'reponse', 'réponse', 'answer', 'r'), v(k, 'chapitre', 'chapter')]).map((k) => [txt(k[0], 300), txt(k[1], 900), txt(k[2], 60)]).filter((k) => k[0].length > 2 && k[1].length > 1);
  const bonne = (b, choix) => {
    if (typeof b === 'number') return Math.round(b);
    const t = String(b == null ? '' : b).trim();
    if (/^\d+$/.test(t)) return +t;
    if (/^[A-Da-d]$/.test(t)) return t.toUpperCase().charCodeAt(0) - 65;
    return choix.findIndex((c) => c.toLowerCase() === t.toLowerCase());
  };
  const qcm = arr(o.qcm).slice(0, 30).map((q) => {
    const brut = Array.isArray(q) ? q : [v(q, 'question', 'q'), v(q, 'choix', 'options', 'reponses', 'réponses'), v(q, 'bonne', 'reponse', 'réponse', 'correct', 'index', 'answer'), v(q, 'explication', 'explanation')];
    const choix = arr(brut[1]).map((c) => txt(c, 200));
    return [txt(brut[0], 300), choix, bonne(brut[2], choix), txt(brut[3], 420)];
  }).filter((q) => q[0] && q[1].length >= 2 && q[1].length <= 5 && q[1].every(Boolean) && q[2] >= 0 && q[2] < q[1].length);
  return { fiche, cles, cartes, qcm };
}
function extraireJSON(t) {
  if (t && typeof t === 'object') return t;
  t = String(t || '');
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a < 0 || b <= a) throw new Error('réponse illisible');
  return JSON.parse(t.slice(a, b + 1));
}
async function analyser(env, titre, matiere, texte) {
  const demande = `Matière : ${matiere || 'non précisée'}\nTitre du cours : ${titre}\n\nCOURS :\n${texte}`;
  if (env.ANTHROPIC_API_KEY) {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: env.MODELE_CLAUDE || 'claude-sonnet-5-5', max_tokens: 12000, system: CONSIGNE, messages: [{ role: 'user', content: demande }] }),
    });
    const j = await r.json();
    if (!r.ok) throw new Error('Claude : ' + ((j.error && j.error.message) || r.status));
    return { ...nettoyerIA(extraireJSON((j.content || []).map((c) => c.text || '').join(''))), par: 'Claude' };
  }
  if (!env.AI) throw new Error('aucune IA configurée sur le serveur');
  const r = await env.AI.run(env.MODELE_WAI || '@cf/meta/llama-3.3-70b-instruct-fp8-fast', {
    messages: [{ role: 'system', content: CONSIGNE }, { role: 'user', content: demande }],
    max_tokens: 6000, temperature: 0.2,
  });
  return { ...nettoyerIA(extraireJSON(r && r.response)), par: 'Workers AI' };
}

// ---------- Onglet « Actualités » : flux d'actualité résumés et reliés au cours ----------
// Toutes les 15 minutes (cron), on lit 3 flux à tour de rôle et on résume au plus 1 article nouveau,
// dans la limite de ACTUS_PAR_JOUR résumés par jour. On ne stocke que titre, lien, résumé et chiffres clés.
const ACTUS_PAR_JOUR = 30;
const SOURCES = [
  { n: 'MoneyVox', u: 'https://www.moneyvox.fr/actu/rss.php', fin: 1 },
  { n: 'Les Echos', u: 'https://services.lesechos.fr/rss/les-echos-finance-marches.xml', fin: 1 },
  { n: 'Les Echos', u: 'https://services.lesechos.fr/rss/les-echos-economie.xml' },
  { n: 'Les Echos', u: 'https://services.lesechos.fr/rss/les-echos-patrimoine.xml', fin: 1 },
  { n: 'Le Monde', u: 'https://www.lemonde.fr/economie/rss_full.xml' },
  { n: 'franceinfo', u: 'https://www.francetvinfo.fr/economie.rss' },
  { n: 'AMF', u: 'https://www.amf-france.org/fr/flux-rss/display/30', fin: 1, pub: 1 },
  { n: 'AMF', u: 'https://www.amf-france.org/fr/flux-rss/display/22', fin: 1, pub: 1 },
  { n: 'Vie publique', u: 'https://www.vie-publique.fr/actualites-feeds.xml', pub: 1 },
  { n: 'DG Trésor', u: 'https://www.tresor.economie.gouv.fr/Flux/Atom/Articles/Tags/Politique-macroeconomique', fin: 1, pub: 1 },
  { n: 'BCE', u: 'https://www.ecb.europa.eu/rss/press.html', fin: 1, pub: 1, intl: 1 },
  { n: 'Réserve fédérale', u: 'https://www.federalreserve.gov/feeds/press_all.xml', fin: 1, pub: 1, intl: 1 },
  { n: 'BBC', u: 'https://feeds.bbci.co.uk/news/business/rss.xml', intl: 1 },
  { n: 'The Guardian', u: 'https://www.theguardian.com/uk/business/rss', intl: 1 },
  { n: 'CNBC', u: 'https://www.cnbc.com/id/10000664/device/rss/rss.html', fin: 1, intl: 1 },
];
const MOTS = /banq|bancaire|cr[ée]dit|taux|bce|fed\b|inflation|assur|mutuelle|[ée]pargne|livret|bourse|march[ée]s?|action|obligation|imp[ôo]t|fiscal|taxe|immobili|logement|pib|croissance|ch[ôo]mage|emploi|dette|d[ée]ficit|budget|retraite|per\b|placement|sinistre|fraude|amf|acpr|bank|rate|insur|econom|gdp|stock|bond|tax|mortgage|recession|tariff|currency|euro|dollar|crypto|bitcoin/i;
const MATIERES = `G Gestion des risques (risques bancaires, Bâle, LCB-FT, surendettement, BCE et ACPR)
C Crédit immobilier (taux, endettement, PTZ, assurance emprunteur, garanties)
E Entrepreneuriat (création d'entreprise, financement, statuts)
A Entreprise d'assurance (marché de l'assurance, contrat, prime, assureurs)
F Système financier (BCE, taux directeurs, marchés, bourse, obligations, crises financières)
N Analyse financière (résultats d'entreprises, rentabilité, endettement des entreprises)
M Assurance auto et habitation (auto, MRH, bonus-malus, catastrophes)
S Gestion des sinistres (indemnisation, catastrophes naturelles, fraude)
Y Macroéconomie (croissance, inflation, monnaie, chômage, dette publique, inégalités, politiques économiques)
B1 Fondamentaux banque et assurance (banques, PNB, régulation, assurance vie, PER, transmission)
R Relation client (relation bancaire, conseil, commercial)
P Approche patrimoniale (patrimoine, immobilier locatif, SCPI, épargne logement)
V Fiscalité des revenus (impôt sur le revenu, PFU, revenus fonciers, plus-values, IFI)`;
const CONSIGNE_ACTU = `Tu prépares une revue de presse pour des étudiants en licence professionnelle banque, assurance, finance (France).
On te donne le titre, le chapeau et le début d'un article (parfois en anglais).
Règles :
- Écris en français, même si l'article est en anglais.
- N'utilise que les faits du texte fourni. N'invente aucun chiffre, aucune date, aucune citation. Si le texte est trop court, résume seulement ce qu'il dit.
- "pertinent" vaut false si l'article n'a pas de lien utile avec la banque, l'assurance, la finance, l'épargne, la fiscalité, l'immobilier ou la macroéconomie (faits divers, sport, people, publicité, offre commerciale d'une seule marque).
- "resume" : 3 ou 4 phrases claires, sans reprendre de phrases entières de l'article.
- "chiffres" : 0 à 4 chiffres clés tirés du texte, chacun sous la forme "valeur : ce qu'elle mesure".
- "matiere" : le code de la matière du cours la plus liée, parmi la liste ; "partie" : 2 à 5 mots-clés de la notion du cours concernée ; "notion" : une phrase qui commence par « À relier à » et explique le lien avec le cours.
- "theme" : banque, assurance, marches, economie, fiscalite, immobilier ou epargne.
Matières :
${MATIERES}
Réponds uniquement par un objet JSON valide :
{"pertinent":true,"titre":"titre en français","resume":"...","chiffres":["..."],"theme":"...","matiere":"Y","partie":"...","notion":"À relier à ..."}`;

const ent = (t) => String(t || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;|&#39;|&rsquo;/g, "'");
const nu = (t) => ent(String(t || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
const balise = (x, b) => { const m = x.match(new RegExp('<' + b + '(?:\\s[^>]*)?>([\\s\\S]*?)</' + b + '>', 'i')); return m ? m[1] : ''; };
const UA = { 'user-agent': 'Mozilla/5.0 (compatible; RevisionsPartiels/1.0; +https://8476nzsg62-cpu.github.io/revisions-partiels/)', accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, text/html;q=0.8' };

async function lireFlux(src) {
  const r = await fetch(src.u, { headers: UA, redirect: 'follow' });
  if (!r.ok) return [];
  const x = (await r.text()).slice(0, 400000);
  const blocs = x.match(/<item[\s>][\s\S]*?<\/item>/gi) || x.match(/<entry[\s>][\s\S]*?<\/entry>/gi) || [];
  return blocs.slice(0, 25).map((b) => {
    let l = nu(balise(b, 'link'));
    if (!l) { const m = b.match(/<link[^>]*href="([^"]+)"/i); l = m ? ent(m[1]) : ''; }
    const d = Date.parse(nu(balise(b, 'pubDate') || balise(b, 'updated') || balise(b, 'published') || balise(b, 'dc:date')));
    return { s: src.n, l: l.trim(), t: nu(balise(b, 'title')).slice(0, 220), d: nu(balise(b, 'description') || balise(b, 'summary') || balise(b, 'content')).slice(0, 700), p: isNaN(d) ? Date.now() : d, fin: !!src.fin, pub: !!src.pub, intl: !!src.intl };
  }).filter((it) => /^https:\/\//.test(it.l) && it.t);
}

async function lirePage(url) {
  try {
    const r = await fetch(url, { headers: UA, redirect: 'follow' });
    const xfo = (r.headers.get('x-frame-options') || '').toLowerCase();
    const csp = (r.headers.get('content-security-policy') || '').toLowerCase();
    const fa = (csp.match(/frame-ancestors([^;]*)/) || [])[1];
    const cadre = r.ok && !xfo && !(fa !== undefined && !/(^|\s)\*(\s|$)|8476nzsg62-cpu\.github\.io/.test(fa));
    if (!r.ok) return { texte: '', cadre: false };
    const h = (await r.text()).slice(0, 300000).replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ');
    const ps = (h.match(/<p[\s>][\s\S]*?<\/p>/gi) || []).map(nu).filter((p) => p.length > 60);
    return { texte: ps.join('\n').slice(0, 3000), cadre };
  } catch { return { texte: '', cadre: false }; }
}

async function iaActu(env, it, texte) {
  const demande = `Source : ${it.s}${it.intl ? ' (internationale)' : ''}\nTitre : ${it.t}\nChapeau : ${it.d}\n\nDébut de l'article :\n${texte || '(non disponible)'}`;
  if (env.ANTHROPIC_API_KEY) {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: env.MODELE_CLAUDE_ACTU || 'claude-haiku-5-5', max_tokens: 900, system: CONSIGNE_ACTU, messages: [{ role: 'user', content: demande }] }),
    });
    const j = await r.json();
    if (!r.ok) throw new Error('Claude : ' + ((j.error && j.error.message) || r.status));
    return extraireJSON((j.content || []).map((c) => c.text || '').join(''));
  }
  if (!env.AI) throw new Error('aucune IA');
  const r = await env.AI.run(env.MODELE_WAI || '@cf/meta/llama-3.3-70b-instruct-fp8-fast', {
    messages: [{ role: 'system', content: CONSIGNE_ACTU }, { role: 'user', content: demande }], max_tokens: 700, temperature: 0.2,
  });
  return extraireJSON(r && r.response);
}

const CODES_M = ['G', 'C', 'E', 'A', 'F', 'N', 'M', 'S', 'Y', 'B1', 'R', 'P', 'V'];
const THEMES = ['banque', 'assurance', 'marches', 'economie', 'fiscalite', 'immobilier', 'epargne'];

// n : nombre maximal d'articles à résumer ; nf : nombre de flux lus dans ce passage
async function majActus(env, n = 1, nf = 3) {
  // Le quota quotidien suit la journée de Paris : il repart à zéro à minuit, avant la fournée de 6 h.
  const jour = heureLocale(new Date(), 'Europe/Paris').jour;
  const cpt = +(await env.RV.get('actu:n:' + jour)) || 0;
  if (cpt >= ACTUS_PAR_JOUR) return { ajoutes: 0, raison: 'quota du jour atteint' };
  const tour = +(await env.RV.get('actu:tour')) || 0;
  const srcs = Array.from({ length: Math.min(nf, SOURCES.length) }, (_, i) => SOURCES[(tour + i) % SOURCES.length]);
  await env.RV.put('actu:tour', String((tour + srcs.length) % SOURCES.length));
  const vus = new Set((await env.RV.get('actu:vus', 'json')) || []);
  const lus = (await Promise.all(srcs.map((s) => lireFlux(s).catch(() => [])))).flat();
  const frais = lus.filter((it) => !vus.has(it.l) && Date.now() - it.p < 4 * 864e5 && (it.fin || MOTS.test(it.t + ' ' + it.d)))
    .sort((a, b) => b.p - a.p);
  const liste = (await env.RV.get('cfg:actus', 'json')) || [];
  let ajoutes = 0, faits = 0;
  for (const it of frais) {
    if (faits >= n || cpt + faits >= ACTUS_PAR_JOUR) break;
    vus.add(it.l); faits++;
    try {
      const pg = await lirePage(it.l);
      let r;
      try { r = await iaActu(env, it, pg.texte); } catch { r = null; }
      if (r && r.pertinent === false) continue;
      if (!r) {
        if (!it.d && !pg.texte) continue;
        // IA indisponible : on garde l'article avec le chapeau du flux comme résumé, et toujours son lien.
        r = { titre: it.t, resume: (it.d || pg.texte).slice(0, 600), chiffres: [], theme: 'economie' };
      }
      if (!String(r.resume || '').trim()) r.resume = (it.d || pg.texte || '').slice(0, 600);
      const m = CODES_M.includes(String(r.matiere)) ? String(r.matiere) : '';
      liste.unshift({
        id: alea(8), s: it.s, intl: it.intl, l: it.l, p: it.p, f: pg.cadre,
        t: propre(r.titre || it.t, 220), to: it.intl ? propre(it.t, 220) : undefined,
        r: propre(r.resume, 900), c: (Array.isArray(r.chiffres) ? r.chiffres : []).slice(0, 4).map((x) => propre(x, 160)).filter(Boolean),
        th: THEMES.includes(r.theme) ? r.theme : 'economie', m, pa: propre(r.partie, 80), no: propre(r.notion, 260),
      });
      ajoutes++;
    } catch { /* article suivant au prochain passage */ }
  }
  if (faits) await env.RV.put('actu:n:' + jour, String(cpt + faits), { expirationTtl: 3 * 86400 });
  await env.RV.put('actu:vus', JSON.stringify([...vus].slice(-1500)));
  const garde = liste.filter((x) => Date.now() - x.p < 21 * 864e5).sort((a, b) => b.p - a.p).slice(0, 120);
  await env.RV.put('cfg:actus', JSON.stringify(garde));
  if (ajoutes) await env.RV.put('cfg:actus:maj', new Date().toISOString());
  return { ajoutes, lus: lus.length, candidats: frais.length, sources: srcs.map((s) => s.n) };
}


// ---------- Comptes : codes d'accès, profils, progression, classement ----------
const PARCOURS_OK = ['BP', 'BA'];
const ALPHA = 'ABCDEFGHJKMNPQRSTUVWXYZ', CHIF = '23456789';
const norm = (c) => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
// Code d'accès : 3 caractères, au moins une lettre, un chiffre en 1re ou 2e position
// (jamais la forme « 2 lettres + chiffres » des codes personnels comme JD1).
function nouveauxCodes(existants, n) {
  const pris = new Set(existants);
  const out = [];
  const tire = (s) => s[crypto.getRandomValues(new Uint8Array(1))[0] % s.length];
  while (out.length < n) {
    const pos = crypto.getRandomValues(new Uint8Array(1))[0] % 2;
    const c = [0, 1, 2].map((i) => (i === pos ? tire(CHIF) : tire(ALPHA + CHIF))).join('');
    if (!/[A-Z]/.test(c) || pris.has(c)) continue;
    pris.add(c); out.push(c);
  }
  return out;
}
async function codesAcces(env) {
  let codes = await env.RV.get('cfg:codes', 'json');
  if (!codes) {
    codes = nouveauxCodes([], 100).map((c, i) => ({ c, ligne: i + 1, id: null, off: false }));
    await env.RV.put('cfg:codes', JSON.stringify(codes));
  }
  return codes;
}
const initiale = (t) => (String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().match(/[A-Z]/) || ['X'])[0];
const profilPublic = (u) => ({ id: u.id, prenom: u.prenom, nom: u.nom, parcours: u.parcours, public: u.public !== false });
// XP : sans maximum, par matière. Le téléphone envoie ses totaux ; le serveur n'accepte
// qu'une hausse limitée par jour et par matière, pour qu'on ne puisse pas s'inventer des XP.
const XP_CAP_JOUR = 600, XP_CAP_BONUS = 100, XP_CAP_DEPART = 20000, XP_BAISSE_MAX = 200;
const heureParis = () => new Date(Date.now() + 3600e3);
const jourXp = () => heureParis().toISOString().slice(0, 10);
const semaineXp = () => { const d = heureParis(); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); return d.toISOString().slice(0, 10); };
const xpTotal = (xp) => Object.values(xp || {}).reduce((a, v) => a + v, 0);
const xpPropre = (recu) => {
  if (!recu || typeof recu !== 'object' || Array.isArray(recu)) return null;
  const o = {};
  for (const [k, v] of Object.entries(recu).slice(0, 40)) {
    if (/^(_|[A-Z][A-Z0-9]?)$/.test(k) && Number.isFinite(+v)) o[k] = Math.max(0, Math.min(1e7, Math.round(+v)));
  }
  return o;
};
// Plusieurs appareils : chacun envoie son total et la base (le total du compte qu'il a reçu à sa
// dernière synchro). Seul l'écart total - base, gagné ou perdu sur cet appareil, change le compte.
// Sans base (appareil pas encore aligné), on ne fait jamais baisser le compte.
function majXp(u, recu, baseRecue) {
  const propres = xpPropre(recu);
  if (!propres) return;
  const base = xpPropre(baseRecue);
  const jour = jourXp(), sem = semaineXp();
  if (!u.sem || u.sem.w !== sem) u.sem = { w: sem, v: 0 };
  if (!u.xp) {
    // Première synchro : on reprend la progression déjà faite, dans une limite raisonnable.
    u.xp = {};
    for (const k in propres) u.xp[k] = Math.min(propres[k], XP_CAP_DEPART);
    u.xj = { j: jour, g: {} };
    return;
  }
  if (!u.xj || u.xj.j !== jour) u.xj = { j: jour, g: {} };
  for (const k in propres) {
    const avant = u.xp[k] || 0;
    let delta = base ? propres[k] - (base[k] || 0) : Math.max(0, propres[k] - avant);
    if (delta > 0) {
      const reste = Math.max(0, (k === '_' ? XP_CAP_BONUS : XP_CAP_JOUR) - (u.xj.g[k] || 0));
      delta = Math.min(delta, reste);
      u.xj.g[k] = (u.xj.g[k] || 0) + delta;
    } else delta = Math.max(delta, -XP_BAISSE_MAX);
    if (!delta) continue;
    u.xp[k] = Math.max(0, avant + delta);
    u.sem.v = Math.max(0, u.sem.v + delta);
  }
}
async function majClassement(env, u) {
  const liste = ((await env.RV.get('cfg:cl2', 'json')) || []).filter((x) => x.id !== u.id);
  if (!u.off) liste.push({ id: u.id, prenom: u.prenom, nom: u.nom, parcours: u.parcours, score: u.score || 0, rang: u.rang || 'G', serie: u.serie || 0, xp: u.xp || {}, sem: u.sem || null, public: u.public !== false, maj: u.derniere });
  liste.sort((a, b) => b.score - a.score || b.serie - a.serie);
  await env.RV.put('cfg:cl2', JSON.stringify(liste));
}

const alea = (n) => {
  const A = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  return Array.from(crypto.getRandomValues(new Uint8Array(n)), (x) => A[x % A.length]).join('');
};
async function codeAdmin(env) {
  let c = await env.RV.get('cfg:admin');
  if (!c) { c = alea(16); await env.RV.put('cfg:admin', c); }
  return c;
}
const hache = async (t) => b64u(await crypto.subtle.digest('SHA-256', te.encode(t))).slice(0, 32);
const poignee = async (id) => b64u(await crypto.subtle.digest('SHA-256', te.encode('rv-joueur:' + id))).slice(0, 12);
const propre = (t, n) => String(t || '').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, n);

// À envoyer maintenant ? Fenêtre d'une heure après l'heure choisie, au plus une fois par jour.
export function aEnvoyer(abo, maintenant) {
  let l;
  try { l = heureLocale(maintenant, abo.tz); } catch { return false; }
  const [h, m] = abo.heure.split(':').map(Number);
  const cible = h * 60 + m;
  if (l.minutes < cible || l.minutes >= cible + 60) return false;
  if (abo.dernier === l.jour) return false;
  if (l.jour < abo.debut || (abo.fin && l.jour > abo.fin)) return false;
  return ecart(abo.debut, l.jour) % abo.tous === 0;
}

const json = (obj, status, origine) => new Response(status === 204 ? null : JSON.stringify(obj), {
  status: status || 200,
  headers: {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': origine || ORIGINES[0],
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    Vary: 'Origin',
  },
});

function valider(d) {
  const a = d && d.abonnement;
  if (!a || typeof a.endpoint !== 'string' || !a.keys || !a.keys.p256dh || !a.keys.auth) return 'abonnement manquant';
  let hote;
  try { hote = new URL(a.endpoint).hostname; } catch { return 'adresse invalide'; }
  if (!PUSH_HOTES.test(hote)) return 'service de push inconnu';
  const tous = Math.round(+d.tous);
  if (!(tous >= 1 && tous <= 30)) return 'rythme invalide';
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(d.heure || '')) return 'heure invalide';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d.debut || '')) return 'date de début invalide';
  if (d.fin && !/^\d{4}-\d{2}-\d{2}$/.test(d.fin)) return 'date de fin invalide';
  try { new Intl.DateTimeFormat('fr', { timeZone: d.tz }); } catch { return 'fuseau horaire invalide'; }
  return null;
}

// ---------- mode classé : ligues et règlement des parties ----------
const LIGUES = [[0, 'Fer'], [100, 'Bronze'], [250, 'Argent'], [450, 'Or'], [700, 'Platine'], [1000, 'Diamant']];
const ligue = (pl) => { let i = 0; while (i + 1 < LIGUES.length && pl >= LIGUES[i + 1][0]) i++; return LIGUES[i][1]; };
const TITRES_XP = [0, 200, 500, 1000, 2000, 3500, 5500, 8000, 11000, 15000];
// plancher : on ne redescend jamais sous le rang de mage déjà atteint
const plancherXp = (tot) => { if (tot >= 15000) return 15000 + Math.floor((tot - 15000) / 5000) * 5000; let b = 0; for (const t of TITRES_XP) if (tot >= t) b = t; return b; };
const JEUX_CLASSES = ['royale', 'chrono', 'vraifaux'];
// gain ou perte de chaque joueur : participation, mauvaises réponses, duels gagnés ou perdus (pondérés par l'écart de ligue), victoire
function baremeClasse(J) {
  const out = {}, n = J.length;
  for (const a of J) {
    let duel = 0;
    for (const b of J) {
      if (a === b || a.s === b.s) continue;
      if (a.s > b.s) duel += Math.max(0.5, Math.min(2, 1 + (b.pl - a.pl) / 200));
      else duel -= 0.75 * Math.max(0.5, Math.min(2, 1 + (a.pl - b.pl) / 200));
    }
    const faux = Math.max(0, (a.n || 0) - (a.ok || 0));
    const premier = J.every((b) => b === a || a.s > b.s);
    out[a.h] = Math.round(10 - Math.min(20, 2 * faux) + 40 * duel / (n - 1) + (premier ? 15 : 0));
  }
  return out;
}

export default {
  async fetch(req, env) {
    const origine = req.headers.get('Origin');
    const ok = autorise(origine) ? origine : ORIGINES[0];
    if (req.method === 'OPTIONS') return json({}, 204, ok);
    const chemin = new URL(req.url).pathname;
    // ---------- jeux en ligne : connexion temps réel au salon (Durable Object) ----------
    if (chemin.startsWith('/jeu/ws/')) {
      if (!autorise(origine)) return new Response('origine refusée', { status: 403 });
      if (req.headers.get('Upgrade') !== 'websocket') return new Response('websocket attendu', { status: 426 });
      if (!env.SALON) return new Response('salons indisponibles', { status: 503 });
      const code = chemin.slice(8).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
      return env.SALON.get(env.SALON.idFromName(code)).fetch(req);
    }
    try {
      if (req.method === 'GET' && chemin === '/cle') return json({ cle: (await clesVapid(env)).publique }, 200, ok);
      if (req.method !== 'POST') return json({ erreur: 'introuvable' }, 404, ok);
      if (origine && !autorise(origine)) return json({ erreur: 'origine refusée' }, 403, ok);
      const texte = await req.text();
      if (texte.length > (chemin === '/ia' ? 250000 : chemin === '/sauvegarde' || chemin === '/acces/progression' ? 450000 : 4000)) return json({ erreur: 'trop long' }, 413, ok);
      const d = chemin === '/acces/progression' ? {} : JSON.parse(texte || '{}');

      if (chemin === '/abonnement') {
        const err = valider(d);
        if (err) return json({ erreur: err }, 400, ok);
        const cle = await cleAbo(d.abonnement.endpoint);
        const avant = await env.RV.get(cle, 'json');
        await env.RV.put(cle, JSON.stringify({
          endpoint: d.abonnement.endpoint,
          keys: { p256dh: d.abonnement.keys.p256dh, auth: d.abonnement.keys.auth },
          tous: Math.round(+d.tous), heure: d.heure, tz: d.tz, debut: d.debut, fin: d.fin || null,
          dernier: avant ? avant.dernier : null,
          uid: norm(d.uid) || (avant && avant.uid) || null,
          etat: avant ? avant.etat : undefined,
        }));
        return json({ ok: true }, 200, ok);
      }
      if (chemin === '/desabonnement') {
        if (typeof d.endpoint !== 'string') return json({ erreur: 'adresse manquante' }, 400, ok);
        await env.RV.delete(await cleAbo(d.endpoint));
        return json({ ok: true }, 200, ok);
      }
      if (chemin === '/test') {
        if (typeof d.endpoint !== 'string') return json({ erreur: 'adresse manquante' }, 400, ok);
        const abo = await env.RV.get(await cleAbo(d.endpoint), 'json');
        if (!abo) return json({ erreur: 'abonnement introuvable' }, 404, ok);
        const r = await envoyer(env, abo, { title: 'Notifications activées', body: 'Tu recevras tes rappels de révision ici.', url: APP });
        return json({ ok: r.ok, statut: r.status }, r.ok ? 200 : 502, ok);
      }
      if (chemin === '/etat') {
        if (typeof d.endpoint !== 'string' || !d.etat) return json({ erreur: 'données manquantes' }, 400, ok);
        const cle = await cleAbo(d.endpoint);
        const abo = await env.RV.get(cle, 'json');
        if (!abo) return json({ erreur: 'abonnement introuvable' }, 404, ok);
        abo.etat = { b1: Math.max(0, Math.min(9999, Math.round(+d.etat.b1 || 0))), top: propre(d.etat.top, 40) };
        if (d.uid) abo.uid = norm(d.uid);
        await env.RV.put(cle, JSON.stringify(abo));
        return json({ ok: true }, 200, ok);
      }


      if (chemin === '/ia') {
        const texte = String(d.texte || '').trim();
        if (texte.length < 200) return json({ erreur: 'cours trop court' }, 400, ok);
        const max = env.ANTHROPIC_API_KEY ? 60000 : 14000;
        const jour = new Date().toISOString().slice(0, 10);
        const n = +(await env.RV.get('ia:' + jour)) || 0;
        if (n >= IA_PAR_JOUR) return json({ erreur: `limite de ${IA_PAR_JOUR} analyses par jour atteinte pour l'app : réessaie demain ou utilise « Créer automatiquement ».` }, 429, ok);
        await env.RV.put('ia:' + jour, String(n + 1), { expirationTtl: 3 * 86400 });
        let res;
        try { res = await analyser(env, propre(d.titre, 80), propre(d.matiere, 60), texte.slice(0, max)); }
        catch (e) { return json({ erreur: String(e.message || e).slice(0, 160) }, 502, ok); }
        if (!res.cartes.length && !res.fiche.length) return json({ erreur: "l'IA n'a rien produit d'exploitable" }, 502, ok);
        return json({ ...res, tronque: texte.length > max }, 200, ok);
      }


      // ---------- comptes ----------
      if (chemin === '/acces/entrer') {
        const c = norm(d.code);
        if (c.length < 3) return json({ erreur: 'code trop court' }, 400, ok);
        const codes = await codesAcces(env);
        const lc = codes.find((x) => x.c === c);
        if (lc) {
          if (lc.off) return json({ erreur: 'ce code a été désactivé' }, 403, ok);
          if (lc.id) return json({ erreur: 'ce code a déjà servi : connecte-toi avec ton code personnel' }, 409, ok);
          return json({ etat: 'nouveau' }, 200, ok);
        }
        const u = await env.RV.get('u:' + c, 'json');
        if (!u) return json({ erreur: 'code inconnu' }, 404, ok);
        if (u.off) return json({ erreur: 'ce compte a été désactivé' }, 403, ok);
        return json({ etat: 'compte', profil: profilPublic(u), progression: !!(await env.RV.get('p:' + u.id)) }, 200, ok);
      }
      if (chemin === '/acces/inscription') {
        const c = norm(d.code), prenom = propre(d.prenom, 40), nom = propre(d.nom, 40);
        if (prenom.length < 1 || nom.length < 1) return json({ erreur: 'prénom et nom obligatoires' }, 400, ok);
        if (!PARCOURS_OK.includes(d.parcours)) return json({ erreur: 'parcours invalide' }, 400, ok);
        const codes = await codesAcces(env);
        const lc = codes.find((x) => x.c === c);
        if (!lc || lc.off) return json({ erreur: 'code inconnu' }, 404, ok);
        if (lc.id) return json({ erreur: 'ce code a déjà servi' }, 409, ok);
        const id = initiale(prenom) + initiale(nom) + lc.ligne;
        const maint = new Date().toISOString();
        const u = { id, code: c, ligne: lc.ligne, prenom, nom, parcours: d.parcours, cree: maint, derniere: maint, temps: 0, score: 0, rang: 'G', serie: 0, public: true, off: false };
        lc.id = id;
        await env.RV.put('cfg:codes', JSON.stringify(codes));
        await env.RV.put('u:' + id, JSON.stringify(u));
        await majClassement(env, u);
        return json({ profil: profilPublic(u) }, 200, ok);
      }
      if (chemin === '/acces/sync') {
        const id = norm(d.id);
        const u = await env.RV.get('u:' + id, 'json');
        if (!u || u.off) return json({ erreur: 'compte inconnu ou désactivé' }, 403, ok);
        const avant = JSON.stringify([u.score, u.rang, u.serie, u.public, u.parcours, u.xp, u.sem]);
        u.derniere = new Date().toISOString();
        u.temps = (u.temps || 0) + Math.max(0, Math.min(3600, Math.round(+d.temps || 0)));
        if (d.score != null) u.score = Math.max(0, Math.min(100, Math.round(+d.score || 0)));
        if (d.rang) u.rang = propre(d.rang, 1);
        if (d.serie != null) u.serie = Math.max(0, Math.min(99, Math.round(+d.serie || 0)));
        majXp(u, d.xp, d.base);
        const impose = !!u.imp;
        if (impose) delete u.imp;
        else {
          if (typeof d.public === 'boolean') u.public = d.public;
          if (PARCOURS_OK.includes(d.parcours)) u.parcours = d.parcours;
        }
        await env.RV.put('u:' + id, JSON.stringify(u));
        if (JSON.stringify([u.score, u.rang, u.serie, u.public, u.parcours, u.xp, u.sem]) !== avant) await majClassement(env, u);
        return json({ ok: true, profil: profilPublic(u), impose, xp: u.xp || null }, 200, ok);
      }
      if (chemin === '/acces/progression') {
        // Corps = la progression elle-même (texte JSON), rangée telle quelle.
        const id = norm(new URL(req.url).searchParams.get('id'));
        const u = await env.RV.get('u:' + id, 'json');
        if (!u || u.off) return json({ erreur: 'compte inconnu ou désactivé' }, 403, ok);
        if (texte.charAt(0) !== '{') return json({ erreur: 'progression invalide' }, 400, ok);
        await env.RV.put('p:' + id, texte);
        return json({ ok: true }, 200, ok);
      }
      if (chemin === '/acces/recuperer') {
        const id = norm(d.id);
        const u = await env.RV.get('u:' + id, 'json');
        if (!u || u.off) return json({ erreur: 'compte inconnu ou désactivé' }, 403, ok);
        const p = await env.RV.get('p:' + id);
        return new Response(p || '{}', { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': ok, Vary: 'Origin' } });
      }
      if (chemin === '/annonce') {
        const a = await env.RV.get('cfg:annonce', 'json');
        if (!a || (a.fin && Date.parse(a.fin) < Date.now()) || (a.cible !== 'tous' && a.cible !== d.parcours)) return json({ annonce: null }, 200, ok);
        return json({ annonce: { id: a.id, texte: a.texte, date: a.date } }, 200, ok);
      }
      if (chemin === '/classement2') {
        const id = norm(d.id);
        const liste = ((await env.RV.get('cfg:cl2', 'json')) || []).filter((x) => x.public || x.id === id);
        const sem = semaineXp();
        return json({ liste: liste.map((x) => ({ nom: x.prenom + ' ' + x.nom.charAt(0) + '.', parcours: x.parcours, score: x.score, rang: x.rang, serie: x.serie, xp: x.xp || {}, tot: xpTotal(x.xp), sem: x.sem && x.sem.w === sem ? x.sem.v : 0, moi: x.id === id, cache: !x.public })) }, 200, ok);
      }

      // Sauvegarde de la progression : le code (12 caractères) est la seule clé d'accès.
      if (chemin === '/sauvegarde') {
        if (typeof d.code !== 'string' || !/^[A-Z0-9]{12}$/.test(d.code)) return json({ erreur: 'code invalide' }, 400, ok);
        const donnees = JSON.stringify(d.donnees || {});
        if (donnees.length > 400000) return json({ erreur: 'sauvegarde trop lourde' }, 413, ok);
        await env.RV.put('sv:' + await hache(d.code), JSON.stringify({ donnees: d.donnees, maj: new Date().toISOString() }), { expirationTtl: 60 * 60 * 24 * 120 });
        return json({ ok: true }, 200, ok);
      }
      if (chemin === '/restauration') {
        if (typeof d.code !== 'string' || !/^[A-Z0-9]{12}$/.test(d.code)) return json({ erreur: 'code invalide' }, 400, ok);
        const sv = await env.RV.get('sv:' + await hache(d.code), 'json');
        if (!sv) return json({ erreur: 'aucune sauvegarde pour ce code' }, 404, ok);
        return json(sv, 200, ok);
      }

      // Signalement d'une erreur dans une fiche : rangé pour les admins et notifié à leurs téléphones.
      if (chemin === '/signalement') {
        const texte = propre(d.texte, 800), matiere = propre(d.matiere, 40), qui = propre(d.qui, 40);
        const type = ['contenu', 'bug', 'idee'].includes(d.type) ? d.type : 'contenu', contexte = propre(d.contexte, 400), uid = propre(d.uid, 12);
        if (texte.length < 5) return json({ erreur: 'message trop court' }, 400, ok);
        const liste = (await env.RV.get('cfg:signalements', 'json')) || [];
        liste.unshift({ id: alea(8), date: new Date().toISOString(), type, matiere, texte, qui, uid, contexte });
        await env.RV.put('cfg:signalements', JSON.stringify(liste.slice(0, 200)));
        const admins = (await env.RV.get('cfg:admins', 'json')) || [];
        for (const e of admins) {
          const abo = await env.RV.get(await cleAbo(e), 'json');
          if (abo) { try { await envoyer(env, abo, { title: { bug: 'Bug signalé', idee: 'Suggestion' }[type] || ('Erreur signalée' + (matiere ? ' : ' + matiere : '')), body: texte.slice(0, 140), url: APP + '#planning' }); } catch { /* sans gravité */ } }
        }
        return json({ ok: true }, 200, ok);
      }
      if (chemin.startsWith('/admin/')) {
        if (typeof d.code !== 'string' || d.code !== await codeAdmin(env)) return json({ erreur: 'code administrateur incorrect' }, 403, ok);
        if (chemin === '/admin/acces') {
          const codes = await codesAcces(env);
          const users = [];
          let curseur;
          do {
            const page = await env.RV.list({ prefix: 'u:', cursor: curseur });
            for (const k of page.keys) { const u = await env.RV.get(k.name, 'json'); if (u) users.push(u); }
            curseur = page.list_complete ? undefined : page.cursor;
          } while (curseur);
          return json({ codes, users }, 200, ok);
        }
        if (chemin === '/admin/codes-ajouter') {
          const n = Math.max(1, Math.min(100, Math.round(+d.n || 10)));
          const codes = await codesAcces(env);
          const deja = codes.map((x) => x.c);
          nouveauxCodes(deja, n).forEach((c) => codes.push({ c, ligne: codes.length + 1, id: null, off: false }));
          await env.RV.put('cfg:codes', JSON.stringify(codes));
          return json({ ok: true, total: codes.length }, 200, ok);
        }
        if (chemin === '/admin/code') {
          const codes = await codesAcces(env);
          const lc = codes.find((x) => x.c === norm(d.c));
          if (!lc) return json({ erreur: 'code introuvable' }, 404, ok);
          lc.off = !!d.off;
          await env.RV.put('cfg:codes', JSON.stringify(codes));
          if (lc.id) {
            const u = await env.RV.get('u:' + lc.id, 'json');
            if (u) { u.off = lc.off; await env.RV.put('u:' + u.id, JSON.stringify(u)); await majClassement(env, u); }
          }
          return json({ ok: true }, 200, ok);
        }
        if (chemin === '/admin/actus-maj') return json(await majActus(env, Math.max(1, Math.min(5, Math.round(+d.n || 3))), Math.max(1, Math.min(8, Math.round(+d.nf || 5)))), 200, ok);
        if (chemin === '/admin/signalements') return json({ liste: (await env.RV.get('cfg:signalements', 'json')) || [] }, 200, ok);
        if (chemin === '/admin/supprimer') {
          const liste = ((await env.RV.get('cfg:signalements', 'json')) || []).filter((x) => x.id !== d.id);
          await env.RV.put('cfg:signalements', JSON.stringify(liste));
          return json({ ok: true }, 200, ok);
        }
        if (chemin === '/admin/abonner') {
          if (typeof d.endpoint !== 'string') return json({ erreur: 'adresse manquante' }, 400, ok);
          const admins = new Set((await env.RV.get('cfg:admins', 'json')) || []);
          if (d.retirer) admins.delete(d.endpoint); else admins.add(d.endpoint);
          await env.RV.put('cfg:admins', JSON.stringify([...admins].slice(0, 10)));
          return json({ ok: true }, 200, ok);
        }
        if (chemin === '/admin/stats') {
          let subs = 0, lies = 0, curseur;
          do {
            const page = await env.RV.list({ prefix: 'sub:', cursor: curseur });
            for (const k of page.keys) { subs++; const a = await env.RV.get(k.name, 'json'); if (a && a.uid) lies++; }
            curseur = page.list_complete ? undefined : page.cursor;
          } while (curseur);
          const jour = new Date().toISOString().slice(0, 10);
          return json({
            subs, lies,
            sig: ((await env.RV.get('cfg:signalements', 'json')) || []).length,
            admins: ((await env.RV.get('cfg:admins', 'json')) || []).length,
            ia: +(await env.RV.get('ia:' + jour)) || 0, iaMax: IA_PAR_JOUR,
            annonce: await env.RV.get('cfg:annonce', 'json'),
          }, 200, ok);
        }
        if (chemin === '/admin/progression') {
          const id = norm(d.id);
          return json({ p: (await env.RV.get('p:' + id)) || '{}' }, 200, ok);
        }
        if (chemin === '/admin/utilisateur') {
          const id = norm(d.id);
          const u = await env.RV.get('u:' + id, 'json');
          if (!u) return json({ erreur: 'compte introuvable' }, 404, ok);
          if (PARCOURS_OK.includes(d.parcours)) u.parcours = d.parcours;
          if (typeof d.public === 'boolean') u.public = d.public;
          if (d.prenom != null && propre(d.prenom, 40)) u.prenom = propre(d.prenom, 40);
          if (d.nom != null && propre(d.nom, 40)) u.nom = propre(d.nom, 40);
          u.imp = true;
          await env.RV.put('u:' + id, JSON.stringify(u));
          await majClassement(env, u);
          return json({ ok: true, profil: profilPublic(u) }, 200, ok);
        }
        if (chemin === '/admin/supprimer-compte') {
          const id = norm(d.id);
          const u = await env.RV.get('u:' + id, 'json');
          if (!u) return json({ erreur: 'compte introuvable' }, 404, ok);
          await env.RV.delete('u:' + id);
          await env.RV.delete('p:' + id);
          const liste = ((await env.RV.get('cfg:cl2', 'json')) || []).filter((x) => x.id !== id);
          await env.RV.put('cfg:cl2', JSON.stringify(liste));
          const codes = await codesAcces(env);
          const lc = codes.find((x) => x.id === id);
          if (lc) { lc.id = null; lc.off = !d.liberer; await env.RV.put('cfg:codes', JSON.stringify(codes)); }
          return json({ ok: true }, 200, ok);
        }
        if (chemin === '/admin/annonce') {
          if (d.retirer) { await env.RV.delete('cfg:annonce'); return json({ ok: true }, 200, ok); }
          const texte = propre(d.texte, 400);
          if (texte.length < 3) return json({ erreur: 'message trop court' }, 400, ok);
          const cible = ['tous', 'BP', 'BA'].includes(d.cible) ? d.cible : 'tous';
          const jours = Math.max(1, Math.min(60, Math.round(+d.jours || 7)));
          const a = { id: alea(8), texte, cible, date: new Date().toISOString(), fin: new Date(Date.now() + jours * 864e5).toISOString() };
          await env.RV.put('cfg:annonce', JSON.stringify(a));
          return json({ ok: true, annonce: a }, 200, ok);
        }
        if (chemin === '/admin/appareils') {
          const liste = [], noms = {};
          let curseur;
          do {
            const page = await env.RV.list({ prefix: 'sub:', cursor: curseur });
            for (const k of page.keys) {
              const a = await env.RV.get(k.name, 'json');
              if (!a) continue;
              let hote = '';
              try { hote = new URL(a.endpoint).hostname; } catch { /* rien */ }
              if (a.uid && !(a.uid in noms)) { const u = await env.RV.get('u:' + a.uid, 'json'); noms[a.uid] = u ? u.prenom + ' ' + u.nom : null; }
              liste.push({ k: k.name, hote, uid: a.uid || null, nom: a.uid ? noms[a.uid] : null, heure: a.heure, tous: a.tous, debut: a.debut, fin: a.fin, dernier: a.dernier });
            }
            curseur = page.list_complete ? undefined : page.cursor;
          } while (curseur);
          return json({ liste }, 200, ok);
        }
        if (chemin === '/admin/diffuser') {
          const titre = propre(d.titre, 60) || 'Révisions partiels', texte = propre(d.texte, 180);
          if (texte.length < 3) return json({ erreur: 'message trop court' }, 400, ok);
          const cible = d.cible, uid = norm(d.id);
          const cles = Array.isArray(d.cles) ? new Set(d.cles.map(String).slice(0, 500)) : null;
          const ids = Array.isArray(d.ids) ? new Set(d.ids.map(norm).slice(0, 500)) : null;
          const parc = {}, details = [];
          let envoyes = 0, echecs = 0, curseur;
          do {
            const page = await env.RV.list({ prefix: 'sub:', cursor: curseur });
            for (const k of page.keys) {
              const abo = await env.RV.get(k.name, 'json');
              if (!abo) continue;
              if (cles && !cles.has(k.name)) continue;
              if (ids && !ids.has(abo.uid)) continue;
              if (cible === 'id' && abo.uid !== uid) continue;
              if (cible === 'BP' || cible === 'BA') {
                if (!abo.uid) continue;
                if (!(abo.uid in parc)) { const u = await env.RV.get('u:' + abo.uid, 'json'); parc[abo.uid] = u ? u.parcours : null; }
                if (parc[abo.uid] !== cible) continue;
              }
              try {
                const r = await envoyer(env, abo, { title: titre, body: texte, url: APP });
                details.push({ k: k.name, statut: r.status });
                if (r.ok) envoyes++; else { echecs++; if (r.status === 404 || r.status === 410) await env.RV.delete(k.name); }
              } catch (e) { echecs++; details.push({ k: k.name, statut: 0, erreur: String(e.message || e).slice(0, 80) }); }
            }
            curseur = page.list_complete ? undefined : page.cursor;
          } while (curseur);
          return json({ ok: true, envoyes, echecs, details }, 200, ok);
        }
        return json({ erreur: 'introuvable' }, 404, ok);
      }

      // ---------- jeux en ligne : créer une partie, inviter, lister les joueurs ----------
      if (chemin.startsWith('/jeu/')) {
        const id = norm(d.id);
        const moi = id ? await poignee(id) : '';
        if (chemin === '/jeu/joueurs') {
          const liste = ((await env.RV.get('cfg:cl2', 'json')) || []).filter((x) => x.public && x.id !== id);
          const out = [];
          for (const x of liste.slice(0, 200)) out.push({ h: await poignee(x.id), nom: x.prenom + ' ' + String(x.nom || '').charAt(0) + '.', parcours: x.parcours, xp: xpTotal(x.xp) });
          return json({ moi, liste: out.sort((a, b) => b.xp - a.xp) }, 200, ok);
        }
        if (!id) return json({ erreur: 'compte requis' }, 400, ok);
        if (chemin === '/jeu/creer') {
          if (!env.SALON) return json({ erreur: 'salons indisponibles : serveur à redéployer' }, 503, ok);
          const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789', o = crypto.getRandomValues(new Uint8Array(5));
          let code = ''; for (let i = 0; i < 5; i++) code += A[o[i] % A.length];
          const jeu = ['royale', 'paires', 'chrono', 'ordre', 'vraifaux'].includes(d.jeu) ? d.jeu : 'royale';
          const cl = !!d.cl && JEUX_CLASSES.includes(jeu);
          const cfg = { jeu, cl, m: propre(d.m, 4), mnom: propre(d.mnom, 40), items: Array.isArray(d.items) ? d.items.slice(0, 60) : [], hote: moi, hnom: propre(d.nom, 24), cree: Date.now() };
          const r = await env.SALON.get(env.SALON.idFromName(code)).fetch('https://salon/config', { method: 'POST', body: JSON.stringify(cfg) });
          if (!r.ok) return json({ erreur: 'salon non créé' }, 500, ok);
          // invitations : liste par joueur (2 h) + notification push
          const tous = d.invites === 'tous';
          const cibles = new Set(Array.isArray(d.invites) ? d.invites.map(String).slice(0, 40) : []);
          const comptes = ((await env.RV.get('cfg:cl2', 'json')) || []).filter((x) => x.public && x.id !== id);
          const uids = [];
          for (const x of comptes) if (tous || cibles.has(await poignee(x.id))) uids.push(x.id);
          const NOMS = { royale: 'battle royale', paires: 'partie de Paires', chrono: 'Chrono 60 s', ordre: 'partie de Remets dans l\'ordre', vraifaux: 'partie de Vrai ou faux' };
          const titre = cfg.hnom + ' t\'invite à ' + (jeu === 'chrono' ? 'un ' : 'une ') + NOMS[jeu] + (cl ? ' classé' + (jeu === 'chrono' ? '' : 'e') : '') + (cfg.mnom ? ' en ' + cfg.mnom : '');
          const inv = { code, jeu, cl, de: cfg.hnom, m: cfg.mnom, t: Date.now(), titre };
          for (const u of uids) {
            const k = 'inv:' + u, l = ((await env.RV.get(k, 'json')) || []).filter((x) => Date.now() - x.t < 2 * 3600e3).slice(-9);
            l.push(inv); await env.RV.put(k, JSON.stringify(l), { expirationTtl: 2 * 3600 });
          }
          let envoyes = 0;
          if (uids.length) {
            const set = new Set(uids); let curseur;
            do {
              const page = await env.RV.list({ prefix: 'sub:', cursor: curseur });
              for (const k of page.keys) {
                const abo = await env.RV.get(k.name, 'json');
                if (!abo || !set.has(abo.uid)) continue;
                try { const rr = await envoyer(env, abo, { title: 'Invitation à jouer', body: titre + ' · code ' + code, url: APP + '#jeux' }); if (rr.ok) envoyes++; } catch (e) {}
              }
              curseur = page.list_complete ? undefined : page.cursor;
            } while (curseur);
          }
          return json({ code, moi, invites: uids.length, notifies: envoyes }, 200, ok);
        }
        // Défi du jour : mêmes questions pour tous (tirées côté app à partir de la date), un seul score par joueur et par jour
        if (chemin === '/jeu/defi') {
          const jour = heureLocale(new Date(), 'Europe/Paris').jour, k = 'defi:' + jour;
          let l = (await env.RV.get(k, 'json')) || [];
          if (d.s != null && !l.some((x) => x.h === moi)) {
            const c = ((await env.RV.get('cfg:cl2', 'json')) || []).find((x) => x.id === id);
            const nom = c && c.public ? c.prenom + ' ' + String(c.nom || '').charAt(0) + '.' : 'Joueur masqué';
            l.push({ h: moi, nom, s: Math.max(0, Math.min(5000, Math.round(+d.s || 0))), ok: Math.max(0, Math.min(10, Math.round(+d.ok || 0))), t: Date.now() });
            l.sort((a, b) => b.s - a.s || a.t - b.t); l = l.slice(0, 300);
            await env.RV.put(k, JSON.stringify(l), { expirationTtl: 3 * 86400 });
          }
          return json({ jour, moi, liste: l.slice(0, 50), rang: l.findIndex((x) => x.h === moi) + 1, n: l.length }, 200, ok);
        }
        if (chemin === '/jeu/classe') {
          const u = await env.RV.get('u:' + id, 'json');
          const rk = (u && u.rk) || { pl: 0, n: 0, v: 0 };
          const top = ((await env.RV.get('cfg:rk', 'json')) || []).slice(0, 20).map((x) => ({ h: x.h, nom: x.nom, pl: x.pl, l: ligue(x.pl) }));
          return json({ moi, pl: rk.pl, n: rk.n, v: rk.v, l: ligue(rk.pl), ligues: LIGUES, top }, 200, ok);
        }
        if (chemin === '/jeu/invitations') {
          const k = 'inv:' + id, l = ((await env.RV.get(k, 'json')) || []).filter((x) => Date.now() - x.t < 2 * 3600e3);
          if (d.vu) { const code = String(d.vu).toUpperCase(); const r2 = l.filter((x) => x.code !== code); if (r2.length !== l.length) await env.RV.put(k, JSON.stringify(r2), { expirationTtl: 2 * 3600 }); return json({ moi, liste: r2 }, 200, ok); }
          return json({ moi, liste: l }, 200, ok);
        }
        return json({ erreur: 'introuvable' }, 404, ok);
      }

      // ---------- battle : salons rejoints avec un code ----------
      if (chemin.startsWith('/battle/')) {
        const code = String(d.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
        const pid = String(d.id || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24);
        const nom = propre(d.nom, 24) || 'Joueur';
        const lit = (c) => env.RV.get('bt:' + c, 'json');
        const ecrit = (c, r) => env.RV.put('bt:' + c, JSON.stringify(r), { expirationTtl: 6 * 3600 });
        const vue = (c, r) => ({ code: c, m: r.m, q: r.q, h: r.h, deb: r.deb || null, cree: r.cree, now: Date.now(), j: Object.entries(r.j).map(([k, v]) => ({ id: k, ...v })) });
        if (!pid) return json({ erreur: 'joueur manquant' }, 400, ok);
        if (chemin === '/battle/creer') {
          if (!Array.isArray(d.q) || d.q.length < 3 || d.q.length > 20) return json({ erreur: 'questions invalides' }, 400, ok);
          const q = d.q.map((x) => [propre(x && x[0], 4), String((x && x[1]) || '').slice(0, 100), Array.isArray(x && x[2]) ? x[2].slice(0, 6).map((n) => Math.max(0, Math.min(9, n | 0))) : []]);
          const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
          let c = '';
          for (let k = 0; k < 6 && !c; k++) {
            let t = '';
            const o = crypto.getRandomValues(new Uint8Array(5));
            for (let i = 0; i < 5; i++) t += A[o[i] % A.length];
            if (!(await lit(t))) c = t;
          }
          if (!c) return json({ erreur: 'réessaie dans un instant' }, 503, ok);
          const r = { m: propre(d.m, 4), q, h: pid, cree: Date.now(), j: { [pid]: { nom, s: null, ok: null, t: Date.now() } } };
          await ecrit(c, r);
          return json(vue(c, r), 200, ok);
        }
        const r = await lit(code);
        if (!r) return json({ erreur: 'salon introuvable ou expiré' }, 404, ok);
        if (chemin === '/battle/etat') return json(vue(code, r), 200, ok);
        if (chemin === '/battle/rejoindre') {
          if (!r.j[pid]) {
            if (Object.keys(r.j).length >= 30) return json({ erreur: 'salon complet' }, 403, ok);
            r.j[pid] = { nom, s: null, ok: null, t: Date.now() };
            await ecrit(code, r);
          }
          return json(vue(code, r), 200, ok);
        }
        if (chemin === '/battle/lancer') {
          if (r.h !== pid) return json({ erreur: "seul l'hôte peut lancer la partie" }, 403, ok);
          if (!r.deb) { r.deb = Date.now() + 4000; await ecrit(code, r); }
          return json(vue(code, r), 200, ok);
        }
        if (chemin === '/battle/fin') {
          const s = Math.max(0, Math.min(5000, Math.round(+d.s || 0)));
          const n = Math.max(0, Math.min(r.q.length, Math.round(+d.ok || 0)));
          r.j[pid] = { ...(r.j[pid] || { t: Date.now() }), nom, s, ok: n };
          await ecrit(code, r);
          return json(vue(code, r), 200, ok);
        }
        return json({ erreur: 'introuvable' }, 404, ok);
      }

      if (chemin === '/actus') return json({ maj: await env.RV.get('cfg:actus:maj'), liste: (await env.RV.get('cfg:actus', 'json')) || [] }, 200, ok);

      // Classement de la promo : facultatif, avec un pseudo choisi par chacun.
      if (chemin === '/classement') {
        const liste = ((await env.RV.get('cfg:classement', 'json')) || []).filter((x) => Date.now() - Date.parse(x.maj) < 14 * 864e5);
        if (d.id) {
          if (!/^[A-Z0-9]{12}$/.test(d.id)) return json({ erreur: 'identifiant invalide' }, 400, ok);
          const i = liste.findIndex((x) => x.id === d.id);
          if (i >= 0) liste.splice(i, 1);
          if (!d.retirer) {
            const pseudo = propre(d.pseudo, 24);
            if (pseudo.length < 2) return json({ erreur: 'pseudo trop court' }, 400, ok);
            liste.push({ id: d.id, pseudo, score: Math.max(0, Math.min(100, Math.round(+d.score || 0))), rang: propre(d.rang, 1), serie: Math.max(0, Math.min(99, Math.round(+d.serie || 0))), maj: new Date().toISOString() });
          }
          liste.sort((a, b) => b.score - a.score || b.serie - a.serie);
          await env.RV.put('cfg:classement', JSON.stringify(liste.slice(0, 300)));
        }
        return json({ liste: liste.map(({ id, ...x }) => ({ ...x, moi: id === d.id })) }, 200, ok);
      }
      return json({ erreur: 'introuvable' }, 404, ok);
    } catch (e) {
      return json({ erreur: 'erreur serveur' }, 500, ok);
    }
  },

  async scheduled(evt, env) {
    const maintenant = new Date(evt.scheduledTime);
    let curseur;
    do {
      const page = await env.RV.list({ prefix: 'sub:', cursor: curseur });
      for (const k of page.keys) {
        const abo = await env.RV.get(k.name, 'json');
        if (!abo || !aEnvoyer(abo, maintenant)) continue;
        const jour = heureLocale(maintenant, abo.tz).jour;
        try {
          const r = await envoyer(env, abo, message(jour, abo.etat));
          if (r.status === 404 || r.status === 410) await env.RV.delete(k.name);
          else if (r.ok) await env.RV.put(k.name, JSON.stringify({ ...abo, dernier: jour }));
        } catch { /* on réessaiera au prochain passage */ }
      }
      curseur = page.list_complete ? undefined : page.cursor;
    } while (curseur);
    // Actualités : rien la nuit, une fournée de 10 articles au passage de 5 h 45 (heure de Paris), prête avant 5 h 53,
    // puis un article par passage dans la journée jusqu'au quota.
    try {
      const paris = heureLocale(maintenant, 'Europe/Paris');
      if (paris.minutes >= 345 && paris.minutes < 420 && !(await env.RV.get('actu:matin:' + paris.jour))) {
        await env.RV.put('actu:matin:' + paris.jour, '1', { expirationTtl: 2 * 86400 });
        await majActus(env, 5, 8);
        await majActus(env, 5, 8);
      } else if (paris.minutes >= 420) {
        await majActus(env);
      }
    } catch { /* sans gravité */ }
  },
};


// ---------- Salon de jeu : un Durable Object par code, connexions WebSocket en hibernation ----------
export class Salon {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; }
  async etat() { return (await this.ctx.storage.get('e')) || null; }
  async garde(e) { await this.ctx.storage.put('e', e); await this.ctx.storage.setAlarm(Date.now() + 3 * 3600e3); }
  async alarm() { await this.ctx.storage.deleteAll(); for (const ws of this.ctx.getWebSockets()) try { ws.close(1000, 'fin'); } catch (e) {} }
  diffuse(msg, sauf) { const t = JSON.stringify(msg); for (const ws of this.ctx.getWebSockets()) if (ws !== sauf) try { ws.send(t); } catch (e) {} }
  vue(e) { return { t: 'etat', cfg: e.cfg, lance: e.lance || null, joueurs: Object.values(e.j), res: e.res || null, now: Date.now() }; }
  // partie classée : quand tous les joueurs ont fini (ou sont partis), on règle les XP et les points de ligue côté serveur
  async regle(e) {
    if (!e.cfg.cl || e.res || !e.lance) return;
    const J = (e.part || []).map((h) => e.j[h]).filter((j) => j && e.ids && e.ids[j.h]);
    if (J.length < 2 || !J.every((j) => j.fini || !j.en)) return;
    if (this.enRegle || e.reg) return;
    this.enRegle = true; e.reg = 1; await this.garde(e);
    const U = {};
    for (const j of J) { U[j.h] = await this.env.RV.get('u:' + e.ids[j.h], 'json'); j.pl = (U[j.h] && U[j.h].rk && U[j.h].rk.pl) || 0; }
    const dx = baremeClasse(J), res = {}, meilleur = Math.max(...J.map((j) => j.s));
    for (const j of J) {
      const u = U[j.h]; if (!u || u.off) continue;
      u.xp = u.xp || {};
      const tot = xpTotal(u.xp);
      let d = dx[j.h];
      if (d < 0) d = Math.max(d, plancherXp(tot) - tot, -(u.xp._ || 0));
      u.xp._ = Math.max(0, (u.xp._ || 0) + d);
      if (u.sem) u.sem.v = Math.max(0, (u.sem.v || 0) + d);
      const rk = u.rk || { pl: 0, n: 0, v: 0 }, pl0 = rk.pl;
      rk.pl = Math.max(0, rk.pl + dx[j.h]); rk.n++; if (j.s === meilleur && J.filter((x) => x.s === meilleur).length === 1) rk.v++;
      u.rk = rk;
      await this.env.RV.put('u:' + u.id, JSON.stringify(u));
      await majClassement(this.env, u);
      res[j.h] = { dx: d, brut: dx[j.h], pl0, pl: rk.pl, l0: ligue(pl0), l: ligue(rk.pl) };
      j.pl = rk.pl; j.l = ligue(rk.pl);
    }
    // top du classé (prénom + initiale, joueurs masqués exclus)
    let top = (await this.env.RV.get('cfg:rk', 'json')) || [];
    for (const j of J) { const u = U[j.h]; if (!u || !res[j.h]) continue; top = top.filter((x) => x.h !== j.h); if (u.public !== false) top.push({ h: j.h, nom: u.prenom + ' ' + String(u.nom || '').charAt(0) + '.', pl: u.rk.pl }); }
    top.sort((a, b) => b.pl - a.pl); await this.env.RV.put('cfg:rk', JSON.stringify(top.slice(0, 100)));
    e.res = res; await this.garde(e); this.enRegle = false; this.diffuse({ t: 'res', res });
  }
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === '/config') {
      const cfg = await req.json();
      await this.garde({ cfg, j: {}, lance: null });
      return new Response('ok');
    }
    const e = await this.etat();
    if (!e) return new Response('salon introuvable', { status: 404 });
    if (this.ctx.getWebSockets().length >= 30) return new Response('salon complet', { status: 403 });
    const [client, serveur] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(serveur);
    return new Response(null, { status: 101, webSocket: client });
  }
  async webSocketMessage(ws, brut) {
    let m; try { m = JSON.parse(brut); } catch (e) { return; }
    const e = await this.etat(); if (!e) { ws.close(1000, 'salon fermé'); return; }
    const att = ws.deserializeAttachment() || {};
    const P = (s, n) => String(s || '').replace(/[<>]/g, '').slice(0, n);
    if (m.t === 'hello') {
      const h = P(m.h, 16).replace(/[^A-Za-z0-9_-]/g, ''); if (!h) return;
      ws.serializeAttachment({ h });
      const ancien = e.j[h];
      // compte relié (gardé côté serveur, jamais diffusé) : sert au règlement des parties classées
      const uid = norm(m.id); let pl = ancien ? ancien.pl : 0;
      if (uid && (await poignee(uid)) === h) { e.ids = e.ids || {}; e.ids[h] = uid; const u = await this.env.RV.get('u:' + uid, 'json'); pl = (u && u.rk && u.rk.pl) || 0; }
      e.j[h] = { h, nom: P(m.nom, 24) || 'Joueur', av: P(m.av, 4), titre: P(m.titre, 24), xp: Math.max(0, +m.xp || 0), s: ancien ? ancien.s : 0, v: ancien ? ancien.v : 3, ok: ancien ? ancien.ok : 0, n: ancien ? ancien.n : 0, fini: ancien ? ancien.fini : false, en: true, pl, l: ligue(pl) };
      await this.garde(e); ws.send(JSON.stringify(this.vue(e))); this.diffuse({ t: 'p', j: e.j[h] }, ws); return;
    }
    const h = att.h; if (!h || !e.j[h]) return;
    if (m.t === 'go' && h === e.cfg.hote && !e.lance) {
      if (e.cfg.cl && Object.values(e.j).filter((j) => j.en && e.ids && e.ids[j.h]).length < 2) { ws.send(JSON.stringify({ t: 'err', m: 'Une partie classée se joue à 2 joueurs connectés au minimum.' })); return; } e.lance = Date.now() + 3500; e.part = Object.values(e.j).filter((j) => j.en).map((j) => j.h); await this.garde(e); this.diffuse(this.vue(e)); return; }
    if (m.t === 'maj') {
      const j = e.j[h]; j.s = Math.max(0, Math.min(99999, Math.round(+m.s || 0))); j.v = Math.max(0, Math.min(9, Math.round(+m.v))); j.ok = Math.round(+m.ok || 0); j.n = Math.round(+m.n || 0); j.fini = !!m.fini;
      await this.garde(e); this.diffuse({ t: 'p', j }); await this.regle(e); return;
    }
    if (m.t === 'emo') { const em = P(m.e, 8); if (em) this.diffuse({ t: 'emo', h, e: em }); return; }
    if (m.t === 'revanche' && h === e.cfg.hote) {
      e.cfg = { ...e.cfg, items: Array.isArray(m.items) ? m.items.slice(0, 60) : e.cfg.items, cree: Date.now() }; e.lance = null; e.res = null; e.reg = 0;
      for (const k in e.j) Object.assign(e.j[k], { s: 0, v: 3, ok: 0, n: 0, fini: false });
      await this.garde(e); this.diffuse(this.vue(e)); return;
    }
  }
  async webSocketClose(ws) {
    const att = ws.deserializeAttachment() || {}, e = await this.etat();
    if (e && att.h && e.j[att.h]) { e.j[att.h].en = false; await this.garde(e); this.diffuse({ t: 'p', j: e.j[att.h] }); await this.regle(e); }
  }
}

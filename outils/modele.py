#!/usr/bin/env python3
"""Version vierge de l'app : la même carcasse (planning, fiches, flashcards, quiz, XP, médailles,
thèmes, carnet d'erreurs, examen blanc, carte mentale…) remplie avec un « pack de cours » JSON.

  python3 outils/modele.py outils/exemple-pack.json modele/

Le dossier de sortie est prêt à héberger (GitHub Pages, Netlify, n'importe quel serveur statique).
Format du pack : voir outils/exemple-pack.json. Sans "serveur", l'app fonctionne sans comptes
(progression gardée sur l'appareil) et sans battle, classement ni notifications.
"""
import json, os, re, shutil, sys, datetime, html

RACINE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
J = lambda x: json.dumps(x, ensure_ascii=False)
E = html.escape

def bloc(s, debut, fin_regex):
    """Remplace un bloc qui commence par `debut` (début de ligne) et finit à la première ligne qui
    correspond à fin_regex (incluse). Renvoie (avant, apres)."""
    i = s.index(debut)
    m = re.compile(fin_regex, re.M).search(s, i + len(debut))
    return s[:i], s[m.end():]

def remplace_bloc(s, debut, fin_regex, nouveau):
    a, b = bloc(s, debut, fin_regex)
    return a + nouveau + b

def ligne(s, debut, nouveau):
    i = s.index(debut); j = s.index('\n', i)
    return s[:i] + nouveau + s[j:]

def fiches_html(pack):
    out = ['<!-- Fiches générées depuis le pack de cours -->']
    for f in pack.get('fiches', []):
        m = f['matiere']
        out.append(f'<div class="fiche" data-m="{E(m)}" style="--c:var(--{E(m)})">')
        if pack.get('chiffres', {}).get(m):
            out.append(' <h3 style="margin-top:0">Chiffres et repères</h3>\n <div class="key" data-key="%s"></div>' % E(m))
        if f.get('alerte'):
            out.append(f' <div class="warn">{E(f["alerte"])}</div>')
        out.append(' <div class="cols">')
        for c in f.get('chapitres', []):
            pts = ''.join(f'<li>{p}</li>' for p in c.get('points', []))   # le HTML simple (<b>, <i>) est permis
            out.append(f'  <div class="card"><h3>{E(c["titre"])}</h3><ul>{pts}</ul></div>')
        out.append(' </div>\n</div>')
    return '\n'.join(out) + '\n'

def planning(pack, debut, examens):
    """Planning automatique : une matière par jour en tournant, puis les jours d'examen."""
    if pack.get('planning'):
        return pack['planning']
    mats = list(pack['matieres'].keys())
    d0 = datetime.date.fromisoformat(debut)
    fin = datetime.date.fromisoformat(examens[-1][0]) if examens else d0 + datetime.timedelta(days=21)
    jours, i = [], 0
    while d0 + datetime.timedelta(days=len(jours)) <= fin:
        d = d0 + datetime.timedelta(days=len(jours)); iso = d.isoformat()
        ex = [e for e in examens if e[0] == iso]
        if ex:
            jours.append([[[e[2], 'Examen ' + e[1]] for e in ex], 'Examens', 'exam'])
        else:
            m = mats[i % len(mats)]; i += 1
            jours.append([[[m, 'Lire la fiche et faire la carte mentale'], [m, 'Flashcards de la matière (20 min)'], ['*', 'Quiz mélangé (10 questions)']], '', ''])
    return jours

def construire(pack_path, sortie):
    pack = json.load(open(pack_path, encoding='utf-8'))
    s = open(os.path.join(RACINE, 'index.html'), encoding='utf-8').read()
    mats = {k: (v['nom'] if isinstance(v, dict) else v) for k, v in pack['matieres'].items()}
    couleurs = {k: v.get('couleur', '#8e8e93') for k, v in pack['matieres'].items() if isinstance(v, dict)}
    examens = sorted(pack.get('examens', []), key=lambda e: (e[0], e[1]))
    serveur = pack.get('serveur') or ''
    debut = pack.get('debut') or datetime.date.today().isoformat()
    titre = pack.get('titre', 'Révisions')
    premier = examens[0][0] if examens else (datetime.date.fromisoformat(debut) + datetime.timedelta(days=21)).isoformat()

    # en-tête : titre, couleurs des matières, profil local quand il n'y a pas de serveur
    s = re.sub(r'<title>.*?</title>', f'<title>{E(titre)}</title>', s, count=1)
    s = s.replace('<h1>Révisions partiels janvier</h1>', f'<h1>{E(titre)}</h1>', 1)
    css = ':root{' + ''.join(f'--{k}:{v};' for k, v in couleurs.items()) + '}'
    if not serveur:
        css += '.nav a[data-hub="act"],nav a[data-hub="act"],#wdg-param{display:none!important}'
    tete = f'<style>{css}</style><script>window.NO_WIDGET=1;'
    if not serveur:
        tete += "try{if(!localStorage.getItem('rv-prof'))localStorage.setItem('rv-prof',JSON.stringify({id:'local'+Math.random().toString(36).slice(2,8),prenom:'Moi',nom:'',parcours:'BP',public:false,local:true}))}catch(e){}"
    tete += '</script>'
    s = s.replace('<head>', '<head>\n' + tete, 1)

    # données de cours
    s = ligne(s, 'const SUB={', 'const SUB=' + J(mats) + ';')
    s = ligne(s, 'const LAB={', 'const LAB={...SUB};')
    s = remplace_bloc(s, 'const EXAMS=[', r'^\];', 'const EXAMS=' + J(examens) + ';')
    s = remplace_bloc(s, 'const plan=[', r'^\];', 'const plan=' + J(planning(pack, debut, examens)) + ';')
    y, mo, d = map(int, premier.split('-'))
    s = ligne(s, 'const exam=new Date(', f'const exam=new Date({y},{mo - 1},{d});')
    s = ligne(s, 'EXAMS.push(', '')
    if examens:
        jour = datetime.date(y, mo, d)
        jn = ['lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi', 'dimanche'][jour.weekday()]
        mn = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'][mo - 1]
        s = s.replace("'avant le 1er partiel, lundi 11 janvier à 8 h 30'", J(f'avant le 1er examen, {jn} {d} {mn} à {examens[0][1]}'), 1)
    y0, m0, d0 = map(int, debut.split('-'))
    s = s.replace('const dt=new Date(2026,11,14+i);', f'const dt=new Date({y0},{m0 - 1},{d0}+i);')
    s = ligne(s, 'const PARCOURS={', "const PARCOURS={BP:" + J(pack.get('parcours', 'Mon parcours')) + ",BA:'Autre'};")
    s = ligne(s, 'const PROPRES={', 'const PROPRES={BP:[],BA:[]};')
    s = remplace_bloc(s, 'const KEY={', r'^\};', 'const KEY=' + J(pack.get('chiffres', {})) + ';')
    s = remplace_bloc(s, 'const C=[', r'^const BASE=C\.length;', 'const C=' + J(pack.get('cartes', [])) + ';\nconst BASE=C.length;')
    q = pack.get('quiz', {})
    for m in mats: q.setdefault(m, [])
    s = remplace_bloc(s, 'const Q={', r'^\};', 'const Q=' + J(q) + ';')
    a, b = s.split('const QX={', 1)
    k = b.index('Object.keys(QX).forEach(')
    s = a + 'const QX={};\n' + b[k:]
    s = ligne(s, 'const ANN=[', 'const ANN=[];')
    s = ligne(s, 'const VID=[', 'const VID=[];window.__VID=VID;')
    s = ligne(s, 'const VQ=[', 'const VQ=[];')
    s = ligne(s, 'const EXD={', 'const EXD=' + J({e[2]: e[0] for e in reversed(examens)}) + ';')
    s = ligne(s, "const LAST='", 'const LAST=' + J(examens[-1][0] if examens else premier) + ';')
    s = s.replace("const SRV='https://revisions-notifs.revisions-abf.workers.dev';", 'const SRV=' + J(serveur) + ';', 1)
    s = s.replace("const PUSH_API='https://revisions-notifs.revisions-abf.workers.dev';", 'const PUSH_API=' + J(serveur) + ';', 1)
    s = s.replace("const APP='https://8476nzsg62-cpu.github.io/revisions-partiels/';", "const APP=location.href.split('#')[0];", 1)
    premiere = next(iter(mats))
    s = s.replace("if(window.vidBtn)vidBtn(m)},'G');", "if(window.vidBtn)vidBtn(m)}," + J(premiere) + ");", 1)
    s = s.replace("mkSeg('quiz',m=>{qm=m;qmode='m';renderQ()},'G');", "mkSeg('quiz',m=>{qm=m;qmode='m';renderQ()}," + J(premiere) + ");", 1)
    # navigation réduite aux outils qui ne dépendent pas des cours d'origine
    ent = "[['quiz','Quiz']" + (",['battle','Battle']" if serveur else '') + "]"
    vues = ['planning', 'calendrier', 'progres', 'fiche', 'flashcards', 'methodes', 'quiz'] + (['battle', 'actus'] if serveur else []) + ['ajout']
    s = ligne(s, 'const views=[', 'const views=' + J(vues) + ';')
    s = ligne(s, 'const HUBS={', "const HUBS={acc:[['planning','Aujourd\\'hui'],['calendrier','Calendrier'],['progres','Progrès']],rev:[['fiche','Fiches'],['flashcards','Flashcards'],['methodes','Méthodes']],ent:" + ent + ",act:[['actus','Actualités']],mes:[['ajout','Mes cours']]};")
    s = s.replace('if(iphone&&!w.ok&&nouv){', 'if(iphone&&!w.ok&&nouv&&!window.NO_WIDGET){', 1)
    s = re.sub(r'<footer class="band"><div class="wrap">.*?</div></footer>', f'<footer class="band"><div class="wrap">{E(pack.get("pied", titre))}</div></footer>', s, count=1, flags=re.S)

    os.makedirs(sortie, exist_ok=True)
    open(os.path.join(sortie, 'index.html'), 'w', encoding='utf-8').write(s)
    open(os.path.join(sortie, 'fiches.html'), 'w', encoding='utf-8').write(fiches_html(pack))
    for f in ['sw.js', 'icon-180.png', 'icon-192.png', 'icon-512.png']:
        shutil.copy(os.path.join(RACINE, f), os.path.join(sortie, f))
    man = json.load(open(os.path.join(RACINE, 'manifest.json'), encoding='utf-8'))
    man['name'] = titre; man['short_name'] = pack.get('nom_court', titre[:12])
    man['start_url'] = './'; man['scope'] = './'
    json.dump(man, open(os.path.join(sortie, 'manifest.json'), 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
    print(f'App générée dans {sortie} : {len(mats)} matières, {len(pack.get("cartes", []))} flashcards, '
          f'{sum(len(v) for v in q.values())} questions, {len(examens)} examens.')

if __name__ == '__main__':
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    construire(sys.argv[1], sys.argv[2])

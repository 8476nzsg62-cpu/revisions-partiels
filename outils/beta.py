#!/usr/bin/env python3
"""Version de test de l'app (dossier beta/), avant de la donner à toute la promo.

  python3 outils/beta.py preparer "Titre" "changement 1" "changement 2" ...
      Copie index.html et fiches.html de l'arbre de travail vers beta/, note le commit de départ,
      puis remet index.html et fiches.html à leur version publiée (git) : seule beta/ change.
  python3 outils/beta.py reprendre
      Remet le contenu de beta/ dans index.html et fiches.html de l'arbre de travail (sans rien publier),
      pour continuer à travailler sur la version de test ; finir par « preparer » qui le range dans beta/.
  python3 outils/beta.py promouvoir
      Fusionne beta/ dans la version publique (fusion à trois voies avec le commit de départ,
      pour garder ce que d'autres ont modifié entre-temps), puis vide beta/.

Ensuite : git add, commit, pull, push comme d'habitude.
"""
import json, os, subprocess, sys, tempfile, datetime

RACINE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BETA = os.path.join(RACINE, 'beta')
# Avec <base href="../">, un lien « #fiche » mènerait à la version publique : en beta, on change seulement le # de la page.
ENTETE = '<base href="../"><script>window.BETA=1;window.FICHES="beta/fiches.html";document.addEventListener("click",function(e){var a=e.target.closest&&e.target.closest("a[href^=\'#\']");if(!a||e.defaultPrevented||e.ctrlKey||e.metaKey)return;e.preventDefault();var h=a.getAttribute("href");if(location.hash!==h)location.hash=h;else window.dispatchEvent(new HashChangeEvent("hashchange"))})</script><meta name="robots" content="noindex, nofollow">'
FICHIERS = ['index.html', 'fiches.html']

def git(*a, texte=True):
    return subprocess.run(['git', '-C', RACINE, *a], check=True, capture_output=True, text=texte).stdout

def lire(p):
    with open(p, encoding='utf-8') as f: return f.read()

def ecrire(p, s):
    with open(p, 'w', encoding='utf-8') as f: f.write(s)

def preparer(titre, changements):
    os.makedirs(BETA, exist_ok=True)
    base = git('rev-parse', 'HEAD').strip()
    for nom in FICHIERS:
        s = lire(os.path.join(RACINE, nom))
        if nom == 'index.html':
            assert '<head>' in s
            s = s.replace('<head>', '<head>\n' + ENTETE, 1)
        ecrire(os.path.join(BETA, nom), s)
        git('checkout', '--', nom)
    np = os.path.join(BETA, 'notes.json')
    if os.path.exists(np):
        ancien = json.loads(lire(np)); base = ancien.get('base', base)
        changements = ancien.get('changements', []) + [c for c in changements if c not in ancien.get('changements', [])]
        titre = ancien.get('titre', '') + ' · ' + titre if titre else ancien.get('titre', '')
    ecrire(np, json.dumps({'titre': titre, 'date': datetime.date.today().strftime('%d/%m/%Y'),
        'base': base, 'changements': changements}, ensure_ascii=False, indent=1) + '\n')
    print('Version de test prête dans beta/ (départ', base[:7] + ')')

def reprendre():
    for nom in FICHIERS:
        b = lire(os.path.join(BETA, nom))
        if nom == 'index.html': b = b.replace('\n' + ENTETE, '', 1)
        ecrire(os.path.join(RACINE, nom), b)
    print('beta/ recopiée dans l\'arbre de travail.')

def promouvoir():
    n = json.loads(lire(os.path.join(BETA, 'notes.json')))
    base = n['base']
    for nom in FICHIERS:
        b = lire(os.path.join(BETA, nom))
        if nom == 'index.html': b = b.replace('\n' + ENTETE, '', 1)
        with tempfile.TemporaryDirectory() as d:
            pb, po = os.path.join(d, 'base'), os.path.join(d, 'beta')
            ecrire(pb, git('show', f'{base}:{nom}'))
            ecrire(po, b)
            cible = os.path.join(RACINE, nom)
            r = subprocess.run(['git', 'merge-file', '-L', 'public', '-L', 'depart', '-L', 'beta', cible, pb, po])
            if r.returncode != 0:
                sys.exit(f'Conflit de fusion dans {nom} : à résoudre à la main avant de publier.')
    for nom in FICHIERS + ['notes.json']:
        p = os.path.join(BETA, nom)
        if os.path.exists(p): os.remove(p)
    print('Version de test fusionnée dans la version publique ; beta/ vidé.')

if __name__ == '__main__':
    if len(sys.argv) >= 2 and sys.argv[1] == 'preparer':
        preparer(sys.argv[2] if len(sys.argv) > 2 else 'Nouveautés en test', sys.argv[3:])
    elif len(sys.argv) >= 2 and sys.argv[1] == 'reprendre':
        reprendre()
    elif len(sys.argv) >= 2 and sys.argv[1] == 'promouvoir':
        promouvoir()
    else:
        print(__doc__)

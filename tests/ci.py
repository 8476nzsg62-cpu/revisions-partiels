"""Tests de base de l'app, lancés par GitHub Actions à chaque envoi (et à la main : python tests/ci.py).

Ils ouvrent l'app dans un Chromium sans écran, pour les deux parcours, et vérifient :
- aucune erreur JavaScript au chargement ni pendant les tests ;
- les fiches se chargent et chaque matière du parcours a sa fiche ;
- le quiz affiche une question avec ses choix ;
- les flashcards affichent une carte ;
- les jeux en solo (Chrono, Paires, Remets dans l'ordre, Vrai ou faux) et le défi du jour vont jusqu'à l'écran de fin.
Le serveur de notifications n'est pas appelé : ses réponses sont simulées.
"""
import asyncio, functools, http.server, os, sys, threading
from playwright.async_api import async_playwright

RACINE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PORT = 8765
echecs = []


def serveur():
    class Muet(http.server.SimpleHTTPRequestHandler):
        def log_message(self, *a):
            pass
    h = functools.partial(Muet, directory=RACINE)
    s = http.server.ThreadingHTTPServer(('127.0.0.1', PORT), h)
    threading.Thread(target=s.serve_forever, daemon=True).start()


def verifie(cond, msg):
    print(('OK   ' if cond else 'ÉCHEC ') + msg)
    if not cond:
        echecs.append(msg)


async def parcours(b, parc):
    ctx = await b.new_context(viewport={'width': 390, 'height': 844}, service_workers='block')
    pg = await ctx.new_page()
    erreurs = []
    pg.on('pageerror', lambda e: erreurs.append(str(e)))
    await ctx.route('**/*workers.dev/**', lambda r: r.fulfill(status=200, content_type='application/json', body='{"ok":true,"liste":[]}'))
    await ctx.route('**/fonts.googleapis.com/**', lambda r: r.abort())
    await ctx.route('**/fonts.gstatic.com/**', lambda r: r.abort())
    # lv:99 : un nouveau titre gagné pendant les tests n'ouvre pas la fenêtre de tirage de thème, qui bloquerait les clics
    await pg.add_init_script("localStorage.setItem('rv-prof',JSON.stringify({id:'CI1',prenom:'Test',nom:'Auto',parcours:'%s',public:false}));"
                             "localStorage.setItem('rv-pp','9999999999999');"
                             "localStorage.setItem('rv-skin',JSON.stringify({own:['classique'],cur:'classique',lv:99,pend:0,auto:0}))" % parc)
    base = f'http://127.0.0.1:{PORT}/'

    await pg.goto(base + '#planning'); await pg.wait_for_timeout(2500)
    verifie(await pg.locator('section[data-v="planning"].on').count() == 1, f'[{parc}] accueil affiché')

    # fiches
    await pg.goto(base + '#fiche'); await pg.wait_for_timeout(2500)
    manquantes = await pg.evaluate("""()=>[...document.querySelectorAll('[data-seg=fiche] button')].map(b=>b.dataset.m).filter(m=>!/^u/.test(m)&&!document.querySelector(`.fiche[data-m="${m}"]`))""")
    nb = await pg.evaluate("document.querySelectorAll('.fiche[data-m]').length")
    verifie(nb >= 10 and not manquantes, f'[{parc}] fiches chargées ({nb}), manquantes : {manquantes or "aucune"}')

    # quiz
    await pg.goto(base + '#quiz'); await pg.wait_for_timeout(1500)
    txt = await pg.evaluate("(document.querySelector('section[data-v=quiz]')||{}).innerText||''")
    verifie(len(txt) > 100, f'[{parc}] quiz affiché')

    # révision par jour de partiel : matières dans l'ordre des épreuves, étapes enchaînées
    await pg.goto(base + '#jours'); await pg.wait_for_timeout(800)
    h = await pg.evaluate("[...document.querySelectorAll('#jp .jpt span')].map(x=>{const m=x.textContent.match(/(\\d+) h ?(\\d*)/);return m?+m[1]*60+(+m[2]||0):-1})")
    verifie(len(h) >= 2 and h == sorted(h) and h[0] > 0, f'[{parc}] par jour : matières dans l\'ordre des épreuves {h}')
    await pg.click('#jp [data-a="go"]'); await pg.wait_for_timeout(600)
    vues = [await pg.evaluate('location.hash')]
    for _ in range(3):
        await pg.click('#jpb [data-a="suiv"]'); await pg.wait_for_timeout(500)
        vues.append(await pg.evaluate('location.hash'))
    verifie(vues[:3] == ['#fiche', '#flashcards', '#quiz'], f'[{parc}] par jour : étapes enchaînées {vues}')
    await pg.click('#jpb [data-a="stop"]'); await pg.wait_for_timeout(300)
    verifie(await pg.locator('#jp input:checked').count() == 3, f'[{parc}] par jour : étapes faites gardées')

    # flashcards
    await pg.goto(base + '#flashcards'); await pg.wait_for_timeout(1200)
    q = await pg.evaluate("(document.querySelector('#fq')||{}).textContent||''")
    verifie(len(q.strip()) > 3, f'[{parc}] flashcard affichée')

    # exercices : tri par matière, niveaux d'aide, exemple corrigé
    await pg.goto(base + '#exos'); await pg.wait_for_timeout(1200)
    await pg.click('#exm [data-m="C"]')
    vis = await pg.evaluate("[...document.querySelectorAll('.exo')].filter(c=>c.offsetParent).map(c=>c.getAttribute('style'))")
    verifie(len(vis) == 4 and all('--C)' in v for v in vis), f'[{parc}] exercices triés par matière')
    ir = pg.locator('.exo:has(#ir-ok)')
    aide = []
    for n in '123':
        await ir.locator(f'[data-n="{n}"]').click()
        aide.append([await ir.locator('.exf p').count(), await ir.locator('.trou').count()])
    verifie(aide == [[3, 0], [3, 3], [0, 0]], f'[{parc}] exercices : formule, formule à trous, sans aide {aide}')
    await ir.locator('[data-n="1"]').click(); await ir.locator('.exb').click()
    verifie(len(await ir.locator('.exx').inner_text()) > 80, f'[{parc}] exercices : exemple corrigé affiché')

    # matières de l'autre parcours : aucune trace dans les vidéos, les annales, l'XP ni le classement
    hors = {'BP': ['B1', 'B2', 'B3', 'B4', 'R', 'P', 'V', 'I'], 'BA': ['E', 'A', 'N', 'K']}[parc]
    for v in ['videos', 'annales', 'progres']:
        await pg.goto(base + '#' + v); await pg.wait_for_timeout(600)
    vus = await pg.evaluate("""h=>[...document.querySelectorAll('#vidf button,#annf button,#cl-vue option,#vid .chip,#ann .chip,#rank .chip')].map(e=>e.dataset.m||e.value||((e.getAttribute('style')||'').match(/--(\\w+)\\)/)||[])[1]).filter(m=>h.includes(m))""", hors)
    nv = await pg.locator('#vid .vc').count()
    verifie(nv > 50 and not vus, f'[{parc}] matières hors parcours masquées ({nv} vidéos), visibles : {sorted(set(vus)) or "aucune"}')

    # annales : un sujet par matière du parcours, badge, points, aucun lien vide
    await pg.goto(base + '#annales'); await pg.wait_for_timeout(600)
    am = [m for m in await pg.evaluate("[...document.querySelectorAll('#annf button')].map(b=>b.dataset.m)") if m]
    voulu = {'BP': 'GCEALFMSKY', 'BA': 'GCLFMSY'}[parc]
    vides = []
    for m in am:
        await pg.click(f'#annf [data-m="{m}"]')
        if not await pg.locator('#ann .sbg').count() or not await pg.locator('#ann .suj[open] .cor').count():
            vides.append(m)
        if 'undefined' in await pg.evaluate("document.querySelector('#ann').innerHTML"):
            vides.append(m)
    verifie(set(voulu) <= set(am) and not vides, f'[{parc}] annales : {"".join(am)}, problèmes : {vides or "aucun"}')

    # jeux en solo
    for jeu in ['chrono', 'paires', 'ordre', 'vraifaux']:
        await pg.goto(base + '?j=' + jeu + '#jeux'); await pg.wait_for_timeout(1200)
        await pg.click(f'.jxc[data-jeu="{jeu}"]'); await pg.wait_for_timeout(200)
        if jeu == 'paires':
            await pg.select_option('#jx-m', 'C')
        await pg.click('#jx [data-a="go"]'); await pg.wait_for_timeout(4200)
        for k in range(300):
            if await pg.query_selector('.arres'):
                break
            if jeu == 'paires':
                bs = await pg.query_selector_all('.arc:not(.tr):not(.vu)')
                if len(bs) >= 2:
                    await bs[0].click(); await bs[(k % (len(bs) - 1)) + 1].click()
                await pg.wait_for_timeout(1000)
            elif jeu == 'ordre':
                bb = await pg.query_selector_all('.aro button')
                if bb:
                    await bb[k % len(bb)].click()
                await pg.wait_for_timeout(200)
            else:
                bt = await pg.query_selector('.aro button:not([disabled])')
                if bt:
                    await bt.click()
                await pg.wait_for_timeout(450)
        verifie(await pg.query_selector('.arres') is not None, f'[{parc}] jeu {jeu} jusqu\'à la fin')
        await pg.click('#arena [data-a="quitter"]'); await pg.wait_for_timeout(300)

    # défi du jour (une seule tentative)
    await pg.goto(base + '?d=1#jeux'); await pg.wait_for_timeout(1500)
    await pg.click('#jx [data-a="defi"]'); await pg.wait_for_timeout(4200)
    for k in range(80):
        if await pg.query_selector('.arres'):
            break
        bt = await pg.query_selector('.aro button:not([disabled])')
        if bt:
            await bt.click()
        await pg.wait_for_timeout(450)
    verifie(await pg.query_selector('.arres') is not None, f'[{parc}] défi du jour jusqu\'à la fin')
    await pg.click('#arena [data-a="quitter"]'); await pg.wait_for_timeout(500)
    verifie(await pg.locator('#jx [data-a="defi"]').count() == 0, f'[{parc}] défi du jour non rejouable le même jour')

    verifie(not erreurs, f'[{parc}] aucune erreur JavaScript' + ('' if not erreurs else ' : ' + ' | '.join(erreurs[:5])))
    await ctx.close()


async def main():
    serveur()
    async with async_playwright() as p:
        b = await p.chromium.launch()
        for parc in ['BP', 'BA']:
            await parcours(b, parc)
        await b.close()
    print()
    if echecs:
        print(f'{len(echecs)} test(s) en échec.')
        sys.exit(1)
    print('Tous les tests passent.')

asyncio.run(main())

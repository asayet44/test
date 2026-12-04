// ==UserScript==
// @name         Prescriptions types (bêta)
// @namespace    saisie-rapide-prescriptions
// @version      0.5
// @description  Bulle 💊 : un appui prescrit un médicament type dans Pharmacie (onglet CAT) avec sa posologie
// @match        https://somenor.net/*
// @grant        none
// @updateURL    https://raw.githubusercontent.com/asayet44/test/main/pas/prescriptions.user.js
// @downloadURL  https://raw.githubusercontent.com/asayet44/test/main/pas/prescriptions.user.js
// ==/UserScript==

(function () {
  'use strict';

  /* =====================================================================
     MÉDICAMENTS TYPES
     - nom       : texte du bouton
     - recherche : ce qui est tapé dans la recherche Pharmacie
     - ligne     : texte EXACT de la ligne de résultat à cliquer (ou motif /.../)
                   le script ne clique que s'il trouve UNE seule ligne correspondante
     - poso      : [matin, midi, soir, coucher, nuit] ('' = case laissée vide)
     - duree     : nombre de jours ('' = laissé vide)
     - unite     : (facultatif) motif de l'unité à choisir dans la liste, ex. dose-poids
     - texte     : (facultatif) texte libre écrit sous la posologie
     ===================================================================== */
  const MEDICAMENTS = [
    {
      nom: 'Paracétamol 1 g',
      recherche: 'paracetamol',
      ligne: 'PARACETAMOL EVOLUGEN PHARMA 1000 mg cp',
      poso: ['1', '1', '1', '', ''],
      duree: '7',
    },
    {
      nom: 'Doliprane 2,4 % (dose-poids)',
      recherche: 'doliprane',
      ligne: /^DOLIPRANE 2,4 ?%/i,
      poso: ['1', '1', '1', '', ''],
      duree: '7',
      unite: /dose.?poids/i,
    },
    {
      nom: 'Furadantine 50 mg',
      recherche: 'furadantine',
      ligne: /^FURADANTINE 50 mg gél/i,
      poso: ['2', '2', '2', '', ''],
      duree: '7',
      texte: 'Jusqu\'au résultat de l\'antibiogramme',
    },
  ];

  /* ===== Outils ===== */
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const propre = (t) => (t || '').replace(/\s+/g, ' ').trim();

  // Attend qu'une condition renvoie quelque chose (PAS charge ses listes avec un délai)
  async function attendre(trouver, maxMs = 8000) {
    for (let t = 0; t < maxMs; t += 200) {
      const r = trouver();
      if (r) return r;
      await pause(200);
    }
    return null;
  }

  // Écrit une valeur de façon à ce que PAS la "voie"
  function setValue(el, v) {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype
      : el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v);
    for (const type of ['input', 'keyup', 'change', 'blur']) {
      el.dispatchEvent(type === 'keyup' ? new KeyboardEvent('keyup', { bubbles: true }) : new Event(type, { bubbles: true }));
    }
  }

  // Éléments de PAS dont le texte propre est exactement t, enfants exclus :
  // « Durée » est trouvé même dans <div>Durée <input></div> (jamais nos propres boutons)
  const texteDirect = (e) => propre([...e.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join(' '));
  const feuilles = (t, racine = document) => [...racine.querySelectorAll('*')].filter(
    (e) => texteDirect(e) === t && !e.closest('#sr-presc')
  );

  function surOngletCAT() {
    const onglet = feuilles('CAT')[0];
    if (onglet) onglet.click();
    return pause(onglet ? 300 : 0);
  }

  /* ===== Repérage dans la section Pharmacie ===== */

  // Barre de recherche Pharmacie : la case texte du bloc qui contient la liste « Par : Spécialité »
  // (et non celle des diagnostics ou de la biologie). S'il y en a plusieurs, la dernière = ligne vide à remplir.
  function zoneRecherche() {
    const listes = [...document.querySelectorAll('select')].filter((s) => [...s.options].some((o) => /Spécialité/i.test(o.text)));
    const liste = listes[listes.length - 1];
    for (let bloc = liste?.parentElement; bloc; bloc = bloc.parentElement) {
      const champ = [...bloc.querySelectorAll('input[type=text], input:not([type])')].pop();
      if (!champ) continue;
      const bouton = [...bloc.querySelectorAll('button, input[type=button], input[type=submit], a, div, span, td')]
        .find((b) => (b.children.length === 0 || b.tagName === 'BUTTON') && propre(b.textContent || b.value) === 'Rechercher');
      return { champ, bouton };
    }
    return null;
  }

  // Lignes de résultat correspondant au médicament (on écarte les « non disponible »)
  function lignesResultat(motif) {
    const ok = (t) => (motif instanceof RegExp ? motif.test(t) : t === motif) && !/non disponible/i.test(t);
    const poso = blocsPoso();
    const cellules = [...document.querySelectorAll('td, li, span, div, a, [onclick]')].filter(
      (e) => !e.closest('#sr-presc') && !poso.some((b) => b.contains(e)) && ok(propre(e.textContent))
    );
    // garde l'élément le plus précis (pas ses parents qui contiennent le même texte)
    return cellules.filter((c) => !cellules.some((d) => d !== c && c.contains(d)));
  }

  // Bloc de posologie : celui qui contient les colonnes Matin … Nuit ; le dernier = médicament ajouté en dernier
  function blocsPoso() {
    return feuilles('Matin').map((m) => {
      for (let b = m.parentElement; b; b = b.parentElement) {
        const cases = [...b.querySelectorAll('input[type=text], input:not([type]), input[type=number]')];
        if (cases.length >= 6 && feuilles('Durée', b).length) return b;
      }
      return null;
    }).filter(Boolean);
  }

  // Case « Texte libre » du médicament : la première zone de texte dans le bloc ou juste après lui
  // (elle peut être en dehors du bloc Matin…Durée, et son libellé n'est pas forcément un placeholder)
  function texteLibre(bloc) {
    return [...document.querySelectorAll('textarea')].find((t) => !t.closest('#sr-presc')
      && (bloc.contains(t) || bloc.compareDocumentPosition(t) & Node.DOCUMENT_POSITION_FOLLOWING));
  }

  function remplirPoso(bloc, med) {
    // Les 5 cases sous Matin, Midi, Soir, Coucher, Nuit
    const tableau = feuilles('Matin', bloc)[0];
    let zone = tableau;
    while (zone && zone.querySelectorAll('input').length < 5) zone = zone.parentElement;
    const cases = [...zone.querySelectorAll('input[type=text], input:not([type]), input[type=number]')].slice(0, 5);
    med.poso.forEach((v, i) => { if (v !== '' && cases[i]) setValue(cases[i], v); });

    // Durée : la case juste à côté du mot « Durée »
    let d = feuilles('Durée', bloc)[0];
    while (d && !d.querySelector?.('input')) d = d.parentElement;
    const duree = d?.querySelector('input[type=number], input[type=text], input:not([type])');
    if (med.duree !== '' && duree) setValue(duree, med.duree);

    // Unité (ex. dose-poids) si demandée et proposée par la liste
    if (med.unite) {
      for (const s of bloc.querySelectorAll('select')) {
        const o = [...s.options].find((x) => med.unite.test(x.text));
        if (o) { setValue(s, o.value); break; }
      }
    }
    // Texte libre sous la posologie (ex. « Jusqu'au résultat de l'antibiogramme »)
    const libre = texteLibre(bloc);
    if (med.texte && libre && !libre.value.includes(med.texte)) setValue(libre, med.texte);
    if (med.texte && !libre) console.warn('[Prescriptions β] case Texte libre introuvable');

    // Médicament enregistré depuis PAS : on remet chaque liste (voie, forme, Jour/Semaine…) comme enregistrée
    if (med.listes) {
      [...bloc.querySelectorAll('select')].forEach((s, i) => {
        const o = [...s.options].find((x) => propre(x.text) === med.listes[i]);
        if (o && s.value !== o.value) setValue(s, o.value);
      });
    }
    return cases.length === 5 && (med.duree === '' || !!duree);
  }

  /* ===== Prescription complète ===== */
  async function prescrire(med, b) {
    b.classList.add('encours');
    const fin = (ok, raison) => {
      b.classList.remove('encours');
      b.classList.add(ok ? 'fait' : 'retire');
      setTimeout(() => b.classList.remove('fait', 'retire'), 1200);
      if (!ok) console.warn('[Prescriptions β]', med.nom, ':', raison);
    };

    await surOngletCAT();
    const zone = zoneRecherche();
    if (!zone) return fin(false, 'barre de recherche Pharmacie introuvable');
    const avant = blocsPoso().length;
    // Tout ce qui porte déjà ce nom avant la recherche (médicament déjà prescrit…) n'est jamais une ligne de résultat
    const dejaLa = new Set(lignesResultat(med.ligne));

    setValue(zone.champ, med.recherche);
    if (zone.bouton) zone.bouton.click();
    else zone.champ.dispatchEvent(new KeyboardEvent('keypress', { key: 'Enter', keyCode: 13, which: 13, bubbles: true }));

    // Attend la liste puis exige UNE seule ligne : jamais de clic au hasard sur un autre médicament
    const lignes = await attendre(() => { const l = lignesResultat(med.ligne).filter((e) => !dejaLa.has(e)); return l.length ? l : null; });
    if (!lignes) return fin(false, 'médicament introuvable dans les résultats');
    if (lignes.length > 1) return fin(false, `${lignes.length} lignes correspondent, aucune cliquée`);
    (lignes[0].closest('[onclick]') || lignes[0]).click();

    const bloc = await attendre(() => { const bs = blocsPoso(); return bs.length > avant ? bs[bs.length - 1] : null; });
    if (!bloc) return fin(false, 'bloc de posologie non apparu');
    await pause(200);
    fin(remplirPoso(bloc, med), 'cases de posologie ou durée introuvables');
  }

  /* ===== Rapport de structure (mise au point) =====
     shortcut: outil temporaire, à retirer quand la prescription marche sur PAS */
  function anonymiser(el, max) {
    if (!el) return 'introuvable';
    const copie = el.cloneNode(true);
    copie.querySelectorAll('#sr-presc, script, style, svg').forEach((e) => e.remove());
    const garder = /^(Pharmacie|Rechercher|Par|Spécialité|Matin|Midi|Soir|Coucher|Nuit|Durée|Jour|Poso|Tous les jours|orale|comprimé|URG|TLC|DCI|ALD|PARACETAMOL.*|DOLIPRANE.*|[\d,.]+%?|NR)$/i;
    const w = document.createTreeWalker(copie, NodeFilter.SHOW_TEXT);
    for (let n = w.nextNode(); n; n = w.nextNode()) if (propre(n.textContent) && !garder.test(propre(n.textContent))) n.textContent = '…';
    copie.querySelectorAll('[value]').forEach((e) => e.removeAttribute('value'));
    return copie.outerHTML.replace(/\s+/g, ' ').slice(0, max);
  }
  async function rapport() {
    await surOngletCAT();
    const z = zoneRecherche();
    const premiere = [...document.querySelectorAll('td, li, [onclick]')].find((e) => /^(PARACETAMOL|DOLIPRANE)/.test(propre(e.textContent)) && !e.closest('#sr-presc'));
    const texte = [
      `Recherche : ${z ? anonymiser(z.champ, 300) + ' | bouton : ' + anonymiser(z.bouton, 300) : 'introuvable'}`,
      `Bloc recherche : ${anonymiser(z?.champ.parentElement?.parentElement?.parentElement, 1500)}`,
      `Première ligne de résultat : ${premiere ? anonymiser(premiere.closest('tr') || premiere, 800) : 'aucune (lance une recherche avant)'}`,
      `Blocs posologie trouvés : ${blocsPoso().length}`,
      `Recherche retenue : ${derniereRecherche || 'aucune'} | Ligne retenue : ${derniereLigne?.ligne || 'aucune'} | Dernier clic : ${dernierClic}`,
      `Dernier bloc posologie : ${anonymiser(blocsPoso().pop(), 3000)}`,
    ].join('\n\n');
    const manuel = () => prompt('Copie ce rapport et colle-le à Claude :', texte);
    if (!navigator.clipboard) return manuel();
    navigator.clipboard.writeText(texte).then(() => alert('Rapport copié : colle-le dans la conversation avec Claude.')).catch(manuel);
  }

  /* ===== Interface : bulle 💊 en bas à droite, au-dessus de la bulle Examens ===== */
  const css = document.createElement('style');
  css.textContent = `
    #sr-presc { position: fixed; right: 10px; bottom: 230px; z-index: 99999; pointer-events: none;
      display: flex; flex-direction: column; align-items: flex-end; gap: 8px; font: 14px/1.25 system-ui, sans-serif; }
    #sr-presc button { pointer-events: auto; touch-action: manipulation; -webkit-tap-highlight-color: transparent;
      border: none; border-radius: 999px; padding: 9px 13px; font: inherit; color: #1d2a3a; background: #eef1f6;
      cursor: pointer; text-align: left; transition: transform .1s ease, background-color .15s ease; }
    #sr-presc button:active { transform: scale(.94); }
    #sr-presc .principal { width: 46px; height: 46px; padding: 0; font-size: 22px; text-align: center;
      background: rgba(46, 150, 120, .5); box-shadow: 0 1px 4px rgba(0,0,0,.2); }
    #sr-presc .principal.ouvert { background: #2e9678; }
    #sr-presc .encours { background: #cfe3ff; }
    #sr-presc .fait { background: #2e9e5b; color: #fff; }
    #sr-presc .retire { background: #d64545; color: #fff; }
    #sr-presc .outil { background: transparent; color: #778; font-size: 12px; }
    #sr-presc .perso { display: flex; gap: 4px; }
    #sr-presc .perso button:first-child { flex: 1; background: #e6f3ee; }
    #sr-presc .suppr { background: transparent; color: #b55; padding: 9px 10px; }
    #sr-presc .panneau { pointer-events: auto; display: flex; flex-direction: column; align-items: stretch; gap: 6px;
      width: min(80vw, 320px); max-height: 50vh; overflow-y: auto; overscroll-behavior: contain; padding: 10px;
      border-radius: 14px; background: rgba(255,255,255,.97); box-shadow: 0 6px 20px rgba(0,0,0,.18);
      transform-origin: bottom right; transition: opacity .14s ease, transform .14s ease, visibility 0s; }
    #sr-presc .panneau.cache { opacity: 0; transform: translateY(6px) scale(.98); visibility: hidden;
      transition: opacity .14s ease, transform .14s ease, visibility 0s .14s; }
    #sr-presc .panneau.cache, #sr-presc .panneau.cache button { pointer-events: none; }
  `;

  function bouton(texte, classe, action) {
    const b = document.createElement('button');
    b.textContent = texte;
    if (classe) b.className = classe;
    b.addEventListener('click', action);
    return b;
  }

  /* ===== Médicaments enregistrés depuis PAS (propres à cet appareil) =====
     On prescrit une fois à la main, puis « ➕ Enregistrer » : le script retient la ligne cliquée
     dans les résultats, la posologie, la durée et les listes du dernier médicament ajouté. */
  const CLE = 'sr-presc-perso';
  const lirePerso = () => { try { return JSON.parse(localStorage.getItem(CLE)) || []; } catch { return []; } };
  const ecrirePerso = (l) => { try { localStorage.setItem(CLE, JSON.stringify(l)); return true; } catch { return false; } };

  // Mémorise ce qui est tapé dans la recherche Pharmacie (PAS vide la case ensuite,
  // donc on le retient pendant la frappe et non au moment du clic sur la ligne)
  let derniereRecherche = '';
  let derniereLigne = null;
  let dernierClic = 'aucun';
  const estCaseRecherche = (el) => {
    if (!(el instanceof HTMLInputElement) || el.type === 'number' || el.type === 'button') return false;
    for (let b = el.parentElement, i = 0; b && i < 6; b = b.parentElement, i++) {
      if ([...b.querySelectorAll('select')].some((s) => [...s.options].some((o) => /Spécialité/i.test(o.text)))) return true;
    }
    return false;
  };
  for (const type of ['input', 'keyup', 'change']) {
    document.addEventListener(type, (e) => {
      if (e.isTrusted && estCaseRecherche(e.target) && propre(e.target.value)) derniereRecherche = propre(e.target.value);
    }, true);
  }

  // Une ligne de résultat Vidal : nom en majuscules suivi d'un dosage
  const ressembleLigne = (t) => /^[A-ZÀ-Ý0-9][A-ZÀ-Ý0-9 '’,.%()/-]{2,}/.test(t) && /\d/.test(t) && t.length < 160;

  // Mémorise la dernière ligne de résultat cliquée à la main (la cellule la plus précise qui la contient)
  document.addEventListener('click', (e) => {
    if (!e.isTrusted || e.target.closest?.('#sr-presc') || !derniereRecherche) return;
    for (let el = e.target, i = 0; el && el !== document.body && i < 6; el = el.parentElement, i++) {
      const texte = propre(el.matches('tr') ? el.cells[0]?.textContent : el.textContent);
      if (ressembleLigne(texte)) {
        derniereLigne = { recherche: derniereRecherche, ligne: texte };
        dernierClic = texte;
        return;
      }
    }
    dernierClic = `${e.target.tagName} « ${propre(e.target.textContent).slice(0, 60)} » (non retenu)`;
  }, true);

  function enregistrer() {
    const bloc = blocsPoso().pop();
    if (!derniereLigne || !bloc) {
      return alert('Prescris d\'abord le médicament à la main (recherche, clic sur la ligne, posologie, durée), puis touche « Enregistrer ».\n\n'
        + `Recherche retenue : ${derniereRecherche || 'aucune'}\nLigne retenue : ${derniereLigne?.ligne || 'aucune'}\n`
        + `Dernier clic : ${dernierClic}\nBloc posologie : ${bloc ? 'trouvé' : 'introuvable'}`);
    }
    let zone = feuilles('Matin', bloc)[0];
    while (zone && zone.querySelectorAll('input').length < 5) zone = zone.parentElement;
    const poso = [...zone.querySelectorAll('input[type=text], input:not([type]), input[type=number]')].slice(0, 5).map((c) => c.value.trim());
    let d = feuilles('Durée', bloc)[0];
    while (d && !d.querySelector?.('input')) d = d.parentElement;
    const duree = d?.querySelector('input')?.value.trim() || '';
    const listes = [...bloc.querySelectorAll('select')].map((s) => propre(s.selectedOptions[0]?.text));
    const texte = texteLibre(bloc)?.value.trim() || '';
    const nom = prompt(`Nom du bouton pour :\n${derniereLigne.ligne}\nPoso ${poso.map((v) => v || '0').join('-')}${duree ? ', ' + duree + ' j' : ''}`, derniereLigne.ligne);
    if (!nom) return;
    const liste = lirePerso().filter((m) => m.nom !== nom);
    liste.push({ nom, ...derniereLigne, poso, duree, listes, ...(texte ? { texte } : {}) });
    if (!ecrirePerso(liste)) alert('Enregistrement impossible sur ce navigateur (stockage bloqué).');
  }

  function copierPourClaude() {
    const texte = JSON.stringify(lirePerso(), null, 1);
    const manuel = () => prompt('Copie et colle à Claude :', texte);
    if (!navigator.clipboard) return manuel();
    navigator.clipboard.writeText(texte).then(() => alert('Copié : colle-le à Claude pour l\'avoir sur tous tes appareils.')).catch(manuel);
  }

  // Intitulé : la durée est ajoutée (utile pour les antibiotiques), ex. « Amoxicilline 1 g · 6 j »
  const intitule = (m) => m.nom + (m.duree && !/\d+\s*j\b/i.test(m.nom) ? ` · ${m.duree} j` : '');

  function creerBulle() {
    document.head.appendChild(css);
    const racine = document.createElement('div');
    racine.id = 'sr-presc';
    const panneau = document.createElement('div');
    panneau.className = 'panneau cache';

    // Reconstruit à chaque ouverture : un médicament tout juste enregistré apparaît aussitôt
    function remplir() {
      const perso = lirePerso().map((m) => {
        const ligne = document.createElement('div');
        ligne.className = 'perso';
        const b = bouton(intitule(m), '', () => prescrire(m, b));
        const x = bouton('✕', 'suppr', () => {
          if (!confirm(`Supprimer « ${m.nom} » ?`)) return;
          ecrirePerso(lirePerso().filter((p) => p.nom !== m.nom));
          remplir();
        });
        x.setAttribute('aria-label', 'Supprimer ' + m.nom);
        ligne.append(b, x);
        return ligne;
      });
      panneau.replaceChildren(
        ...MEDICAMENTS.map((m) => { const b = bouton(intitule(m), '', () => prescrire(m, b)); return b; }),
        ...perso,
        bouton('➕ Enregistrer le dernier médicament prescrit', 'outil', () => { enregistrer(); remplir(); }),
        ...(perso.length ? [bouton('📋 Copier mes médicaments pour Claude', 'outil', copierPourClaude)] : []),
        bouton('🔍 Rapport de mise au point', 'outil', rapport),
      );
    }

    const fermer = () => { panneau.classList.add('cache'); principal.classList.remove('ouvert'); };
    const principal = bouton('💊', 'principal', () => {
      if (!panneau.classList.toggle('cache')) { remplir(); principal.classList.add('ouvert'); }
      else principal.classList.remove('ouvert');
    });
    principal.setAttribute('aria-label', 'Prescriptions types');
    // Un toucher ailleurs ferme le panneau ; les clics simulés par le script (isTrusted = false) sont ignorés
    document.addEventListener('pointerdown', (e) => {
      if (e.isTrusted && racine.isConnected && !racine.contains(e.target)) fermer();
    }, true);
    racine.append(panneau, principal);
    document.body.appendChild(racine);
  }

  // Affichée seulement sur la page de consultation (là où il y a un Commentaire)
  function verifier() {
    const present = [...document.querySelectorAll('textarea')].some((t) => (t.placeholder || '').startsWith('Commentaire'));
    const ui = document.getElementById('sr-presc');
    if (present && !ui) creerBulle();
    else if (!present && ui) ui.remove();
  }
  let prevu = false;
  new MutationObserver(() => {
    if (prevu) return;
    prevu = true;
    requestAnimationFrame(() => { prevu = false; verifier(); });
  }).observe(document.documentElement, { childList: true, subtree: true });
  verifier();
})();

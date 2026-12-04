// ==UserScript==
// @name         Diagnostics CIM-10 (bêta)
// @namespace    saisie-rapide-diagnostics
// @version      0.1
// @description  Bulle 🏷 : propose les diagnostics d'après le Commentaire d'EXAM et les ajoute en un appui
// @match        https://somenor.net/*
// @grant        none
// @updateURL    https://raw.githubusercontent.com/asayet44/test/main/pas/diagnostics.user.js
// @downloadURL  https://raw.githubusercontent.com/asayet44/test/main/pas/diagnostics.user.js
// ==/UserScript==

(function () {
  'use strict';

  /* =====================================================================
     DICTIONNAIRE — un diagnostic par ligne
     - diag : texte EXACT du bouton de diagnostic de Somelog (favoris de la page EXAM)
     - mots : ce qui le fait proposer, écrit sans accents ni majuscules ; | = « ou »
       Une mention niée dans sa phrase (« pas d'angine », « sans fièvre ») ne compte pas.
     - recherche : (facultatif) mot à taper dans la recherche CIM-10 si le bouton n'existe pas
     ===================================================================== */
  const DICTIONNAIRE = [
    { diag: 'Syndrôme grippal', mots: 'syndrome grippal|etat grippal|grippe|courbatures', recherche: 'grippal' },
    { diag: 'Rhino-pharyngite virale', mots: 'rhinopharyngite|rhino-pharyngite|rhume|rhinorrhee|obstruction nasale|nez qui coule' },
    { diag: 'Angine', mots: 'angine|odynophagie|mal (a|de) gorge|amygdal' },
    { diag: 'OMA', mots: 'oma|otite|otalgie|dl oreille|douleur (d.)?oreille|mal (a l.|aux) oreilles?' },
    { diag: 'Gastro-entérite', mots: 'gastro|diarrhee|vomissement' },
    { diag: 'Cystite aigue', mots: 'cystite|brulures? mictionnelles?|pollakiurie|sfu \\+|infection urinaire' },
    { diag: 'Lumbago aigu', mots: 'lumbago|lombalgie|lombo' },
    { diag: 'Trachéite', mots: 'tracheite' },
    { diag: 'Sinusite', mots: 'sinusite' },
    { diag: 'Laryngite aigue', mots: 'laryngite|toux rauque|toux aboyante|dysphonie' },
    { diag: 'Troubles anxieux', mots: 'anxi|angoisse|attaque de panique' },
    { diag: 'Fièvre isolée', mots: 'fievre isolee' },
    { diag: 'Douleur abdo aigue', mots: 'douleurs? abdo|mal au ventre' },
    { diag: 'Covid confirmé', mots: 'covid \\+|covid positif|test covid positif' },
    { diag: 'Syndrôme viral', mots: 'syndrome viral' },
    { diag: 'Varicelle', mots: 'varicelle' },
    { diag: 'Zona', mots: 'zona' },
    { diag: 'Scarlatine', mots: 'scarlatine' },
    { diag: 'Rougeole', mots: 'rougeole' },
    { diag: 'Coqueluche', mots: 'coqueluche' },
    { diag: 'Oreillons', mots: 'oreillons' },
    { diag: 'Roséole', mots: 'roseole' },
    { diag: 'MNI', mots: 'mni|mononucleose' },
    { diag: 'Pied main bouche', mots: 'pied main bouche|pieds mains bouche' },
  ];

  /* ===== Outils ===== */
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const propre = (t) => (t || '').replace(/\s+/g, ' ').trim();
  // « Syndrôme grippal » → « syndrome grippal » : comparaisons sans accents ni majuscules
  const simple = (t) => propre(t).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  const texteDirect = (e) => propre([...e.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join(' '));
  const parTexte = (t, racine = document) => [...racine.querySelectorAll('*')].filter(
    (e) => texteDirect(e) === t && !e.closest('[id^="sr-"]')
  );
  const cliquable = (el) => el.closest('[onclick], a, button') || el;

  function setValue(el, v) {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, v);
    for (const t of ['input', 'keyup', 'change']) el.dispatchEvent(new Event(t, { bubbles: true }));
  }

  async function surOnglet(nom) {
    const o = parTexte(nom)[0];
    if (o) { o.click(); await pause(300); }
  }

  /* ===== Lecture du Commentaire d'EXAM ===== */
  function commentaire() {
    const champs = [...document.querySelectorAll('textarea')].filter((t) => (t.placeholder || '').startsWith('Commentaire'));
    return champs.find((t) => t.offsetWidth > 0 || t.offsetHeight > 0) || champs[0];
  }

  // Propositions : chaque diagnostic dont un mot apparaît dans une phrase, sans négation avant lui dans la phrase
  function proposer(texte) {
    const phrases = simple(texte).split(/[.;:!?\n]|,/).map((p) => p.trim()).filter(Boolean);
    const negation = /\b(pas|sans|absence|aucune?|ni|non|elimine)\b|\bpas d$/;
    const vus = [];
    for (const d of DICTIONNAIRE) {
      const motif = new RegExp(`(^|[^a-z])(${d.mots})`);
      for (const p of phrases) {
        const m = p.match(motif);
        if (!m) continue;
        const avant = p.slice(0, m.index + m[1].length);
        if (negation.test(avant) || /\bpas d'?$/.test(avant)) continue;
        vus.push({ ...d, preuve: p.slice(0, 60) });
        break;
      }
    }
    return vus;
  }
  console.assert(JSON.stringify(proposer('Syndrome grippal depuis 48 heures. Pas d\'angine. Pas d\'OMA.').map((d) => d.diag)) === '["Syndrôme grippal"]');
  console.assert(proposer('Otalgie droite, tympan bombé').map((d) => d.diag).join() === 'OMA');
  console.assert(proposer('Pas de signe fonctionnel urinaire. Lombalgie commune.').map((d) => d.diag).join() === 'Lumbago aigu');

  /* ===== Ajout dans Somelog ===== */
  // Bouton de diagnostic (favoris EXAM) ; marqué une fois cliqué, pour ne pas le désélectionner au 2e appui
  function boutonFavori(diag) {
    const tous = parTexte(diag);
    return tous.find((e) => e.offsetWidth > 0) || tous[0] || null;
  }
  const dejaAjoute = (diag) => parTexte(diag).some((e) => e.dataset.srDiag);

  // Recherche CIM-10 : champ à côté de « Rechercher », dans le bloc qui a la liste « Référentiel »
  function zoneRecherche() {
    const ref = [...document.querySelectorAll('select')].find((s) => [...s.options].some((o) => /CIM ?10/i.test(o.text)));
    for (let b = ref?.parentElement; b; b = b.parentElement) {
      const champ = b.querySelector('input[type=text], input:not([type])');
      const bouton = [...b.querySelectorAll('button, input[type=button], input[type=submit], a, div, span, td')]
        .find((x) => propre(x.textContent || x.value) === 'Rechercher' && (x.children.length === 0 || x.tagName === 'BUTTON'));
      if (champ && bouton) return { champ, bouton };
    }
    return null;
  }

  async function ajouter(d) {
    if (dejaAjoute(d.diag)) return 'déjà ajouté';
    const fav = boutonFavori(d.diag);
    if (fav) {
      fav.dataset.srDiag = '1';
      cliquable(fav).click();
      return 'ok';
    }
    // Pas de bouton : recherche CIM-10, puis la seule ligne de résultat qui commence par le diagnostic
    const z = zoneRecherche();
    if (!z || !d.recherche) return 'bouton introuvable';
    setValue(z.champ, d.recherche);
    cliquable(z.bouton).click();
    for (let t = 0; t < 6000; t += 200) {
      await pause(200);
      const lignes = [...document.querySelectorAll('td, li, div, span, a')].filter((e) => e.children.length === 0
        && !e.closest('[id^="sr-"]') && simple(e.textContent).startsWith(simple(d.diag) + ' (') && /\(\s*[A-Z]\d/.test(e.textContent));
      if (lignes.length === 1) { lignes[0].dataset.srDiag = '1'; cliquable(lignes[0]).click(); return 'ok'; }
      if (lignes.length > 1) return 'plusieurs résultats';
    }
    return 'aucun résultat';
  }

  /* ===== Interface : bulle 🏷 ===== */
  const css = document.createElement('style');
  css.textContent = `
    #sr-diag { position: fixed; right: 10px; bottom: 350px; z-index: 99999; pointer-events: none;
      display: flex; flex-direction: column; align-items: flex-end; gap: 8px; font: 14px/1.25 system-ui, sans-serif; }
    #sr-diag button { pointer-events: auto; touch-action: manipulation; -webkit-tap-highlight-color: transparent;
      border: none; border-radius: 999px; padding: 9px 13px; font: inherit; color: #1d2a3a; background: #eef1f6;
      cursor: pointer; text-align: left; transition: transform .1s ease, background-color .15s ease; }
    #sr-diag button:active { transform: scale(.94); }
    #sr-diag .principal { width: 46px; height: 46px; padding: 0; font-size: 22px; text-align: center;
      background: rgba(214, 140, 46, .55); box-shadow: 0 1px 4px rgba(0,0,0,.2); }
    #sr-diag .principal.ouvert { background: #d68c2e; }
    #sr-diag .tout { background: #f3dfc1; font-weight: 600; }
    #sr-diag .fait { background: #2e9e5b; color: #fff; }
    #sr-diag .retire { background: #d64545; color: #fff; }
    #sr-diag .preuve { display: block; font-size: 11px; opacity: .7; }
    #sr-diag .vide { font-size: 13px; color: #667; padding: 4px 2px; }
    #sr-diag .panneau { pointer-events: auto; display: flex; flex-direction: column; align-items: stretch; gap: 6px;
      width: min(80vw, 320px); max-height: 50vh; overflow-y: auto; overscroll-behavior: contain; padding: 10px;
      border-radius: 14px; background: rgba(255,255,255,.97); box-shadow: 0 6px 20px rgba(0,0,0,.18); }
    #sr-diag .panneau[hidden] { display: none; }
  `;

  function bouton(texte, classe, action) {
    const b = document.createElement('button');
    b.textContent = texte;
    if (classe) b.className = classe;
    b.addEventListener('click', action);
    return b;
  }
  function resultat(b, etat) {
    b.classList.add(etat === 'ok' || etat === 'déjà ajouté' ? 'fait' : 'retire');
    if (etat !== 'ok') b.title = etat;
    if (etat !== 'ok' && etat !== 'déjà ajouté') alert(`Diagnostic non ajouté : ${etat}`);
  }

  function creer() {
    document.head.appendChild(css);
    const racine = document.createElement('div');
    racine.id = 'sr-diag';
    const panneau = document.createElement('div');
    panneau.className = 'panneau';
    panneau.hidden = true;

    async function remplir() {
      await surOnglet('EXAM'); // le Commentaire et les diagnostics sont dans l'onglet EXAM
      const props = proposer(commentaire()?.value || '');
      if (!props.length) {
        panneau.replaceChildren(Object.assign(document.createElement('div'), {
          className: 'vide', textContent: 'Aucun diagnostic reconnu dans le Commentaire d\'EXAM.',
        }));
        return;
      }
      const boutons = props.map((d) => {
        const b = bouton(d.diag, dejaAjoute(d.diag) ? 'fait' : '', async () => resultat(b, await ajouter(d)));
        b.append(Object.assign(document.createElement('span'), { className: 'preuve', textContent: `« ${d.preuve} »` }));
        return b;
      });
      const tout = bouton(props.length > 1 ? `Ajouter les ${props.length}` : 'Ajouter', 'tout', async () => {
        for (const [i, d] of props.entries()) resultat(boutons[i], await ajouter(d));
        tout.classList.add('fait');
      });
      panneau.replaceChildren(tout, ...boutons);
    }

    const principal = bouton('🏷', 'principal', () => {
      panneau.hidden = !panneau.hidden;
      principal.classList.toggle('ouvert', !panneau.hidden);
      if (!panneau.hidden) remplir();
    });
    principal.setAttribute('aria-label', 'Diagnostics CIM-10');
    document.addEventListener('pointerdown', (e) => {
      if (e.isTrusted && racine.isConnected && !racine.contains(e.target)) { panneau.hidden = true; principal.classList.remove('ouvert'); }
    }, true);
    racine.append(panneau, principal);
    document.body.appendChild(racine);
  }

  // Affichée seulement sur la page de consultation (là où il y a un Commentaire)
  function verifier() {
    const present = !!commentaire();
    const ui = document.getElementById('sr-diag');
    if (present && !ui) creer();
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

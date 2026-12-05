// ==UserScript==
// @name         Chrono consultation (mesure)
// @namespace    saisie-rapide-chrono
// @version      0.2
// @description  Journal horodaté des étapes d'une consultation (Somelog + Stellair) et bouton 😤 ; résumé et export CSV. Données sur l'appareil seulement, sans identité patient.
// @match        https://somenor.net/*
// @match        https://fse.stellair.fr/*
// @grant        GM_getValue
// @grant        GM_setValue
// @updateURL    https://raw.githubusercontent.com/asayet44/test/main/pas/chrono-consultation.user.js
// @downloadURL  https://raw.githubusercontent.com/asayet44/test/main/pas/chrono-consultation.user.js
// ==/UserScript==

(function () {
  'use strict';

  /* Le journal est commun aux deux sites (stockage Violentmonkey) : les étapes Stellair sont rattachées
     à la dernière consultation ouverte dans Somelog. Aucune donnée patient n'est enregistrée : une consultation
     est repérée par une empreinte courte de l'en-tête, impossible à relire. */
  const SITE = window.SR_CHRONO_SITE || (/stellair/.test(location.hostname) ? 'stellair' : 'somelog');
  const CLE = 'chrono-journal';
  const GARDE_JOURS = 14;
  const MAX_EVENEMENTS = 6000;

  const propre = (t) => (t || '').replace(/\s+/g, ' ').trim();
  const present = (re) => re.test(document.body?.innerText || '');

  /* ===== Journal ===== */
  const lireJournal = () => { try { return GM_getValue(CLE, []) || []; } catch (e) { return []; } };
  function noter(type, detail = '') {
    const limite = Date.now() - GARDE_JOURS * 864e5;
    const j = lireJournal().filter((e) => e.t > limite).slice(-MAX_EVENEMENTS + 1);
    j.push({ t: Date.now(), site: SITE, cons: GM_getValue('chrono-cons', ''), type, detail: String(detail).slice(0, 80) });
    GM_setValue(CLE, j);
    if (panneau && !panneau.hidden) remplirPanneau();
  }
  // chaque étape n'est notée qu'une fois par consultation
  const dejaNote = new Set();
  const noterUneFois = (type, detail) => {
    const k = `${GM_getValue('chrono-cons', '')}|${type}`;
    if (dejaNote.has(k)) return;
    dejaNote.add(k);
    noter(type, detail);
  };

  // Empreinte courte et non réversible d'un texte (pour reconnaître un changement de patient sans le stocker)
  function empreinte(t) {
    let h = 5381;
    for (const c of t) h = ((h * 33) ^ c.charCodeAt(0)) >>> 0;
    return h.toString(36).slice(-4);
  }

  // Nœuds de texte de la page dont le contenu vérifie le test (léger : pas de recalcul de mise en page)
  function textes(test) {
    const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const out = [];
    for (let n = w.nextNode(); n; n = w.nextNode()) if (test(n.textContent) && !n.parentElement?.closest('#sr-chrono')) out.push(n);
    return out;
  }

  /* ===== Somelog ===== */
  let enteteVu = '';
  let longueurs = new WeakMap();
  let ongletCourant = '';
  let clics = 0;
  const saisie = { debut: 0 };
  function suivreSomelog() {
    const fiche = [...document.querySelectorAll('textarea')].some((t) => (t.placeholder || '').startsWith('Commentaire'));
    if (!fiche) return;
    // en-tête du patient : « NOM Prénom » + « F 26a (jj/mm/aaaa) » — seule son empreinte est gardée
    const date = textes((t) => /\(\d\d\/\d\d\/\d{4}\)/.test(t))[0];
    const entete = [date?.parentElement?.parentElement, date?.parentElement].map((e) => e?.textContent || '').find((t) => t && t.length < 160) || '';
    const cle = empreinte(propre(entete));
    if (entete && cle !== enteteVu) {
      enteteVu = cle;
      const enCours = GM_getValue('chrono-cons', '');
      const depuis = Date.now() - (GM_getValue('chrono-cons-t', 0) || 0);
      // fiche du même patient rouverte dans les 30 min (rechargement après Stellair…) : même consultation
      if (enCours.endsWith('-' + cle) && depuis < 30 * 60000) return;
      const d = new Date();
      const hh = (n) => String(n).padStart(2, '0');
      const cons = `${hh(d.getDate())}/${hh(d.getMonth() + 1)} ${hh(d.getHours())}:${hh(d.getMinutes())}-${cle}`; // heure locale
      GM_setValue('chrono-cons', cons);
      GM_setValue('chrono-cons-t', Date.now());
      clics = 0;
      noter('fiche ouverte');
    }
    if (present(/Terminer la fiche \?/)) noterUneFois('validation demandée');
    const medicaments = textes((t) => t.trim() === 'Matin').length;
    if (medicaments > (suivreSomelog.meds || 0)) noter('médicament ajouté', medicaments);
    suivreSomelog.meds = medicaments;
  }

  if (SITE === 'somelog') {
    document.addEventListener('click', (e) => {
      if (!e.isTrusted || e.target.closest('#sr-chrono')) return;
      clics++;
      const t = propre(e.target.textContent);
      if (['ATCD', 'EXAM', 'CAT'].includes(t) && e.target.children.length === 0 && t !== ongletCourant) {
        ongletCourant = t;
        noter('onglet', t);
      }
      if (t === 'Stellair') noter('lien Stellair');
      // validation : bouton « ✔ Valider le dossier » du script, ou ✔ (dernière icône) de la barre fixe du bas
      if (e.target.closest('#sr-valider .go')) noterUneFois('validation demandée', 'bouton du script');
      else {
        const r = e.target.getBoundingClientRect();
        if (r.top > window.innerHeight - 140 && r.left > window.innerWidth * 0.5 && r.width < 160 && !e.target.closest('[id^="sr-"]')) {
          noterUneFois('validation demandée', 'barre du bas');
        }
      }
      // le compteur de clics est noté par paquets de 10 pour ne pas grossir le journal
      if (clics % 10 === 0) noter('clics', clics);
    }, true);
    // frappe et collage dans un Commentaire : première saisie, puis tout ajout de plus de 80 caractères d'un coup (dictée collée)
    document.addEventListener('input', (e) => {
      const c = e.target;
      if (!(c instanceof HTMLTextAreaElement) || !(c.placeholder || '').startsWith('Commentaire')) return;
      const avant = longueurs.get(c) ?? c.value.length;
      longueurs.set(c, c.value.length);
      const onglet = ongletCourant || 'EXAM';
      noterUneFois(`1re saisie ${onglet}`);
      if (c.value.length - avant >= 80) noter(`texte collé ${onglet}`, `${c.value.length - avant} car.`);
      // la dictée arrive souvent mot à mot : on note la fin de la saisie (20 s de calme) avec sa durée et sa longueur
      if (!saisie.debut || saisie.onglet !== onglet) Object.assign(saisie, { debut: Date.now(), onglet, longueur0: avant });
      clearTimeout(saisie.minuteur);
      saisie.minuteur = setTimeout(() => {
        noter(`fin de saisie ${saisie.onglet}`, `${Math.round((Date.now() - 20000 - saisie.debut) / 1000)} s, +${c.value.length - saisie.longueur0} car.`);
        saisie.debut = 0;
      }, 20000);
    }, true);
    document.addEventListener('paste', (e) => {
      const c = e.target;
      if (c instanceof HTMLTextAreaElement && (c.placeholder || '').startsWith('Commentaire')) noter(`collage ${ongletCourant || 'EXAM'}`);
    }, true);
    // remplissage automatique depuis Stellair (script Valider)
    const lirePrep = () => { try { return localStorage.getItem('sr-prep-fait'); } catch (e) { return null; } };
    let prep = lirePrep();
    setInterval(() => {
      const p = lirePrep();
      if (p && p !== prep) { prep = p; noter('rempli depuis Stellair'); }
    }, 2000);
  }

  /* ===== Stellair : page affichée, notée à chaque changement ===== */
  const PAGES_STELLAIR = [
    ['paiement', /Reste à payer patient/],
    ['FSE terminée', /Feuille de soins terminée|facture a été sécurisée/i],
    ['sécurisation', /Mode de sécurisation/],
    ['récapitulatif', /Facturation - /],
    ['mutuelle', /Informations de la mutuelle/],
    ['actes', /Rechercher un favori/],
    ['parcours', /Contexte du parcours de soins/],
    ['prise en charge', /Nature de prise en charge/],
    ['création FSE', /Feuille de soins électronique/],
    ['lecture carte', /Lire la carte Vitale/],
  ];
  let pageVue = '';
  function suivreStellair() {
    const page = (PAGES_STELLAIR.find(([, re]) => present(re)) || [''])[0];
    if (page && page !== pageVue) { pageVue = page; noter(`Stellair : ${page}`); }
  }

  setInterval(() => {
    try { if (SITE === 'somelog') suivreSomelog(); else suivreStellair(); } catch (e) { /* jamais bloquant */ }
  }, 1000);

  /* ===== Résumé par consultation ===== */
  const min = (ms) => (ms == null ? '' : (ms / 60000).toFixed(1).replace('.', ','));
  function consultations(journal) {
    const parCons = new Map();
    for (const e of journal) {
      if (!e.cons) continue;
      if (!parCons.has(e.cons)) parCons.set(e.cons, []);
      parCons.get(e.cons).push(e);
    }
    const liste = [...parCons.entries()].map(([cons, ev]) => {
      const premier = (re) => ev.find((e) => re.test(e.type))?.t;
      const debut = ev[0].t;
      const fin = premier(/^validation demandée$/);
      const dictee = ev.filter((e) => /^fin de saisie EXAM$/.test(e.type)).map((e) => Number((e.detail.match(/^(\d+) s/) || [])[1]) * 1000);
      const stellairDebut = premier(/^Stellair :/);
      const paiement = premier(/^Stellair : (paiement|FSE terminée)$/);
      return {
        cons, debut,
        total: fin ? fin - debut : null,
        avantSaisie: premier(/^1re saisie EXAM$/) ? premier(/^1re saisie EXAM$/) - debut : null,
        collage: premier(/^texte collé EXAM$/) ? premier(/^texte collé EXAM$/) - debut : null,
        stellair: stellairDebut && paiement ? paiement - stellairDebut : null,
        apresPaiement: paiement && fin ? fin - paiement : null,
        onglets: ev.filter((e) => e.type === 'onglet').length,
        clics: Math.max(0, ...ev.filter((e) => e.type === 'clics').map((e) => Number(e.detail))),
        agace: ev.filter((e) => e.type === '😤').length,
        saisieExam: dictee.length ? dictee.reduce((a, b) => a + b, 0) : null,
      };
    }).sort((a, b) => a.debut - b.debut);
    // temps jusqu'à l'ouverture de la fiche suivante (le « cycle » d'une consultation, même sans validation notée)
    liste.forEach((c, n) => { const suivante = liste[n + 1]; c.cycle = suivante && suivante.debut - c.debut < 3 * 3600e3 ? suivante.debut - c.debut : null; });
    return liste;
  }
  const mediane = (xs) => {
    const v = xs.filter((x) => x != null).sort((a, b) => a - b);
    return v.length ? v[Math.floor((v.length - 1) / 2)] : null;
  };
  console.assert(mediane([3, 1, 2]) === 2 && mediane([null]) === null);

  /* ===== Export CSV (journal brut + une ligne par consultation) ===== */
  function telecharger(nom, texte) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob(['﻿' + texte], { type: 'text/csv;charset=utf-8' }));
    a.download = nom;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }
  const csv = (lignes) => lignes.map((l) => l.map((x) => `"${String(x ?? '').replace(/"/g, '""')}"`).join(';')).join('\n');
  function exporter() {
    const j = lireJournal();
    const jour = new Date().toISOString().slice(0, 10);
    telecharger(`chrono-journal-${jour}.csv`, csv([['heure', 'site', 'consultation', 'étape', 'détail'],
      ...j.map((e) => [new Date(e.t).toLocaleString('fr-FR'), e.site, e.cons, e.type, e.detail])]));
    telecharger(`chrono-consultations-${jour}.csv`, csv([['consultation', 'début', 'jusqu\'à la fiche suivante (min)', 'durée totale (min)', 'avant 1re saisie EXAM', 'jusqu\'au texte collé', 'saisie EXAM (min)', 'Stellair (min)', 'paiement → validation', 'changements d\'onglet', 'clics', '😤'],
      ...consultations(j).map((c) => [c.cons, new Date(c.debut).toLocaleString('fr-FR'), min(c.cycle), min(c.total), min(c.avantSaisie), min(c.collage), min(c.saisieExam), min(c.stellair), min(c.apresPaiement), c.onglets, c.clics, c.agace])]));
  }

  /* ===== Interface : ⏱ en bas à gauche, 😤 juste au-dessus ===== */
  const css = document.createElement('style');
  css.textContent = `
    #sr-chrono { position: fixed; left: 10px; bottom: 110px; z-index: 99998; display: flex; flex-direction: column;
      align-items: flex-start; gap: 6px; font: 13px/1.3 system-ui, sans-serif; pointer-events: none; }
    #sr-chrono button { pointer-events: auto; touch-action: manipulation; border: none; border-radius: 999px; cursor: pointer;
      font: inherit; padding: 7px 11px; background: #eef1f6; color: #1d2a3a; }
    #sr-chrono .rond { width: 40px; height: 40px; padding: 0; font-size: 19px; background: rgba(238,241,246,.85); box-shadow: 0 1px 4px rgba(0,0,0,.2); }
    #sr-chrono .fait { background: #2e9e5b; color: #fff; }
    #sr-chrono .panneau { pointer-events: auto; width: min(84vw, 340px); max-height: 55vh; overflow-y: auto; padding: 10px;
      border-radius: 12px; background: rgba(255,255,255,.98); box-shadow: 0 6px 20px rgba(0,0,0,.18); display: flex; flex-direction: column; gap: 6px; }
    #sr-chrono .panneau[hidden] { display: none; }
    #sr-chrono table { border-collapse: collapse; font-size: 12px; }
    #sr-chrono td { padding: 2px 6px 2px 0; }
    #sr-chrono .petit { font-size: 11px; color: #667; }
  `;
  let panneau = null;
  function remplirPanneau() {
    const auj = new Date().toDateString();
    const cs = consultations(lireJournal()).filter((c) => new Date(c.debut).toDateString() === auj);
    const lignes = [
      ['Consultations aujourd\'hui', cs.length],
      ['Entre deux fiches (médiane)', min(mediane(cs.map((c) => c.cycle))) + ' min'],
      ['Durée médiane (fiche → validation)', min(mediane(cs.map((c) => c.total))) + ' min'],
      ['Saisie / dictée EXAM (médiane)', min(mediane(cs.map((c) => c.saisieExam))) + ' min'],
      ['Avant la 1re saisie d\'EXAM', min(mediane(cs.map((c) => c.avantSaisie))) + ' min'],
      ['Stellair (1re page → paiement)', min(mediane(cs.map((c) => c.stellair))) + ' min'],
      ['Paiement → validation du dossier', min(mediane(cs.map((c) => c.apresPaiement))) + ' min'],
      ['Clics par consultation (médiane)', mediane(cs.map((c) => c.clics)) ?? ''],
      ['😤 aujourd\'hui', cs.reduce((t, c) => t + c.agace, 0)],
    ];
    const tableau = document.createElement('table');
    lignes.forEach(([a, b]) => { const tr = tableau.insertRow(); tr.insertCell().textContent = a; tr.insertCell().textContent = b; });
    const b = (t, f) => { const x = document.createElement('button'); x.textContent = t; x.onclick = f; return x; };
    panneau.replaceChildren(tableau,
      b('⬇ Exporter (2 fichiers CSV)', exporter),
      b('🗑 Effacer le journal', () => { if (confirm('Effacer tout le journal ?')) { GM_setValue(CLE, []); remplirPanneau(); } }),
      Object.assign(document.createElement('div'), { className: 'petit', textContent: `Journal sur cet appareil seulement, ${GARDE_JOURS} jours gardés, sans nom de patient.` }));
  }
  function creer() {
    if (document.getElementById('sr-chrono')) return;
    document.head.appendChild(css);
    const racine = document.createElement('div');
    racine.id = 'sr-chrono';
    panneau = document.createElement('div');
    panneau.className = 'panneau';
    panneau.hidden = true;
    const agace = document.createElement('button');
    agace.className = 'rond';
    agace.textContent = '😤';
    agace.title = 'Quelque chose me ralentit ici';
    agace.onclick = () => {
      // note facultative : ne jamais y écrire d'information sur le patient
      const note = prompt('😤 noté. Ce qui gêne, en quelques mots (facultatif, rien sur le patient) :', '') || '';
      noter('😤', `${SITE === 'stellair' ? pageVue : ongletCourant} ${note}`.trim());
      agace.classList.add('fait');
      setTimeout(() => agace.classList.remove('fait'), 1200);
    };
    const chrono = document.createElement('button');
    chrono.className = 'rond';
    chrono.textContent = '⏱';
    chrono.title = 'Mesure du temps des consultations';
    chrono.onclick = () => { panneau.hidden = !panneau.hidden; if (!panneau.hidden) remplirPanneau(); };
    racine.append(panneau, agace, chrono);
    document.body.appendChild(racine);
  }
  if (document.body) creer();
  else document.addEventListener('DOMContentLoaded', creer);
})();

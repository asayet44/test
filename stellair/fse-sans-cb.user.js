// ==UserScript==
// @name         Stellair FSE sans CB (bêta)
// @namespace    saisie-rapide-sans-cb
// @version      1.1
// @description  ▶ FSE, ▶ À partir d'ici ou ✋ Manuel ; ALD auto, motif du tiers payant (C2S, ALD, EXO, AT…), bouton de validation du paiement ; transmet cotation et règlement à Somelog
// @match        https://fse.stellair.fr/*
// @match        https://somenor.net/*
// @grant        GM_getValue
// @grant        GM_setValue
// @updateURL    https://raw.githubusercontent.com/asayet44/test/main/stellair/fse-sans-cb.user.js
// @downloadURL  https://raw.githubusercontent.com/asayet44/test/main/stellair/fse-sans-cb.user.js
// ==/UserScript==

(function () {
  'use strict';

  // ---------- côté Somelog : uniquement le pont vers le script « Valider » ----------
  if (location.hostname === 'somenor.net') {
    // Pont vers le script PAS « Valider » : la dernière FSE (cotation, tiers payant, règlement), dans le stockage de somenor.net
    setInterval(() => {
      try {
        localStorage.setItem('sr-derniere-fse', JSON.stringify({ fse: GM_getValue('fse-pour-pas', null), vu: Date.now(), version: typeof GM_info !== 'undefined' ? GM_info.script.version : '?' }));
      } catch (e) { /* stockage bloqué */ }
    }, 3000);
    return;
  }

  const ATTENTE_ALD_MS = 5000; // temps laissé aux droits en ligne (ADRi) pour afficher la bulle ALD
  const DUREE_MAX_MS = 3 * 60 * 1000; // lecture carte + choix du bénéficiaire compris
  const ATTENTE_COTATION_MS = 10 * 60 * 1000; // temps laissé au médecin pour saisir la cotation
  const STUCK_MS = 8000; // sans nouvelle étape pendant ce temps, le panneau recopie les boutons de la page
  const STABLE_MS = 2500; // le total des actes ne doit plus bouger pendant ce temps avant de passer à la suite
  const RE_VALIDER = /^(Sécuriser|Valider|Signer)\b/;

  // Clés propres à ce script, pour ne pas se marcher dessus avec « Stellair FSE rapide » s'il est encore installé.
  const CLE_FLUX = 'stellair-sc-flux';
  const CLE_CB = 'stellair-sc-cb';
  const CLE_RESUME = 'stellair-sc-resume';

  const norm = (s) => (s || '').normalize('NFC').replace(/\s+/g, ' ').trim();
  const visible = (el) => el.getClientRects().length > 0;
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const eur = (n) => n.toFixed(2).replace('.', ',') + ' €';

  // Éléments visibles dont le texte correspond (le plus profond seulement), hors de notre panneau.
  function chercher(texte) {
    const ok = texte instanceof RegExp ? (t) => texte.test(t) : (t) => t === texte;
    return [...document.documentElement.querySelectorAll('*')].filter((el) =>
      !el.closest('#sfc-panneau') && ok(norm(el.textContent)) && visible(el) &&
      ![...el.children].some((c) => ok(norm(c.textContent))));
  }
  const present = (texte) => chercher(texte).length > 0;
  // Journal du déroulé affiché dans le panneau : ce qui a été lu, cliqué, vérifié.
  let lignesJournal = [];
  function journal(ligne) { lignesJournal.push(ligne); dessiner(); }
  function blocJournal() {
    const d = document.createElement('div');
    d.textContent = lignesJournal.join('\n');
    d.style.cssText = 'font-size:11px;color:#555;white-space:pre-line;line-height:1.3';
    return d;
  }
  const cliquable = (el) => el.closest('button, a, [role="button"], label') || el;
  // Le bouton du bas de page est plus bas que le libellé identique de la frise d'étapes.
  const plusBas = (els) => els.sort((a, b) => b.getBoundingClientRect().top - a.getBoundingClientRect().top)[0];

  function cliquer(el, manuel = false) {
    if (!manuel) verifierPause();
    el.scrollIntoView({ block: 'center' });
    el.click();
  }

  // ---------- miroir : les boutons de la page recopiés dans le panneau (utile dans la fenêtre détachée) ----------
  // S'affiche tout seul quand le déroulé bloque (plusieurs bénéficiaires, erreur…), ou au bouton « Page ».
  let miroir = false, listeMiroir = [], sigMiroir = '', dernierMiroir = 0, activite = Date.now();
  const nbDates = (el) => (norm(el.textContent).match(/\d\d\/\d\d\/\d{4}/g) || []).length;
  function candidatsPage() {
    const res = [], vus = new Set();
    const ajouter = (t, el, perso) => { t = t.slice(0, 40); if (t && !vus.has(t)) { vus.add(t); res.push({ t, el, perso }); } };
    // Choix du bénéficiaire : les lignes de la page qui portent une date de naissance, en premier.
    if (flux && flux.faits.includes('carte') && !flux.faits.includes('fse') && !present('Feuille de soins électronique')) {
      for (const el of document.body.querySelectorAll('*')) {
        if (el.closest('#sfc-panneau') || !visible(el) || nbDates(el) !== 1 || [...el.children].some((c) => nbDates(c) === 1)) continue;
        let ligne = el;
        while (ligne.parentElement && nbDates(ligne.parentElement) === 1 && norm(ligne.parentElement.textContent).length < 120) ligne = ligne.parentElement;
        ajouter(norm(ligne.textContent), ligne, true);
      }
    }
    // Puis les boutons visibles à l'écran (dans la fenêtre modale s'il y en a une), les plus bas d'abord.
    const zone = [...document.querySelectorAll('[role="dialog"], [aria-modal="true"], .modal')].filter(visible).pop() || document.body;
    const boutons = [];
    for (const el of zone.querySelectorAll('button, [role="button"], a[href], input[type="button"], input[type="submit"]')) {
      if (el.closest('#sfc-panneau') || !visible(el) || el.disabled) continue;
      const r = el.getBoundingClientRect();
      if (r.bottom >= 0 && r.top <= window.innerHeight) boutons.push({ el, top: r.top });
    }
    boutons.sort((a, b) => b.top - a.top);
    for (const { el } of boutons) ajouter(norm(el.value || el.textContent), el, false);
    return res.slice(0, 12);
  }
  function rafraichirMiroir(force) {
    dernierMiroir = Date.now();
    listeMiroir = candidatsPage();
    const sig = listeMiroir.map((x) => x.t).join('|');
    if (force || sig !== sigMiroir) { sigMiroir = sig; dessiner(); }
  }
  function montrerMiroir() {
    miroir = true;
    rafraichirMiroir(true);
  }

  async function attendre(fn, ms) {
    const fin = Date.now() + ms;
    for (;;) {
      verifierPause();
      const r = fn();
      if (r || Date.now() > fin) return r;
      await pause(250);
    }
  }

  // Sur téléphone, Stellair met parfois du temps à recalculer : bouton grisé ou clic ignoré.
  // On attend qu'il soit cliquable, puis on vérifie que la page a bien changé, sinon on reclique.
  let etapeEnCours = null;
  // Page changée = le repère de l'étape a disparu, ou une étape suivante est déjà reconnue.
  const pageChangee = () => !etapeEnCours.detecte() ||
    ETAPES.some((e) => e !== etapeEnCours && !flux.faits.includes(e.nom) && e.detecte());
  async function suivant(re = /^Suivant/, verifier = true) {
    for (let essai = 0; essai < 4; essai++) {
      const bouton = await attendre(() => {
        const el = plusBas(chercher(re));
        const b = el && cliquable(el);
        return b && !b.disabled && b.getAttribute('aria-disabled') !== 'true' ? b : null;
      }, 8000);
      if (!bouton) stop('Bouton « Suivant » introuvable ou grisé');
      cliquer(bouton);
      if (!verifier || !etapeEnCours || await attendre(pageChangee, 5000)) return;
      afficher(`FSE : ${etapeEnCours.nom}, nouvel essai…`);
    }
    stop('La page ne passe pas à la suite : clique Suivant à la main');
  }

  // null = libellé absent (mise en page téléphone) ; sinon le montant lu, même séparé par d'autres mots.
  // Le « € » peut être absent du texte (dessiné en CSS ou coupé sur téléphone) : on lit le montant à 2 décimales.
  // Plusieurs « Total actes » possibles dans la page : on garde le plus grand.
  function totalActes(texte = document.body.innerText) {
    if (!/Total (des )?actes/i.test(texte)) return null;
    const montants = [...texte.matchAll(/Total (?:des )?actes[^\d]{0,40}?(\d[\d\s]*[.,]\d{2})/gi)]
      .map((m) => parseFloat(m[1].replace(/\s/g, '').replace(',', '.')));
    return Math.max(0, ...montants);
  }
  console.assert(totalActes('Total actes\t72.50\nTotal indemnités 0.00') === 72.5 && totalActes('Total actes 30.00 €') === 30 && totalActes('Total actes :\n30,00 €') === 30 &&
    totalActes('Total actes\n0.00 €') === 0 && totalActes('rien') === null);

  // ---------- reste à payer : montant à saisir sur le SumUp (rien n'est envoyé au terminal) ----------
  const montantPatient = (texte) => {
    const m = texte.match(/À payer par le patient\s*([\d.,]+)\s*€/);
    return m ? parseFloat(m[1].replace(',', '.')) : null;
  };
  console.assert(montantPatient('À payer par le patient\n9.00 €') === 9 && montantPatient('Part patient 9.00 €') === null);

  let cb = 0; // reste à payer mémorisé au passage sur le récapitulatif
  try { cb = parseFloat(sessionStorage.getItem(CLE_CB)) || 0; } catch (e) { /* rien */ }
  function fixerCb(m) {
    cb = m;
    try { sessionStorage.setItem(CLE_CB, String(m)); } catch (e) { /* stockage bloqué */ }
    dessiner();
  }
  // ---------- résumé de la dernière FSE ----------
  let resume = {};
  try { resume = JSON.parse(sessionStorage.getItem(CLE_RESUME)) || {}; } catch (e) { /* rien */ }
  function noter(champs, neuf = false) {
    resume = { ...(neuf ? {} : resume), ...champs };
    try { sessionStorage.setItem(CLE_RESUME, JSON.stringify(resume)); } catch (e) { /* stockage bloqué */ }
    GM_setValue('fse-pour-pas', resume); // relu côté somenor.net pour le règlement dans PAS
    dessiner();
  }
  const euros = (texte, libelle) => {
    const m = texte.match(new RegExp(libelle + '\\s*([\\d.,]+)\\s*€'));
    return m ? m[1].replace('.', ',') + ' €' : '?';
  };
  // Actes du tableau « Prestations » du récapitulatif : « Le 04/12/2026  QAJA005 [M]  104.48 €  70 % … »
  function lireActes(texte) {
    const zone = texte.split(/Prestations/)[1]?.split(/Détails facture/)[0] || '';
    return [...zone.matchAll(/Le \d\d\/\d\d\/\d{4}\s+([A-Z][A-Z0-9]*)\s*(?:\[([A-Z0-9, ]+)\])?\s+([\d.,]+)\s*€/g)]
      .map((m) => ({ code: m[1], modificateurs: m[2] ? m[2].split(/[, ]+/).filter(Boolean) : [], montant: parseFloat(m[3].replace(',', '.')) }));
  }
  console.assert(JSON.stringify(lireActes('Prestations\nDate\tActe\tMontant\nLe 04/12/2026\tQAJA005 [M]\t104.48 €\t70 %\nLe 04/12/2026\tSNP\t15.00 €\nDétails facture'))
    === '[{"code":"QAJA005","modificateurs":["M"],"montant":104.48},{"code":"SNP","modificateurs":[],"montant":15}]');
  const libelleActes = (actes) => (actes || []).map((a) => a.code + (a.modificateurs.length ? ` [${a.modificateurs.join(',')}]` : '')).join(' + ');

  function lireRecap(texte) {
    return {
      mode: norm((texte.match(/Facturation - ([^\n]+)/) || [])[1]),
      total: euros(texte, 'Total facture'), amo: euros(texte, 'Part AMO'), amc: euros(texte, 'Part AMC'),
      patient: euros(texte, 'À payer par le patient'),
      actes: lireActes(texte),
    };
  }
  console.assert(lireRecap('Facturation - Tiers payant AMO\nTotal facture\n30.00 €\nPart AMO\n21.00 €').amo === '21,00 €');

  // Motif du tiers payant intégral : pastille à côté du nom du patient (« C2S », « ALD », « EXO », « AT »…)
  const MOTIFS = /^(ALD|C2S|CSS|EXO|AT|MP|AME|CMU|ACS|PUMA|MAT|MATERNIT[EÉ]|INVALIDIT[EÉ]|PENSION)$/i;
  let motifActuel = '';
  function lireMotifs() {
    const vus = [...document.querySelectorAll('body *')].filter((e) => e.children.length === 0 && !e.closest('#sfc-panneau')
      && MOTIFS.test(norm(e.textContent)) && visible(e)
      // dans l'en-tête du patient (nom + âge + date de naissance), pas une case « ALD » d'un formulaire
      && /\(\d\d\/\d\d\/\d{4}\)/.test(e.parentElement?.parentElement?.textContent || '')
      && !e.closest('label'));
    return [...new Set(vus.map((e) => norm(e.textContent).toUpperCase()))].join('+');
  }

  let surRecap = false;
  // Texte de la page de cotation (actes G, SNP, VG…), relu par le script PAS pour reprendre la même cotation
  let texteCotation = '';
  function surveillerRecap() {
    const motif = lireMotifs();
    if (motif && motif !== motifActuel) { motifActuel = motif; if (resume.t || flux) noter({ motif }); }
    if (totalActes() > 0) texteCotation = document.body.innerText.slice(0, 8000);
    const m = montantPatient(document.body.innerText);
    if (m !== null && !surRecap) { noter({ ...lireRecap(document.body.innerText), motif: motifActuel, t: Date.now(), texteCotation, texteRecap: document.body.innerText.slice(0, 8000) }, !flux); fixerCb(m); } // une seule capture par passage, pour ne pas faire réapparaître un montant déjà effacé
    surRecap = m !== null;
  }

  // ---------- déroulé : chaque page n'est traitée qu'une fois ----------
  class Arret extends Error {}
  function stop(message) { throw new Arret(message); }
  // Pause : l'étape en cours s'interrompt au prochain clic ou à la prochaine attente (rien d'autre n'est fait tant que flux.pause).
  const PAUSE = 'pause';
  function verifierPause() { if (flux && flux.pause) throw new Arret(PAUSE); }

  let flux = null;
  try { flux = JSON.parse(sessionStorage.getItem(CLE_FLUX)); } catch (e) { /* rien */ }
  function sauver() {
    try {
      if (flux) sessionStorage.setItem(CLE_FLUX, JSON.stringify(flux));
      else sessionStorage.removeItem(CLE_FLUX);
    } catch (e) { /* stockage bloqué */ }
  }

  const ETAPES = [
    {
      nom: 'carte',
      detecte: () => present('Lire la carte Vitale') && !resume.validee, // jamais après la sécurisation
      action: async () => cliquer(cliquable(chercher('Lire la carte Vitale')[0])),
    },
    {
      nom: 'fse',
      detecte: () => present('Feuille de soins électronique') && present('Créer'),
      action: async () => cliquer(cliquable(chercher('Créer')[0])),
    },
    {
      nom: 'prise en charge',
      detecte: () => present('Nature de prise en charge'),
      action: async () => {
        afficher('Attente des droits (ALD)…');
        // La case s'appelle « ALD » (droits en ligne) ou « ALD sur attestation » ; avec la bulle ALD du patient
        // il y a donc 2 éléments, la case étant la plus basse. Sans ALD : la case seule.
        const options = () => [...chercher('ALD sur attestation'), ...chercher('ALD')];
        if (await attendre(() => options().length >= 2, ATTENTE_ALD_MS)) {
          const ald = plusBas(options());
          cliquer(ald.closest('label') || ald.parentElement.querySelector('input[type="radio"], [role="radio"]') || ald);
          afficher('ALD cochée');
          noter({ ald: true });
          await pause(300);
        }
        await suivant();
      },
    },
    {
      nom: 'parcours',
      detecte: () => present('Contexte du parcours de soins'),
      action: async () => { await pause(300); await suivant(); },
    },
    {
      // Le médecin saisit la cotation lui-même : on attend que le total des actes s'affiche et ne bouge plus.
      // S'il clique Suivant lui-même avant, on enchaîne aussitôt.
      nom: 'actes',
      detecte: () => present('Rechercher un favori'),
      action: async () => {
        afficher('Saisis la cotation…');
        let vu = null, depuis = 0;
        const pret = () => {
          if (!present('Rechercher un favori')) return true; // page déjà quittée à la main
          const t = totalActes();
          if (!(t > 0)) { vu = null; return false; }
          if (t !== vu) { vu = t; depuis = Date.now(); }
          return Date.now() - depuis >= STABLE_MS;
        };
        if (!await attendre(pret, ATTENTE_COTATION_MS)) stop('Cotation non saisie : saisis-la puis clique Suivant');
        flux.debut = Date.now(); // le temps de saisie ne compte pas dans la durée maximale
        sauver();
        if (present('Rechercher un favori')) await suivant();
      },
    },
    {
      nom: 'mutuelle',
      detecte: () => present('Informations de la mutuelle'),
      action: async () => { await pause(300); await suivant(); },
    },
    {
      nom: 'récapitulatif',
      detecte: () => present(/^Facturation - /),
      action: async () => {
        await pause(300);
        // Avertissement (ex. acte déjà facturé aujourd'hui) : c'est au médecin de décider.
        if (present('Tout cocher')) stop('Avertissement sur le récapitulatif : vérifie puis clique Sécurisation');
        if (lireRecap(document.body.innerText).total === '0,00 €') stop('Total facture à 0 € : aucune cotation');
        await suivant(/^Sécurisation/, false); // la page Sécurisation est vérifiée juste après
        // Selon l'écran, Stellair demande une validation ou sécurise directement (fenêtre « Feuille de soins terminée »).
        const valider = await attendre(() => finVisible() || plusBas(chercher(RE_VALIDER)), 45000); // téléphone : sécurisation lente
        if (!valider) stop('Page Sécurisation : bouton de validation non reconnu, valide à la main');
        if (valider !== true) cliquer(cliquable(valider));
        noter({ validee: true });
        for (const n of ['carte', 'fse']) if (!flux.faits.includes(n)) flux.faits.push(n); // Stellair revient parfois à l'accueil : pas de relecture
      },
    },
    {
      // Fenêtre « Feuille de soins terminée » : règlement s'il reste à payer, sinon OK (ALD, C2S…).
      nom: 'fin',
      detecte: () => finVisible(),
      action: async () => {
        await pause(300);
        if (cb > 0) {
          flux.attente = true; // le déroulé reprend au clic sur un mode de paiement (choisirMode)
          sauver();
          return afficher(`Reste ${eur(cb)} : mode de paiement ?`);
        }
        const ok = plusBas(chercher('OK'));
        if (!ok) stop('Bouton OK introuvable');
        cliquer(cliquable(ok));
        noter({ pret: Date.now() }); // Somelog : Hospitalisation NON + cotation
        terminer('FSE validée ✔, rien à payer');
      },
    },
    {
      nom: 'règlement',
      detecte: () => flux.choix in MODES && present(/^Reste à payer patient/) && present('Enregistrer'),
      action: async () => {
        await pause(300);
        const mode = MODES[flux.choix];
        if (!choisirType(mode.re)) stop(`Choisis « ${mode.nom} » puis Enregistrer`);
        cliquer(cliquable(plusBas(chercher('Enregistrer'))));
        noter({ reglement: `Règlement ${mode.nom} enregistré dans Stellair`, paiement: mode.nom, pret: Date.now() });
        // CB : le montant reste affiché dans le panneau, à saisir sur le SumUp. Autre mode : plus rien à encaisser.
        if (mode.sumup) terminer(`FSE validée ✔, saisis ${eur(cb)} sur le SumUp`);
        else { terminer(`FSE validée ✔, règlement ${mode.nom} enregistré`); fixerCb(0); }
      },
    },
  ];

  // Lu sur le texte affiché de toute la page (insensible à la casse et à la structure de la fenêtre).
  const finVisible = () => /Feuille de soins terminée|facture a été sécurisée/i
    .test(document.documentElement.innerText.normalize('NFC'));
  const MODES = {
    cb: { nom: 'Carte bancaire', bouton: '💳 CB (SumUp)', re: /^Carte bancaire/i, sumup: true },
    especes: { nom: 'Espèces', bouton: 'Espèces', re: /^Esp[eè]ces/i },
    cheque: { nom: 'Chèque', bouton: 'Chèque', re: /^Ch[eè]que/i },
  };

  // Clic du médecin sur un mode : on reprend le déroulé depuis la fenêtre « Feuille de soins terminée ».
  const TOUTES_SAUF_FIN = ['carte', 'fse', 'prise en charge', 'parcours', 'actes', 'mutuelle', 'récapitulatif'];
  function choisirMode(choix) {
    if (!flux) flux = { manuel: true, debut: Date.now(), faits: [...TOUTES_SAUF_FIN, 'fin'] };
    flux.attente = false;
    flux.pause = false;
    flux.choix = choix;
    flux.debut = Date.now(); // le temps passé à demander au patient ne compte pas
    sauver();
    try {
      if (choix === 'plus tard') {
        cliquer(cliquable(plusBas(chercher('OK')) || stop('Bouton OK introuvable')));
        noter({ reglement: 'Règlement à saisir plus tard', pret: Date.now() });
        return terminer('FSE validée ✔, règlement plus tard');
      }
      cliquer(cliquable(plusBas(chercher(/^Ajouter un règlement/)) || stop('« Ajouter un règlement » introuvable')));
      afficher(`${MODES[choix].nom} : enregistrement…`);
    } catch (e) {
      terminer('⚠ ' + e.message);
    }
  }

  // Type de règlement : liste native (select), sinon on vérifie que Stellair l'affiche déjà.
  // Moyen de paiement choisi à la main sur la page « Reste à payer patient » : retenu au clic sur Enregistrer,
  // pour que le script PAS mette la part patient sur la bonne tuile (CB, ESP, CHQ…)
  document.addEventListener('click', (e) => {
    if (!e.isTrusted || e.target.closest('#sfc-panneau') || !/^Enregistrer$/.test(norm(e.target.closest('button, a, [role="button"]')?.textContent || e.target.textContent))) return;
    if (!present(/^Reste à payer patient/)) return;
    for (const liste of document.querySelectorAll('select')) {
      const choisi = norm(liste.selectedOptions[0]?.textContent);
      if (visible(liste) && /^(Carte bancaire|Esp[eè]ces|Ch[eè]que|Virement)/i.test(choisi)) return noter({ paiement: choisi });
    }
  }, true);

  const pagePaiement = () => present(/^Reste à payer patient/) && present('Enregistrer');
  function validerPaiement() {
    const liste = [...document.querySelectorAll('select')].find((l) => visible(l) && /^(Carte bancaire|Esp[eè]ces|Ch[eè]que|Virement)/i.test(norm(l.selectedOptions[0]?.textContent)));
    const paiement = liste ? norm(liste.selectedOptions[0].textContent) : 'Carte bancaire';
    cliquer(cliquable(plusBas(chercher('Enregistrer'))), true);
    noter({ reglement: `Règlement ${paiement} enregistré dans Stellair`, paiement, pret: Date.now() });
    if (!/^Carte bancaire/i.test(paiement)) fixerCb(0);
    terminer(`FSE validée ✔, règlement ${paiement} enregistré`);
  }

  function choisirType(re) {
    for (const liste of document.querySelectorAll('select')) {
      const opt = [...liste.options].find((o) => re.test(norm(o.textContent)));
      if (!opt || !visible(liste)) continue;
      if (!opt.selected) {
        liste.value = opt.value;
        liste.dispatchEvent(new Event('change', { bubbles: true }));
      }
      return true;
    }
    return present(re);
  }

  // Démarrer ou reprendre à la page affichée : jamais de relecture de la carte, et pas de retour sur les pages déjà passées.
  function sauterPages() {
    if (!flux.faits.includes('carte')) flux.faits.push('carte');
    if (ETAPES.slice(3).some((e) => e.detecte())) { // au moins « prise en charge » est dépassée ou affichée
      for (const n of ['bénéficiaire', 'fse']) if (!flux.faits.includes(n)) flux.faits.push(n);
    }
  }
  function mettreEnPause() {
    if (!flux) return;
    flux.pause = true;
    sauver();
    afficher('⏸ En pause : fais ce qu\'il faut, puis Reprendre');
  }
  function reprendre() {
    if (!flux) return;
    flux.pause = false;
    flux.debut = Date.now(); // le temps de pause ne compte pas
    activite = Date.now();
    miroir = false;
    sauterPages();
    sauver();
    afficher('FSE : reprise à la page affichée…');
  }

  function demarrer(ici = false, manuel = false) {
    flux = { debut: Date.now(), faits: manuel ? [...TOUTES_SAUF_FIN] : [], manuel };
    motifActuel = lireMotifs();
    miroir = false;
    activite = Date.now();
    noter({}, true);
    texteCotation = ''; // pas de reprise de la cotation du patient précédent
    fixerCb(0); // le montant de la FSE précédente n'a plus lieu d'être
    // ▶ FSE lancé ailleurs que sur l'accueil : pas de lecture de carte (Stellair y revient parfois en fin de FSE)
    if (ici || !present('Lire la carte Vitale')) sauterPages();
    lignesJournal = [];
    sauver();
    afficher(manuel ? '✋ Manuel : fais la FSE, le script prend la main au paiement' : 'FSE : en cours…');
  }

  function terminer(message) {
    flux = null;
    sauver();
    if (/^(⚠|Erreur|Temps dépassé)/.test(message)) montrerMiroir(); // le déroulé s'arrête : à toi de cliquer
    afficher(message);
  }

  let occupe = false;
  let dernierPaiement = false;
  setInterval(async () => {
    if (!panneau.isConnected) document.body.appendChild(panneau);
    surveillerRecap();
    // le bouton « Valider le paiement » apparaît dès que la page Reste à payer s'affiche
    const paiementAffiche = pagePaiement() || (!flux && cb > 0 && finVisible());
    if (paiementAffiche !== dernierPaiement) { dernierPaiement = paiementAffiche; dessiner(); }
    // (départ automatique à l'insertion de la carte retiré : on lance avec ▶ FSE, ▶ Ici ou ✋ Manuel)
    if (miroir && Date.now() - dernierMiroir > 1500) rafraichirMiroir();
    if (!flux || occupe || flux.pause) return;
    if (!flux.attente && !flux.manuel && Date.now() - flux.debut > DUREE_MAX_MS) return terminer(resume.validee ? 'FSE validée ✔ (fin à faire à la main)' : 'Temps dépassé, arrêt');
    const etape = ETAPES.find((e) => !flux.faits.includes(e.nom) && e.detecte());
    if (!etape) {
      if (!miroir && !flux.attente && !flux.manuel && Date.now() - activite > STUCK_MS) montrerMiroir(); // en manuel, c'est toi qui cliques
      return;
    }
    miroir = false;
    activite = Date.now();
    occupe = true;
    flux.faits.push(etape.nom);
    sauver();
    afficher(`FSE : ${etape.nom}…`);
    try {
      etapeEnCours = etape;
      await etape.action();
    } catch (e) {
      if (e instanceof Arret && e.message === PAUSE) {
        if (flux) { flux.faits = flux.faits.filter((n) => n !== etape.nom); sauver(); } // l'étape interrompue sera rejouée si sa page est encore affichée
      } else terminer(e instanceof Arret ? '⚠ ' + e.message : 'Erreur : ' + e.message);
    }
    activite = Date.now();
    occupe = false;
  }, 400);

  // ---------- panneau ----------
  const panneau = document.createElement('div');

  panneau.id = 'sfc-panneau';
  Object.assign(panneau.style, {
    position: 'fixed', right: '8px', top: '35%', zIndex: 99999, width: '130px',
    display: 'flex', flexDirection: 'column', gap: '6px', padding: '8px',
    background: '#fff', border: '1px solid #4287d0', borderRadius: '10px',
    boxShadow: '0 2px 8px rgba(0,0,0,.2)', font: '14px sans-serif', maxHeight: '60vh', overflowY: 'auto',
  });
  let message = '';
  function afficher(m) { message = m; dessiner(); }

  const bouton = (texte, style, action) => {
    const b = document.createElement('button');
    b.textContent = texte;
    b.style.cssText = style;
    b.onclick = action;
    return b;
  };

  function dessiner() {
    panneau.replaceChildren();
    panneau.style.width = '130px';
    const style = (fond, texte = '#fff', plus = '') => `padding:8px;border:0;border-radius:8px;background:${fond};color:${texte};font-weight:bold;cursor:pointer;${plus}`;
    // Fin de FSE avec un reste à payer : choix du mode (aussi en manuel, ou si la fenêtre s'affiche sans déroulé)
    if ((flux && flux.attente) || (!flux && cb > 0 && finVisible())) {
      const q = document.createElement('div');
      q.textContent = `Paiement ${eur(cb)} :`;
      q.style.cssText = 'font-weight:bold;color:#333';
      panneau.append(q);
      for (const [cle, m] of Object.entries(MODES)) panneau.append(bouton(m.bouton, style(m.sumup ? '#2a9d5c' : '#4287d0'), () => choisirMode(cle)));
      panneau.append(bouton('Plus tard', 'padding:4px;border:1px solid #999;border-radius:8px;background:#fff;color:#333;cursor:pointer', () => choisirMode('plus tard')));
    }
    // Page « Reste à payer patient » : toujours un bouton pour enregistrer le mode choisi
    if (pagePaiement() && !(flux && !flux.manuel && flux.choix)) panneau.append(bouton('✔ Valider le paiement', style('#2a9d5c'), validerPaiement));
    if (!flux) {
      const lancer = bouton('▶ FSE', style('#4287d0', '#fff', 'padding:10px'), () => demarrer(false));
      const ici = bouton('▶ À partir d\'ici', 'padding:6px;border:1px solid #4287d0;border-radius:8px;background:#fff;color:#4287d0;font-weight:bold;cursor:pointer', () => demarrer(true));
      ici.title = 'Démarre à la page affichée, sans relire la carte Vitale';
      const manuel = bouton('✋ Manuel', 'padding:6px;border:1px solid #4287d0;border-radius:8px;background:#fff;color:#4287d0;font-weight:bold;cursor:pointer', () => demarrer(true, true));
      manuel.title = 'Tu fais la FSE toi-même ; le script reprend la main au paiement et transmet tout à Somelog';
      panneau.append(lancer, ici, manuel);
    } else {
      panneau.append(flux.pause
        ? bouton('⏵ Reprendre', style('#2a9d5c'), reprendre)
        : bouton('⏸ Pause', style('#e08a00'), mettreEnPause));
      panneau.append(bouton('■ Stop', 'padding:4px;border:1px solid #c33;border-radius:8px;background:#fff;color:#c33;cursor:pointer', () => terminer('Arrêté')));
    }
    if (cb > 0) {
      const sumup = document.createElement('div');
      sumup.textContent = `💳 SumUp : ${eur(cb)}`;
      sumup.style.cssText = 'padding:6px;border-radius:8px;background:#e8f6ee;color:#1f6f43;font-weight:bold;text-align:center;font-size:13px';
      panneau.append(sumup);
    }
    if (miroir) {
      const tete = document.createElement('div');
      tete.textContent = listeMiroir.length ? 'Boutons de la page :' : 'Aucun bouton visible';
      tete.style.cssText = 'font-size:11px;color:#555';
      panneau.append(tete);
      listeMiroir.forEach((c, i) => panneau.append(bouton((c.perso ? '👤 ' : '') + c.t,
        'padding:5px;border:1px solid #4287d0;border-radius:8px;background:#eef5fd;color:#1a4f8a;font-size:12px;cursor:pointer;text-align:left;overflow:hidden;text-overflow:ellipsis;white-space:nowrap',
        () => { cliquer(cliquable(listeMiroir[i].el), true); setTimeout(() => rafraichirMiroir(true), 600); })));
      panneau.append(bouton('Masquer', 'padding:2px;border:0;background:none;color:#4287d0;font-size:11px;cursor:pointer', () => { miroir = false; dessiner(); }));
    }
    if (resume.total) {
      const r = document.createElement('div');
      r.style.cssText = 'font-size:11px;color:#333;border-top:1px solid #ddd;padding-top:4px;white-space:pre-line';
      r.textContent = ['Dernière FSE :', resume.motif, resume.ald && !/ALD/.test(resume.motif || '') && 'ALD', resume.mode,
        resume.actes?.length && `Cotation : ${libelleActes(resume.actes)}`,
        `Total ${resume.total} (AMO ${resume.amo}, AMC ${resume.amc})`, `Patient ${resume.patient}`,
        resume.reglement, resume.pret && '→ envoyée à Somelog'].filter(Boolean).join('\n');
      panneau.append(r);
    }
    if (lignesJournal.length) panneau.append(blocJournal());
    if (message) {
      const m = document.createElement('div');
      m.textContent = message;
      m.style.cssText = 'font-size:12px;color:#333';
      panneau.append(m);
    }
  }
  if (flux) message = 'FSE : reprise…';
  dessiner();
  document.body.appendChild(panneau);
})();

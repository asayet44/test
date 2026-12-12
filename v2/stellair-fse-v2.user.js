// ==UserScript==
// @name         [V2] Stellair FSE rapide + Pont sécurisé
// @namespace    copilote-stellair-v2
// @version      2.26
// @description  FSE Stellair rapide (couleur #2e9678, reprise auto en 1 clic depuis mode Manuel, validation Stellair jamais bloquée si autre patient ouvert dans Somelog, quota 20 SNP/sem, fix bénéficiaire/ADRi, mode PAS off, pont Bloc CR).
// @match        https://fse.stellair.fr/*
// @match        https://somenor.net/*
// @match        file:///*/bloc-cr.html*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addValueChangeListener
// @grant        GM_xmlhttpRequest
// @connect      api.sumup.com
// @updateURL    https://raw.githubusercontent.com/asayet44/test/main/v2/stellair-fse-v2.user.js
// @downloadURL  https://raw.githubusercontent.com/asayet44/test/main/v2/stellair-fse-v2.user.js
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  const CLE_PONT_GM = 'copilote-v2-fse';
  const CLE_PONT_LS = 'copilote-v2-fse';
  const CLE_ETAT_GM = 'copilote-v2-etat';
  const CLE_ETAT_LS = 'copilote-v2-etat';
  const CLE_CMD_GM = 'copilote-v2-cmd';
  const CLE_CMD_LS = 'copilote-v2-cmd';
  const CLE_PAS_DDN_GM = 'copilote-v2-pas-ddn';
  const CLE_PAS_DDN_LS = 'copilote-v2-pas-ddn';
  const CLE_REGLAGES = 'copilote-v2-stellair-cfg';
  const VERSION = typeof GM_info !== 'undefined' ? GM_info.script.version : '2.3';

  /* =========================================================================
     CÔTÉ SOMELOG : pont bidirectionnel instantané (FSE + État live + Commandes + DDN)
     ========================================================================= */
  if (location.hostname === 'somenor.net') {
    const lireDdnDirectePAS = () => {
      const t = document.body?.innerText || '';
      const mAge = t.match(/\b(?:[MFH]\s+)?\d+\s*(?:ans?|a|mois|m|jours?|j)(?:\s+\d+\s*(?:mois|m|jours?|j))?\s*\((\d{2}\/\d{2}\/(?:19|20)\d{2})\)/i);
      return mAge ? mAge[1] : '';
    };

    const publierFseVersPAS = (fse) => {
      try {
        localStorage.setItem(CLE_PONT_LS, JSON.stringify({
          fse: fse || null,
          vu: Date.now(),
          version: VERSION,
        }));
        document.dispatchEvent(new CustomEvent('copilote-v2-fse-maj'));
      } catch { /* stockage bloqué */ }
    };

    const publierEtatVersPAS = (etatStellair) => {
      try {
        localStorage.setItem(CLE_ETAT_LS, JSON.stringify(etatStellair || null));
        document.dispatchEvent(new CustomEvent('copilote-v2-etat-maj'));
      } catch { /* stockage bloqué */ }
    };

    let derniereDdnPubliee = '';
    let dernierIkPublie = null;
    const publierDdnVersStellair = () => {
      try {
        let ddn = '';
        let ik = null;
        let t = Date.now();
        const raw = localStorage.getItem(CLE_PAS_DDN_LS);
        if (raw) {
          const obj = JSON.parse(raw);
          if (obj?.ddn) { ddn = obj.ddn; t = obj.t || t; }
          if (obj?.ik !== undefined) ik = obj.ik;
        }
        const directe = lireDdnDirectePAS();
        if (directe) { ddn = directe; t = Date.now(); }
        if (ddn && (ddn !== derniereDdnPubliee || ik !== dernierIkPublie)) {
          derniereDdnPubliee = ddn;
          dernierIkPublie = ik;
          GM_setValue(CLE_PAS_DDN_GM, { ddn, ik, t });
        }
      } catch { /* stockage bloqué */ }
    };

    let derniereCmdId = '';
    const relayerCmdVersStellair = () => {
      try {
        const raw = localStorage.getItem(CLE_CMD_LS);
        if (!raw) return;
        const cmd = JSON.parse(raw);
        if (!cmd || !cmd.id || cmd.id === derniereCmdId) return;
        derniereCmdId = cmd.id;
        GM_setValue(CLE_CMD_GM, cmd);
      } catch { /* stockage bloqué */ }
    };

    // Initialisation
    publierFseVersPAS(GM_getValue(CLE_PONT_GM, null));
    publierEtatVersPAS(GM_getValue(CLE_ETAT_GM, null));
    publierDdnVersStellair();

    if (typeof GM_addValueChangeListener === 'function') {
      GM_addValueChangeListener(CLE_PONT_GM, (_n, _a, nouveau) => publierFseVersPAS(nouveau));
      GM_addValueChangeListener(CLE_ETAT_GM, (_n, _a, nouveau) => publierEtatVersPAS(nouveau));
    }

    document.addEventListener('copilote-v2-ddn-maj', publierDdnVersStellair);
    document.addEventListener('copilote-v2-cmd-maj', relayerCmdVersStellair);

    setInterval(() => {
      publierDdnVersStellair();
      relayerCmdVersStellair();
      publierEtatVersPAS(GM_getValue(CLE_ETAT_GM, null));
      publierFseVersPAS(GM_getValue(CLE_PONT_GM, null));
    }, 1000);
    return;
  }

  /* =========================================================================
     CÔTÉ BLOC CR LOCAL (file:///.../bloc-cr.html) : pont temps réel Stellair -> Bloc CR
     ========================================================================= */
  if (location.protocol === 'file:' && /bloc-cr\.html/i.test(location.pathname)) {
    const pousserVersBlocCr = () => {
      try {
        const fse = GM_getValue(CLE_PONT_GM, null);
        const etat = GM_getValue(CLE_ETAT_GM, null);
        window.postMessage({ type: 'copilote-v2-bloc-cr', fse, etat, version: VERSION, t: Date.now() }, '*');
      } catch { /* rien */ }
    };
    pousserVersBlocCr();
    if (typeof GM_addValueChangeListener === 'function') {
      GM_addValueChangeListener(CLE_PONT_GM, pousserVersBlocCr);
      GM_addValueChangeListener(CLE_ETAT_GM, pousserVersBlocCr);
    }
    window.addEventListener('message', (ev) => {
      if (ev?.data?.type === 'copilote-v2-bloc-cr-ping') pousserVersBlocCr();
    });
    setInterval(pousserVersBlocCr, 1200);
    return;
  }

  /* =========================================================================
     CÔTÉ STELLAIR
     ========================================================================= */
  const DEFAUT_CFG = {
    attenteAldMs: 900,
    stableActesMs: 350,
    autoBeneficiaire: true,
    sumupAuto: true,
    lienSomelog: true, // false = mode autonome sans Somelog (auto + manuel + SumUp)
    favoriAuto: '', // nom d'un favori à coter automatiquement en consult (vide = choix manuel)
  };
  const lireCfg = () => {
    try { return { ...DEFAUT_CFG, ...JSON.parse(localStorage.getItem(CLE_REGLAGES) || '{}') }; }
    catch { return { ...DEFAUT_CFG }; }
  };
  const ecrireCfg = (c) => {
    try { localStorage.setItem(CLE_REGLAGES, JSON.stringify(c)); } catch { /* rien */ }
  };

  const DUREE_MAX_MS = 3 * 60 * 1000;
  const ATTENTE_COTATION_MS = 10 * 60 * 1000;
  const STUCK_MS = 7000;
  const PAS_DDN_FRAICHE_MS = 60 * 60 * 1000;
  const RE_VALIDER = /^(Sécuriser|Valider|Signer|Facturer)\b/i;
  const RE_DATE = /\b(\d{2}\/\d{2}\/(?:19|20)\d{2})\b/;
  const RE_DATE_G = /\b(\d{2}\/\d{2}\/(?:19|20)\d{2})\b/g;
  const RE_AGE_DDN = /\b\d+\s*(?:ans?|mois|jours?|semaines?|a(?:\s*\d+\s*m)?)\s*\((\d{2}\/\d{2}\/(?:19|20)\d{2})\)/i;

  const CLE_FLUX = 'copilote-v2-flux';
  const CLE_CB = 'copilote-v2-cb';
  const CLE_RESUME = 'copilote-v2-resume';
  const CLE_SUMUP_ETAT = 'copilote-v2-sumup-etat';

  const norm = (s) => (s || '').normalize('NFC').replace(/\s+/g, ' ').trim();
  const visible = (el) => el.getClientRects().length > 0;
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const eur = (n) => Number(n || 0).toFixed(2).replace('.', ',') + ' €';

  function dateDuJour() {
    const auj = new Date();
    return `${String(auj.getDate()).padStart(2, '0')}/${String(auj.getMonth() + 1).padStart(2, '0')}/${auj.getFullYear()}`;
  }

  function lireInfosSomelogActives() {
    if (lireCfg().lienSomelog === false) return { ddn: '', ik: null };
    const obj = GM_getValue(CLE_PAS_DDN_GM, null);
    if (!obj || (obj.t && Date.now() - obj.t > PAS_DDN_FRAICHE_MS)) return { ddn: '', ik: null };
    const ddn = (obj.ddn && RE_DATE.test(obj.ddn)) ? obj.ddn : '';
    const ik = Number.isFinite(obj.ik) ? obj.ik : null;
    return { ddn, ik };
  }
  const lireDdnSomelogActive = () => lireInfosSomelogActives().ddn;

  let pasDdnActive = lireInfosSomelogActives().ddn;
  let pasIkActif = lireInfosSomelogActives().ik;
  if (typeof GM_addValueChangeListener === 'function') {
    GM_addValueChangeListener(CLE_PAS_DDN_GM, (_n, _a, nouveau) => {
      if (lireCfg().lienSomelog === false) {
        pasDdnActive = '';
        pasIkActif = null;
      } else {
        pasDdnActive = (nouveau && RE_DATE.test(nouveau.ddn || '')) ? nouveau.ddn : '';
        pasIkActif = Number.isFinite(nouveau?.ik) ? nouveau.ik : null;
      }
      dessiner(); // republie aussi l'état live -> réveille la pastille 🟢 côté Somelog !
    });
  }

  function chercher(texte, racine = document.documentElement) {
    const ok = texte instanceof RegExp ? (t) => texte.test(t) : (t) => t === texte;
    return [...racine.querySelectorAll('*')].filter((el) =>
      !el.closest('#copilote-stellair, #copilote-sumup-modal') && ok(norm(el.textContent)) && visible(el)
      && ![...el.children].some((c) => ok(norm(c.textContent))));
  }
  const present = (texte, racine) => chercher(texte, racine).length > 0;
  const cliquable = (el) => el.closest('button, a, [role="button"], label, [tabindex]') || el;
  const plusBas = (els) => [...els].sort((a, b) => b.getBoundingClientRect().top - a.getBoundingClientRect().top)[0];

  function cliquer(el, manuel = false) {
    if (!manuel) verifierPause();
    el.scrollIntoView({ block: 'center' });
    el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    el.click();
    el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
  }

  /* ---------- Détection des bénéficiaires (modale OU page dédiée) ---------- */
  const nbDates = (el) => (norm(el.textContent).match(RE_DATE_G) || []).length;

  function modaleOuverte() {
    const mods = [...document.querySelectorAll('[role="dialog"], [aria-modal="true"], .modal, [class*="modal-content"], [class*="dialog"]')]
      .filter((e) => !e.closest('#copilote-stellair, #copilote-sumup-modal') && visible(e) && e.getBoundingClientRect().width > 180);
    return mods.pop() || null;
  }

  function estDansWizardFSE() {
    return present('Nature de prise en charge')
      || present('Contexte du parcours de soins')
      || present('Rechercher un favori')
      || present('Informations de la mutuelle')
      || present(/^Facturation - /)
      || present(/^Reste à payer patient/)
      || finVisible();
  }

  function estDansEtapeFSE() {
    return (present('Feuille de soins électronique') && present('Créer')) || estDansWizardFSE();
  }

  function extraireCartesBeneficiaires(racine) {
    const auj = dateDuJour();
    const cartes = [];
    const vus = new Set();

    for (const el of racine.querySelectorAll('*')) {
      if (el.closest('#copilote-stellair, #copilote-sumup-modal') || !visible(el)) continue;
      if (nbDates(el) !== 1 || [...el.children].some((c) => nbDates(c) === 1)) continue;
      const tEl = norm(el.textContent);
      if (/^Le \d\d\/\d\d\/\d{4}/i.test(tEl)) continue;

      let ligne = el;
      while (
        ligne.parentElement
        && ligne.parentElement !== racine
        && ligne.parentElement !== document.body
        && nbDates(ligne.parentElement) === 1
        && norm(ligne.parentElement.textContent).length < 200
      ) {
        ligne = ligne.parentElement;
      }
      if (vus.has(ligne)) continue;
      const tLigne = norm(ligne.textContent);
      const m = tLigne.match(RE_DATE);
      if (!m) continue;
      if (m[1] === auj && !/\b(?:jour|mois|an|né)/i.test(tLigne)) continue;

      vus.add(ligne);
      const nomBrut = tLigne.split(/\d+\s*(?:ans?|mois|jours?)|\(?\d{2}\/\d{2}\/(?:19|20)\d{2}\)?/i)[0];
      const nom = norm(nomBrut).replace(/[-–—•|]+$/, '').trim();
      cartes.push({ el: ligne, ddn: m[1], nom, texte: tLigne });
    }

    return cartes.filter((c) => !cartes.some((autre) => autre !== c && c.el.contains(autre.el)));
  }

  function lignesBeneficiaires() {
    if (estDansWizardFSE() || present('Créer')) return [];
    const mod = modaleOuverte();
    if (mod) {
      const dansMod = extraireCartesBeneficiaires(mod);
      if (dansMod.length >= 1) return dansMod;
    }
    const tous = extraireCartesBeneficiaires(document.body);
    if (tous.length >= 2) return tous;
    if (tous.length === 1) {
      const indiceBenef = !present('Lire la carte Vitale')
        || /b[eé]n[eé]ficiaire|titulaire|ayant\s+droit|ouvrant\s+droit|s[eé]lectionn/i.test(tous[0].texte)
        || present(/b[eé]n[eé]ficiaire|s[eé]lectionner un patient|choisir un patient/i);
      if (indiceBenef && (flux?.faits?.includes('carte') || mod || !present('Lire la carte Vitale'))) return tous;
    }
    return [];
  }

  /* ---------- Détection dynamique des favoris de cotation sur la page Actes ---------- */
  let cacheFavorisDOM = []; // [{ nom, btn }]

  function detecterFavorisActes() {
    if (!present('Rechercher un favori')) {
      cacheFavorisDOM = [];
      return [];
    }
    const ancre = chercher('Rechercher un favori')[0]
      || [...document.querySelectorAll('input')].find((i) => /favori/i.test(i.placeholder || ''));
    if (!ancre) return [];

    const boutons = [...document.querySelectorAll('button, [role="button"], a')].filter((b) => {
      if (b.closest('#copilote-stellair, #copilote-sumup-modal') || !visible(b) || b.disabled) return false;
      if (!(ancre.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING)) return false;
      const r = b.getBoundingClientRect();
      const t = norm(b.textContent);
      // Bouton « + » (texte + ou petite icône carrée ≤ 46px à gauche du nom du favori)
      return t === '+' || (/ajout|plus/i.test(b.getAttribute('aria-label') || b.title || '')) || (r.width > 12 && r.width <= 46 && r.height > 12 && r.height <= 46 && t.length <= 2);
    });

    const res = [];
    const vus = new Set();
    for (const btn of boutons) {
      let ligne = btn.parentElement;
      while (ligne && ligne !== document.body && norm(ligne.textContent).length < 4) ligne = ligne.parentElement;
      if (!ligne) continue;
      // Remonte légèrement si le nom du favori est dans le frère voisin
      if (norm(ligne.textContent).replace(/^\+\s*/, '').length < 2 && ligne.parentElement && norm(ligne.parentElement.textContent).length < 110) {
        ligne = ligne.parentElement;
      }
      const brut = norm(ligne.textContent).replace(/^\+\s*/, '').trim();
      if (!brut || brut.length < 2 || brut.length > 90) continue;
      if (/^(Suivant|Précédent|Retour|Total|Rechercher|Ajouter|Annuler|Valider|Favoris)/i.test(brut)) continue;
      // Garde l'intitulé principal (1re partie lisible, ex. "Consult SNP (G + SNP)" -> "Consult SNP")
      const nom = brut.slice(0, 38);
      if (vus.has(nom)) continue;
      vus.add(nom);
      res.push({ nom, btn });
      if (res.length >= 16) break;
    }

    cacheFavorisDOM = res;
    return res.map((x) => x.nom);
  }

  function cliquerFavoriActes(nom) {
    detecterFavorisActes();
    const trouve = cacheFavorisDOM.find((x) => x.nom === nom)
      || cacheFavorisDOM.find((x) => x.nom.toLowerCase().includes(nom.toLowerCase()));
    if (trouve && trouve.btn?.isConnected) {
      cliquer(trouve.btn, true);
      return true;
    }
    // Secours : méthode boutonPlus par texte du libellé
    for (const libelle of chercher(nom)) {
      for (let ligne = libelle.parentElement; ligne && norm(ligne.textContent).length < 90; ligne = ligne.parentElement) {
        const avant = [...ligne.querySelectorAll('button, [role="button"], a')].filter(
          (b) => !b.contains(libelle) && b.compareDocumentPosition(libelle) & Node.DOCUMENT_POSITION_FOLLOWING
        );
        if (avant.length) { cliquer(avant[avant.length - 1], true); return true; }
      }
    }
    return false;
  }

  /* ---------- Miroir filtré, alertes/toasts, forçages, actes cotés & navigation ---------- */
  let miroir = false;
  let listeMiroir = [];
  let sigMiroir = '';
  let dernierMiroir = 0;
  let activite = Date.now();
  let bloqueeRaison = '';
  let cacheActesSaisisDOM = [];
  let cacheBtnViderSeance = null;

  const RE_ALERTE_TEXTE = /d[eé]j[aà]\s+[eé]t[eé]\s+factur[eé]|factur[eé]\s+plusieurs\s+fois|risque\s+d['’][eê]tre\s+rejet[eé]e|index\s+de\s+l['’]acte|est\s+invalide|impossible\s+de|for[cç]age|avertissement|rejet[eé]e|obligatoire/i;
  const RE_BOUTON_JUNK = /^(Imprimer|Actualiser|Nouveau favori|Rechercher|Aide|D[eé]connexion|Mon compte|Support|SESAM|Date de soins|Feuilles de soins|Patients|T[eé]l[eé]transmission|Comptabilit[eé]|Param[eè]tres|Accueil|Tableau de bord|Masquer|FSE)$/i;
  const RE_TP_OPTION = /^(Pas de tiers payant|Sur la part AMO|Sur la part AMC|G[eé]n[eé]rer une demande de remboursement)/i;
  const RE_NAV_PREC = /^Pr[eé]c[eé]dent/i;
  const RE_NAV_SUIV = /^(Suivant|S[eé]curisation|Valider|Enregistrer|Cr[eé]er|Continuer|OK|Lire la carte Vitale)/i;

  const estDansEnteteOuWidget = (el) => {
    if (el.closest('#copilote-stellair, #copilote-sumup-modal, header, nav, [class*="header"], [class*="navbar"], [class*="topbar"], [id*="intercom"], [class*="intercom"], [class*="chat-widget"]')) {
      return true;
    }
    if (!modaleOuverte()) {
      const r = el.getBoundingClientRect();
      if (r.top < 64 && r.height < 64) return true;
    }
    return false;
  };

  function lireAlertesPage() {
    const msgs = [];
    const vus = new Set();
    const ajouterMsg = (brut) => {
      const t = norm(brut).replace(/\s*[×✕]\s*$/, '').trim();
      if (t.length < 8 || t.length > 220) return;
      if (/^For[cç]age\(s\)\s+et\s+avertissement\(s\)$/i.test(t)) return;
      if (vus.has(t)) return;
      vus.add(t);
      msgs.push(t);
    };

    const sel = '[role="alert"], .alert, .error, .warning, .toast, [class*="toast"], [class*="snack"], [class*="warning"], [class*="alert"], [class*="error"], [class*="banner"], [class*="notif"]';
    for (const el of document.querySelectorAll(sel)) {
      if (el.closest('#copilote-stellair, #copilote-sumup-modal') || !visible(el)) continue;
      if ([...el.children].some((c) => visible(c) && RE_ALERTE_TEXTE.test(norm(c.textContent)) && norm(c.textContent).length >= 12)) continue;
      ajouterMsg(el.textContent);
    }

    // Secours : capte aussi les toasts orange/rouge sans classe .alert (ex. "L'acte VG a déjà été facturé...")
    for (const el of document.querySelectorAll('div, p, span, li, label')) {
      if (el.closest('#copilote-stellair, #copilote-sumup-modal') || !visible(el)) continue;
      if (el.children.length > 3) continue;
      const t = norm(el.textContent);
      if (t.length >= 16 && t.length <= 200 && RE_ALERTE_TEXTE.test(t)) {
        if (![...el.children].some((c) => RE_ALERTE_TEXTE.test(norm(c.textContent)))) {
          ajouterMsg(t);
        }
      }
    }
    return msgs.slice(0, 4);
  }

  // Cases de forçage NON cochées sur le récapitulatif ("Forçage(s) et avertissement(s)")
  function casesForcageNonCochees() {
    const nonCochees = [];
    for (const inp of document.querySelectorAll('input[type="checkbox"], [role="checkbox"]')) {
      if (inp.closest('#copilote-stellair, #copilote-sumup-modal') || !visible(inp) || inp.disabled) continue;
      const estCoche = Boolean(inp.checked || inp.getAttribute('aria-checked') === 'true');
      if (estCoche) continue;
      const cont = inp.closest('label') || inp.parentElement?.parentElement || inp.parentElement;
      const t = norm(cont?.textContent || '');
      if (RE_TP_OPTION.test(t)) continue;
      const dansForcage = RE_ALERTE_TEXTE.test(t)
        || Boolean(cont?.closest('section, div, form')?.textContent?.match(/For[cç]age\(s\)|Tout cocher/i));
      if (dansForcage && t.length >= 8) {
        nonCochees.push({ el: inp, texte: t.slice(0, 140) });
      }
    }
    return nonCochees;
  }

  // Lit les actes déjà cotés dans la carte Récapitulatif à gauche sur la page Actes (ex. VG 30.00 €, VRN 52.50 €)
  function lireActesSaisis() {
    cacheActesSaisisDOM = [];
    cacheBtnViderSeance = null;
    if (!present('Rechercher un favori')) return { actes: [], peutVider: false };

    const titreSeance = chercher(/^S[eé]ance du \d\d\/\d\d\/\d{4}/i)[0];
    if (!titreSeance) return { actes: [], peutVider: false };

    // Bouton × bleu dans l'en-tête "Séance du ..." pour vider la séance
    const barSeance = titreSeance.parentElement;
    if (barSeance) {
      const btnsBar = [...barSeance.querySelectorAll('button, a, [role="button"], svg, i')].filter((b) => visible(b) && !b.contains(titreSeance));
      if (btnsBar.length) cacheBtnViderSeance = cliquable(btnsBar[btnsBar.length - 1]);
    }

    let carte = titreSeance.parentElement;
    while (carte && carte !== document.body && !/TOTAL/i.test(carte.textContent || '')) carte = carte.parentElement;
    if (!carte) return { actes: [], peutVider: Boolean(cacheBtnViderSeance) };

    const lignes = [];
    const vus = new Set();
    for (const el of carte.querySelectorAll('tr, li, div')) {
      if (!visible(el)) continue;
      const t = norm(el.textContent);
      const m = t.match(/^([A-Z][A-Z0-9+ ]{0,10}?)\s+(\d+(?:[.,]\d{2}))\s*€$/);
      if (!m) continue;
      if (/^Total/i.test(m[1])) continue;
      // Évite de compter un parent contenant plusieurs lignes
      if ([...el.children].some((c) => /^\s*[A-Z][A-Z0-9+ ]{0,10}?\s+\d+[.,]\d{2}\s*€\s*$/.test(norm(c.textContent)))) continue;
      const r = el.getBoundingClientRect();
      const clePos = `${Math.round(r.top)}:${m[1]}:${m[2]}`;
      if (vus.has(clePos)) continue;
      vus.add(clePos);
      // Cherche l'icône poubelle (dernier contrôle cliquable à droite sur la ligne)
      const ctrls = [...el.querySelectorAll('button, a, [role="button"], svg, i, mat-icon, .fa-trash, [class*="trash"], [class*="delete"], [class*="remove"]')]
        .filter((x) => visible(x))
        .sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);
      const btnSuppr = ctrls.length ? cliquable(ctrls[ctrls.length - 1]) : null;
      lignes.push({ code: m[1].trim(), montant: m[2].replace('.', ',') + ' €', btnSuppr });
    }

    cacheActesSaisisDOM = lignes;
    return {
      actes: lignes.map((x, i) => ({ i, code: x.code, montant: x.montant, peutSupprimer: Boolean(x.btnSuppr) })),
      peutVider: Boolean(cacheBtnViderSeance),
    };
  }

  function trouverNavStellair() {
    const zone = modaleOuverte() || document.body;
    let btnPrec = null;
    let btnSuiv = null;

    const candidats = [];
    for (const el of zone.querySelectorAll('button, [role="button"], a[href], input[type="button"], input[type="submit"]')) {
      if (estDansEnteteOuWidget(el) || !visible(el) || el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
      const txt = norm(el.value || el.textContent);
      if (!txt || txt.length > 48) continue;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      candidats.push({ el, txt, top: r.top, left: r.left });
    }

    const precs = candidats.filter((c) => RE_NAV_PREC.test(c.txt)).sort((a, b) => b.top - a.top);
    if (precs.length) btnPrec = precs[0];

    const suivs = candidats.filter((c) => RE_NAV_SUIV.test(c.txt) && !/^Tout cocher$/i.test(c.txt)).sort((a, b) => b.top - a.top || b.left - a.left);
    if (suivs.length) btnSuiv = suivs[0];

    return {
      precedent: btnPrec ? { el: btnPrec.el, label: btnPrec.txt.replace(/\s+/g, ' ').slice(0, 32) } : null,
      suivant: btnSuiv ? { el: btnSuiv.el, label: btnSuiv.txt.replace(/\s+/g, ' ').slice(0, 32) } : null,
    };
  }

  function candidatsPage() {
    const res = [];
    const vus = new Set();
    const ajouter = (t, el, type, checked = false, group = 'form') => {
      const clean = norm(t).slice(0, 72);
      const k = `${type}:${group}:${clean}`;
      if (clean && !vus.has(k)) {
        vus.add(k);
        res.push({ t: clean, el, type, group, perso: type === 'perso', checked });
      }
    };

    const benefs = lignesBeneficiaires();
    for (const b of benefs) ajouter(b.texte, b.el, 'perso', false, 'perso');

    const mod = modaleOuverte();
    const zone = mod || document.body;
    const nav = trouverNavStellair();
    const navEls = new Set([nav.precedent?.el, nav.suivant?.el].filter(Boolean));

    // 1. Bouton « Tout cocher » prioritaire tout en haut si présent (Forçage récapitulatif)
    for (const el of zone.querySelectorAll('button, [role="button"], a')) {
      if (estDansEnteteOuWidget(el) || !visible(el) || el.disabled) continue;
      const txt = norm(el.textContent);
      if (/^Tout cocher$/i.test(txt)) ajouter(txt, el, 'btn', false, 'forcage');
    }

    // 2. Cases à cocher et radios métier visibles (groupées : forcage / form / tp)
    for (const inp of zone.querySelectorAll('input[type="checkbox"], input[type="radio"], [role="checkbox"], [role="radio"]')) {
      if (estDansEnteteOuWidget(inp) || !visible(inp) || inp.disabled) continue;
      const lbl = inp.closest('label') || inp.parentElement;
      let t = norm(lbl?.textContent || inp.getAttribute('aria-label') || '');
      if (!t || t.length < 2) {
        const next = inp.nextElementSibling;
        if (next) t = norm(next.textContent);
      }
      if (!t || t.length > 140) continue;
      const isChecked = Boolean(inp.checked || inp.getAttribute('aria-checked') === 'true');
      let group = 'form';
      if (RE_TP_OPTION.test(t)) group = 'tp';
      else if (RE_ALERTE_TEXTE.test(t) || Boolean(lbl?.closest('section, div')?.textContent?.match(/For[cç]age\(s\)|Tout cocher/i))) {
        group = 'forcage';
      }
      ajouter(t, lbl || inp, 'check', isChecked, group);
    }

    // 3. Boutons métier utiles (modale, forçage, actions clés — JAMAIS la barre du haut ni Imprimer/Actualiser/emoji)
    const boutons = [];
    for (const el of zone.querySelectorAll('button, [role="button"], a[href], input[type="button"], input[type="submit"]')) {
      if (estDansEnteteOuWidget(el) || navEls.has(el) || !visible(el) || el.disabled) continue;
      const txt = norm(el.value || el.textContent);
      if (txt.length < 2 || txt.length > 56) continue;
      if (!/[A-Za-zÀ-ÿ0-9]{2,}/.test(txt)) continue; // exclut boutons emoji / icône pure
      if (RE_BOUTON_JUNK.test(txt)) continue;
      if (RE_NAV_PREC.test(txt) || RE_NAV_SUIV.test(txt) || /^Tout cocher$/i.test(txt)) continue;
      // Hors modale, ne garde que les vrais boutons métier (jamais les liens de menu/table/favoris déjà gérés)
      if (!mod && !/^(Ajouter un r[eè]glement|Forcer|Annuler|Oui|Non|Modifier|Supprimer|S[eé]lectionner|Choisir|Confirmer|Fermer|Ignorer|Passer|Retour|R[eé]essayer)/i.test(txt)) {
        continue;
      }
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) boutons.push({ el, txt, top: r.top });
    }
    boutons.sort((a, b) => b.top - a.top);
    for (const { el, txt } of boutons) {
      ajouter(txt, el, 'btn', false, mod ? 'modal' : 'action');
    }
    return res.slice(0, 18);
  }

  function rafraichirMiroir(force) {
    dernierMiroir = Date.now();
    listeMiroir = candidatsPage();
    const sig = listeMiroir.map((x) => `${x.type}:${x.t}:${x.checked ? 1 : 0}`).join('|');
    if (force || sig !== sigMiroir) { sigMiroir = sig; dessiner(); }
  }
  function montrerMiroir(raison = '') {
    miroir = true;
    if (raison) bloqueeRaison = raison;
    rafraichirMiroir(true);
  }

  // Attente réactive par MutationObserver : ne subit PAS le bridage 1 s des timers Firefox en onglet arrière-plan !
  function attendre(fn, ms) {
    return new Promise((resolve, reject) => {
      const check = () => {
        try {
          verifierPause();
          const r = fn();
          if (r) { cleanup(); resolve(r); return true; }
          if (Date.now() >= fin) { cleanup(); resolve(null); return true; }
          return false;
        } catch (e) {
          cleanup();
          reject(e);
          return true;
        }
      };
      const fin = Date.now() + ms;
      let obs = null;
      let timer = null;
      const cleanup = () => {
        if (obs) { obs.disconnect(); obs = null; }
        if (timer) { clearInterval(timer); timer = null; }
      };
      if (check()) return;
      obs = new MutationObserver(() => check());
      obs.observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
      timer = setInterval(check, 100);
    });
  }

  let etapeEnCours = null;
  let forcerSuivantActes = false;

  const pageChangee = () => !etapeEnCours.detecte()
    || ETAPES.some((e) => e !== etapeEnCours && !flux.faits.includes(e.nom) && e.detecte());

  async function suivant(re = /^Suivant/, verifier = true) {
    for (let essai = 0; essai < 4; essai++) {
      const bouton = await attendre(() => {
        const el = plusBas(chercher(re));
        const b = el && cliquable(el);
        return b && !b.disabled && b.getAttribute('aria-disabled') !== 'true' ? b : null;
      }, 8000);
      if (!bouton) stop('Bouton « Suivant » introuvable ou grisé');
      cliquer(bouton);
      if (!verifier || !etapeEnCours) return;
      if (await attendre(pageChangee, 5000)) {
        // Vérifie 250 ms plus tard que la page n'a pas été ré-affichée par un rechargement ADRi
        await pause(250);
        if (pageChangee()) return;
      }
      afficher(`FSE : ${etapeEnCours.nom}, nouvel essai…`);
    }
    stop('La page ne passe pas à la suite : clique Suivant à la main');
  }

  /* ---------- Lectures structurées (Identité + DDN + montants + actes) ---------- */
  function totalActes(texte = document.body.innerText) {
    if (!/Total (des )?actes/i.test(texte)) return null;
    const montants = [...texte.matchAll(/Total (?:des )?actes[^\d]{0,40}?(\d[\d\s]*[.,]\d{2})/gi)]
      .map((m) => parseFloat(m[1].replace(/\s/g, '').replace(',', '.')));
    return Math.max(0, ...montants);
  }

  const montantPatient = (texte) => {
    const m = texte.match(/À payer par le patient\s*([\d.,]+)\s*€/);
    return m ? parseFloat(m[1].replace(',', '.')) : null;
  };

  const euros = (texte, libelle) => {
    const m = texte.match(new RegExp(libelle + '\\s*([\\d.,]+)\\s*€'));
    return m ? m[1].replace('.', ',') + ' €' : '?';
  };

  function lireActes(texte) {
    const zone = texte.split(/Prestations/)[1]?.split(/Détails facture/)[0] || '';
    return [...zone.matchAll(/Le \d\d\/\d\d\/\d{4}\s+([A-Z][A-Z0-9]*)\s*(?:\[([A-Z0-9, ]+)\])?\s+([\d.,]+)\s*€/g)]
      .map((m) => ({
        code: m[1],
        modificateurs: m[2] ? m[2].split(/[, ]+/).filter(Boolean) : [],
        montant: parseFloat(m[3].replace(',', '.')),
      }));
  }

  const libelleActes = (actes) => (actes || [])
    .map((a) => a.code + (a.modificateurs?.length ? ` [${a.modificateurs.join(',')}]` : ''))
    .join(' + ');

  function lireMotifRecap(texte) {
    const t = texte || '';
    const trouves = new Set();
    if (/soins en rapport avec une ALD|exon[eé]ration\s*:?\s*ALD\b/i.test(t)) trouves.add('ALD');
    if (/\b(C2S|CSS)\b|compl[eé]mentaire sant[eé] solidaire/i.test(t)) trouves.add('C2S');
    if (/\bAME\b|aide m[eé]dicale d['’][eé]tat/i.test(t)) trouves.add('AME');
    if (/accident (?:du|de) travail|maladie professionnelle|\bAT\/MP\b/i.test(t)) trouves.add('AT');
    if (/assurance maternit[eé]|exon[eé]ration\s*:?\s*maternit[eé]/i.test(t)) trouves.add('MAT');
    // Détecte une vraie valeur d'exonération (jamais le simple titre de rubrique « Exonération » suivi de « Aucune / Pas d'exonération / Non »)
    const mExo = t.match(/exon[eé]ration(?:\s+du\s+ticket\s+mod[eé]rateur)?\s*[:\-]\s*([^\n]{2,80})/i);
    if (mExo && !/^(aucun|pas d|non\b|sans\b|0\b|n[eé]ant)/i.test(norm(mExo[1]))) {
      const val = norm(mExo[1]);
      if (/ALD/i.test(val)) trouves.add('ALD');
      else if (/maternit/i.test(val)) trouves.add('MAT');
      else if (/accident.*travail|maladie prof|\bAT\b/i.test(val)) trouves.add('AT');
      else trouves.add('EXO');
    }
    if (/\b(invalidit[eé]|pension(?:n[eé])?|art(?:icle)?\.?\s*115|soins particuliers exon[eé]r[eé]s|victime d['’]attentat|fsv|aspa)\b/i.test(t)) {
      trouves.add('EXO');
    }
    return [...trouves].join('+');
  }

  // Lit la nature de prise en charge / exonération cochée sur la page « Prise en charge »
  function lirePriseEnChargeSelectionnee() {
    if (!present('Nature de prise en charge')) return '';
    const trouves = new Set();
    const textesCoches = [];
    for (const inp of document.querySelectorAll('input[type="radio"]:checked, input[type="checkbox"]:checked, [role="radio"][aria-checked="true"]')) {
      if (inp.closest('#copilote-stellair, #copilote-sumup-modal') || !visible(inp)) continue;
      const lbl = inp.closest('label') || inp.parentElement;
      const t = norm(lbl?.textContent || '');
      if (t && t.length < 120) textesCoches.push(t);
    }
    for (const sel of document.querySelectorAll('select')) {
      if (sel.closest('#copilote-stellair, #copilote-sumup-modal') || !visible(sel)) continue;
      const t = norm(sel.selectedOptions?.[0]?.textContent || '');
      if (t) textesCoches.push(t);
    }
    const joint = textesCoches.join(' | ');
    if (/accident (?:du|de) travail|maladie professionnelle|\bAT\/MP\b|\bAT\b/i.test(joint)) trouves.add('AT');
    if (/maternit[eé]/i.test(joint)) trouves.add('MAT');
    if (/\bALD\b/i.test(joint)) trouves.add('ALD');
    if (/(exon[eé]r|invalidit[eé]|pension|art(?:icle)?\.?\s*115|soins particuliers)/i.test(joint)
      && !/pas d['’]exon[eé]ration|sans exon[eé]ration|aucune exon[eé]ration/i.test(joint)) {
      trouves.add('EXO');
    }
    return [...trouves].join('+');
  }

  function lireRecap(texte) {
    return {
      mode: norm((texte.match(/Facturation - ([^\n]+)/) || [])[1]),
      total: euros(texte, 'Total facture'),
      amo: euros(texte, 'Part AMO'),
      amc: euros(texte, 'Part AMC'),
      patient: euros(texte, 'À payer par le patient'),
      actes: lireActes(texte),
      motifRecap: lireMotifRecap(texte),
    };
  }

  const estNomValide = (s) => {
    const t = norm(s);
    return t.length >= 3 && t.length <= 60
      && !/\d{2}\/\d{2}\/\d{4}/.test(t)
      && !/^(Stellair|Prise en charge|Parcours|Supports de droits|Carte Vitale|Droits en ligne|Feuille de soins|Facturation)/i.test(t);
  };

  const RE_QUOTA_SNP = /acte\s+SNP\s+a\s+d[eé]j[àa]\s+[eé]t[eé]\s+factur[eé]\s+20\s+fois/i;
  const quotaSnpDetecte = () => RE_QUOTA_SNP.test(document.body?.innerText || '')
    || lireAlertesPage().some((a) => RE_QUOTA_SNP.test(a));

  function retirerActeSnp() {
    if (!present('Rechercher un favori')) return false;
    const saisis = lireActesSaisis();
    const snp = (saisis.actes || []).find((a) => /\bSNP\b/i.test(a.texte || a.code || ''));
    if (snp?.btnDel) {
      cliquer(snp.btnDel, true);
      bloqueeRaison = '';
      afficher('SNP retiré — choisis la cotation adaptée');
      setTimeout(() => publierEtatLive(true), 300);
      return true;
    }
    if (saisis.btnVider) {
      cliquer(saisis.btnVider, true);
      bloqueeRaison = '';
      afficher('Séance vidée — choisis la cotation adaptée');
      setTimeout(() => publierEtatLive(true), 300);
      return true;
    }
    return false;
  }

  async function retourAuxActesPourSnp() {
    for (let i = 0; i < 3; i++) {
      if (present('Rechercher un favori')) {
        retirerActeSnp();
        return;
      }
      const nav = trouverNavStellair();
      if (!nav.precedent?.el) break;
      cliquer(cliquable(nav.precedent.el), true);
      await pause(450);
    }
    if (present('Rechercher un favori')) retirerActeSnp();
    dessiner();
  }

  function lireIdentitePatient() {
    if (lignesBeneficiaires().length >= 2) return { nom: '', ddn: '' };

    const RE_BADGE_SEUL = /^(?:ALD|C2S|CSS|AME|AT|MP|EXO|CMU|ACS|PUMA|MAT|MATERNIT[EÉ]|INVALIDIT[EÉ]|PENSION)(?:\s*[\/·,+| -]\s*(?:ALD|C2S|CSS|AME|AT|MP|EXO|CMU|ACS|PUMA|MAT))*$/i;
    const candidats = [];
    for (const el of document.body.querySelectorAll('*')) {
      if (el.closest('#copilote-stellair, #copilote-sumup-modal') || !visible(el)) continue;
      const t = norm(el.textContent);
      if (t.length > 80) continue;
      const m = t.match(RE_AGE_DDN);
      if (!m) continue;
      if ([...el.children].some((c) => RE_AGE_DDN.test(norm(c.textContent)))) continue;
      const r = el.getBoundingClientRect();
      candidats.push({ el, ddn: m[1], score: r.top + r.left });
    }

    if (candidats.length) {
      candidats.sort((a, b) => a.score - b.score);
      const cible = candidats[0];
      let nom = '';
      for (let p = cible.el.parentElement, h = 0; p && h < 4 && !nom; p = p.parentElement, h++) {
        const lignes = (p.innerText || '').split('\n').map(norm).filter(Boolean);
        const idx = lignes.findIndex((l) => l.includes(cible.ddn));
        for (let j = idx - 1; j >= 0 && j >= idx - 3; j--) {
          const cand = lignes[j].replace(/\s+(?:ALD|C2S|CSS|AME|AT|MP|EXO|CMU)\b/gi, '').trim();
          if (!cand || RE_BADGE_SEUL.test(lignes[j]) || RE_BADGE_SEUL.test(cand)) continue;
          if (estNomValide(cand)) { nom = cand; break; }
        }
      }
      return { nom, ddn: cible.ddn };
    }

    const mGlobal = (document.body.innerText || '').match(RE_AGE_DDN);
    if (mGlobal) return { nom: '', ddn: mGlobal[1] };

    return { nom: '', ddn: '' };
  }

  const RE_MOTIFS_TOKENS = /\b(ALD|C2S|CSS|EXO|AT|MP|AME|CMU|ACS|PUMA|MAT|MATERNIT[EÉ]|INVALIDIT[EÉ]|PENSION)\b/gi;
  let motifActuel = '';
  let ddnActuelle = '';
  let nomActuel = '';

  // Reconnaît aussi les pastilles combinées ex. « ALD / C2S », « C2S · ALD » dans l'en-tête patient
  function lireMotifs() {
    const trouves = new Set();
    for (const e of document.querySelectorAll('body *')) {
      if (e.children.length > 0 || e.closest('#copilote-stellair, #copilote-sumup-modal') || !visible(e) || e.closest('label')) continue;
      const t = norm(e.textContent);
      if (!t || t.length > 26) continue;
      const ctx = e.parentElement?.parentElement?.textContent || '';
      if (!/\(\d\d\/\d\d\/\d{4}\)/.test(ctx) && !/Supports de droits/i.test(ctx)) continue;
      for (const m of t.matchAll(RE_MOTIFS_TOKENS)) trouves.add(m[1].toUpperCase());
    }
    return [...trouves].join('+');
  }

  // Trouve la vraie case radio « ALD » (droits ADRi/CV actifs) dans le formulaire Prise en charge / Exonération
  function trouverOptionRadioALD(inclureAttestation = false) {
    const estDansForm = (el) => {
      if (el.closest('label')) return true;
      const p = el.parentElement;
      if (p && p.querySelector('input[type="radio"], [role="radio"], input[type="checkbox"]')) return true;
      const pp = p?.parentElement;
      if (pp && pp.querySelector('input[type="radio"], [role="radio"]') && norm(pp.textContent).length < 60) return true;
      return false;
    };
    const exacts = chercher(/^ALD$/i).filter(estDansForm);
    if (exacts.length) return plusBas(exacts);
    if (inclureAttestation) {
      const att = chercher(/^ALD sur attestation$/i).filter(estDansForm);
      if (att.length) return plusBas(att);
    }
    return null;
  }

  const chargementEnCours = () => !![...document.querySelectorAll('[role="progressbar"], .spinner, .loading, [class*="spinner"], [class*="loader"]')]
    .find((e) => !e.closest('#copilote-stellair, #copilote-sumup-modal') && visible(e));

  /* ---------- État résumé & publication temps réel vers Somelog ---------- */
  let cb = 0;
  try { cb = parseFloat(sessionStorage.getItem(CLE_CB)) || 0; } catch { /* rien */ }
  function fixerCb(m) {
    cb = m;
    try { sessionStorage.setItem(CLE_CB, String(m)); } catch { /* rien */ }
    dessiner();
  }

  let resume = {};
  try { resume = JSON.parse(sessionStorage.getItem(CLE_RESUME)) || {}; } catch { /* rien */ }

  function noter(champs, neuf = false) {
    const base = neuf ? {} : resume;
    const propre = { ...base, ...champs };
    delete propre.texteCotation;
    delete propre.texteRecap;
    if (!propre.id && (propre.t || propre.pret || propre.ddn)) {
      propre.id = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    }
    resume = propre;
    try { sessionStorage.setItem(CLE_RESUME, JSON.stringify(resume)); } catch { /* rien */ }
    GM_setValue(CLE_PONT_GM, resume);
    dessiner();
  }

  function etapeVisibleActuelle() {
    if (present('Rechercher un favori')) return 'actes';
    if (present(/^Facturation - /)) return 'récapitulatif';
    if (finVisible()) return 'fin';
    if (present(/^Reste à payer patient/)) return 'règlement';
    if (present('Nature de prise en charge')) return 'prise en charge';
    if (present('Contexte du parcours de soins')) return 'parcours';
    if (present('Informations de la mutuelle')) return 'mutuelle';
    if (present('Feuille de soins électronique') && present('Créer')) return 'fse';
    if (lignesBeneficiaires().length >= 1) return 'bénéficiaire';
    if (present('Lire la carte Vitale')) return 'accueil';
    return etapeEnCours?.nom || '';
  }

  /* ---------- Gestion du popup « Acte IK » sur la page Actes facturés ---------- */
  function trouverPopupIk() {
    const titres = chercher(/^Acte IK$/i);
    for (const t of titres) {
      const mod = t.closest('[role="dialog"], .modal, .modal-dialog, .mat-dialog-container, .p-dialog, .cdk-overlay-pane')
        || t.parentElement?.parentElement;
      if (mod && visible(mod)) return mod;
    }
    return null;
  }

  function remplirEtValiderIk(valeur) {
    const mod = trouverPopupIk();
    if (!mod) return false;
    // Le 0 est déjà saisi par défaut dans Stellair : on ne touche au champ Nombre que si IK > 0
    if (valeur > 0) {
      const champ = [...mod.querySelectorAll('input')].find((i) => visible(i) && i.type !== 'checkbox' && i.type !== 'radio');
      if (champ) {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        if (setter) setter.call(champ, String(valeur));
        else champ.value = String(valeur);
        for (const ev of ['input', 'change', 'blur']) champ.dispatchEvent(new Event(ev, { bubbles: true }));
      }
    }
    const bVal = [...mod.querySelectorAll('button, a, [role="button"]')].find((b) => visible(b) && /^Valider$/i.test(norm(b.textContent)));
    if (bVal) { cliquer(bVal, true); return true; }
    return false;
  }

  function annulerPopupIk() {
    const mod = trouverPopupIk();
    if (!mod) return false;
    const bAnn = [...mod.querySelectorAll('button, a, [role="button"]')].find((b) => visible(b) && /^Annuler$/i.test(norm(b.textContent)));
    if (bAnn) { cliquer(bAnn, true); return true; }
    return false;
  }

  /* ---------- Intégration SumUp Solo (Cloud API : envoi, suivi temps réel, relance & manuel) ---------- */
  let sumupEtat = { statut: 'inactif', montant: 0, detail: '', clientTxId: '', foreignId: '', t: 0 };
  try {
    const savedSu = JSON.parse(sessionStorage.getItem(CLE_SUMUP_ETAT) || 'null');
    if (savedSu && savedSu.t && Date.now() - savedSu.t < 20 * 60 * 1000) sumupEtat = savedSu;
  } catch { /* rien */ }

  let sumupEnvoiEnCours = false;
  let sumupPollToken = 0;

  const getSumUpVal = (nom) => GM_getValue(nom, '') || GM_getValue(`sumup_${nom}`, '');
  const setSumUpVal = (nom, val) => { GM_setValue(nom, val); };

  const sumupConnecte = () => Boolean(
    getSumUpVal('cleApi')
    && getSumUpVal('codeMarchand')
    && getSumUpVal('lecteur')
  );

  function resetSumupEtat() {
    sumupPollToken++;
    sumupEtat = { statut: 'inactif', montant: 0, detail: '', clientTxId: '', foreignId: '', t: 0 };
    try { sessionStorage.removeItem(CLE_SUMUP_ETAT); } catch { /* rien */ }
  }

  function majSumupEtat(champs) {
    sumupEtat = { ...sumupEtat, ...champs, t: Date.now() };
    try { sessionStorage.setItem(CLE_SUMUP_ETAT, JSON.stringify(sumupEtat)); } catch { /* rien */ }
    dessiner();
  }

  function reglageSumUp(nom, question, forcer = false) {
    let v = forcer ? '' : getSumUpVal(nom);
    if (!v) {
      const def = getSumUpVal(nom);
      v = norm(window.prompt(question, def) || '');
      if (!v) throw new Error(`réglage « ${nom} » manquant`);
      setSumUpVal(nom, v);
    }
    return v;
  }

  function sumupReq(url, corps = null, methodForce = null) {
    const cle = getSumUpVal('cleApi');
    if (!cle) return Promise.reject(new Error('Clé API SumUp manquante'));
    const method = methodForce || (corps ? 'POST' : 'GET');
    return new Promise((ok, ko) => {
      if (typeof GM_xmlhttpRequest !== 'function') return ko(new Error('GM_xmlhttpRequest indisponible'));
      GM_xmlhttpRequest({
        method,
        url,
        headers: { Authorization: 'Bearer ' + cle, 'Content-Type': 'application/json' },
        data: corps ? JSON.stringify(corps) : undefined,
        timeout: 15000,
        onload: (r) => {
          if (r.status >= 200 && r.status < 300) {
            try { ok(JSON.parse(r.responseText || '{}')); } catch { ok({}); }
          } else {
            ko(Object.assign(new Error(`SumUp ${r.status} : ${(r.responseText || '').slice(0, 140)}`), { status: r.status }));
          }
        },
        onerror: () => ko(new Error('SumUp injoignable (réseau)')),
        ontimeout: () => ko(new Error('SumUp ne répond pas (timeout)')),
      });
    });
  }

  function sumupMerchantUrl(versionApi, chemin) {
    const marchand = getSumUpVal('codeMarchand');
    return `https://api.sumup.com/${versionApi}/merchants/${encodeURIComponent(marchand)}${chemin}`;
  }

  function lireLecteursCache() {
    try {
      const arr = GM_getValue('sumup_lecteurs_cache', []);
      return Array.isArray(arr) ? arr : [];
    } catch { return []; }
  }
  function sauverLecteursCache(arr) {
    try { GM_setValue('sumup_lecteurs_cache', arr); } catch { /* rien */ }
  }

  async function chargerLecteursSumUp() {
    const rep = await sumupReq(sumupMerchantUrl('v0.1', '/readers'));
    const items = (rep?.items || []).map((r) => ({
      id: r.id,
      name: r.name || 'Solo',
      status: r.status || 'unknown',
    }));
    sauverLecteursCache(items);
    const actuel = getSumUpVal('lecteur');
    const paired = items.filter((r) => r.status === 'paired');
    if (actuel) {
      const match = items.find((r) => r.id === actuel);
      if (match) setSumUpVal('lecteur_nom', match.name);
    } else if (paired.length === 1) {
      setSumUpVal('lecteur', paired[0].id);
      setSumUpVal('lecteur_nom', paired[0].name);
    }
    return items;
  }

  function exporterConfigSumUp() {
    const data = {
      type: 'copilote-sumup-config-v1',
      cleApi: getSumUpVal('cleApi'),
      codeMarchand: getSumUpVal('codeMarchand'),
      cleAffiliee: getSumUpVal('cleAffiliee'),
      appId: getSumUpVal('appId'),
      lecteur: getSumUpVal('lecteur'),
      lecteur_nom: getSumUpVal('lecteur_nom'),
      lecteurs: lireLecteursCache(),
      exportDate: new Date().toISOString(),
    };
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'sumup-config-prive.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1500);
  }

  function ouvrirModalConfigSumUp() {
    document.getElementById('copilote-sumup-modal')?.remove();

    const fond = document.createElement('div');
    fond.id = 'copilote-sumup-modal';
    fond.style.cssText = 'position:fixed;inset:0;z-index:2147483640;background:rgba(15,23,42,.55);display:flex;align-items:center;justify-content:center;padding:12px;font:13px/1.35 system-ui,sans-serif;color:#1d2a3a';

    const carte = document.createElement('div');
    carte.style.cssText = 'width:min(96vw,440px);max-height:90vh;overflow-y:auto;background:#fff;border-radius:14px;border:2px solid #2e9678;box-shadow:0 16px 40px rgba(0,0,0,.3);padding:14px;display:flex;flex-direction:column;gap:12px';

    const fermer = () => { fond.remove(); dessiner(); };
    fond.addEventListener('click', (e) => { if (e.target === fond) fermer(); });

    // En-tête
    const hdr = document.createElement('div');
    hdr.style.cssText = 'display:flex;justify-content:space-between;align-items:center;font-weight:700;font-size:15px;color:#1a6d3c';
    hdr.append('💳 Configuration SumUp Solo', bouton('✕', 'border:0;background:#f1f5f9;color:#334;border-radius:8px;padding:4px 9px;cursor:pointer;font-size:14px;font-weight:700', fermer));

    const statutBox = document.createElement('div');
    statutBox.style.cssText = 'padding:7px 10px;border-radius:8px;font-size:12px;font-weight:600;display:none;white-space:pre-line';
    const setStatut = (txt, type = 'info') => {
      statutBox.style.display = 'block';
      statutBox.textContent = txt;
      if (type === 'ok') { statutBox.style.background = '#dcfce7'; statutBox.style.color = '#14532d'; statutBox.style.border = '1px solid #86efac'; }
      else if (type === 'err') { statutBox.style.background = '#fdeaea'; statutBox.style.color = '#9c1c1c'; statutBox.style.border = '1px solid #f5b5b5'; }
      else { statutBox.style.background = '#eef6ff'; statutBox.style.color = '#1d4e89'; statutBox.style.border = '1px solid #bfdbfe'; }
    };

    // --- ÉTAPE 1 : COMPTE SUMUP DU CABINET ---
    const sec1 = document.createElement('div');
    sec1.style.cssText = 'padding:10px;border-radius:10px;background:#f8fafc;border:1px solid #e2e8f0;display:flex;flex-direction:column;gap:8px';
    const t1 = document.createElement('div');
    t1.style.cssText = 'font-weight:700;color:#0f172a;font-size:13px';
    t1.textContent = '1. Compte de paiement SumUp (une seule fois)';

    const mkChamp = (label, prefixe, placeholder, valeurInit, aide, masque = false) => {
      const wrap = document.createElement('div');
      wrap.style.cssText = 'display:flex;flex-direction:column;gap:3px';
      const top = document.createElement('div');
      top.style.cssText = 'display:flex;justify-content:space-between;align-items:center;font-size:12px;font-weight:600;color:#334155';
      const lbl = document.createElement('span');
      lbl.innerHTML = `${label} <span style="font-weight:400;color:#64748b">(${prefixe})</span>`;
      top.append(lbl);

      const inp = document.createElement('input');
      inp.type = masque ? 'password' : 'text';
      inp.value = valeurInit || '';
      inp.placeholder = placeholder;
      inp.autocomplete = 'off';
      inp.style.cssText = 'width:100%;box-sizing:border-box;padding:7px 9px;border:1px solid #cbd5e1;border-radius:7px;font:12px/1.2 monospace;background:#fff;color:#0f172a';

      if (masque) {
        const bVoir = bouton('👁', 'border:0;background:transparent;cursor:pointer;font-size:12px;padding:0 4px', () => {
          inp.type = inp.type === 'password' ? 'text' : 'password';
        });
        bVoir.title = 'Afficher / masquer';
        top.append(bVoir);
      }
      wrap.append(top, inp);
      if (aide) {
        const det = document.createElement('details');
        det.style.cssText = 'font-size:11px;color:#475569';
        const sum = document.createElement('summary');
        sum.textContent = 'Où trouver cette valeur ?';
        sum.style.cssText = 'cursor:pointer;color:#2563eb;user-select:none';
        const p = document.createElement('div');
        p.style.cssText = 'margin-top:3px;padding:5px 7px;background:#fff;border-radius:6px;border:1px solid #e2e8f0';
        p.textContent = aide;
        det.append(sum, p);
        wrap.append(det);
      }
      return { wrap, inp };
    };

    const fApi = mkChamp(
      'Clé API secrète', 'commence par sup_sk_', 'sup_sk_...', getSumUpVal('cleApi'),
      'Portail développeur SumUp (developer.sumup.com) → API Keys → Create API key. Commence toujours par « sup_sk_ ».',
      true
    );
    const fMarchand = mkChamp(
      'Code marchand', 'commence par M', 'MABCDEF12', getSumUpVal('codeMarchand'),
      'Tableau de bord SumUp (me.sumup.com) → Profil / Compte → Code marchand (environ 9 caractères commençant par M).'
    );
    const fAff = mkChamp(
      'Clé affiliée', 'commence par sup_afk_', 'sup_afk_...', getSumUpVal('cleAffiliee'),
      'Portail développeur SumUp → Affiliate Keys → clé générée pour l’appairage Solo. Commence toujours par « sup_afk_ ».',
      true
    );
    const fApp = mkChamp(
      'Nom d’application (App ID)', 'texte libre, PAS sup_', 'ex. stellair-fse-rapide', getSumUpVal('appId'),
      'Le nom d’application (Application ID) affiché juste à côté de ta clé affiliée sup_afk_ dans Affiliate Keys (ex. stellair-fse-rapide ou ovh.fiouf...).'
    );

    const bVerif = bouton('✔ Enregistrer & vérifier le compte', 'padding:8px;border:0;border-radius:8px;background:#2e9678;color:#fff;font-weight:700;cursor:pointer', async () => {
      const cleApi = norm(fApi.inp.value);
      const codeMarchand = norm(fMarchand.inp.value).toUpperCase();
      const cleAffiliee = norm(fAff.inp.value);
      const appId = norm(fApp.inp.value);

      if (!cleApi || !codeMarchand) return setStatut('⚠ Renseigne au minimum la Clé API (sup_sk_…) et le Code marchand (M…).', 'err');
      if (cleApi.startsWith('sup_afk_')) return setStatut('⚠ Tu as mis la clé affiliée (sup_afk_) dans le champ Clé API : inverse les deux !', 'err');
      if (cleAffiliee && cleAffiliee.startsWith('sup_sk_')) return setStatut('⚠ Tu as mis la clé API (sup_sk_) dans le champ Clé affiliée : inverse les deux !', 'err');
      if (appId && appId.startsWith('sup_')) return setStatut('⚠ Le Nom d’application (App ID) est un texte libre (ex. stellair-fse-rapide), pas une clé sup_…', 'err');

      setSumUpVal('cleApi', cleApi);
      setSumUpVal('codeMarchand', codeMarchand);
      setSumUpVal('cleAffiliee', cleAffiliee);
      setSumUpVal('appId', appId);

      setStatut('⏳ Vérification du compte auprès de SumUp…', 'info');
      try {
        const items = await chargerLecteursSumUp();
        remplirListeLecteurs(items);
        const nbPaired = items.filter((r) => r.status === 'paired').length;
        setStatut(`✅ Compte SumUp vérifié ! (${nbPaired} lecteur(s) associé(s) trouvé(s))`, 'ok');
      } catch (e) {
        setStatut(`❌ Vérification échouée : ${e.message}`, 'err');
      }
    });

    sec1.append(t1, fApi.wrap, fMarchand.wrap, fAff.wrap, fApp.wrap, bVerif);

    // --- ÉTAPE 2 : LECTEURS SUMUP SOLO (LISTE DÉROULANTE + AJOUT PAR CODE) ---
    const sec2 = document.createElement('div');
    sec2.style.cssText = 'padding:10px;border-radius:10px;background:#f8fafc;border:1px solid #e2e8f0;display:flex;flex-direction:column;gap:8px';
    const t2 = document.createElement('div');
    t2.style.cssText = 'font-weight:700;color:#0f172a;font-size:13px';
    t2.textContent = '2. Lecteur SumUp Solo actif';

    const selLecteur = document.createElement('select');
    selLecteur.style.cssText = 'width:100%;padding:7px 9px;border:1px solid #cbd5e1;border-radius:7px;background:#fff;font-size:12px;color:#0f172a';
    selLecteur.onchange = () => {
      const opt = selLecteur.selectedOptions[0];
      if (!opt || !opt.value) return;
      setSumUpVal('lecteur', opt.value);
      setSumUpVal('lecteur_nom', opt.dataset.nom || opt.textContent);
      majSumupEtat({ statut: 'pret', detail: `Solo « ${getSumUpVal('lecteur_nom')} » actif` });
      setStatut(`✅ Lecteur actif : ${getSumUpVal('lecteur_nom')}`, 'ok');
    };

    const remplirListeLecteurs = (items) => {
      selLecteur.replaceChildren();
      const actuel = getSumUpVal('lecteur');
      if (!items.length) {
        const o = document.createElement('option');
        o.value = '';
        o.textContent = '— Aucun lecteur associé (associe un Solo ci-dessous) —';
        selLecteur.append(o);
        return;
      }
      for (const r of items) {
        const o = document.createElement('option');
        o.value = r.id;
        o.dataset.nom = r.name || 'Solo';
        o.textContent = `${r.name || 'Solo'} (${r.status === 'paired' ? 'associé' : r.status}) — ${r.id.slice(-6)}`;
        if (r.id === actuel) o.selected = true;
        selLecteur.append(o);
      }
      if (!actuel && items[0]) {
        setSumUpVal('lecteur', items[0].id);
        setSumUpVal('lecteur_nom', items[0].name || 'Solo');
      }
    };
    remplirListeLecteurs(lireLecteursCache());

    const rowL = document.createElement('div');
    rowL.style.cssText = 'display:flex;gap:6px';
    const bRefresh = bouton('↻ Actualiser', 'flex:1;padding:6px;border:1px solid #cbd5e1;border-radius:7px;background:#fff;color:#1e293b;font-size:12px;font-weight:600;cursor:pointer', async () => {
      setStatut('⏳ Chargement des lecteurs…', 'info');
      try {
        const items = await chargerLecteursSumUp();
        remplirListeLecteurs(items);
        setStatut(`✅ ${items.length} lecteur(s) chargé(s)`, 'ok');
      } catch (e) { setStatut(`❌ ${e.message}`, 'err'); }
    });
    const bDelLect = bouton('🗑 Supprimer ce lecteur', 'flex:1;padding:6px;border:1px solid #f5b5b5;border-radius:7px;background:#fdeaea;color:#9c1c1c;font-size:12px;font-weight:600;cursor:pointer', async () => {
      const id = selLecteur.value;
      if (!id) return;
      const nom = selLecteur.selectedOptions[0]?.dataset.nom || id;
      if (!window.confirm(`Supprimer le lecteur « ${nom} » de ton compte SumUp ?`)) return;
      try {
        await sumupReq(sumupMerchantUrl('v0.1', `/readers/${encodeURIComponent(id)}`), null, 'DELETE');
        if (getSumUpVal('lecteur') === id) { setSumUpVal('lecteur', ''); setSumUpVal('lecteur_nom', ''); }
        const items = await chargerLecteursSumUp();
        remplirListeLecteurs(items);
        setStatut(`✔ Lecteur « ${nom} » supprimé`, 'ok');
      } catch (e) { setStatut(`❌ ${e.message}`, 'err'); }
    });
    rowL.append(bRefresh, bDelLect);

    // Sous-bloc : Associer un nouveau Solo avec son code
    const addBox = document.createElement('div');
    addBox.style.cssText = 'margin-top:4px;padding-top:8px;border-top:1px dashed #cbd5e1;display:flex;flex-direction:column;gap:6px';
    const addT = document.createElement('div');
    addT.style.cssText = 'font-size:12px;font-weight:700;color:#1d4e89';
    addT.textContent = '➕ Associer un nouveau Solo (Connexions → API → Connecter)';
    const addRow = document.createElement('div');
    addRow.style.cssText = 'display:flex;gap:6px';
    const inpCode = document.createElement('input');
    inpCode.placeholder = 'Code Solo (ex. A1B2C3D4)';
    inpCode.style.cssText = 'flex:1.2;padding:6px 8px;border:1px solid #cbd5e1;border-radius:7px;font:12px monospace;text-transform:uppercase';
    const inpNom = document.createElement('input');
    inpNom.placeholder = 'Nom (ex. Cabinet)';
    inpNom.value = `Solo ${lireLecteursCache().length + 1}`;
    inpNom.style.cssText = 'flex:1;padding:6px 8px;border:1px solid #cbd5e1;border-radius:7px;font-size:12px';
    const bAssoc = bouton('Associer', 'padding:6px 10px;border:0;border-radius:7px;background:#2f6fd6;color:#fff;font-size:12px;font-weight:700;cursor:pointer', async () => {
      const code = norm(inpCode.value).replace(/[^A-Za-z0-9]/g, '').toUpperCase();
      const nom = norm(inpNom.value) || 'Solo';
      if (!code) return setStatut('⚠ Saisis d’abord le code affiché sur le Solo.', 'err');
      setStatut(`⏳ Association du Solo « ${nom} »…`, 'info');
      try {
        const cree = await sumupReq(sumupMerchantUrl('v0.1', '/readers'), { pairing_code: code, name: nom });
        setSumUpVal('lecteur', cree.id);
        setSumUpVal('lecteur_nom', cree.name || nom);
        inpCode.value = '';
        const items = await chargerLecteursSumUp();
        remplirListeLecteurs(items);
        majSumupEtat({ statut: 'pret', detail: `Solo « ${cree.name || nom} » associé` });
        setStatut(`✅ Nouveau Solo « ${cree.name || nom} » associé et sélectionné !`, 'ok');
      } catch (e) { setStatut(`❌ Association échouée : ${e.message}`, 'err'); }
    });
    addRow.append(inpCode, inpNom, bAssoc);
    addBox.append(addT, addRow);
    sec2.append(t2, selLecteur, rowL, addBox);

    // --- ÉTAPE 3 : EXPORT / IMPORT FICHIER JSON (MAC ↔ ANDROID) ---
    const sec3 = document.createElement('div');
    sec3.style.cssText = 'padding:10px;border-radius:10px;background:#f8fafc;border:1px solid #e2e8f0;display:flex;flex-direction:column;gap:7px';
    const t3 = document.createElement('div');
    t3.style.cssText = 'font-weight:700;color:#0f172a;font-size:13px';
    t3.textContent = '3. Transférer sur Android / autre navigateur (fichier privé)';
    const rowIO = document.createElement('div');
    rowIO.style.cssText = 'display:flex;gap:6px;flex-wrap:wrap';
    const bExp = bouton('Exporter (.json)', 'flex:1;padding:7px;border:1px solid #cbd5e1;border-radius:7px;background:#f8fafc;color:#0f172a;font-size:12px;font-weight:600;cursor:pointer', () => {
      exporterConfigSumUp();
      setStatut('Fichier sumup-config-prive.json téléchargé (à garder en privé et supprimer après import).', 'info');
    });
    const bImp = bouton('Importer (.json)', 'flex:1;padding:7px;border:1px solid #99f6e4;border-radius:7px;background:#f0fdfa;color:#115e59;font-size:12px;font-weight:600;cursor:pointer', () => {
      const fi = document.createElement('input');
      fi.type = 'file';
      fi.accept = '.json,application/json';
      fi.onchange = async () => {
        const f = fi.files?.[0];
        if (!f) return;
        try {
          const obj = JSON.parse(await f.text());
          for (const k of ['cleApi', 'codeMarchand', 'cleAffiliee', 'appId', 'lecteur', 'lecteur_nom']) {
            if (obj[k] !== undefined) setSumUpVal(k, String(obj[k]).trim());
          }
          if (Array.isArray(obj.lecteurs)) sauverLecteursCache(obj.lecteurs);
          fApi.inp.value = getSumUpVal('cleApi');
          fMarchand.inp.value = getSumUpVal('codeMarchand');
          fAff.inp.value = getSumUpVal('cleAffiliee');
          fApp.inp.value = getSumUpVal('appId');
          const items = await chargerLecteursSumUp();
          remplirListeLecteurs(items);
          setStatut(`✅ Config importée et compte vérifié (${items.length} lecteur(s)) !`, 'ok');
        } catch (e) { setStatut(`❌ Import impossible : ${e.message}`, 'err'); }
      };
      fi.click();
    });
    const bReset = bouton('Tout effacer', 'padding:7px 9px;border:1px solid #fecaca;border-radius:7px;background:#fef2f2;color:#991b1b;font-size:11px;font-weight:600;cursor:pointer', () => {
      if (!window.confirm('Effacer toute la configuration SumUp de ce navigateur ?')) return;
      for (const k of ['cleApi', 'codeMarchand', 'appId', 'cleAffiliee', 'lecteur', 'lecteur_nom']) {
        GM_setValue(k, '');
        GM_setValue(`sumup_${k}`, '');
      }
      sauverLecteursCache([]);
      fApi.inp.value = ''; fMarchand.inp.value = ''; fAff.inp.value = ''; fApp.inp.value = '';
      remplirListeLecteurs([]);
      sumupEtat = { statut: 'inactif', montant: 0, detail: '', clientTxId: '', foreignId: '', t: 0 };
      setStatut('✔ Configuration locale effacée.', 'info');
    });
    rowIO.append(bExp, bImp, bReset);
    sec3.append(t3, rowIO);

    carte.append(hdr, statutBox, sec1, sec2, sec3);
    fond.append(carte);
    document.body.appendChild(fond);

    // Si le compte est déjà renseigné, rafraîchit silencieusement la liste des lecteurs à l'ouverture
    if (getSumUpVal('cleApi') && getSumUpVal('codeMarchand')) {
      chargerLecteursSumUp().then((items) => {
        remplirListeLecteurs(items);
        setStatut(`✅ Compte connecté (${items.filter((r) => r.status === 'paired').length} Solo associé(s))`, 'ok');
      }).catch((e) => setStatut(`⚠ Vérification compte : ${e.message}`, 'err'));
    }
  }

  function connecterSumUp() { ouvrirModalConfigSumUp(); }

  async function annulerSumUpSolo(silencieux = false) {
    if (!sumupConnecte()) return;
    sumupPollToken++;
    try {
      const lecteur = getSumUpVal('lecteur');
      await sumupReq(sumupMerchantUrl('v0.1', `/readers/${encodeURIComponent(lecteur)}/terminate`), {}, 'POST');
    } catch { /* terminal peut déjà être libre */ }
    if (!silencieux) {
      majSumupEtat({ statut: 'echec', detail: 'Annulé — clique Relancer si besoin' });
    }
  }

  function extraireStatutTx(rep, clientTxId, foreignId) {
    if (!rep) return null;
    const tester = (obj) => {
      if (!obj || typeof obj !== 'object') return null;
      const st = String(obj.status || obj.simple_status || obj.payment_status || '').toUpperCase();
      if (!st) return null;
      return { status: st, reason: obj.payment_failure_reason || obj.failure_reason || '' };
    };
    if (Array.isArray(rep.items)) {
      const match = rep.items.find((x) => (clientTxId && x.client_transaction_id === clientTxId)
        || (foreignId && (x.foreign_transaction_id === foreignId || x.transaction_code === clientTxId)));
      if (match) return tester(match);
      return null;
    }
    return tester(rep.data || rep);
  }

  async function suivrePaiementSumUp(clientTxId, foreignId, montant) {
    const monToken = ++sumupPollToken;
    const debut = Date.now();
    const lecteur = getSumUpVal('lecteur');

    while (monToken === sumupPollToken && Date.now() - debut < 150000) {
      await pause(2200);
      if (monToken !== sumupPollToken) return;

      // 1. Interroge la transaction SumUp par client_transaction_id (puis history en secours)
      let resTx = null;
      if (clientTxId) {
        try {
          const r = await sumupReq(sumupMerchantUrl('v2.1', `/transactions?client_transaction_id=${encodeURIComponent(clientTxId)}`));
          resTx = extraireStatutTx(r, clientTxId, foreignId);
        } catch (e) {
          // 404 est normal tant que le patient n'a pas encore présenté sa carte
          if (e?.status && e.status !== 404) {
            try {
              const rh = await sumupReq(sumupMerchantUrl('v2.1', '/transactions/history?limit=5'));
              resTx = extraireStatutTx(rh, clientTxId, foreignId);
            } catch { /* continue */ }
          }
        }
      } else {
        try {
          const rh = await sumupReq(sumupMerchantUrl('v2.1', '/transactions/history?limit=5'));
          resTx = extraireStatutTx(rh, clientTxId, foreignId);
        } catch { /* continue */ }
      }

      if (resTx) {
        if (/SUCCESS|PAID|APPROVED/.test(resTx.status)) {
          fixerCb(0);
          ddnTerminee = ddnActuelle || resume.ddn || ddnTerminee;
          majSumupEtat({ statut: 'succes', montant, detail: 'Paiement CB confirmé' });
          afficher(`SumUp ${eur(montant)} : paiement réussi`);
          return;
        }
        if (/FAIL|DECLIN|CANCEL|EXPIRE|ERROR/.test(resTx.status)) {
          const msg = /CANCEL/.test(resTx.status)
            ? 'Annulé sur le Solo'
            : resTx.reason ? `Refusé (${resTx.reason})` : 'Paiement refusé / échoué';
          majSumupEtat({ statut: 'echec', montant, detail: msg });
          afficher(`SumUp ${eur(montant)} : ${msg}`);
          return;
        }
      }

      // 2. Lecture état live du lecteur Solo (si dispo) pour rassurer le médecin pendant la saisie PIN
      try {
        const stL = await sumupReq(sumupMerchantUrl('v0.1', `/readers/${encodeURIComponent(lecteur)}/status`));
        const sData = stL?.data || stL || {};
        const state = String(sData.state || '').toUpperCase();
        const act = String(sData.last_activity || '').toUpperCase();
        if (state === 'OFFLINE') {
          majSumupEtat({ statut: 'echec', montant, detail: 'Solo hors-ligne (vérifie Wi-Fi/batterie)' });
          return;
        }
        if (/PROCESSING|SELECTING_TIP|WAITING_FOR_PIN/.test(state)) {
          majSumupEtat({ statut: 'attente', montant, detail: 'Carte lue — traitement / code PIN…' });
        } else if (state === 'IDLE' && Date.now() - debut > 12000 && !resTx) {
          // Le terminal est revenu à l'accueil : dernière vérif dans l'historique pour trancher succès vs annulé
          await pause(1200);
          try {
            const rh = await sumupReq(sumupMerchantUrl('v2.1', '/transactions/history?limit=5'));
            const finTx = extraireStatutTx(rh, clientTxId, foreignId);
            if (finTx && /SUCCESS|PAID|APPROVED/.test(finTx.status)) {
              fixerCb(0);
              ddnTerminee = ddnActuelle || resume.ddn || ddnTerminee;
              majSumupEtat({ statut: 'succes', montant, detail: 'Paiement CB confirmé' });
              afficher(`SumUp ${eur(montant)} : paiement réussi`);
              return;
            }
          } catch { /* continue */ }
          majSumupEtat({ statut: 'echec', montant, detail: 'Terminal revenu à l’accueil (vérifie / relance)' });
          return;
        }
      } catch { /* endpoint status optionnel */ }
    }

    if (monToken === sumupPollToken && sumupEtat.statut === 'attente') {
      majSumupEtat({ statut: 'echec', montant, detail: 'Délai dépassé — vérifie le Solo ou relance' });
    }
  }

  async function envoyerSumUp(montant, estRelance = false) {
    const val = Math.round(Number(montant) * 100) / 100;
    if (!Number.isFinite(val) || val <= 0) return afficher('⚠ Montant SumUp invalide');
    if (!sumupConnecte()) {
      majSumupEtat({ statut: 'echec', montant: val, detail: 'SumUp non connecté — clique Connecter' });
      return afficher('⚠ Connecte d’abord le SumUp Solo');
    }
    if (sumupEnvoiEnCours) return;
    sumupEnvoiEnCours = true;
    try {
      // En cas de relance ou si un paiement était encore en attente, libère proprement le Solo avant de renvoyer
      if (estRelance || sumupEtat.statut === 'attente') {
        await annulerSumUpSolo(true);
        await pause(400);
      }
      const lecteur = getSumUpVal('lecteur');
      const foreignId = `copilote-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      majSumupEtat({ statut: 'attente', montant: val, clientTxId: '', foreignId, detail: 'Envoi au SumUp Solo…' });

      const body = {
        total_amount: { currency: 'EUR', minor_unit: 2, value: Math.round(val * 100) },
        description: 'Consultation',
      };
      const appId = getSumUpVal('appId');
      const cleAff = getSumUpVal('cleAffiliee');
      if (appId && cleAff) {
        body.affiliate = { app_id: appId, key: cleAff, foreign_transaction_id: foreignId };
      }

      const rep = await sumupReq(sumupMerchantUrl('v0.1', `/readers/${encodeURIComponent(lecteur)}/checkout`), body, 'POST');
      const clientTxId = rep?.data?.client_transaction_id || rep?.client_transaction_id || '';
      majSumupEtat({
        statut: 'attente',
        montant: val,
        clientTxId,
        foreignId,
        detail: 'Présenter la carte sur le Solo…',
      });
      afficher(`${eur(val)} envoyé au Solo…`);
      suivrePaiementSumUp(clientTxId, foreignId, val);
    } catch (e) {
      majSumupEtat({ statut: 'echec', montant: val, detail: e.message || 'Échec envoi SumUp' });
      afficher(`⚠ SumUp ${eur(val)} : ${e.message}`);
    } finally {
      sumupEnvoiEnCours = false;
      dessiner();
    }
  }

  // Calculette TPE sobre pour montant SumUp manuel (souris, tactile et clavier)
  function demanderMontantSumUpManuel() {
    document.getElementById('copilote-sumup-modal')?.remove();
    let saisie = sumupEtat.montant > 0 ? String(sumupEtat.montant).replace('.', ',') : (cb > 0 ? String(cb).replace('.', ',') : '');

    const fond = document.createElement('div');
    fond.id = 'copilote-sumup-modal';
    fond.style.cssText = 'position:fixed;inset:0;z-index:2147483640;background:rgba(15,23,42,.5);display:flex;align-items:center;justify-content:center;padding:12px;font:14px/1.3 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#0f172a';
    const fermer = () => { document.removeEventListener('keydown', onKey); fond.remove(); };
    fond.addEventListener('click', (e) => { if (e.target === fond) fermer(); });

    const box = document.createElement('div');
    box.style.cssText = 'width:min(94vw,300px);background:#fff;border-radius:14px;border:1px solid #cbd5e1;box-shadow:0 18px 42px rgba(15,23,42,.28);padding:14px;display:flex;flex-direction:column;gap:10px';

    const hdr = document.createElement('div');
    hdr.style.cssText = 'display:flex;justify-content:space-between;align-items:center;font-weight:700;font-size:13px;color:#0f172a';
    hdr.append('SumUp Solo — Saisie manuelle', bouton('×', 'border:0;background:#f1f5f9;color:#475569;border-radius:6px;padding:2px 8px;font-size:16px;cursor:pointer', fermer));

    const ecran = document.createElement('div');
    ecran.style.cssText = 'padding:12px 14px;border-radius:10px;background:#f8fafc;border:1px solid #e2e8f0;text-align:right;font:700 28px/1.1 ui-monospace,SFMono-Regular,Menlo,monospace;color:#0f172a;letter-spacing:-.02em';

    const majEcran = () => { ecran.textContent = (saisie || '0') + ' €'; };
    majEcran();

    const pres = document.createElement('div');
    pres.style.cssText = 'display:grid;grid-template-columns:repeat(4,1fr);gap:5px';
    for (const p of ['9', '16,95', '30', '36,50']) {
      pres.append(bouton(`${p} €`, 'padding:6px 2px;border:1px solid #e2e8f0;border-radius:7px;background:#fff;color:#334155;font-size:11px;font-weight:600;cursor:pointer', () => {
        saisie = p;
        majEcran();
      }));
    }

    const taper = (ch) => {
      if (ch === 'C') saisie = '';
      else if (ch === '⌫') saisie = saisie.slice(0, -1);
      else if (ch === ',') {
        if (!saisie.includes(',')) saisie = (saisie || '0') + ',';
      } else {
        const [, dec] = saisie.split(',');
        if (dec && dec.length >= 2) return;
        if (saisie === '0') saisie = ch;
        else if (saisie.length < 7) saisie += ch;
      }
      majEcran();
    };

    const grid = document.createElement('div');
    grid.style.cssText = 'display:grid;grid-template-columns:repeat(3,1fr);gap:6px';
    for (const k of ['7', '8', '9', '4', '5', '6', '1', '2', '3', ',', '0', '⌫']) {
      grid.append(bouton(k, 'padding:12px 0;border:1px solid #e2e8f0;border-radius:9px;background:#f8fafc;color:#0f172a;font-size:17px;font-weight:600;cursor:pointer', () => taper(k)));
    }

    const lancer = () => {
      const n = parseFloat((saisie || '0').replace(',', '.'));
      if (!Number.isFinite(n) || n <= 0) return;
      fermer();
      envoyerSumUp(n, true);
    };

    const act = document.createElement('div');
    act.style.cssText = 'display:flex;gap:6px';
    act.append(
      bouton('Effacer', 'flex:1;padding:10px;border:1px solid #cbd5e1;border-radius:9px;background:#fff;color:#475569;font-size:13px;font-weight:600;cursor:pointer', () => taper('C')),
      bouton('Encaisser', 'flex:2;padding:10px;border:0;border-radius:9px;background:#2e9678;color:#fff;font-size:13px;font-weight:700;cursor:pointer', lancer),
    );

    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); fermer(); }
      else if (e.key === 'Enter') { e.preventDefault(); lancer(); }
      else if (e.key === 'Backspace') { e.preventDefault(); taper('⌫'); }
      else if (/^[0-9]$/.test(e.key)) { e.preventDefault(); taper(e.key); }
      else if (e.key === ',' || e.key === '.') { e.preventDefault(); taper(','); }
    };
    document.addEventListener('keydown', onKey);

    box.append(hdr, ecran, pres, grid, act);
    fond.append(box);
    document.body.appendChild(fond);
  }

  let dernierEtatPublie = 0;
  function publierEtatLive(force = false) {
    const maintenant = Date.now();
    if (!force && maintenant - dernierEtatPublie < 700) return;
    dernierEtatPublie = maintenant;

    const surPageActes = present('Rechercher un favori');
    const surPopupIk = Boolean(trouverPopupIk());
    const favs = surPageActes ? detecterFavorisActes() : [];
    const totActes = surPageActes ? (totalActes() || 0) : 0;
    const saisis = surPageActes ? lireActesSaisis() : { actes: [], peutVider: false };
    const nav = trouverNavStellair();
    const droitsRaw = [...new Set(`${resume.motif || ''}+${motifActuel || ''}+${resume.ald ? 'ALD' : ''}`.split('+').filter(Boolean))];
    if (/mutuelle|amc/i.test(document.body?.innerText || '') && (resume.amc && resume.amc !== '0,00 €' && resume.amc !== '?')) {
      if (!droitsRaw.includes('AMC')) droitsRaw.push('AMC');
    }
    const alertes = lireAlertesPage();
    if (miroir || bloqueeRaison) listeMiroir = candidatsPage();

    GM_setValue(CLE_ETAT_GM, {
      vivantAt: maintenant,
      version: VERSION,
      enCours: Boolean(flux),
      enPause: Boolean(flux?.pause),
      enManuel: Boolean(flux?.manuel),
      etape: etapeVisibleActuelle(),
      message,
      bloque: Boolean(bloqueeRaison),
      raisonBlocage: bloqueeRaison,
      quotaSnp: quotaSnpDetecte(),
      alertes,
      identite: resume.identite || nomActuel || '',
      ddn: resume.ddn || ddnActuelle || '',
      motif: resume.motif || motifActuel || '',
      droits: droitsRaw,
      ald: Boolean(resume.ald),
      cb,
      sumupConnecte: sumupConnecte(),
      sumupAuto: lireCfg().sumupAuto !== false,
      favoriAuto: lireCfg().favoriAuto || '',
      lecteurNom: getSumUpVal('lecteur_nom') || '',
      sumup: {
        statut: sumupEtat.statut,
        montant: sumupEtat.montant,
        detail: sumupEtat.detail,
        t: sumupEtat.t,
      },
      surActes: surPageActes,
      surPopupIk,
      totalActes: totActes,
      favorisActes: favs,
      actesSaisis: saisis.actes,
      peutViderSeance: saisis.peutVider,
      nav: {
        precedent: nav.precedent?.label || '',
        suivant: nav.suivant?.label || '',
      },
      surChoixBenef: lignesBeneficiaires().length >= 1,
      attentePaiement: Boolean((flux && flux.attente) || (!flux && cb > 0 && finVisible())),
      surPagePaiement: Boolean(pagePaiement() && !(flux && !flux.manuel && flux.choix)),
      miroirActif: miroir,
      miroir: (miroir || bloqueeRaison)
        ? listeMiroir.map((x, i) => ({ i, t: x.t, type: x.type, group: x.group || 'form', perso: x.perso, checked: x.checked }))
        : [],
      resume: {
        total: resume.total || '',
        patient: resume.patient || '',
        actes: resume.actes || [],
        validee: Boolean(resume.validee),
        pret: resume.pret || 0,
      },
    });
  }

  let surRecap = false;
  let ddnTerminee = '';

  function trouverBoutonLireCV() {
    const directs = chercher(/^Lire la carte Vitale$/i);
    if (directs.length) return cliquable(directs[0]);
    const larges = chercher(/Lire la carte Vitale/i);
    if (larges.length) return cliquable(larges[0]);
    const parAttr = [...document.querySelectorAll('button, a, [role="button"]')].find(
      (el) => !el.closest('#copilote-stellair, #copilote-sumup-modal') && visible(el)
        && /carte\s*vitale/i.test(`${el.getAttribute('title') || ''} ${el.getAttribute('aria-label') || ''} ${norm(el.textContent)}`),
    );
    return parAttr || null;
  }

  function trouverBoutonRetourAccueil() {
    const cibles = [
      ...chercher(/^(Changer de patient|Nouveau patient|Fermer le dossier|Accueil)$/i),
      ...[...document.querySelectorAll('a[href="/"], a[href="#/"], button[title*="Accueil" i], a[title*="Accueil" i]')].filter(
        (el) => !el.closest('#copilote-stellair, #copilote-sumup-modal') && visible(el),
      ),
    ];
    return cibles.length ? cliquable(cibles[0]) : null;
  }

  function resetPatientStellair(garderSumupAttente = false) {
    ddnActuelle = '';
    nomActuel = '';
    motifActuel = '';
    bloqueeRaison = '';
    miroir = false;
    fixerCb(0);
    if (!garderSumupAttente || sumupEtat.statut !== 'attente') {
      resetSumupEtat();
    }
    noter({}, true);
  }

  function reinitialiserEtLireCV(lancerFlux = false) {
    ddnTerminee = '';
    flux = null;
    sauver();
    resetPatientStellair(false);
    const bCv = trouverBoutonLireCV();
    if (lancerFlux) {
      demarrer(false, false, true);
      return;
    }
    if (bCv) {
      cliquer(bCv, true);
      afficher('Lecture Carte Vitale…');
    } else {
      const bAcc = trouverBoutonRetourAccueil();
      if (bAcc) cliquer(bAcc, true);
      afficher('Prêt pour le patient suivant');
    }
  }

  function surveillerRecap() {
    const pasDdn = lireDdnSomelogActive();
    if (pasDdn !== pasDdnActive) {
      pasDdnActive = pasDdn;
      // Nouveau dossier Somelog ouvert (hors FSE active en cours) -> reset propre : nouveau patient en attente FSE !
      if (!flux && pasDdn && pasDdn !== ddnActuelle) {
        if (!ddnTerminee && (ddnActuelle || resume.ddn)) ddnTerminee = ddnActuelle || resume.ddn;
        resetPatientStellair(true);
        afficher(`Nouveau patient (${pasDdn}) — attente FSE`);
      } else {
        dessiner();
      }
    }

    const id = lireIdentitePatient();
    // Si Stellair affiche encore l'ancien patient dont la FSE est terminée alors qu'un nouveau dossier Somelog est ouvert, ne pas réinjecter l'ancienne DDN
    const ancienPatientFini = Boolean(!flux && ddnTerminee && id.ddn && id.ddn === ddnTerminee && pasDdnActive && pasDdnActive !== ddnTerminee);
    if (!ancienPatientFini) {
      // Nouveau patient chargé dans Stellair (même après lecture CV manuelle) -> remet immédiatement à zéro le montant CB / SumUp précédent !
      if (id.ddn && ddnActuelle && id.ddn !== ddnActuelle) {
        ddnTerminee = '';
        ddnActuelle = id.ddn;
        nomActuel = id.nom || '';
        motifActuel = lireMotifs();
        fixerCb(0);
        if (sumupEtat.statut !== 'attente') resetSumupEtat();
        noter({ ddn: ddnActuelle, identite: nomActuel, motif: motifActuel }, true);
      } else if (id.ddn && (id.ddn !== ddnActuelle || (id.nom && id.nom !== nomActuel))) {
        if (id.ddn !== ddnTerminee) ddnTerminee = '';
        ddnActuelle = id.ddn;
        if (id.nom) nomActuel = id.nom;
        if (resume.t || flux || resume.ddn) {
          noter({ ddn: ddnActuelle, identite: nomActuel });
        }
      }

      const motif = lireMotifs();
      const pec = lirePriseEnChargeSelectionnee();
      const combine = [...new Set(`${motifActuel}+${motif}+${pec}`.split('+').filter(Boolean))].join('+');
      if (combine && combine !== motifActuel) {
        motifActuel = combine;
        if (resume.t || flux) noter({ motif: combine });
      }
    }

    const m = montantPatient(document.body.innerText);
    if (m !== null && !surRecap) {
      const idNow = lireIdentitePatient();
      const ddnExacte = idNow.ddn || ddnActuelle;
      const nomExact = idNow.nom || nomActuel;
      noter({
        ...lireRecap(document.body.innerText),
        motif: motifActuel || lireMotifs(),
        ddn: ddnExacte,
        identite: nomExact,
        t: Date.now(),
      }, !flux);
      fixerCb(m);
      // C2S / ALD / EXO / AT (0 € à payer) -> purge immédiatement tout résidu SumUp d'un patient précédent
      if (m <= 0.009) {
        resetSumupEtat();
        dessiner();
      }
    }
    surRecap = m !== null;
  }

  /* ---------- Déroulé des étapes ---------- */
  class Arret extends Error {}
  function stop(msg) { throw new Arret(msg); }
  const PAUSE = 'pause';
  function verifierPause() { if (flux && flux.pause) throw new Arret(PAUSE); }

  let flux = null;
  try { flux = JSON.parse(sessionStorage.getItem(CLE_FLUX)); } catch { /* rien */ }
  function sauver() {
    try {
      if (flux) sessionStorage.setItem(CLE_FLUX, JSON.stringify(flux));
      else sessionStorage.removeItem(CLE_FLUX);
    } catch { /* rien */ }
  }

  const finVisible = () => /Feuille de soins terminée|facture a été sécurisée/i
    .test(document.documentElement.innerText.normalize('NFC')) || present(/^Ajouter un règlement/);

  const MODES = {
    cb: { nom: 'Carte bancaire', bouton: 'CB (SumUp)', re: /^Carte bancaire/i, sumup: true },
    especes: { nom: 'Espèces', bouton: 'Espèces', re: /^Esp[eè]ces/i },
    cheque: { nom: 'Chèque', bouton: 'Chèque', re: /^Ch[eè]que/i },
  };

  async function cliquerBeneficiaire(carte, manuel = false) {
    const interne = carte.el.querySelector('input[type="radio"], button, a, [role="button"]');
    cliquer(interne || cliquable(carte.el), manuel);
    if (interne) {
      await pause(150);
      if (lignesBeneficiaires().length) cliquer(cliquable(carte.el), manuel);
    }
    await pause(350);
    if (lignesBeneficiaires().length) {
      const mod = modaleOuverte() || document.body;
      const btnConfirm = plusBas(chercher(/^(Valider|Continuer|Sélectionner|Suivant|Ouvrir|Confirmer)$/i, mod));
      const b = btnConfirm && cliquable(btnConfirm);
      if (b && !b.disabled && b.getAttribute('aria-disabled') !== 'true') {
        cliquer(b, manuel);
      }
    }
  }

  async function selectionnerBeneficiaireParDdn(ddnCible, manuel = false) {
    const benefs = lignesBeneficiaires();
    if (!benefs.length) return { ok: false, raison: 'Liste des bénéficiaires non affichée' };
    if (!ddnCible) {
      // Mode autonome sans Somelog : s'il n'y a qu'un seul bénéficiaire sur la CV, on le choisit automatiquement !
      if (benefs.length === 1) {
        ddnActuelle = benefs[0].ddn || '';
        if (benefs[0].nom) nomActuel = benefs[0].nom;
        noter({ ddn: ddnActuelle, identite: nomActuel });
        await cliquerBeneficiaire(benefs[0], manuel);
        return { ok: true, ddn: ddnActuelle, nom: nomActuel };
      }
      return { ok: false, raison: 'Plusieurs bénéficiaires : clique le bon patient puis Reprendre FSE' };
    }
    const matches = benefs.filter((b) => b.ddn === ddnCible);
    if (matches.length === 1) {
      ddnActuelle = matches[0].ddn;
      if (matches[0].nom) nomActuel = matches[0].nom;
      noter({ ddn: ddnActuelle, identite: nomActuel });
      await cliquerBeneficiaire(matches[0], manuel);
      return { ok: true, ddn: ddnActuelle, nom: nomActuel };
    }
    if (matches.length > 1) {
      return { ok: false, raison: `Plusieurs patients nés le ${ddnCible} (jumeaux ?) : choisis à la main` };
    }
    // Même si Somelog est sur un autre patient : s'il n'y a qu'un seul bénéficiaire sur la carte, on le prend sans bloquer !
    if (benefs.length === 1) {
      ddnActuelle = benefs[0].ddn || '';
      if (benefs[0].nom) nomActuel = benefs[0].nom;
      noter({ ddn: ddnActuelle, identite: nomActuel });
      await cliquerBeneficiaire(benefs[0], manuel);
      return { ok: true, ddn: ddnActuelle, nom: nomActuel };
    }
    return { ok: false, raison: `Plusieurs bénéficiaires (aucun né le ${ddnCible}) : clique le bon patient puis Reprendre FSE` };
  }

  const ETAPES = [
    {
      nom: 'carte',
      detecte: () => {
        if (!trouverBoutonLireCV() || resume.validee || modaleOuverte()) return false;
        if (estDansWizardFSE()) return false;
        const id = lireIdentitePatient();
        const ddnPas = lireDdnSomelogActive();
        // Si on a cliqué FSE directement sur Stellair (ignorerSomelog) ou même patient, ne jamais relire la CV quand Créer est déjà là
        if (present('Feuille de soins électronique') && present('Créer') && id.ddn && (flux?.ignorerSomelog || !ddnPas || id.ddn === ddnPas)) return false;
        return true;
      },
      action: async () => {
        const bCv = trouverBoutonLireCV();
        if (!bCv) stop('Bouton « Lire la carte Vitale » introuvable');
        const ddnAvant = lireIdentitePatient().ddn || '';
        const ddnPas = lireDdnSomelogActive();
        cliquer(bCv);
        afficher('Lecture Carte Vitale…');
        // Attend l'ouverture de la liste bénéficiaires ou le chargement du nouveau patient avant toute étape suivante
        await attendre(() => {
          if (lignesBeneficiaires().length >= 1 || modaleOuverte() || estDansEtapeFSE()) return true;
          const id = lireIdentitePatient();
          if (id.ddn && ddnPas && id.ddn === ddnPas && present('Créer')) return true;
          return Boolean(id.ddn && id.ddn !== ddnAvant);
        }, 12000);
      },
    },
    {
      nom: 'bénéficiaire',
      detecte: () => lireCfg().autoBeneficiaire && !estDansWizardFSE() && !present('Créer') && lignesBeneficiaires().length >= 1,
      action: async () => {
        await pause(220);
        // Si Stellair/ADRi a déjà auto-sélectionné l'unique bénéficiaire pendant les 220 ms, continue sans bloquer
        if (!lignesBeneficiaires().length && (estDansWizardFSE() || present('Créer'))) return;
        const ddnCible = lireDdnSomelogActive();
        for (let essai = 0; essai < 3; essai++) {
          if (estDansWizardFSE() || present('Créer')) return;
          const res = await selectionnerBeneficiaireParDdn(ddnCible, false);
          if (!res.ok) {
            if (estDansWizardFSE() || present('Créer')) return;
            stop(res.raison);
          }
          afficher(`Patient ${res.nom || res.ddn} choisi`);
          const parti = await attendre(() => lignesBeneficiaires().length === 0 || estDansWizardFSE() || present('Créer'), 3500);
          if (parti) return;
          await pause(250);
        }
        if (lignesBeneficiaires().length >= 1 && !estDansWizardFSE() && !present('Créer')) {
          stop('Sélection bénéficiaire non prise en compte : clique le patient puis Reprendre FSE');
        }
      },
    },
    {
      nom: 'fse',
      detecte: () => present('Feuille de soins électronique') && present('Créer'),
      action: async () => {
        const id = lireIdentitePatient();
        const ddnPas = lireDdnSomelogActive();
        if (lireCfg().lienSomelog !== false && !flux?.ignorerSomelog && id.ddn && ddnPas && id.ddn !== ddnPas) {
          stop(`Patient Stellair (${id.ddn}) ≠ Somelog (${ddnPas}) : insère la nouvelle carte ou clique PAS off`);
        }
        if (id.ddn) {
          ddnActuelle = id.ddn;
          if (id.nom) nomActuel = id.nom;
          noter({ ddn: ddnActuelle, identite: nomActuel });
        }
        cliquer(cliquable(chercher('Créer')[0]));
      },
    },
    {
      nom: 'prise en charge',
      detecte: () => present('Nature de prise en charge'),
      action: async () => {
        const cfg = lireCfg();
        const id = lireIdentitePatient();
        if (id.ddn) {
          ddnActuelle = id.ddn;
          if (id.nom) nomActuel = id.nom;
          noter({ ddn: ddnActuelle, identite: nomActuel });
        }
        afficher('Vérification ALD…');
        const optionsToutes = () => [...chercher('ALD sur attestation'), ...chercher(/^ALD$/i)];
        const aPastilleAld = () => /\bALD\b/i.test(`${motifActuel} ${lireMotifs()}`);
        const delai = aPastilleAld() ? 4500 : cfg.attenteAldMs;

        // Attend de façon réactive (MutationObserver) soit la case radio « ALD » seule (même en ALD+C2S !),
        // soit la pastille ALD + option dans le formulaire
        const cibleAld = await attendre(() => {
          const radioAld = trouverOptionRadioALD(false);
          if (radioAld) return radioAld;
          if (aPastilleAld() || optionsToutes().length >= 2) {
            return trouverOptionRadioALD(true) || plusBas(optionsToutes());
          }
          return null;
        }, delai);

        if (cibleAld) {
          const radio = cibleAld.closest('label')
            || cibleAld.parentElement?.querySelector('input[type="radio"], [role="radio"]')
            || cibleAld.parentElement?.parentElement?.querySelector('input[type="radio"], [role="radio"]')
            || cibleAld;
          cliquer(radio);
          afficher('ALD cochée ✔');
          noter({ ald: true });
        }
        const pec = lirePriseEnChargeSelectionnee();
        if (pec) {
          const fusion = [...new Set(`${motifActuel}+${pec}`.split('+').filter(Boolean))].join('+');
          motifActuel = fusion;
          noter({ motif: fusion });
        }
        await suivant();
      },
    },
    {
      nom: 'parcours',
      detecte: () => present('Contexte du parcours de soins'),
      action: async () => { await suivant(); },
    },
    {
      nom: 'actes',
      detecte: () => present('Rechercher un favori'),
      action: async () => {
        const cfg = lireCfg();
        forcerSuivantActes = false;
        bloqueeRaison = '';
        afficher('Cotation attendue…');
        publierEtatLive(true);

        // Mode « Favori auto en consult » : clique le favori par défaut dès que la liste est chargée si total = 0
        if (cfg.favoriAuto && !(totalActes() > 0)) {
          const favPret = await attendre(() => {
            const liste = detecterFavorisActes();
            return liste.some((n) => n.toLowerCase().includes(cfg.favoriAuto.toLowerCase())) ? true : null;
          }, 2500);
          if (favPret && !(totalActes() > 0)) {
            if (cliquerFavoriActes(cfg.favoriAuto)) {
              afficher(`Favori auto : ${cfg.favoriAuto}`);
            }
          }
        }
        let vu = null;
        let depuis = 0;
        let ikTraitePopup = false;
        let ikValideAuto = false;
        const pret = () => {
          if (!present('Rechercher un favori')) return true;
          // Quota 20 SNP/semaine atteint : stoppe immédiatement et désactive le favori auto SNP !
          if (quotaSnpDetecte()) {
            const c = lireCfg();
            if (/\bSNP\b/i.test(c.favoriAuto || '')) ecrireCfg({ ...c, favoriAuto: '' });
            stop('Quota 20 SNP/sem atteint : retire SNP, choisis une autre cotation et relance');
          }
          // Ne jamais cliquer Suivant tant que le popup « Acte IK » est ouvert
          if (trouverPopupIk()) {
            if (!ikTraitePopup) {
              const info = lireInfosSomelogActives();
              pasIkActif = info.ik;
              // Par défaut si Somelog ne remonte rien (null) ou 0 -> valide le 0 déjà saisi ; si >0 -> saisit N et valide
              const valIk = Number.isFinite(pasIkActif) && pasIkActif > 0 ? pasIkActif : 0;
              ikTraitePopup = true;
              if (remplirEtValiderIk(valIk)) {
                ikValideAuto = true;
                afficher(valIk > 0 ? `IK = ${valIk} validé ✔` : '0 IK validé ✔');
              } else {
                publierEtatLive(true);
              }
            }
            depuis = Date.now();
            return false;
          }
          // Dès que le popup Acte IK vient d'être validé, la cotation est déjà présente -> enchaîne Suivant sans attendre !
          if (ikValideAuto && (totalActes() || 0) > 0) return true;
          ikTraitePopup = false;
          if (forcerSuivantActes) return true;
          const t = totalActes();
          if (!(t > 0)) { vu = null; return false; }
          if (t !== vu) { vu = t; depuis = Date.now(); publierEtatLive(true); }
          return Date.now() - depuis >= cfg.stableActesMs;
        };
        if (!await attendre(pret, ATTENTE_COTATION_MS)) stop('Cotation non saisie : choisis un acte puis Suivant');
        flux.debut = Date.now();
        sauver();
        if (present('Rechercher un favori')) await suivant();
      },
    },
    {
      nom: 'mutuelle',
      detecte: () => present('Informations de la mutuelle'),
      action: async () => { await suivant(); },
    },
    {
      nom: 'récapitulatif',
      detecte: () => present(/^Facturation - /),
      action: async () => {
        if (quotaSnpDetecte()) {
          const c = lireCfg();
          if (/\bSNP\b/i.test(c.favoriAuto || '')) ecrireCfg({ ...c, favoriAuto: '' });
          stop('Quota 20 SNP/sem atteint : retourne aux actes pour retirer SNP');
        }
        const forcages = casesForcageNonCochees();
        if (forcages.length) {
          stop(`Forçage requis : ${forcages[0].texte}`);
        }
        const recap = lireRecap(document.body.innerText);
        if (recap.total === '0,00 €') stop('Total facture à 0 € : aucune cotation');
        const idNow = lireIdentitePatient();
        noter({
          ...recap,
          motif: motifActuel || lireMotifs(),
          ddn: idNow.ddn || ddnActuelle,
          identite: idNow.nom || nomActuel,
          t: Date.now(),
        });
        await suivant(/^Sécurisation/, false);
        const valider = await attendre(() => finVisible() || plusBas(chercher(RE_VALIDER)), 45000);
        if (!valider) stop('Page Sécurisation : valide à la main (ou via miroir)');
        if (valider !== true) cliquer(cliquable(valider));
        noter({ validee: true, securiseeAt: Date.now() });
        for (const n of ['carte', 'bénéficiaire', 'fse']) if (!flux.faits.includes(n)) flux.faits.push(n);
      },
    },
    {
      nom: 'fin',
      detecte: () => finVisible(),
      action: async () => {
        if (cb > 0) {
          flux.attente = true;
          sauver();
          return afficher(`Reste ${eur(cb)} : mode de paiement ?`);
        }
        const ok = plusBas(chercher('OK'));
        if (!ok) stop('Bouton OK introuvable');
        cliquer(cliquable(ok));
        fixerCb(0);
        resetSumupEtat();
        ddnTerminee = ddnActuelle || resume.ddn || '';
        noter({ paiement: 'Tiers payant', reglement: 'Rien à payer (TP intégral)', pret: Date.now() });
        terminer('FSE validée, transmise à Somelog');
      },
    },
    {
      nom: 'règlement',
      detecte: () => Boolean(flux && flux.choix in MODES) && present(/^Reste à payer patient/) && present('Enregistrer'),
      action: async () => {
        const mode = MODES[flux.choix];
        if (!choisirType(mode.re)) stop(`Choisis « ${mode.nom} » puis Enregistrer`);
        cliquer(cliquable(plusBas(chercher('Enregistrer'))));
        ddnTerminee = ddnActuelle || resume.ddn || '';
        noter({ reglement: `Règlement ${mode.nom} enregistré`, paiement: mode.nom, pret: Date.now() });
        if (mode.sumup) {
          terminer(`CB validée — prêt à encaisser ${eur(cb)}`);
        } else {
          fixerCb(0);
          resetSumupEtat();
          terminer(`FSE — ${mode.nom} enregistré`);
        }
      },
    },
  ];

  const TOUTES_SAUF_FIN = ['carte', 'bénéficiaire', 'fse', 'prise en charge', 'parcours', 'actes', 'mutuelle', 'récapitulatif'];

  function choisirMode(choix) {
    if (!flux) flux = { manuel: true, debut: Date.now(), faits: [...TOUTES_SAUF_FIN, 'fin'] };
    flux.attente = false;
    flux.pause = false;
    flux.choix = choix;
    flux.debut = Date.now();
    activite = Date.now();
    miroir = false;
    bloqueeRaison = '';
    sauver();
    try {
      if (choix === 'plus tard') {
        cliquer(cliquable(plusBas(chercher('OK')) || stop('Bouton OK introuvable')));
        fixerCb(0);
        resetSumupEtat();
        ddnTerminee = ddnActuelle || resume.ddn || '';
        noter({ reglement: 'Règlement à saisir plus tard', paiement: 'DÛ', pret: Date.now() });
        return terminer('FSE validée, règlement plus tard');
      }
      if (pagePaiement()) {
        afficher(`${MODES[choix].nom} : enregistrement…`);
        return;
      }
      cliquer(cliquable(plusBas(chercher(/^Ajouter un règlement/)) || stop('« Ajouter un règlement » introuvable')));
      afficher(`${MODES[choix].nom} : enregistrement…`);
    } catch (e) {
      terminer('⚠ ' + e.message);
    }
  }

  document.addEventListener('click', (e) => {
    if (!e.isTrusted || e.target.closest('#copilote-stellair, #copilote-sumup-modal')) return;
    const txt = norm(e.target.closest('button, a, [role="button"]')?.textContent || e.target.textContent);
    if (/Enregistrer/i.test(txt) && present(/^Reste à payer patient/)) {
      for (const liste of document.querySelectorAll('select')) {
        const choisi = norm(liste.selectedOptions[0]?.textContent);
        if (visible(liste) && /^(Carte bancaire|Esp[eè]ces|Ch[eè]que|Virement)/i.test(choisi)) {
          return noter({ paiement: choisi, reglement: `Règlement ${choisi} enregistré`, pret: Date.now() });
        }
      }
      return noter({ paiement: 'Carte bancaire', reglement: 'Règlement enregistré', pret: Date.now() });
    }
    if (/^OK$/i.test(txt) && finVisible() && cb === 0) {
      noter({ paiement: 'Tiers payant', reglement: 'TP intégral', pret: Date.now() });
    }
  }, true);

  const pagePaiement = () => present(/^Reste à payer patient/) && present('Enregistrer');

  function validerPaiement() {
    const liste = [...document.querySelectorAll('select')].find(
      (l) => visible(l) && /^(Carte bancaire|Esp[eè]ces|Ch[eè]que|Virement)/i.test(norm(l.selectedOptions[0]?.textContent))
    );
    const paiement = liste ? norm(liste.selectedOptions[0]?.textContent) : 'Carte bancaire';
    cliquer(cliquable(plusBas(chercher('Enregistrer'))), true);
    noter({ reglement: `Règlement ${paiement} enregistré`, paiement, pret: Date.now() });
    if (!/^Carte bancaire/i.test(paiement)) fixerCb(0);
    terminer(`FSE ✔ — ${paiement} transmis`);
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

  function sauterPagesAvantActuelle() {
    if (!flux) return;
    const idx = ETAPES.findIndex((e) => e.detecte());
    if (idx > 0) {
      // Marque uniquement les étapes AVANT la page courante comme faites, et laisse la page courante prête à tourner
      flux.faits = ETAPES.slice(0, idx).map((e) => e.nom);
    } else if (idx === 0) {
      flux.faits = [];
    } else if (!present('Lire la carte Vitale') && !modaleOuverte()) {
      if (!flux.faits.includes('carte')) flux.faits.push('carte');
    }
  }

  function mettreEnPause() {
    if (!flux) return;
    flux.pause = true;
    sauver();
    afficher('En pause');
  }
  function bloquerSurPage(msg, nomEtape = '') {
    const propreMsg = String(msg || '').replace(/^⚠\s*/, '');
    if (!flux) {
      flux = { debut: Date.now(), faits: [], manuel: false, pause: true };
    }
    if (nomEtape) flux.faits = flux.faits.filter((n) => n !== nomEtape);
    flux.pause = true;
    sauver();
    montrerMiroir(propreMsg);
    afficher(`En pause : ${propreMsg}`);
  }
  function reprendre(ignorerSomelog = true) {
    if (!flux) return demarrer(true, false, false, ignorerSomelog);
    flux.pause = false;
    flux.manuel = false;
    if (ignorerSomelog) flux.ignorerSomelog = true;
    flux.retries = {};
    flux.debut = Date.now();
    activite = Date.now();
    miroir = false;
    bloqueeRaison = '';
    if (present('Rechercher un favori') && (totalActes() || 0) > 0) forcerSuivantActes = true;
    sauterPagesAvantActuelle();
    sauver();
    afficher('Reprise auto FSE…');
    Promise.resolve().then(() => tick(true));
  }

  // Bouton FSE unique et intelligent :
  // - depuisStellair = true (clic direct sur le panneau Stellair) : ne bloque/n'annule JAMAIS parce que Somelog est sur un autre patient !
  // - Ne JAMAIS annuler/réinitialiser une FSE déjà ouverte en cours (prise en charge, actes, mutuelle, récap, sécu) ou en pause !
  // - Si une FSE précédente est terminée -> reset propre + lecture CV.
  function demarrer(ici = false, manuel = false, forcerNouvelle = false, depuisStellair = false) {
    const lieSomelog = lireCfg().lienSomelog !== false && !depuisStellair;
    pasDdnActive = lireCfg().lienSomelog !== false ? lireDdnSomelogActive() : '';
    const idDom = lireIdentitePatient();
    const ddnSurPage = idDom.ddn || ddnActuelle || resume.ddn || '';
    const dansFseEnCours = estDansWizardFSE();
    const fseDejaFinie = Boolean(resume.validee || resume.pret || (ddnTerminee && ddnSurPage === ddnTerminee));
    const autrePatientSomelog = Boolean(lieSomelog && pasDdnActive && !dansFseEnCours && (
      (ddnSurPage && ddnSurPage !== pasDdnActive)
      || (ddnTerminee && ddnTerminee !== pasDdnActive)
    ));

    // Si une FSE est en pause ou en mode manuel (non terminée), Reprendre/FSE reprend toujours en auto sans jamais l'annuler
    if (!manuel && !forcerNouvelle && !fseDejaFinie && flux && (flux.pause || flux.manuel)) {
      return reprendre(true);
    }

    // Ne lance une nouvelle FSE (reset + CV) que si demandé explicitement, ou FSE précédente finie, ou discordance depuis Somelog hors FSE en cours
    const doitNouvelleFse = !manuel && !dansFseEnCours && (forcerNouvelle || fseDejaFinie || (autrePatientSomelog && !ici));

    if (doitNouvelleFse) {
      ddnTerminee = '';
      resetPatientStellair(false);
      flux = { debut: Date.now(), faits: [], manuel: false, ignorerSomelog: Boolean(depuisStellair || lireCfg().lienSomelog === false) };
      activite = Date.now();
      sauver();
      if (!trouverBoutonLireCV() && !lignesBeneficiaires().length) {
        const bAcc = trouverBoutonRetourAccueil();
        if (bAcc) cliquer(bAcc, true);
      }
      afficher('Nouvelle FSE : lecture Carte Vitale…');
      return;
    }

    const ignorerSomelog = Boolean(depuisStellair || !lieSomelog || dansFseEnCours || ici);
    // Crée flux avant findIndex pour que ETAPES[0] voie flux.ignorerSomelog
    flux = {
      debut: Date.now(),
      faits: [],
      manuel,
      ignorerSomelog,
    };
    const idxCourant = ETAPES.findIndex((e) => e.detecte());
    const surEtapeInterne = !manuel && (dansFseEnCours || idxCourant >= 1);
    const surPageInterne = !manuel && (ici || surEtapeInterne);
    flux.faits = manuel ? [...TOUTES_SAUF_FIN] : (idxCourant >= 1 ? ETAPES.slice(0, idxCourant).map((e) => e.nom) : []);
    if (!manuel && present('Rechercher un favori') && (totalActes() || 0) > 0) forcerSuivantActes = true;
    const mNow = lireMotifs();
    if (mNow || !surPageInterne) motifActuel = mNow;
    if (idDom.ddn || !surPageInterne) ddnActuelle = idDom.ddn;
    if (idDom.nom || !surPageInterne) nomActuel = idDom.nom;
    miroir = false;
    bloqueeRaison = '';
    activite = Date.now();

    if (!surPageInterne) {
      ddnTerminee = '';
      resetPatientStellair(false);
    } else if (ddnActuelle) {
      noter({ ddn: ddnActuelle, identite: nomActuel });
    }
    if (surPageInterne) sauterPagesAvantActuelle();
    sauver();
    afficher(manuel ? 'Mode manuel : pont actif' : (surPageInterne ? `FSE : reprise (${etapeVisibleActuelle() || 'page courante'})…` : 'FSE en cours…'));
  }

  function terminer(msg) {
    flux = null;
    sauver();
    if (/^(⚠|Erreur|Temps dépassé)/.test(msg)) montrerMiroir(msg.replace(/^⚠\s*/, ''));
    else bloqueeRaison = '';
    afficher(msg);
  }

  /* ---------- Réception des commandes à distance depuis Somelog ---------- */
  let derniereCmdExecutee = '';
  async function executerCommande(cmd) {
    if (!cmd || !cmd.id || cmd.id === derniereCmdExecutee) return;
    if (cmd.t && Date.now() - cmd.t > 30000) return;
    derniereCmdExecutee = cmd.id;

    switch (cmd.action) {
      case 'ping': break; // réveille simplement l'onglet et republie l'état live
      case 'demarrer': demarrer(false, false, false); break;
      case 'demarrer_ici': demarrer(true, false, false); break;
      case 'demarrer_manuel': demarrer(true, true, false); break;
      case 'reset_cv': reinitialiserEtLireCV(Boolean(cmd.payload?.lancer)); break;
      case 'pause': mettreEnPause(); break;
      case 'reprendre': reprendre(); break;
      case 'stop': terminer('Arrêté depuis Somelog'); break;
      case 'valider_ik': {
        const val = Number.isFinite(cmd.payload?.ik) ? cmd.payload.ik : (pasIkActif || 0);
        if (remplirEtValiderIk(val)) afficher(`IK = ${val} validé ✔`);
        break;
      }
      case 'annuler_ik': {
        if (annulerPopupIk()) afficher('Acte IK annulé');
        break;
      }
      case 'choisir_benef': {
        const res = await selectionnerBeneficiaireParDdn(cmd.payload?.ddn || lireDdnSomelogActive(), true);
        afficher(res.ok ? `Patient ${res.nom || res.ddn} choisi ✔` : `⚠ ${res.raison}`);
        break;
      }
      case 'ajouter_favori': {
        const ok = cliquerFavoriActes(cmd.payload?.nom || '');
        if (ok) afficher(`+ ${cmd.payload.nom}`);
        else afficher(`⚠ Favori « ${cmd.payload?.nom} » introuvable`);
        setTimeout(() => publierEtatLive(true), 300);
        break;
      }
      case 'retirer_snp': {
        retirerActeSnp();
        break;
      }
      case 'retour_actes_snp': {
        await retourAuxActesPourSnp();
        break;
      }
      case 'suivant_actes': {
        forcerSuivantActes = true;
        if ((!flux || flux.pause) && present('Rechercher un favori')) {
          const b = plusBas(chercher(/^Suivant/));
          if (b) cliquer(cliquable(b), true);
        }
        break;
      }
      case 'cliquer_precedent': {
        const nav = trouverNavStellair();
        if (nav.precedent?.el) {
          cliquer(cliquable(nav.precedent.el), true);
          bloqueeRaison = '';
          setTimeout(() => rafraichirMiroir(true), 350);
        }
        break;
      }
      case 'cliquer_suivant': {
        const nav = trouverNavStellair();
        if (nav.suivant?.el) {
          cliquer(cliquable(nav.suivant.el), true);
          bloqueeRaison = '';
          setTimeout(() => rafraichirMiroir(true), 350);
        }
        break;
      }
      case 'supprimer_acte': {
        lireActesSaisis();
        const a = cacheActesSaisisDOM[cmd.payload?.index];
        if (a?.btnSuppr) {
          cliquer(a.btnSuppr, true);
          setTimeout(() => publierEtatLive(true), 300);
        }
        break;
      }
      case 'vider_seance': {
        lireActesSaisis();
        if (cacheBtnViderSeance) {
          cliquer(cacheBtnViderSeance, true);
          setTimeout(() => publierEtatLive(true), 300);
        }
        break;
      }
      case 'choisir_mode': choisirMode(cmd.payload?.choix); break;
      case 'valider_paiement': validerPaiement(); break;
      case 'sumup_envoyer': {
        const m = Number(cmd.payload?.montant) || cb || sumupEtat.montant;
        if (m > 0) envoyerSumUp(m, Boolean(cmd.payload?.relance));
        break;
      }
      case 'sumup_relancer': {
        const m = Number(cmd.payload?.montant) || sumupEtat.montant || cb;
        if (m > 0) envoyerSumUp(m, true);
        break;
      }
      case 'sumup_annuler': annulerSumUpSolo(false); break;
      case 'sumup_connecter': connecterSumUp(Boolean(cmd.payload?.reconfigurer)); break;
      case 'sumup_toggle_auto': {
        const c = lireCfg();
        ecrireCfg({ ...c, sumupAuto: !(c.sumupAuto !== false) });
        dessiner();
        break;
      }
      case 'definir_favori_auto': {
        ecrireCfg({ ...lireCfg(), favoriAuto: String(cmd.payload?.nom || '') });
        dessiner();
        break;
      }
      case 'ouvrir_miroir': montrerMiroir(); break;
      case 'fermer_miroir': miroir = false; bloqueeRaison = ''; dessiner(); break;
      case 'cliquer_miroir': {
        const idx = cmd.payload?.index;
        const item = listeMiroir[idx];
        if (item?.el) {
          if (item.type === 'check') {
            const inp = item.el.matches('input, [role="checkbox"], [role="radio"]') ? item.el : item.el.querySelector('input, [role="checkbox"], [role="radio"]');
            cliquer(inp || item.el, true);
          } else {
            cliquer(cliquable(item.el), true);
          }
          bloqueeRaison = '';
          setTimeout(() => rafraichirMiroir(true), 350);
        }
        break;
      }
      case 'renvoyer_fse': {
        noter({ pret: Date.now() });
        afficher('Renvoyée à Somelog ✔');
        break;
      }
      default: break;
    }
    publierEtatLive(true);
  }

  if (typeof GM_addValueChangeListener === 'function') {
    GM_addValueChangeListener(CLE_CMD_GM, (_n, _a, cmd) => {
      executerCommande(cmd);
      Promise.resolve().then(() => tick(true));
    });
  }

  /* ---------- Boucle principale réactive (MutationObserver + heartbeat de secours) ---------- */
  let occupe = false;
  let dernierPaiement = false;
  let surActes = false;
  let surChoixBenef = false;
  let dernierTick = 0;

  async function tick(force = false) {
    const now = Date.now();
    if (!force && now - dernierTick < 40) return;
    dernierTick = now;

    if (!panneau.isConnected) document.body.appendChild(panneau);
    surveillerRecap();
    executerCommande(GM_getValue(CLE_CMD_GM, null));

    const paiementAffiche = pagePaiement() || (!flux && cb > 0 && finVisible());
    const actesAffiches = present('Rechercher un favori');
    const benefAffiches = lignesBeneficiaires().length >= 1;
    if (paiementAffiche !== dernierPaiement || actesAffiches !== surActes || benefAffiches !== surChoixBenef) {
      dernierPaiement = paiementAffiche;
      surActes = actesAffiches;
      surChoixBenef = benefAffiches;
      dessiner();
    } else {
      publierEtatLive(false);
    }

    if (miroir && Date.now() - dernierMiroir > 1500) rafraichirMiroir();
    if (!flux || occupe || flux.pause) return;
    if (!flux.manuel && quotaSnpDetecte()) {
      const c = lireCfg();
      if (/\bSNP\b/i.test(c.favoriAuto || '')) ecrireCfg({ ...c, favoriAuto: '' });
      return bloquerSurPage('Quota 20 SNP/sem atteint : retire SNP et choisis une autre cotation', etapeVisibleActuelle());
    }
    if (!flux.attente && !flux.manuel && Date.now() - flux.debut > DUREE_MAX_MS) {
      return terminer(resume.validee ? 'FSE validée ✔ (fin manuelle)' : 'Temps dépassé, arrêt');
    }
    const etape = ETAPES.find((e) => !flux.faits.includes(e.nom) && e.detecte());
    if (!etape) {
      if (!flux.attente && !flux.manuel && Date.now() - activite > STUCK_MS) {
        // Si un rechargement ADRi ou un clic avalé a laissé l'écran sur une étape auto déjà marquée "faite", retente 1 fois automatiquement !
        const AUTO_RETRY = new Set(['bénéficiaire', 'fse', 'prise en charge', 'parcours', 'mutuelle']);
        const dejaFaitBloque = ETAPES.find((e) => AUTO_RETRY.has(e.nom) && flux.faits.includes(e.nom) && e.detecte());
        if (dejaFaitBloque) {
          flux.retries = flux.retries || {};
          if ((flux.retries[dejaFaitBloque.nom] || 0) < 1) {
            flux.retries[dejaFaitBloque.nom] = (flux.retries[dejaFaitBloque.nom] || 0) + 1;
            flux.faits = flux.faits.filter((n) => n !== dejaFaitBloque.nom);
            activite = Date.now();
            sauver();
            afficher(`Relance auto : ${dejaFaitBloque.nom}…`);
            return Promise.resolve().then(() => tick(true));
          }
        }
        if (!miroir) {
          montrerMiroir(`En attente sur l'écran (${etapeVisibleActuelle() || 'inconnu'})`);
        }
      }
      return;
    }
    miroir = false;
    bloqueeRaison = '';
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
        if (flux) { flux.faits = flux.faits.filter((n) => n !== etape.nom); sauver(); }
      } else {
        bloquerSurPage(e instanceof Arret ? e.message : 'Erreur : ' + e.message, etape.nom);
      }
    }
    activite = Date.now();
    occupe = false;
    publierEtatLive(true);
    // Enchaîne aussitôt si l'étape suivante est déjà affichée (zéro attente timer !)
    Promise.resolve().then(() => tick(true));
  }

  // MutationObserver réveille tick() instantanément dès que Stellair change d'écran (même en onglet arrière-plan !)
  new MutationObserver(() => { if (!occupe) tick(false); })
    .observe(document.body, { childList: true, subtree: true });
  setInterval(() => tick(false), 250);

  /* ---------- Panneau UI compact vert #2e9678 (jamais écrasé, SumUp/Clavier en en-tête) ---------- */
  if (!document.getElementById('copilote-stellair-css')) {
    const stCss = document.createElement('style');
    stCss.id = 'copilote-stellair-css';
    stCss.textContent = `
      #copilote-stellair, #copilote-stellair * { box-sizing: border-box; }
      #copilote-stellair > *, #copilote-stellair .st-body > *, #copilote-stellair .st-mir-scroll > * { flex-shrink: 0; }
    `;
    document.head.appendChild(stCss);
  }

  const CLE_REPLIE = 'copilote-v2-stellair-replie';
  const estMobileStellair = () => /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent) || window.innerWidth <= 760;
  let replie = (() => {
    try {
      const saved = localStorage.getItem(CLE_REPLIE);
      if (saved !== null) return saved === '1';
    } catch { /* rien */ }
    return estMobileStellair();
  })();
  const fixerReplie = (v) => {
    replie = v;
    try { localStorage.setItem(CLE_REPLIE, v ? '1' : '0'); } catch { /* rien */ }
    dessiner();
  };

  const panneau = document.createElement('div');
  panneau.id = 'copilote-stellair';

  function appliquerStylePanneau() {
    if (replie) {
      Object.assign(panneau.style, {
        position: 'fixed', right: '10px', bottom: '108px', top: 'auto', zIndex: 99999,
        width: '46px', height: '46px', padding: '0', border: '0', borderRadius: '999px',
        background: 'transparent', boxShadow: 'none', display: 'flex',
        flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
        maxHeight: 'none', overflow: 'visible', gap: '0',
      });
    } else {
      Object.assign(panneau.style, {
        position: 'fixed', right: '10px', bottom: '108px', top: 'auto', zIndex: 99999,
        width: '264px', height: 'auto', display: 'flex', flexDirection: 'column', gap: '0',
        padding: '0', background: '#fff', border: '2px solid #2e9678', borderRadius: '11px',
        boxShadow: '0 6px 20px rgba(0,0,0,.18)', font: '12.5px/1.3 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif',
        maxHeight: '72vh', overflow: 'hidden', alignItems: 'stretch', justifyContent: 'flex-start',
      });
    }
  }

  let message = '';
  let reglagesOuverts = false;
  function afficher(m) { message = m; dessiner(); }

  const bouton = (texte, style, action) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = texte;
    b.style.cssText = style;
    b.onclick = action;
    return b;
  };

  function dessiner() {
    appliquerStylePanneau();
    panneau.replaceChildren();

    if (replie) {
      const fondBulle = (flux && flux.attente) || (!flux && cb > 0 && finVisible()) || bloqueeRaison
        ? '#e08a00'
        : flux ? '#2f6fd6' : '#2e9678';
      const bulle = bouton('FSE', `width:46px;height:46px;border-radius:999px;border:0;background:${fondBulle};color:#fff;font-size:12px;font-weight:700;letter-spacing:.03em;cursor:pointer;box-shadow:0 3px 10px rgba(0,0,0,.24);display:flex;align-items:center;justify-content:center;`, () => fixerReplie(false));
      bulle.title = `Ouvrir FSE v${VERSION}`;
      panneau.append(bulle);
      publierEtatLive(true);
      return;
    }

    const st = (fond, texte = '#fff', plus = '') => `padding:7px 9px;border:0;border-radius:7px;background:${fond};color:${texte};font-weight:600;font-size:12px;cursor:pointer;${plus}`;
    const apiActive = lireCfg().sumupAuto !== false;
    const lieSomelog = lireCfg().lienSomelog !== false;
    const suConnecte = sumupConnecte();

    // En-tête vert #2e9678 compact : titre + petits boutons PAS, SumUp, Clavier, Reset, ⚙, –
    const entete = document.createElement('div');
    entete.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:3px;padding:6px 7px;background:#2e9678;color:#fff;font-weight:700;font-size:12px;user-select:none';
    const titreEnt = document.createElement('span');
    titreEnt.textContent = 'FSE';
    titreEnt.title = `Stellair v${VERSION}`;
    titreEnt.style.cssText = 'cursor:pointer;letter-spacing:.2px';
    titreEnt.onclick = () => fixerReplie(true);

    const cmds = document.createElement('span');
    cmds.style.cssText = 'display:flex;gap:3px;align-items:center';
    const bPas = bouton(
      lieSomelog ? 'PAS' : 'PAS off',
      lieSomelog
        ? 'border:1px solid rgba(255,255,255,.45);background:rgba(255,255,255,.24);color:#fff;border-radius:5px;cursor:pointer;font-size:10px;font-weight:700;padding:2px 4px'
        : 'border:1px solid rgba(255,255,255,.25);background:rgba(0,0,0,.22);color:#fef08a;border-radius:5px;cursor:pointer;font-size:10px;font-weight:700;padding:2px 4px',
      () => {
        const c = lireCfg();
        const nv = !lieSomelog;
        ecrireCfg({ ...c, lienSomelog: nv });
        pasDdnActive = nv ? lireDdnSomelogActive() : '';
        if (!nv && bloqueeRaison && /Somelog|DDN/i.test(bloqueeRaison)) {
          bloqueeRaison = '';
          miroir = false;
        }
        afficher(nv ? 'Lien Somelog réactivé' : 'Mode autonome (sans Somelog)');
      },
    );
    bPas.title = lieSomelog ? 'Lié à Somelog (cliquer pour passer en mode autonome sans Somelog)' : 'Mode autonome sans Somelog (cliquer pour réactiver le lien Somelog)';
    cmds.append(bPas);

    const bSu = bouton(
      apiActive ? 'SumUp' : 'SumUp off',
      apiActive
        ? 'border:1px solid rgba(255,255,255,.45);background:rgba(255,255,255,.24);color:#fff;border-radius:5px;cursor:pointer;font-size:10px;font-weight:700;padding:2px 4px'
        : 'border:1px solid rgba(255,255,255,.22);background:rgba(0,0,0,.15);color:rgba(255,255,255,.78);border-radius:5px;cursor:pointer;font-size:10px;font-weight:600;padding:2px 4px',
      () => { const c = lireCfg(); ecrireCfg({ ...c, sumupAuto: !apiActive }); dessiner(); },
    );
    bSu.title = apiActive ? 'API SumUp active (cliquer pour couper)' : 'API SumUp coupée (cliquer pour activer)';
    cmds.append(bSu);

    if (apiActive && suConnecte) {
      const bClav = bouton(
        'Clavier',
        'border:1px solid rgba(255,255,255,.35);background:rgba(255,255,255,.16);color:#fff;border-radius:5px;cursor:pointer;font-size:10px;font-weight:600;padding:2px 5px',
        demanderMontantSumUpManuel,
      );
      bClav.title = 'Encaissement manuel SumUp Solo';
      cmds.append(bClav);
    }

    cmds.append(
      bouton('Reset', 'border:1px solid rgba(255,255,255,.35);background:rgba(255,255,255,.16);color:#fff;border-radius:5px;cursor:pointer;font-size:10px;font-weight:600;padding:2px 5px', () => reinitialiserEtLireCV(false)),
      bouton('⚙', 'border:0;background:rgba(255,255,255,.18);color:#fff;border-radius:5px;cursor:pointer;font-size:11px;padding:2px 5px', () => {
        reglagesOuverts = !reglagesOuverts;
        dessiner();
      }),
      bouton('–', 'border:0;background:rgba(255,255,255,.18);color:#fff;border-radius:5px;cursor:pointer;font-size:12px;font-weight:700;padding:1px 6px', () => fixerReplie(true)),
    );
    entete.append(titreEnt, cmds);
    panneau.append(entete);

    const body = document.createElement('div');
    body.className = 'st-body';
    body.style.cssText = 'padding:8px;display:flex;flex-direction:column;gap:6px;overflow-y:auto;max-height:calc(72vh - 34px)';
    panneau.append(body);

    const ddnAffichee = resume.ddn || ddnActuelle;
    const nomAffiche = resume.identite || nomActuel;
    if (ddnAffichee || nomAffiche) {
      const concorde = lieSomelog && pasDdnActive && ddnAffichee ? pasDdnActive === ddnAffichee : null;
      const boxId = document.createElement('div');
      boxId.style.cssText = `font-size:11px;padding:5px 7px;border-radius:7px;white-space:pre-line;font-weight:600;${
        concorde === false
          ? 'background:#fdeaea;color:#9c1c1c;border:1px solid #f5b5b5'
          : 'background:#e8f6ee;color:#1a6d3c;border:1px solid #9dd9b6'
      }`;
      const txtId = document.createElement('div');
      txtId.textContent = [
        `${nomAffiche || 'Patient'}${ddnAffichee ? ' (' + ddnAffichee + ')' : ''}`,
        !lieSomelog ? 'Mode autonome (sans Somelog)' : concorde === true ? 'Concordant Somelog' : concorde === false ? `Somelog : ${pasDdnActive}` : '',
      ].filter(Boolean).join('\n');
      boxId.append(txtId);
      if (concorde === false) {
        boxId.append(bouton(
          'Continuer sans Somelog',
          'margin-top:4px;width:100%;padding:3px 6px;border:1px solid #f5b5b5;border-radius:5px;background:#fff;color:#9c1c1c;font-size:10.5px;font-weight:600;cursor:pointer',
          () => {
            ecrireCfg({ ...lireCfg(), lienSomelog: false });
            pasDdnActive = '';
            if (bloqueeRaison && /Somelog|DDN/i.test(bloqueeRaison)) { bloqueeRaison = ''; miroir = false; }
            if (flux?.pause) reprendre(true);
            else afficher('Mode autonome (sans Somelog)');
          },
        ));
      }
      body.append(boxId);
    } else if (!lieSomelog) {
      const badge = document.createElement('div');
      badge.textContent = 'Mode autonome (sans Somelog)';
      badge.style.cssText = 'font-size:10.5px;padding:3px 6px;border-radius:6px;background:#f1f5f9;color:#475569;text-align:center;font-weight:600';
      body.append(badge);
    } else if (pasDdnActive) {
      const badge = document.createElement('div');
      badge.textContent = `Cible PAS : ${pasDdnActive}`;
      badge.style.cssText = 'font-size:11px;padding:3px 6px;border-radius:6px;background:#eef6ff;color:#1d4e89;text-align:center;font-weight:600';
      body.append(badge);
    }

    if (surChoixBenef && pasDdnActive && (!flux || flux.manuel || flux.pause)) {
      body.append(bouton(`Choisir ${pasDdnActive}`, st('#2f6fd6', '#fff', 'font-size:11.5px;padding:6px'), async () => {
        const res = await selectionnerBeneficiaireParDdn(pasDdnActive, true);
        afficher(res.ok ? `Patient ${res.nom || res.ddn} choisi` : res.raison);
      }));
    }

    if (reglagesOuverts) {
      const cfg = lireCfg();
      const box = document.createElement('div');
      box.style.cssText = 'display:flex;flex-direction:column;gap:4px;font-size:11px;padding:6px;background:#f5f7fa;border-radius:7px;border:1px solid #e2e8f0';
      const champ = (label, cle) => {
        const l = document.createElement('label');
        l.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:4px';
        l.textContent = label;
        const inp = document.createElement('input');
        inp.type = 'number';
        inp.step = '100';
        inp.value = cfg[cle];
        inp.style.cssText = 'width:58px;padding:2px 4px;border:1px solid #cbd5e1;border-radius:4px';
        inp.onchange = () => {
          const n = Math.max(200, parseInt(inp.value, 10) || DEFAUT_CFG[cle]);
          ecrireCfg({ ...lireCfg(), [cle]: n });
        };
        l.append(inp);
        return l;
      };
      const chkAuto = document.createElement('label');
      const cbAuto = document.createElement('input');
      cbAuto.type = 'checkbox';
      cbAuto.checked = cfg.autoBeneficiaire !== false;
      cbAuto.onchange = () => ecrireCfg({ ...lireCfg(), autoBeneficiaire: cbAuto.checked });
      chkAuto.append(cbAuto, ' Auto bénéficiaire');

      box.append(
        chkAuto,
        champ('ALD (ms)', 'attenteAldMs'),
        champ('Actes (ms)', 'stableActesMs'),
        bouton(
          suConnecte ? `SumUp (${getSumUpVal('lecteur_nom') || 'configuré'})` : 'Configurer SumUp Solo',
          'padding:5px;border:1px solid #2e9678;border-radius:6px;background:#f0fdfa;color:#115e59;font-size:11px;font-weight:600;cursor:pointer',
          ouvrirModalConfigSumUp,
        ),
      );
      body.append(box);
    }

    if ((flux && flux.attente) || (!flux && cb > 0 && finVisible())) {
      const q = document.createElement('div');
      q.textContent = `Paiement ${eur(cb)} :`;
      q.style.cssText = 'font-weight:700;color:#1d2a3a;font-size:12px';
      body.append(q);
      for (const [cle, m] of Object.entries(MODES)) {
        body.append(bouton(m.bouton, st(m.sumup ? '#2e9678' : '#2f6fd6'), () => choisirMode(cle)));
      }
      body.append(bouton('Plus tard', 'padding:5px;border:1px solid #cbd5e1;border-radius:7px;background:#fff;color:#334155;font-size:11.5px;cursor:pointer', () => choisirMode('plus tard')));
    }

    if (pagePaiement() && !(flux && !flux.manuel && flux.choix)) {
      body.append(bouton('Valider paiement', st('#2e9678'), validerPaiement));
    }

    if (surActes && flux && !flux.manuel && !flux.pause) {
      body.append(bouton('Suivant maintenant', st('#2e9678'), () => { forcerSuivantActes = true; }));
    }

    if (quotaSnpDetecte()) {
      const bSnp = document.createElement('div');
      bSnp.style.cssText = 'padding:6px 7px;border-radius:7px;background:#fffbeb;border:1px solid #f59e0b;color:#92400e;font-size:11px;display:flex;flex-direction:column;gap:4px';
      bSnp.append(Object.assign(document.createElement('div'), {
        textContent: 'Quota 20 SNP/semaine atteint',
        style: 'font-weight:700',
      }));
      if (surActes) {
        bSnp.append(bouton('Retirer SNP', 'padding:5px;border:1px solid #e11d48;border-radius:6px;background:#fff;color:#be123c;font-weight:700;font-size:11px;cursor:pointer', retirerActeSnp));
        const autresFavs = detecterFavorisActes().filter((f) => !/\bSNP\b/i.test(f)).slice(0, 6);
        if (autresFavs.length) {
          const wrapF = document.createElement('div');
          wrapF.style.cssText = 'display:flex;flex-wrap:wrap;gap:3px';
          for (const nomF of autresFavs) {
            wrapF.append(bouton(nomF, 'padding:3px 6px;border:1px solid #cbd5e1;border-radius:5px;background:#fff;color:#1e293b;font-size:10.5px;font-weight:600;cursor:pointer', () => {
              cliquerFavoriActes(nomF);
              afficher(`Favori : ${nomF}`);
            }));
          }
          bSnp.append(wrapF);
        }
      } else {
        bSnp.append(bouton('← Retour aux actes (retirer SNP)', st('#e08a00', '#fff', 'padding:5px;font-size:11px'), retourAuxActesPourSnp));
      }
      body.append(bSnp);
    }

    // Boutons principaux : FSE / Manuel, ou Reprendre auto (en pause ou en mode Manuel) / Pause + Stop
    if (!flux || flux.pause || flux.manuel) {
      const rowMain = document.createElement('div');
      rowMain.style.cssText = 'display:flex;gap:5px;align-items:stretch';
      const labelMain = flux?.manuel ? 'Reprendre auto' : flux?.pause ? 'Reprendre FSE' : 'FSE';
      const bFse = bouton(
        labelMain,
        st('#2e9678', '#fff', 'flex:2;padding:9px 8px;font-size:13px;font-weight:700'),
        () => (flux && (flux.pause || flux.manuel) ? reprendre(true) : demarrer(estDansEtapeFSE(), false, false, true)),
      );
      const bMan = bouton(
        flux ? 'Stop' : 'Manuel',
        flux
          ? 'flex:1;padding:6px 5px;border:1px solid #e11d48;border-radius:7px;background:#fff;color:#be123c;font-size:11px;font-weight:600;cursor:pointer'
          : 'flex:1;padding:6px 5px;border:1px solid #cbd5e1;border-radius:7px;background:#f8fafc;color:#475569;font-size:11px;font-weight:600;cursor:pointer',
        () => (flux ? terminer('Arrêté') : demarrer(true, true, false, true)),
      );
      rowMain.append(bFse, bMan);
      body.append(rowMain);
    } else {
      const rowRun = document.createElement('div');
      rowRun.style.cssText = 'display:flex;gap:5px';
      rowRun.append(
        bouton('Pause', st('#e08a00', '#fff', 'flex:1;padding:7px'), mettreEnPause),
        bouton('Stop', 'flex:1;padding:7px;border:1px solid #e11d48;border-radius:7px;background:#fff;color:#be123c;font-weight:600;font-size:12px;cursor:pointer', () => terminer('Arrêté')),
      );
      body.append(rowRun);
    }

    // Statut SumUp compact (uniquement si action/statut en cours ou plusieurs lecteurs)
    const montantActif = sumupEtat.montant > 0 ? sumupEtat.montant : cb;
    if (apiActive && !suConnecte) {
      body.append(bouton('Configurer SumUp Solo', 'padding:5px;border:1px solid #cbd5e1;border-radius:7px;background:#f8fafc;color:#1e293b;font-size:11px;font-weight:600;cursor:pointer', ouvrirModalConfigSumUp));
    } else if (apiActive && suConnecte) {
      const lecteurs = lireLecteursCache().filter((r) => r.status === 'paired');
      if (lecteurs.length >= 2) {
        const selRapide = document.createElement('select');
        selRapide.style.cssText = 'width:100%;padding:4px 6px;border:1px solid #cbd5e1;border-radius:6px;background:#fff;font-size:11px;color:#0f172a';
        const actuel = getSumUpVal('lecteur');
        for (const r of lecteurs) {
          const o = document.createElement('option');
          o.value = r.id;
          o.textContent = r.name || 'Solo';
          if (r.id === actuel) o.selected = true;
          selRapide.append(o);
        }
        selRapide.onchange = () => {
          const r = lecteurs.find((x) => x.id === selRapide.value);
          if (r) { setSumUpVal('lecteur', r.id); setSumUpVal('lecteur_nom', r.name || 'Solo'); dessiner(); }
        };
        body.append(selRapide);
      }
      if (sumupEtat.statut === 'attente') {
        const boxSu = document.createElement('div');
        boxSu.style.cssText = 'padding:6px;border-radius:7px;background:#fffbeb;color:#92400e;border:1px solid #fcd34d;font-size:11px;font-weight:600;text-align:center;white-space:pre-line';
        boxSu.textContent = `SumUp ${eur(montantActif)}\n${sumupEtat.detail || 'En attente carte…'}`;
        body.append(boxSu);
        const rSu = document.createElement('div');
        rSu.style.cssText = 'display:flex;gap:4px';
        rSu.append(
          bouton('Relancer', st('#2f6fd6', '#fff', 'flex:1;padding:5px;font-size:11px'), () => envoyerSumUp(montantActif, true)),
          bouton('Annuler', 'flex:1;padding:5px;border:1px solid #fca5a5;border-radius:7px;background:#fff;color:#b91c1c;font-size:11px;font-weight:600;cursor:pointer', () => annulerSumUpSolo(false)),
        );
        body.append(rSu);
      } else if (sumupEtat.statut === 'succes') {
        const boxSu = document.createElement('div');
        boxSu.style.cssText = 'padding:5px;border-radius:7px;background:#e8f6ee;color:#1a6d3c;border:1px solid #9dd9b6;font-size:11.5px;font-weight:700;text-align:center';
        boxSu.textContent = `SumUp payé · ${eur(montantActif)}`;
        body.append(boxSu);
      } else if (sumupEtat.statut === 'echec') {
        const boxSu = document.createElement('div');
        boxSu.style.cssText = 'padding:5px;border-radius:7px;background:#fdeaea;color:#9c1c1c;border:1px solid #f5b5b5;font-size:11px;font-weight:600;text-align:center;white-space:pre-line';
        boxSu.textContent = `Échec ${eur(montantActif)}\n${sumupEtat.detail}`;
        body.append(boxSu);
        if (montantActif > 0) {
          body.append(bouton(`Relancer ${eur(montantActif)}`, st('#2e9678', '#fff', 'padding:6px'), () => envoyerSumUp(montantActif, true)));
        }
      } else if (cb > 0 && !((flux && flux.attente) || (!flux && finVisible()))) {
        body.append(bouton(`Lancer le paiement (${eur(cb)})`, st('#2e9678', '#fff', 'padding:7px'), () => envoyerSumUp(cb, false)));
      }
    } else if (cb > 0) {
      const sumup = document.createElement('div');
      sumup.textContent = `À encaisser : ${eur(cb)}`;
      sumup.style.cssText = 'padding:5px;border-radius:7px;background:#e8f6ee;color:#1a6d3c;border:1px solid #9dd9b6;font-weight:700;text-align:center;font-size:12px';
      body.append(sumup);
    }

    // Actions utiles uniquement si bloqué / miroir (scrollable proprement, JAMAIS écrasé !)
    if (miroir) {
      const utiles = listeMiroir.filter((c) => c.group === 'forcage' || c.group === 'modal' || c.type === 'perso');
      if (utiles.length) {
        const mirBox = document.createElement('div');
        mirBox.className = 'st-mir-scroll';
        mirBox.style.cssText = 'display:flex;flex-direction:column;gap:4px;max-height:140px;overflow-y:auto;padding-top:4px;border-top:1px solid #e2e8f0';
        for (const c of utiles.slice(0, 6)) {
          const idxReal = listeMiroir.indexOf(c);
          const pref = c.type === 'check' ? (c.checked ? '[✓] ' : '[ ] ') : '';
          mirBox.append(bouton(
            pref + c.t,
            'padding:5px 7px;border:1px solid #93c5fd;border-radius:6px;background:#eff6ff;color:#1e40af;font-size:11px;font-weight:600;cursor:pointer;text-align:left;overflow:hidden;text-overflow:ellipsis;white-space:nowrap',
            () => {
              const target = listeMiroir[idxReal];
              if (!target?.el) return;
              if (target.type === 'check') {
                const inp = target.el.matches('input, [role="checkbox"], [role="radio"]') ? target.el : target.el.querySelector('input, [role="checkbox"], [role="radio"]');
                cliquer(inp || target.el, true);
              } else {
                cliquer(cliquable(target.el), true);
              }
              setTimeout(() => rafraichirMiroir(true), 350);
            },
          ));
        }
        body.append(mirBox);
      }
    }

    if (resume.total) {
      const r = document.createElement('div');
      r.style.cssText = 'font-size:11px;color:#334155;border-top:1px solid #e2e8f0;padding-top:5px;white-space:pre-line';
      r.textContent = [
        [resume.motif, resume.ald && !/ALD/.test(resume.motif || '') && 'ALD'].filter(Boolean).join(' · '),
        resume.actes?.length && libelleActes(resume.actes),
        `Total ${resume.total} | Patient ${resume.patient}`,
        resume.pret ? 'Transmis à Somelog' : resume.validee ? 'FSE sécurisée → Somelog' : 'En cours…',
      ].filter(Boolean).join('\n');
      body.append(r);

      if (resume.validee) {
        body.append(bouton('Renvoyer à Somelog', 'padding:4px;border:1px solid #cbd5e1;border-radius:6px;background:#f8fafc;color:#334155;font-size:11px;cursor:pointer', () => {
          noter({ pret: Date.now() });
          afficher('Renvoyée à Somelog');
        }));
      }
    }

    if (message) {
      const m = document.createElement('div');
      m.textContent = message;
      m.style.cssText = 'font-size:11px;color:#475569';
      body.append(m);
    }

    publierEtatLive(true);
  }

  if (flux) message = 'FSE : reprise…';
  dessiner();
  document.body.appendChild(panneau);
})();

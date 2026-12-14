// ==UserScript==
// @name         [V2 BÊTA] Somelog Dictée → Ordo Vidal (mode Poso / Fréquence)
// @namespace    copilote-somelog-v2-beta
// @version      0.17
// @description  Launcher bêta indépendant : reçoit auto la section ORDONNANCE (--ordo), verrouille strictement sur le bon dossier patient (anti-prescription sur un autre patient), applique Antibioclic selon âge et poids, et prescrit dans Vidal (mode Poso).
// @match        https://somenor.net/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @connect      127.0.0.1
// @updateURL    https://raw.githubusercontent.com/asayet44/test/main/v2/somelog-dictee-ordo-beta.user.js
// @downloadURL  https://raw.githubusercontent.com/asayet44/test/main/v2/somelog-dictee-ordo-beta.user.js
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  const VERSION = typeof GM_info !== 'undefined' ? GM_info.script.version : '0.1';
  const CLE_PREFS_GEN = 'cp-beta-ordo-generiques';
  const CLE_CFG = 'cp-beta-ordo-cfg';

  const DEFAUT_CFG = {
    ecouterDicteeExam: true,
    lancerAutoApresDictee: true, // lance automatiquement dans Vidal dès réception d'une dictée (hors allergie ou poids manquant)
  };
  const lireCfg = () => {
    try { return { ...DEFAUT_CFG, ...JSON.parse(localStorage.getItem(CLE_CFG) || '{}') }; }
    catch { return { ...DEFAUT_CFG }; }
  };
  const ecrireCfg = (c) => { try { localStorage.setItem(CLE_CFG, JSON.stringify(c)); } catch { /* */ } };

  const lirePrefsGeneriques = () => {
    try { return GM_getValue(CLE_PREFS_GEN, {}) || {}; } catch { return {}; }
  };
  const sauverPrefGenerique = (cleNorm, ligneExacte) => {
    if (!cleNorm || !ligneExacte) return;
    const p = lirePrefsGeneriques();
    p[cleNorm] = ligneExacte;
    try { GM_setValue(CLE_PREFS_GEN, p); } catch { /* */ }
  };

  /* =========================================================================
     OUTILS DOM & SERVEUR SOMELOG (ASP.NET)
     ========================================================================= */
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const propre = (t) => (t || '').replace(/[\u200b-\u200d\ufeff\u00a0]/g, ' ').replace(/\s+/g, ' ').trim();
  const sansAccents = (t) => propre(t).normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const simple = (t) => propre(t).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[’']/g, "'").replace(/[-–—]/g, ' ').replace(/\s+/g, ' ').trim();
  const estUI = (el) => Boolean(el?.closest?.('[id^="cp-"], [id^="copilote-"], [id^="sr-"]'));
  const estVisible = (el) => {
    if (!el || !el.isConnected) return false;
    const cs = getComputedStyle(el);
    return cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity) > 0.01
      && (el.offsetWidth > 0 || el.offsetHeight > 0);
  };
  const cliquable = (el) => el?.closest?.('[onclick], button, a, label, td') || el;
  const texteDirect = (e) => propre([...e.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join(' '));
  const feuilles = (txt, racine = document) => {
    const root = racine === document ? (document.body || document.documentElement) : racine;
    if (!root) return [];
    const out = [];
    const vus = new Set();
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = w.nextNode())) {
      if (!n.nodeValue || !n.nodeValue.includes(txt)) continue;
      const el = n.parentElement;
      if (!el || vus.has(el) || el.tagName === 'SCRIPT' || el.tagName === 'STYLE' || el.tagName === 'OPTION') continue;
      if (texteDirect(el) === txt && !estUI(el)) { vus.add(el); out.push(el); }
    }
    return out;
  };

  function serveurOccupe() {
    try {
      const prm = window.Sys?.WebForms?.PageRequestManager?.getInstance?.();
      if (prm?.get_isInAsyncPostBack?.()) return true;
    } catch { /* */ }
    if ([...document.querySelectorAll('div, span, td, p, b, strong')].some(
      (e) => !estUI(e) && e.children.length <= 2 && /Acc[eè]s au serveur en cours/i.test(e.textContent || '') && estVisible(e)
    )) return true;
    return [...document.querySelectorAll('[id*="UpdateProgress"], [id*="Loading"], [class*="modalBackground"], [class*="blockUI"]')]
      .some((el) => !estUI(el) && estVisible(el));
  }

  async function attendreServeurLibre(maxMs = 7000) {
    const fin = Date.now() + maxMs;
    while (Date.now() < fin) {
      if (!serveurOccupe()) return true;
      await pause(80);
    }
    return false;
  }

  function attendre(test, maxMs = 6000) {
    return new Promise((resolve) => {
      const v0 = test();
      if (v0) return resolve(v0);
      let fini = false;
      const done = (v) => {
        if (fini) return;
        fini = true;
        obs.disconnect();
        clearInterval(iv);
        clearTimeout(to);
        resolve(v);
      };
      let tDeb = null;
      const check = () => {
        if (fini || tDeb) return;
        tDeb = setTimeout(() => {
          tDeb = null;
          if (fini) return;
          try { const v = test(); if (v) done(v); } catch { /* */ }
        }, 120);
      };
      const obs = new MutationObserver(check);
      obs.observe(document.body, { childList: true, subtree: true });
      const iv = setInterval(check, 220);
      const to = setTimeout(() => { clearTimeout(tDeb); done(null); }, maxMs);
    });
  }

  function setChampRecherche(el, v) {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, v);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true }));
  }

  function setValueComplet(el, v) {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype
      : el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    try { el.focus(); } catch { /* */ }
    el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    el.click();
    el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v);
    el.dispatchEvent(new KeyboardEvent('keydown', { key: String(v).slice(-1) || '0', bubbles: true }));
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new KeyboardEvent('keyup', { key: String(v).slice(-1) || '0', bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.dispatchEvent(new Event('blur', { bubbles: true }));
    try { el.blur(); } catch { /* */ }
  }

  /* =========================================================================
     CONTEXTE PATIENT (TRANCHE D'ÂGE + ALLERGIES SOMELOG — ZÉRO IDENTITÉ)
     ========================================================================= */
  let poidsDicteKg = null;
  let dernierPatientCle = '';

  function clePatientSomelog() {
    const t = document.body?.textContent || '';
    const mDdn = t.match(/\(\d{2}\/\d{2}\/\d{4}\)/);
    const mAge = t.match(/\b[MFH]\s+\d+\s*(?:a|m|j)[^\n(]{0,12}/i);
    return `${mDdn ? mDdn[0] : ''}|${mAge ? propre(mAge[0]) : ''}`.replace(/^\|$/, '');
  }

  function verifierChangementPatient() {
    const c = clePatientSomelog();
    if (!c || c === dernierPatientCle) return;
    const avaitPrecedent = Boolean(dernierPatientCle);
    dernierPatientCle = c; // Mis à jour AVANT rendreUI() pour éviter toute récursion infinie !
    if (avaitPrecedent) {
      poidsDicteKg = null;
      itemsFile = [];
      if (inpPoidsEl) inpPoidsEl.value = '';
      if (taEl) taEl.value = '';
      if (panneauEl) panneauEl.hidden = true;
      rendreUI();
    }
  }

  function lirePoidsSomelog() {
    if (Number.isFinite(poidsDicteKg) && poidsDicteKg >= 2 && poidsDicteKg <= 200) return poidsDicteKg;
    const sources = [
      ...[...document.querySelectorAll('textarea')].filter((t) => !estUI(t)).map((t) => t.value || ''),
      document.body?.textContent || '',
    ];
    for (const s of sources) {
      const m = s.match(/\b(?:poids\s*(?:de|:)?\s*)?(\d{1,3}(?:[.,]\d{1,2})?)\s*(?:kg|kilos?)\b/i);
      if (m) {
        const v = parseFloat(m[1].replace(',', '.'));
        if (Number.isFinite(v) && v >= 2 && v <= 200) return v;
      }
    }
    return null;
  }

  function prisesParJour(freq) {
    const f = simple(freq);
    if (/toutes les 4 heures/.test(f)) return 6;
    if (/toutes les 6 heures/.test(f)) return 4;
    if (/toutes les 8 heures/.test(f)) return 3;
    if (/toutes les 12 heures/.test(f)) return 2;
    if (/par jour|par 24 heures|une seule prise/.test(f)) return 1;
    return 2;
  }

  // Calcule la dose exacte par prise à partir d'un dosage mg/kg/j ou mg/kg/prise et de la concentration Vidal (ex. 500 mg/5 ml)
  function calculerDoseAuPoids(med, titreVidal, poidsKg) {
    if (!med.doseMgKg || !Number.isFinite(poidsKg)) return null;
    const nbPrises = med.doseParPrise ? 1 : prisesParJour(med.frequence);
    const mgParPrise = (med.doseMgKg * poidsKg) / nbPrises;

    // Extrait concentration « X mg / Y ml » (ex. 500 mg/5 ml -> 100 mg/mL), « 100 mg/12,5 mg/ml » (Augmentin péd -> 100 mg/mL) ou « 2,4 % »
    const src = `${titreVidal || ''} ${med.cible || ''} ${med.nom || ''}`;
    let mgParMl = null;
    let mlParCuillere = 5;
    const mAugPed = src.match(/(\d+(?:[.,]\d+)?)\s*mg\s*\/\s*\d+(?:[.,]\d+)?\s*mg\s*\/\s*(\d+(?:[.,]\d+)?)?\s*ml/i);
    const mConc = src.match(/(\d+(?:[.,]\d+)?)\s*mg\s*\/\s*(\d+(?:[.,]\d+)?)?\s*ml/i);
    if (mAugPed) {
      const mg = parseFloat(mAugPed[1].replace(',', '.'));
      const ml = mAugPed[2] ? parseFloat(mAugPed[2].replace(',', '.')) : 1;
      if (mg > 0 && ml > 0) mgParMl = mg / ml;
    } else if (mConc) {
      const mg = parseFloat(mConc[1].replace(',', '.'));
      const ml = mConc[2] ? parseFloat(mConc[2].replace(',', '.')) : 1;
      if (mg > 0 && ml > 0) {
        mgParMl = mg / ml;
        if (ml > 1) mlParCuillere = ml;
      }
    } else if (/2[.,]4\s*%/.test(src)) {
      mgParMl = 24;
    }

    let mgParPriseFinal = mgParPrise;
    let notePlafond = '';
    const plafond = med.plafondMgJour || (/amox|augmentin/i.test(src) ? 3000 : null);
    if (!med.doseParPrise && plafond && mgParPrise * nbPrises > plafond) {
      mgParPriseFinal = plafond / nbPrises;
      notePlafond = ` [plafonné ${plafond / 1000} g/j]`;
    }

    if (mgParMl) {
      const mlBrut = mgParPriseFinal / mgParMl;
      const mlArrondi = Math.max(0.5, Math.round(mlBrut * 2) / 2); // arrondi à 0,5 mL près
      const cmArrondi = Math.max(0.25, Math.round((mlBrut / mlParCuillere) * 4) / 4); // arrondi au 1/4 de cuillère-mesure
      const note = `${med.doseMgKg} mg/kg/${med.doseParPrise ? 'prise' : 'j'} (${poidsKg} kg) = ${Math.round(mgParPriseFinal)} mg/prise (${mlArrondi} mL)${notePlafond}`;
      return { ml: mlArrondi, cm: cmArrondi, mgParPrise: Math.round(mgParPriseFinal), note };
    }

    // Forme solide (comprimé / sachet X mg)
    const mSol = src.match(/(\d+(?:[.,]\d+)?)\s*(mg|g)\b/i);
    if (mSol) {
      const unitMg = parseFloat(mSol[1].replace(',', '.')) * (mSol[2].toLowerCase() === 'g' ? 1000 : 1);
      if (unitMg > 0) {
        const nb = Math.max(0.5, Math.round((mgParPriseFinal / unitMg) * 2) / 2);
        const note = `${med.doseMgKg} mg/kg/${med.doseParPrise ? 'prise' : 'j'} (${poidsKg} kg) = ${Math.round(mgParPriseFinal)} mg/prise${notePlafond}`;
        return { qteSolide: nb, mgParPrise: Math.round(mgParPriseFinal), note };
      }
    }
    return null;
  }

  function lireAgeAns() {
    const t = document.body?.textContent || '';
    const mAM = t.match(/\b[MFH]\s+(\d+)\s*a(?:ns?)?\s*(?:(\d+)\s*m)?\b/i);
    if (mAM) return parseInt(mAM[1], 10) + (mAM[2] ? parseInt(mAM[2], 10) / 12 : 0);
    const mM = t.match(/\b[MFH]\s+(\d+)\s*(m|mois)\b/i);
    if (mM) return parseInt(mM[1], 10) / 12;
    const mJ = t.match(/\b[MFH]\s+(\d+)\s*(j|jours?)\b/i);
    if (mJ) return parseInt(mJ[1], 10) / 365;
    return null;
  }

  function lireSexeSomelog() {
    const t = document.body?.textContent || '';
    const m = t.match(/\b([MFH])\s+\d+\s*(?:a|m|j)\b/i);
    if (!m) return '';
    return m[1].toUpperCase() === 'F' ? 'F' : 'H';
  }

  function lireTrancheAge() {
    const ans = lireAgeAns();
    if (ans === null) return 'adulte';
    if (ans < 2) return 'nourrisson';
    if (ans < 15) return 'enfant';
    return 'adulte';
  }

  /* =========================================================================
     BASE LOCALE ANTIBIOCLIC (ENRICHISSABLE FACILEMENT)
     1ère intention par défaut ; 2e intention / alternatives UNIQUEMENT si précisé
     ========================================================================= */
  const RE_2E_INT = /\b(?:2\s*(?:[eè]me|e|nde?)|deuxi[eè]me|seconde?)\s+intention\b|\ballergie\s*(?:b[eé]nigne\s*)?(?:[àa]\s*la\s*)?p[eé]ni/i;
  const RE_CI_BETA = /\bci\s*(?:b[eê]ta|β)|contre[\s-]*indication\s*(?:aux\s*)?(?:b[eê]ta|β)/i;

  const PROTOCOLES_ANTIBIOCLIC = [
    // ==================== OTITE MOYENNE AIGUË (MAJ oct 2024 / janv 2025) ====================
    {
      id: 'oma-enfant-inf2',
      label: 'OMA < 2a · Amox 10j',
      intention: 1,
      ageOk: (a) => a !== null && a < 2,
      reMatch: /\b(?:oma|otite)\b/i,
      reExclude: /conjonctiv|augmentin|clav|cefpo|orelox/i,
      creerMed: (poids) => {
        const petit = Number.isFinite(poids) && poids < 10;
        return {
          nom: petit ? 'Amoxicilline 250 mg/5 ml' : 'Amoxicilline 500 mg/5 ml',
          recherche: petit ? 'amoxicilline 250' : 'amoxicilline 500',
          cible: petit ? 'amoxicilline 250 mg/5 ml susp buv' : 'amoxicilline 500 mg/5 ml susp buv',
          qte: '', doseMgKg: 80, doseParPrise: false, plafondMgJour: 3000,
          frequence: 'Toutes les 12 heures', duree: '10', uniteDuree: 'Jour', unite: '',
          texte: 'Antibioclic OMA <2 ans (80 mg/kg/j en 2 prises, 10j)',
          protocole: 'Antibioclic · OMA 3m–2a (1ère int.)',
        };
      },
    },
    {
      id: 'oma-enfant-inf2-2e',
      label: 'OMA < 2a (2e int.) · Cefpo 10j',
      intention: 2,
      ageOk: (a) => a !== null && a < 2,
      reMatch: /\b(?:oma|otite)\b/i,
      creerMed: () => ({
        nom: 'Cefpodoxime enfant 40 mg/5 ml',
        recherche: 'cefpodoxime',
        cible: 'cefpodoxime 40 mg/5 ml enfant susp buv',
        qte: '1', doseMgKg: 8, doseParPrise: false, plafondMgJour: 400,
        frequence: 'Toutes les 12 heures', duree: '10', uniteDuree: 'Jour', unite: 'dose-poids',
        texte: 'Antibioclic OMA <2 ans 2e int. (8 mg/kg/j = 1 dose-poids ×2/j, 10j)',
        protocole: 'Antibioclic · OMA <2a (2e int.)',
      }),
    },
    {
      id: 'oma-conj-inf2',
      label: 'Otite-conj < 2a · Augm 10j',
      intention: 2,
      specifique: true,
      ageOk: (a) => a !== null && a < 2,
      reMatch: /otite[\s-]*conjonctiv|conjonctiv.*otite|(?:augmentin|clav).*(?:oma|otite)|(?:oma|otite).*(?:augmentin|clav)/i,
      creerMed: () => ({
        nom: 'Augmentin 100 mg/12,5 mg/ml',
        recherche: 'augmentin',
        cible: 'augmentin 100 mg/12,5 mg/ml nourrisson enfant susp buv',
        qte: '1', doseMgKg: 80, doseParPrise: false, plafondMgJour: 3000,
        frequence: 'Toutes les 8 heures', duree: '10', uniteDuree: 'Jour', unite: 'dose-poids',
        texte: 'Antibioclic otite-conjonctivite <2 ans (80 mg/kg/j en 3 prises = 1 dose-poids ×3/j, 10j)',
        protocole: 'Antibioclic · Otite-conj <2a',
      }),
    },
    {
      id: 'oma-enfant-sup2',
      label: 'OMA > 2a · Amox 5j',
      intention: 1,
      ageOk: (a) => a !== null && a >= 2 && a < 15,
      reMatch: /\b(?:oma|otite)\b/i,
      reExclude: /conjonctiv|augmentin|clav|r[eé]cidiv|otorrh|cefpo|orelox/i,
      creerMed: () => ({
        nom: 'Amoxicilline 500 mg/5 ml',
        recherche: 'amoxicilline 500',
        cible: 'amoxicilline 500 mg/5 ml susp buv',
        qte: '', doseMgKg: 80, doseParPrise: false, plafondMgJour: 3000,
        frequence: 'Toutes les 12 heures', duree: '5', uniteDuree: 'Jour', unite: '',
        texte: 'Antibioclic OMA >2 ans (80 mg/kg/j en 2 prises, 5j)',
        protocole: 'Antibioclic · OMA >2a (1ère int.)',
      }),
    },
    {
      id: 'oma-enfant-sup2-2e',
      label: 'OMA > 2a (2e int.) · Cefpo 5j',
      intention: 2,
      ageOk: (a) => a !== null && a >= 2 && a < 15,
      reMatch: /\b(?:oma|otite)\b/i,
      creerMed: () => ({
        nom: 'Cefpodoxime enfant 40 mg/5 ml',
        recherche: 'cefpodoxime',
        cible: 'cefpodoxime 40 mg/5 ml enfant susp buv',
        qte: '1', doseMgKg: 8, doseParPrise: false, plafondMgJour: 400,
        frequence: 'Toutes les 12 heures', duree: '5', uniteDuree: 'Jour', unite: 'dose-poids',
        texte: 'Antibioclic OMA >2 ans 2e int. (8 mg/kg/j = 1 dose-poids ×2/j, 5j)',
        protocole: 'Antibioclic · OMA >2a (2e int.)',
      }),
    },
    {
      id: 'oma-recid-sup2',
      label: 'OMA récid/otorr > 2a · 10j',
      intention: 2,
      specifique: true,
      ageOk: (a) => a !== null && a >= 2 && a < 15,
      reMatch: /(?:oma|otite).*(?:r[eé]cidiv|otorrh)|(?:r[eé]cidiv|otorrh).*(?:oma|otite)/i,
      creerMed: () => ({
        nom: 'Amoxicilline 500 mg/5 ml',
        recherche: 'amoxicilline 500',
        cible: 'amoxicilline 500 mg/5 ml susp buv',
        qte: '', doseMgKg: 80, doseParPrise: false, plafondMgJour: 3000,
        frequence: 'Toutes les 12 heures', duree: '10', uniteDuree: 'Jour', unite: '',
        texte: 'Antibioclic OMA récidivante/otorrhée >2 ans (80 mg/kg/j en 2 prises, 10j)',
        protocole: 'Antibioclic · OMA récid/otorrhée',
      }),
    },
    {
      id: 'oma-conj-sup2',
      label: 'Otite-conj > 2a · Augm 5j',
      intention: 2,
      specifique: true,
      ageOk: (a) => a !== null && a >= 2 && a < 15,
      reMatch: /otite[\s-]*conjonctiv|conjonctiv.*otite|(?:augmentin|clav).*(?:oma|otite)|(?:oma|otite).*(?:augmentin|clav)/i,
      creerMed: () => ({
        nom: 'Augmentin 100 mg/12,5 mg/ml',
        recherche: 'augmentin',
        cible: 'augmentin 100 mg/12,5 mg/ml enfant susp buv',
        qte: '1', doseMgKg: 80, doseParPrise: false, plafondMgJour: 3000,
        frequence: 'Toutes les 8 heures', duree: '5', uniteDuree: 'Jour', unite: 'dose-poids',
        texte: 'Antibioclic otite-conjonctivite >2 ans (80 mg/kg/j en 3 prises = 1 dose-poids ×3/j, 5j)',
        protocole: 'Antibioclic · Otite-conj >2a',
      }),
    },
    {
      id: 'oma-adulte',
      label: 'OMA · Amox 1g ×3 · 5j',
      intention: 1,
      ageOk: (a) => a === null || a >= 15,
      reMatch: /\b(?:oma|otite)\b/i,
      reExclude: /cefurox|zinnat|cefpo|orelox|pristinam|pyostac/i,
      creerMed: () => ({
        nom: 'Amoxicilline 1 g',
        recherche: 'amoxicilline 1 g',
        cible: 'amoxicilline 1 g cp',
        qte: '1', doseMgKg: null, doseParPrise: false,
        frequence: 'Toutes les 8 heures', duree: '5', uniteDuree: 'Jour', unite: '',
        texte: 'Antibioclic OMA adulte (3 g/j, 5j)',
        protocole: 'Antibioclic · OMA adulte (1ère int.)',
      }),
    },
    {
      id: 'oma-adulte-2e',
      label: 'OMA (2e int.) · Céfuroxime 5j',
      intention: 2,
      ageOk: (a) => a === null || a >= 15,
      reMatch: /\b(?:oma|otite)\b/i,
      creerMed: () => ({
        nom: 'Céfuroxime 250 mg',
        recherche: 'cefuroxime 250',
        cible: 'cefuroxime 250 mg cp',
        qte: '1', doseMgKg: null, doseParPrise: false,
        frequence: 'Toutes les 12 heures', duree: '5', uniteDuree: 'Jour', unite: '',
        texte: 'Antibioclic OMA adulte 2e int. (250 mg ×2/j, 5j)',
        protocole: 'Antibioclic · OMA adulte (2e int.)',
      }),
    },
    {
      id: 'oma-adulte-ci',
      label: 'OMA (CI β-lact) · Pristina 5j',
      intention: 3,
      ageOk: (a) => a === null || a >= 15,
      reMatch: /\b(?:oma|otite)\b/i,
      creerMed: () => ({
        nom: 'Pristinamycine 500 mg (1 g/prise)',
        recherche: 'pyostacine',
        cible: 'pyostacine 500 mg cp',
        qte: '2', doseMgKg: null, doseParPrise: false,
        frequence: 'Toutes les 12 heures', duree: '5', uniteDuree: 'Jour', unite: '',
        texte: 'Antibioclic OMA adulte CI bêta-lactamines (1 g ×2/j, 5j)',
        protocole: 'Antibioclic · OMA CI β-lact',
      }),
    },

    // ==================== ANGINE TDR+ (MAJ juil 2024 / nov 2026) ====================
    {
      id: 'angine-enfant-inf3',
      label: 'Angine < 3a · Pas d’ATB',
      intention: 1,
      ageOk: (a) => a !== null && a < 3,
      reMatch: /\bangine\b/i,
      creerMed: () => ({
        nom: 'Angine < 3 ans : pas d’antibiotique',
        pasDatb: true,
        protocole: 'Antibioclic · Angine <3 ans = pas d’ATB (virale)',
      }),
    },
    {
      id: 'angine-enfant-sup3',
      label: 'Angine ≥ 3a · Amox 50mg/kg · 6j',
      intention: 1,
      ageOk: (a) => a !== null && a >= 3 && a < 15,
      reMatch: /\bangine\b/i,
      reExclude: /cefpo|orelox|clarithro|zeclar/i,
      creerMed: () => ({
        nom: 'Amoxicilline 500 mg/5 ml',
        recherche: 'amoxicilline 500',
        cible: 'amoxicilline 500 mg/5 ml susp buv',
        qte: '', doseMgKg: 50, doseParPrise: false, plafondMgJour: 2000,
        frequence: 'Toutes les 12 heures', duree: '6', uniteDuree: 'Jour', unite: '',
        texte: 'Antibioclic angine TDR+ enfant ≥3 ans (50 mg/kg/j max 2 g/j en 2 prises, 6j)',
        protocole: 'Antibioclic · Angine ≥3a (1ère int.)',
      }),
    },
    {
      id: 'angine-enfant-sup3-2e',
      label: 'Angine ≥ 3a (2e int.) · Cefpo 5j',
      intention: 2,
      ageOk: (a) => a !== null && a >= 3 && a < 15,
      reMatch: /\bangine\b/i,
      creerMed: () => ({
        nom: 'Cefpodoxime enfant 40 mg/5 ml',
        recherche: 'cefpodoxime',
        cible: 'cefpodoxime 40 mg/5 ml enfant susp buv',
        qte: '1', doseMgKg: 8, doseParPrise: false, plafondMgJour: 400,
        frequence: 'Toutes les 12 heures', duree: '5', uniteDuree: 'Jour', unite: 'dose-poids',
        texte: 'Antibioclic angine enfant 2e int. (8 mg/kg/j = 1 dose-poids ×2/j, 5j)',
        protocole: 'Antibioclic · Angine ≥3a (2e int.)',
      }),
    },
    {
      id: 'angine-enfant-sup3-ci',
      label: 'Angine ≥ 3a (CI β-lact) · Clarithro 5j',
      intention: 3,
      ageOk: (a) => a !== null && a >= 3 && a < 15,
      reMatch: /\bangine\b/i,
      creerMed: () => ({
        nom: 'Clarithromycine enfant 25 mg/ml',
        recherche: 'clarithromycine',
        cible: 'clarithromycine 25 mg/ml enfant susp buv',
        qte: '1', doseMgKg: 15, doseParPrise: false, plafondMgJour: 500,
        frequence: 'Toutes les 12 heures', duree: '5', uniteDuree: 'Jour', unite: 'dose-poids',
        texte: 'Antibioclic angine enfant CI bêta-lactamines (15 mg/kg/j max 500 mg/j = 1 dose-poids ×2/j, 5j)',
        protocole: 'Antibioclic · Angine ≥3a (CI β-lact)',
      }),
    },
    {
      id: 'angine-adulte',
      label: 'Angine · Amox 1g ×2 · 6j',
      intention: 1,
      ageOk: (a) => a === null || a >= 15,
      reMatch: /\bangine\b/i,
      reExclude: /cefurox|zinnat|cefpo|orelox|clarithro|zeclar/i,
      creerMed: () => ({
        nom: 'Amoxicilline 1 g',
        recherche: 'amoxicilline 1 g',
        cible: 'amoxicilline 1 g cp',
        qte: '1', doseMgKg: null, doseParPrise: false,
        frequence: 'Toutes les 12 heures', duree: '6', uniteDuree: 'Jour', unite: '',
        texte: 'Antibioclic angine TDR+ adulte (1 g ×2/j, 6j)',
        protocole: 'Antibioclic · Angine adulte (1ère int.)',
      }),
    },
    {
      id: 'angine-adulte-2e',
      label: 'Angine (2e int.) · Céfuroxime 4j',
      intention: 2,
      ageOk: (a) => a === null || a >= 15,
      reMatch: /\bangine\b/i,
      creerMed: () => ({
        nom: 'Céfuroxime 250 mg',
        recherche: 'cefuroxime 250',
        cible: 'cefuroxime 250 mg cp',
        qte: '1', doseMgKg: null, doseParPrise: false,
        frequence: 'Toutes les 12 heures', duree: '4', uniteDuree: 'Jour', unite: '',
        texte: 'Antibioclic angine adulte 2e int. (250 mg ×2/j, 4j)',
        protocole: 'Antibioclic · Angine adulte (2e int.)',
      }),
    },
    {
      id: 'angine-adulte-ci',
      label: 'Angine (CI β-lact) · Clarithro 250 5j',
      intention: 3,
      ageOk: (a) => a === null || a >= 15,
      reMatch: /\bangine\b/i,
      creerMed: () => ({
        nom: 'Clarithromycine 250 mg',
        recherche: 'clarithromycine 250',
        cible: 'clarithromycine 250 mg cp',
        qte: '1', doseMgKg: null, doseParPrise: false,
        frequence: 'Toutes les 12 heures', duree: '5', uniteDuree: 'Jour', unite: '',
        texte: 'Antibioclic angine adulte CI bêta-lactamines (250 mg ×2/j, 5j)',
        protocole: 'Antibioclic · Angine adulte (CI β-lact)',
      }),
    },

    // ==================== SINUSITE AIGUË MAXILLAIRE ADULTE (MAJ juil 2024) ====================
    {
      id: 'sinusite-adulte',
      label: 'Sinusite · Amox 1g ×3 · 7j',
      intention: 1,
      ageOk: (a) => a === null || a >= 15,
      reMatch: /\bsinusite\b/i,
      reExclude: /augmentin|clav|dentaire|[eé]chec|cefurox|zinnat|cefpo|pristinam|pyostac/i,
      creerMed: () => ({
        nom: 'Amoxicilline 1 g',
        recherche: 'amoxicilline 1 g',
        cible: 'amoxicilline 1 g cp',
        qte: '1', doseMgKg: null, doseParPrise: false,
        frequence: 'Toutes les 8 heures', duree: '7', uniteDuree: 'Jour', unite: '',
        texte: 'Antibioclic sinusite maxillaire adulte (1 g ×3/j, 7j)',
        protocole: 'Antibioclic · Sinusite (1ère int.)',
      }),
    },
    {
      id: 'sinusite-adulte-2e',
      label: 'Sinusite (2e int./dent.) · Augm 7j',
      intention: 2,
      ageOk: (a) => a === null || a >= 15,
      reMatch: /\bsinusite\b/i,
      reExclude: /cefurox|zinnat|cefpo|pristinam|pyostac/i,
      creerMed: () => ({
        nom: 'Amoxicilline-acide clavulanique 1 g/125 mg',
        recherche: 'augmentin',
        cible: 'amoxicilline acide clavulanique 1 g 125 mg',
        qte: '1', doseMgKg: null, doseParPrise: false,
        frequence: 'Toutes les 8 heures', duree: '7', uniteDuree: 'Jour', unite: '',
        texte: 'Antibioclic sinusite 2e int. / origine dentaire (1 g ×3/j, 7j)',
        protocole: 'Antibioclic · Sinusite (2e int.)',
      }),
    },
    {
      id: 'sinusite-adulte-allergie',
      label: 'Sinusite (all. péni) · Céfurox 5j',
      intention: 2,
      specifique: true,
      ageOk: (a) => a === null || a >= 15,
      reMatch: /sinusite.*(?:allerg|c[eé]furox|zinnat)|(?:c[eé]furox|zinnat).*sinusite/i,
      creerMed: () => ({
        nom: 'Céfuroxime 250 mg',
        recherche: 'cefuroxime 250',
        cible: 'cefuroxime 250 mg cp',
        qte: '1', doseMgKg: null, doseParPrise: false,
        frequence: 'Toutes les 12 heures', duree: '5', uniteDuree: 'Jour', unite: '',
        texte: 'Antibioclic sinusite allergie bénigne péni (250 mg ×2/j, 5j)',
        protocole: 'Antibioclic · Sinusite (all. péni)',
      }),
    },
    {
      id: 'sinusite-adulte-ci',
      label: 'Sinusite (CI β-lact) · Pristina 4j',
      intention: 3,
      ageOk: (a) => a === null || a >= 15,
      reMatch: /\bsinusite\b/i,
      creerMed: () => ({
        nom: 'Pristinamycine 500 mg (1 g/prise)',
        recherche: 'pyostacine',
        cible: 'pyostacine 500 mg cp',
        qte: '2', doseMgKg: null, doseParPrise: false,
        frequence: 'Toutes les 12 heures', duree: '4', uniteDuree: 'Jour', unite: '',
        texte: 'Antibioclic sinusite CI bêta-lactamines (1 g ×2/j, 4j)',
        protocole: 'Antibioclic · Sinusite (CI β-lact)',
      }),
    },

    // ==================== PNEUMOPATHIE AIGUË COMMUNAUTAIRE ADULTE (MAJ sept 2025) ====================
    {
      id: 'pac-adulte-amox',
      label: 'PAC · Amox 1g ×3 · 7j',
      intention: 1,
      ageOk: (a) => a === null || a >= 15,
      reMatch: /\b(?:pac|pneumopathie|pneumonie)\b/i,
      reExclude: /augmentin|clav|comorb|grippe|clarithro|macrolid|atypique|[eé]chec/i,
      creerMed: () => ({
        nom: 'Amoxicilline 1 g',
        recherche: 'amoxicilline 1 g',
        cible: 'amoxicilline 1 g cp',
        qte: '1', doseMgKg: null, doseParPrise: false,
        frequence: 'Toutes les 8 heures', duree: '7', uniteDuree: 'Jour', unite: '',
        texte: '7j max (arrêt possible à J5 si stabilité clinique)',
        protocole: 'Antibioclic · PAC (1ère int.)',
      }),
    },
    {
      id: 'pac-adulte-augm',
      label: 'PAC (2e int./comorb) · Augm 7j',
      intention: 2,
      ageOk: (a) => a === null || a >= 15,
      reMatch: /\b(?:pac|pneumopathie|pneumonie)\b/i,
      reExclude: /clarithro|macrolid|atypique/i,
      creerMed: () => ({
        nom: 'Amoxicilline-acide clavulanique 1 g/125 mg',
        recherche: 'augmentin',
        cible: 'amoxicilline acide clavulanique 1 g 125 mg',
        qte: '1', doseMgKg: null, doseParPrise: false,
        frequence: 'Toutes les 8 heures', duree: '7', uniteDuree: 'Jour', unite: '',
        texte: '7j max (arrêt possible à J5 si stabilité clinique)',
        protocole: 'Antibioclic · PAC comorb/2e int.',
      }),
    },
    {
      id: 'pac-adulte-clarithro',
      label: 'PAC (atypique) · Clarithro 500 7j',
      intention: 2,
      specifique: true,
      ageOk: (a) => a === null || a >= 15,
      reMatch: /(?:pac|pneumopathie|pneumonie).*(?:clarithro|atypique|[eé]chec)|clarithro.*(?:pac|pneumopathie|pneumonie)/i,
      creerMed: () => ({
        nom: 'Clarithromycine 500 mg',
        recherche: 'clarithromycine 500',
        cible: 'clarithromycine 500 mg cp',
        qte: '1', doseMgKg: null, doseParPrise: false,
        frequence: 'Toutes les 12 heures', duree: '7', uniteDuree: 'Jour', unite: '',
        texte: 'Antibioclic PAC atypique / échec 72h (7j max)',
        protocole: 'Antibioclic · PAC atypique',
      }),
    },
    {
      id: 'pac-adulte-ci',
      label: 'PAC (CI β-lact) · Pristina 1g ×3 7j',
      intention: 3,
      ageOk: (a) => a === null || a >= 15,
      reMatch: /\b(?:pac|pneumopathie|pneumonie)\b/i,
      reExclude: /inhalation/i,
      creerMed: () => ({
        nom: 'Pristinamycine 500 mg (1 g/prise)',
        recherche: 'pyostacine',
        cible: 'pyostacine 500 mg cp',
        qte: '2', doseMgKg: null, doseParPrise: false,
        frequence: 'Toutes les 8 heures', duree: '7', uniteDuree: 'Jour', unite: '',
        texte: 'Antibioclic PAC adulte CI β-lactamines (1 g ×3/j, 7j max)',
        protocole: 'Antibioclic · PAC (CI β-lact)',
      }),
    },
    {
      id: 'pac-enfant-amox',
      label: 'PAC enfant · Amox 90mg/kg · 5j',
      intention: 1,
      ageOk: (a) => a !== null && a < 15,
      reMatch: /\b(?:pac|pneumopathie|pneumonie)\b/i,
      reExclude: /atypique|clarithro|azithro|[eé]chec/i,
      creerMed: (poids) => {
        const petit = Number.isFinite(poids) && poids < 10;
        return {
          nom: petit ? 'Amoxicilline 250 mg/5 ml' : 'Amoxicilline 500 mg/5 ml',
          recherche: petit ? 'amoxicilline 250' : 'amoxicilline 500',
          cible: petit ? 'amoxicilline 250 mg/5 ml susp buv' : 'amoxicilline 500 mg/5 ml susp buv',
          qte: '', doseMgKg: 90, doseParPrise: false, plafondMgJour: 3000,
          frequence: 'Toutes les 12 heures', duree: '5', uniteDuree: 'Jour', unite: '',
          texte: 'Antibioclic PAC enfant HAS 2024 (80-100 mg/kg/j en 2 prises, 5j)',
          protocole: 'Antibioclic · PAC enfant (1ère int.)',
        };
      },
    },
    {
      id: 'pac-enfant-atyp',
      label: 'PAC enfant (atyp) · Clarithro 5j',
      intention: 2,
      specifique: true,
      ageOk: (a) => a !== null && a < 15,
      reMatch: /(?:pac|pneumopathie|pneumonie).*(?:atypique|clarithro|azithro|[eé]chec)/i,
      creerMed: () => ({
        nom: 'Clarithromycine enfant 25 mg/ml',
        recherche: 'clarithromycine',
        cible: 'clarithromycine 25 mg/ml enfant susp buv',
        qte: '1', doseMgKg: 15, doseParPrise: false, plafondMgJour: 1000,
        frequence: 'Toutes les 12 heures', duree: '5', uniteDuree: 'Jour', unite: 'dose-poids',
        texte: 'Antibioclic PAC atypique enfant (15 mg/kg/j = 1 DP ×2/j, 5j)',
        protocole: 'Antibioclic · PAC atypique enfant',
      }),
    },

    // ==================== SINUSITE FRONTALE / ENFANT & SCARLATINE ====================
    {
      id: 'sinusite-frontale-adulte',
      label: 'Sinusite frontale · Augm 1g ×3 7j',
      intention: 1,
      specifique: true,
      ageOk: (a) => a === null || a >= 15,
      reMatch: /sinusite.*(?:frontale|ethmo|sph[eé]no)|(?:frontale|ethmo|sph[eé]no).*sinusite/i,
      creerMed: () => ({
        nom: 'Amoxicilline-acide clavulanique 1 g/125 mg',
        recherche: 'augmentin',
        cible: 'amoxicilline acide clavulanique 1 g 125 mg',
        qte: '1', doseMgKg: null, doseParPrise: false,
        frequence: 'Toutes les 8 heures', duree: '7', uniteDuree: 'Jour', unite: '',
        texte: 'Antibioclic sinusite frontale/ethmoïdale/sphénoïdale (1 g ×3/j, 7j)',
        protocole: 'Antibioclic · Sinusite frontale',
      }),
    },
    {
      id: 'sinusite-enfant',
      label: 'Sinusite enfant · Amox 80mg/kg 10j',
      intention: 1,
      ageOk: (a) => a !== null && a < 15,
      reMatch: /\bsinusite\b/i,
      reExclude: /dentaire|augmentin|cefpo/i,
      creerMed: () => ({
        nom: 'Amoxicilline 500 mg/5 ml',
        recherche: 'amoxicilline 500',
        cible: 'amoxicilline 500 mg/5 ml susp buv',
        qte: '', doseMgKg: 80, doseParPrise: false, plafondMgJour: 3000,
        frequence: 'Toutes les 12 heures', duree: '10', uniteDuree: 'Jour', unite: '',
        texte: 'Antibioclic sinusite maxillaire enfant (80 mg/kg/j en 2-3 prises, 10j)',
        protocole: 'Antibioclic · Sinusite enfant',
      }),
    },
    {
      id: 'scarlatine-enfant',
      label: 'Scarlatine enfant · Amox 50mg/kg 6j',
      intention: 1,
      ageOk: (a) => a !== null && a < 15,
      reMatch: /\bscarlatine\b/i,
      creerMed: () => ({
        nom: 'Amoxicilline 500 mg/5 ml',
        recherche: 'amoxicilline 500',
        cible: 'amoxicilline 500 mg/5 ml susp buv',
        qte: '', doseMgKg: 50, doseParPrise: false, plafondMgJour: 3000,
        frequence: 'Toutes les 12 heures', duree: '6', uniteDuree: 'Jour', unite: '',
        texte: 'Antibioclic scarlatine enfant (50 mg/kg/j en 2 prises, 6j)',
        protocole: 'Antibioclic · Scarlatine enfant',
      }),
    },
    {
      id: 'scarlatine-adulte',
      label: 'Scarlatine · Amox 1g ×2 · 6j',
      intention: 1,
      ageOk: (a) => a === null || a >= 15,
      reMatch: /\bscarlatine\b/i,
      creerMed: () => ({
        nom: 'Amoxicilline 1 g',
        recherche: 'amoxicilline 1 g',
        cible: 'amoxicilline 1 g cp',
        qte: '1', doseMgKg: null, doseParPrise: false,
        frequence: 'Toutes les 12 heures', duree: '6', uniteDuree: 'Jour', unite: '',
        texte: 'Antibioclic scarlatine adulte (1 g ×2/j, 6j)',
        protocole: 'Antibioclic · Scarlatine adulte',
      }),
    },

    // ==================== BPCO / INHALATION / COQUELUCHE ====================
    {
      id: 'bpco-sans-fdr',
      label: 'BPCO · Amox 1g ×3 · 5j',
      intention: 1,
      ageOk: (a) => a === null || a >= 15,
      reMatch: /\bbpco\b|exacerbation.*bpco/i,
      reExclude: /fdr|s[eé]v[eè]re|augmentin|pristina/i,
      creerMed: () => ({
        nom: 'Amoxicilline 1 g',
        recherche: 'amoxicilline 1 g',
        cible: 'amoxicilline 1 g cp',
        qte: '1', doseMgKg: null, doseParPrise: false,
        frequence: 'Toutes les 8 heures', duree: '5', uniteDuree: 'Jour', unite: '',
        texte: 'Antibioclic exacerbation BPCO sans FDR (volume + purulence ≥48h, 5j)',
        protocole: 'Antibioclic · BPCO (1ère int.)',
      }),
    },
    {
      id: 'bpco-fdr',
      label: 'BPCO (FDR/2e) · Augm 1g ×3 · 5j',
      intention: 2,
      ageOk: (a) => a === null || a >= 15,
      reMatch: /\bbpco\b|exacerbation.*bpco/i,
      creerMed: () => ({
        nom: 'Amoxicilline-acide clavulanique 1 g/125 mg',
        recherche: 'augmentin',
        cible: 'amoxicilline acide clavulanique 1 g 125 mg',
        qte: '1', doseMgKg: null, doseParPrise: false,
        frequence: 'Toutes les 8 heures', duree: '5', uniteDuree: 'Jour', unite: '',
        texte: 'Antibioclic BPCO très sévère ou FDR (1 g ×3/j, 5j)',
        protocole: 'Antibioclic · BPCO avec FDR',
      }),
    },
    {
      id: 'bpco-ci',
      label: 'BPCO (CI β-lact) · Pristina 4j',
      intention: 3,
      ageOk: (a) => a === null || a >= 15,
      reMatch: /\bbpco\b|exacerbation.*bpco/i,
      creerMed: () => ({
        nom: 'Pristinamycine 500 mg (1 g/prise)',
        recherche: 'pyostacine',
        cible: 'pyostacine 500 mg cp',
        qte: '2', doseMgKg: null, doseParPrise: false,
        frequence: 'Toutes les 8 heures', duree: '4', uniteDuree: 'Jour', unite: '',
        texte: 'Antibioclic BPCO allergie pénicilline (1 g ×3/j, 4j)',
        protocole: 'Antibioclic · BPCO (CI β-lact)',
      }),
    },
    {
      id: 'pneumonie-inhalation',
      label: 'Pneumonie inhalation · Augm 5j',
      intention: 1,
      specifique: true,
      ageOk: (a) => a === null || a >= 15,
      reMatch: /pneumo(?:nie|pathie).*inhalation|inhalation.*pneumo/i,
      creerMed: () => ({
        nom: 'Amoxicilline-acide clavulanique 1 g/125 mg',
        recherche: 'augmentin',
        cible: 'amoxicilline acide clavulanique 1 g 125 mg',
        qte: '1', doseMgKg: null, doseParPrise: false,
        frequence: 'Toutes les 8 heures', duree: '5', uniteDuree: 'Jour', unite: '',
        texte: 'Antibioclic pneumonie d’inhalation (1 g ×3/j, 5j si évolution favorable à 72h)',
        protocole: 'Antibioclic · Pneumonie inhalation',
      }),
    },
    {
      id: 'coqueluche-adulte',
      label: 'Coqueluche · Clarithro 500 ×2 · 7j',
      intention: 1,
      ageOk: (a) => a === null || a >= 15,
      reMatch: /\bcoqueluche\b/i,
      reExclude: /azithro/i,
      creerMed: () => ({
        nom: 'Clarithromycine 500 mg',
        recherche: 'clarithromycine 500',
        cible: 'clarithromycine 500 mg cp',
        qte: '1', doseMgKg: null, doseParPrise: false,
        frequence: 'Toutes les 12 heures', duree: '7', uniteDuree: 'Jour', unite: '',
        texte: 'Antibioclic coqueluche adulte (500 mg ×2/j, 7j)',
        protocole: 'Antibioclic · Coqueluche adulte',
      }),
    },
    {
      id: 'coqueluche-enfant',
      label: 'Coqueluche enfant · Clarithro 7j',
      intention: 1,
      ageOk: (a) => a !== null && a < 15,
      reMatch: /\bcoqueluche\b/i,
      creerMed: () => ({
        nom: 'Clarithromycine enfant 25 mg/ml',
        recherche: 'clarithromycine',
        cible: 'clarithromycine 25 mg/ml enfant susp buv',
        qte: '1', doseMgKg: 15, doseParPrise: false, plafondMgJour: 1000,
        frequence: 'Toutes les 12 heures', duree: '7', uniteDuree: 'Jour', unite: 'dose-poids',
        texte: 'Antibioclic coqueluche enfant >3 mois (15 mg/kg/j = 1 DP ×2/j, 7j · hospit <3 mois)',
        protocole: 'Antibioclic · Coqueluche enfant',
      }),
    },

    // ==================== URINAIRE (ANTIBIOCLIC / SPILF 2026) ====================
    {
      id: 'cystite-homme-spilf2026',
      label: 'Cystite homme · Fosfo J1/J3/J5',
      intention: 1,
      specifique: true,
      ageOk: (a) => (a === null || a >= 15) && lireSexeSomelog() === 'H',
      reMatch: /\bcystite\b/i,
      reExclude: /pivm|selexid|furadant|nitro/i,
      creerMed: () => ({
        nom: 'Fosfomycine 3 g',
        recherche: 'fosfomycine',
        cible: 'fosfomycine 3 g',
        qte: '1', doseMgKg: null, doseParPrise: false,
        frequence: 'Tous les 2 jours', duree: '5', uniteDuree: 'Jour', unite: '',
        texte: 'Antibioclic SPILF 2026 cystite homme : 1 sachet à jeun à J1, J3 et J5 (DFG >10)',
        protocole: 'Antibioclic · Cystite homme (SPILF 2026)',
      }),
    },
    {
      id: 'cystite-risque-femme',
      label: 'Cystite à risque · Furadantine 7j',
      intention: 1,
      specifique: true,
      ageOk: (a) => a === null || a >= 15,
      reMatch: /cystite.*(?:risque|compliq)|(?:risque|compliq).*cystite/i,
      creerMed: () => ({
        nom: 'Furadantine 50 mg (100 mg/prise)',
        recherche: 'furadantine',
        cible: 'furadantine 50 mg gel',
        qte: '2', doseMgKg: null, doseParPrise: false,
        frequence: 'Toutes les 8 heures', duree: '7', uniteDuree: 'Jour', unite: '',
        texte: 'Antibioclic cystite à risque probabiliste (DFG >45 · adapter à l’ATBG)',
        protocole: 'Antibioclic · Cystite à risque',
      }),
    },
    {
      id: 'cystite-simple-femme',
      label: 'Cystite simple · Fosfo 3g PU',
      intention: 1,
      ageOk: (a) => a === null || a >= 15,
      reMatch: /\bcystite\b/i,
      reExclude: /pivm|selexid|furadant|nitro/i,
      creerMed: () => ({
        nom: 'Fosfomycine 3 g',
        recherche: 'fosfomycine',
        cible: 'fosfomycine 3 g',
        qte: '1', doseMgKg: null, doseParPrise: false,
        frequence: 'En une seule prise', duree: '', uniteDuree: 'Jour', unite: '',
        texte: 'Antibioclic cystite simple femme : 1 sachet en prise unique à jeun',
        protocole: 'Antibioclic · Cystite simple (1ère int.)',
      }),
    },
    {
      id: 'cystite-femme-2e',
      label: 'Cystite (2e int.) · Pivmécillinam 3j',
      intention: 2,
      ageOk: (a) => a === null || a >= 15,
      reMatch: /\bcystite\b/i,
      creerMed: () => ({
        nom: 'Selexid 200 mg (400 mg/prise)',
        recherche: 'selexid',
        cible: 'selexid 200 mg',
        qte: '2', doseMgKg: null, doseParPrise: false,
        frequence: 'Toutes les 12 heures', duree: '3', uniteDuree: 'Jour', unite: '',
        texte: 'Antibioclic cystite simple 2e int. (400 mg ×2/j, 3j · 7j si grossesse/risque)',
        protocole: 'Antibioclic · Cystite (2e int.)',
      }),
    },
    {
      id: 'cystite-enfant',
      label: 'Cystite enfant · Augm 80mg/kg 5j',
      intention: 1,
      ageOk: (a) => a !== null && a < 15,
      reMatch: /\bcystite\b/i,
      creerMed: () => ({
        nom: 'Augmentin 100 mg/12,5 mg/ml',
        recherche: 'augmentin',
        cible: 'augmentin 100 mg/12,5 mg/ml enfant susp buv',
        qte: '1', doseMgKg: 80, doseParPrise: false, plafondMgJour: 3000,
        frequence: 'Toutes les 8 heures', duree: '5', uniteDuree: 'Jour', unite: 'dose-poids',
        texte: 'Antibioclic cystite enfant probabiliste (80 mg/kg/j en 3 prises = 1 DP ×3/j, 5j)',
        protocole: 'Antibioclic · Cystite enfant',
      }),
    },
    {
      id: 'prostatite-probab',
      label: 'Prostatite/PNA H · Ceftriaxone 1g',
      intention: 1,
      ageOk: (a) => a === null || a >= 15,
      reMatch: /\bprostatite\b|py[eé]lon[eé]phrite/i,
      reExclude: /cipro|l[eé]vo/i,
      creerMed: () => ({
        nom: 'Ceftriaxone 1 g IM/IV',
        recherche: 'ceftriaxone',
        cible: 'ceftriaxone 1 g',
        qte: '1', doseMgKg: null, doseParPrise: false,
        frequence: 'Par jour', duree: '3', uniteDuree: 'Jour', unite: '',
        texte: 'Antibioclic probabiliste jusqu’à antibiogramme (hospit si DFG <30)',
        protocole: 'Antibioclic · Prostatite/PNA (1ère int.)',
      }),
    },
    {
      id: 'prostatite-2e',
      label: 'Prostatite (2e) · Cipro 500 ×2',
      intention: 2,
      ageOk: (a) => a === null || a >= 15,
      reMatch: /\bprostatite\b|py[eé]lon[eé]phrite/i,
      creerMed: () => ({
        nom: 'Ciprofloxacine 500 mg',
        recherche: 'ciprofloxacine 500',
        cible: 'ciprofloxacine 500 mg cp',
        qte: '1', doseMgKg: null, doseParPrise: false,
        frequence: 'Toutes les 12 heures', duree: '14', uniteDuree: 'Jour', unite: '',
        texte: 'Antibioclic prostatite 2e int. (500 mg ×2/j, adapter à l’ATBG, 14j total)',
        protocole: 'Antibioclic · Prostatite (2e int.)',
      }),
    },

    // ==================== PEAU (ÉRYSIPÈLE, ABCÈS, IMPÉTIGO, MORSURE, LYME) ====================
    {
      id: 'erysipele-adulte',
      label: 'Érysipèle · Amox 1g ×3 · 7j',
      intention: 1,
      ageOk: (a) => a === null || a >= 15,
      reMatch: /\b[eé]rysip[eè]le\b|dhbn/i,
      reExclude: /pristina|clinda|morsure/i,
      creerMed: () => ({
        nom: 'Amoxicilline 1 g',
        recherche: 'amoxicilline 1 g',
        cible: 'amoxicilline 1 g cp',
        qte: '1', doseMgKg: null, doseParPrise: false,
        frequence: 'Toutes les 8 heures', duree: '7', uniteDuree: 'Jour', unite: '',
        texte: 'Antibioclic érysipèle adulte (50 mg/kg/j max 6 g/j en 3 prises, 7j · CI AINS)',
        protocole: 'Antibioclic · Érysipèle (1ère int.)',
      }),
    },
    {
      id: 'erysipele-adulte-ci',
      label: 'Érysipèle (CI β-lact) · Pristina 7j',
      intention: 3,
      ageOk: (a) => a === null || a >= 15,
      reMatch: /\b[eé]rysip[eè]le\b|dhbn/i,
      creerMed: () => ({
        nom: 'Pristinamycine 500 mg (1 g/prise)',
        recherche: 'pyostacine',
        cible: 'pyostacine 500 mg cp',
        qte: '2', doseMgKg: null, doseParPrise: false,
        frequence: 'Toutes les 8 heures', duree: '7', uniteDuree: 'Jour', unite: '',
        texte: 'Antibioclic érysipèle allergie pénicilline (1 g ×3/j, 7j)',
        protocole: 'Antibioclic · Érysipèle (CI β-lact)',
      }),
    },
    {
      id: 'erysipele-enfant',
      label: 'Érysipèle enfant · Augm 7j',
      intention: 1,
      ageOk: (a) => a !== null && a < 15,
      reMatch: /\b[eé]rysip[eè]le\b|dhbn/i,
      creerMed: () => ({
        nom: 'Augmentin 100 mg/12,5 mg/ml',
        recherche: 'augmentin',
        cible: 'augmentin 100 mg/12,5 mg/ml enfant susp buv',
        qte: '1', doseMgKg: 80, doseParPrise: false, plafondMgJour: 3000,
        frequence: 'Toutes les 8 heures', duree: '7', uniteDuree: 'Jour', unite: 'dose-poids',
        texte: 'Antibioclic érysipèle enfant (1 dose-poids ×3/j max 3 g/j, 7j)',
        protocole: 'Antibioclic · Érysipèle enfant',
      }),
    },
    {
      id: 'abces-furoncle',
      label: 'Abcès/Furoncle · Pristina 1g ×3 5j',
      intention: 1,
      ageOk: (a) => a === null || a >= 15,
      reMatch: /\babc[eè]s\s*cutan|\bfuroncle\b|\bpanaris\b/i,
      creerMed: () => ({
        nom: 'Pristinamycine 500 mg (1 g/prise)',
        recherche: 'pyostacine',
        cible: 'pyostacine 500 mg cp',
        qte: '2', doseMgKg: null, doseParPrise: false,
        frequence: 'Toutes les 8 heures', duree: '5', uniteDuree: 'Jour', unite: '',
        texte: 'Antibioclic abcès (+ drainage) / furoncle compliqué 5j (panaris : 7j)',
        protocole: 'Antibioclic · Abcès/Furoncle',
      }),
    },
    {
      id: 'impetigo-localise',
      label: 'Impétigo localisé · Mupirocine 5j',
      intention: 1,
      ageOk: () => true,
      reMatch: /\bimp[eé]tigo\b/i,
      reExclude: /grave|[eé]tendu/i,
      creerMed: () => ({
        nom: 'Mupirocine 2 % pommade',
        recherche: 'mupirocine',
        cible: 'mupirocine 2 %',
        qte: '1', doseMgKg: null, doseParPrise: false,
        frequence: 'Toutes les 8 heures', duree: '5', uniteDuree: 'Jour', unite: '',
        texte: 'Antibioclic impétigo localisé (×2 à 3/j pendant 5j + toilette eau/savon)',
        protocole: 'Antibioclic · Impétigo localisé',
      }),
    },
    {
      id: 'morsure-adulte',
      label: 'Morsure · Augm 1g ×3 · 5j',
      intention: 1,
      ageOk: (a) => a === null || a >= 15,
      reMatch: /\bmorsure\b/i,
      reExclude: /doxy/i,
      creerMed: () => ({
        nom: 'Amoxicilline-acide clavulanique 1 g/125 mg',
        recherche: 'augmentin',
        cible: 'amoxicilline acide clavulanique 1 g 125 mg',
        qte: '1', doseMgKg: null, doseParPrise: false,
        frequence: 'Toutes les 8 heures', duree: '5', uniteDuree: 'Jour', unite: '',
        texte: 'Antibioclic morsure de mammifère (1 g ×3/j, 5j · vérifier VAT)',
        protocole: 'Antibioclic · Morsure adulte',
      }),
    },
    {
      id: 'morsure-adulte-allergie',
      label: 'Morsure (allergie) · Doxy 100 ×2 5j',
      intention: 2,
      ageOk: (a) => a === null || a >= 15,
      reMatch: /\bmorsure\b/i,
      creerMed: () => ({
        nom: 'Doxycycline 100 mg',
        recherche: 'doxycycline',
        cible: 'doxycycline 100 mg cp',
        qte: '1', doseMgKg: null, doseParPrise: false,
        frequence: 'Toutes les 12 heures', duree: '5', uniteDuree: 'Jour', unite: '',
        texte: 'Antibioclic morsure allergie pénicillines (100 mg ×2/j, 5j)',
        protocole: 'Antibioclic · Morsure (allergie)',
      }),
    },
    {
      id: 'morsure-enfant',
      label: 'Morsure enfant · Augm 5j',
      intention: 1,
      ageOk: (a) => a !== null && a < 15,
      reMatch: /\bmorsure\b/i,
      creerMed: () => ({
        nom: 'Augmentin 100 mg/12,5 mg/ml',
        recherche: 'augmentin',
        cible: 'augmentin 100 mg/12,5 mg/ml enfant susp buv',
        qte: '1', doseMgKg: 80, doseParPrise: false, plafondMgJour: 3000,
        frequence: 'Toutes les 8 heures', duree: '5', uniteDuree: 'Jour', unite: 'dose-poids',
        texte: 'Antibioclic morsure enfant (1 dose-poids ×3/j, 5j · vérifier VAT)',
        protocole: 'Antibioclic · Morsure enfant',
      }),
    },
    {
      id: 'lyme-adulte',
      label: 'Lyme (EM) · Doxy 100 ×2 · 10j',
      intention: 1,
      ageOk: (a) => a === null || a >= 15,
      reMatch: /\blyme\b|[eé]ryth[eè]me\s*migrant/i,
      reExclude: /amox/i,
      creerMed: () => ({
        nom: 'Doxycycline 100 mg',
        recherche: 'doxycycline',
        cible: 'doxycycline 100 mg cp',
        qte: '1', doseMgKg: null, doseParPrise: false,
        frequence: 'Toutes les 12 heures', duree: '10', uniteDuree: 'Jour', unite: '',
        texte: 'Antibioclic Lyme érythème migrant HAS 2025 (100 mg ×2/j, 10j)',
        protocole: 'Antibioclic · Lyme EM (HAS 2025)',
      }),
    },
    {
      id: 'lyme-enfant',
      label: 'Lyme enfant · Amox 50mg/kg · 14j',
      intention: 1,
      ageOk: (a) => a !== null && a < 15,
      reMatch: /\blyme\b|[eé]ryth[eè]me\s*migrant/i,
      creerMed: () => ({
        nom: 'Amoxicilline 500 mg/5 ml',
        recherche: 'amoxicilline 500',
        cible: 'amoxicilline 500 mg/5 ml susp buv',
        qte: '', doseMgKg: 50, doseParPrise: false, plafondMgJour: 4000,
        frequence: 'Toutes les 8 heures', duree: '14', uniteDuree: 'Jour', unite: '',
        texte: 'Antibioclic Lyme enfant <20 kg (50 mg/kg/j en 3 prises, 14j · si >20 kg : Doxy 4 mg/kg/j 10j)',
        protocole: 'Antibioclic · Lyme enfant',
      }),
    },

    // ==================== DIGESTIF & GÉNITAL / IST ====================
    {
      id: 'diverticulite-adulte',
      label: 'Diverticulite · Augm 1g ×3 · 7j',
      intention: 1,
      ageOk: (a) => a === null || a >= 15,
      reMatch: /\bdiverticulite\b/i,
      creerMed: () => ({
        nom: 'Amoxicilline-acide clavulanique 1 g/125 mg',
        recherche: 'augmentin',
        cible: 'amoxicilline acide clavulanique 1 g 125 mg',
        qte: '1', doseMgKg: null, doseParPrise: false,
        frequence: 'Toutes les 8 heures', duree: '7', uniteDuree: 'Jour', unite: '',
        texte: 'Antibioclic diverticulite si échec symptomatique / terrain à risque (1 g ×3/j, 7j)',
        protocole: 'Antibioclic · Diverticulite',
      }),
    },
    {
      id: 'diarrhee-dysent-adulte',
      label: 'Diarrhée dysent./Campy · Azithro 1g PU',
      intention: 1,
      ageOk: (a) => a === null || a >= 15,
      reMatch: /diarrh[eé]e.*(?:dysent|bact|infect)|campylobacter/i,
      creerMed: () => ({
        nom: 'Azithromycine 250 mg (1 g prise unique)',
        recherche: 'azithromycine',
        cible: 'azithromycine 250 mg cp',
        qte: '4', doseMgKg: null, doseParPrise: false,
        frequence: 'En une seule prise', duree: '', uniteDuree: 'Jour', unite: '',
        texte: 'Antibioclic syndrome dysentérique / Campylobacter adulte (1 g PU · CI lopéramide)',
        protocole: 'Antibioclic · Diarrhée dysentérique',
      }),
    },
    {
      id: 'uretrite-cervicite',
      label: 'Urétrite/Cervicite · Doxy 100 ×2 7j',
      intention: 1,
      ageOk: (a) => a === null || a >= 15,
      reMatch: /\bur[eé]trite\b|\bcervicite\b/i,
      creerMed: () => ({
        nom: 'Doxycycline 100 mg',
        recherche: 'doxycycline',
        cible: 'doxycycline 100 mg cp',
        qte: '1', doseMgKg: null, doseParPrise: false,
        frequence: 'Toutes les 12 heures', duree: '7', uniteDuree: 'Jour', unite: '',
        texte: 'Antibioclic anti-Chlamydia 7j (+ Ceftriaxone 1 g IM DU anti-gonocoque si probabiliste)',
        protocole: 'Antibioclic · Urétrite/Cervicite',
      }),
    },
    {
      id: 'vaginose',
      label: 'Vaginose · Métronidazole 2g PU',
      intention: 1,
      ageOk: (a) => a === null || a >= 15,
      reMatch: /\bvaginose\b/i,
      creerMed: () => ({
        nom: 'Métronidazole 500 mg (2 g prise unique)',
        recherche: 'metronidazole',
        cible: 'metronidazole 500 mg cp',
        qte: '4', doseMgKg: null, doseParPrise: false,
        frequence: 'En une seule prise', duree: '', uniteDuree: 'Jour', unite: '',
        texte: 'Antibioclic vaginose bactérienne (4 cp = 2 g en prise unique · éviter alcool)',
        protocole: 'Antibioclic · Vaginose',
      }),
    },
    {
      id: 'candidose-vaginale',
      label: 'Candidose · Éconazole LP 150 PU',
      intention: 1,
      ageOk: (a) => a === null || a >= 15,
      reMatch: /\bcandidose\b|\bmycose\s*vagin/i,
      creerMed: () => ({
        nom: 'Éconazole LP 150 mg ovule',
        recherche: 'econazole 150',
        cible: 'econazole 150 mg ovule',
        qte: '1', doseMgKg: null, doseParPrise: false,
        frequence: 'En une seule prise', duree: '', uniteDuree: 'Jour', unite: '',
        texte: 'Antibioclic candidose vaginale : 1 ovule le soir au coucher (+ crème si vulvite)',
        protocole: 'Antibioclic · Candidose vaginale',
      }),
    },
    {
      id: 'trichomonase',
      label: 'Trichomonase · Métronidazole 500 ×2 7j',
      intention: 1,
      ageOk: (a) => a === null || a >= 15,
      reMatch: /\btrichomon/i,
      creerMed: () => ({
        nom: 'Métronidazole 500 mg',
        recherche: 'metronidazole',
        cible: 'metronidazole 500 mg cp',
        qte: '1', doseMgKg: null, doseParPrise: false,
        frequence: 'Toutes les 12 heures', duree: '7', uniteDuree: 'Jour', unite: '',
        texte: 'Antibioclic trichomonase (500 mg ×2/j, 7j · traiter partenaire · éviter alcool)',
        protocole: 'Antibioclic · Trichomonase',
      }),
    },
  ];

  function protocolesPourAge(ageAns) {
    return PROTOCOLES_ANTIBIOCLIC.filter((p) => p.ageOk(ageAns));
  }

  function resoudreProtocoleAntibioclic(texteLigne, _tranche, contexteDiag = '') {
    const plein = sansAccents(`${texteLigne || ''} ${contexteDiag || ''}`);
    const ligne = sansAccents(texteLigne || '');
    if (!plein) return null;
    const ageAns = lireAgeAns();
    const candidats = protocolesPourAge(ageAns);

    // 1. Cas cliniques spécifiques explicitement nommés (otite-conjonctivite, récidivante, sinusite allergie péni, PAC atypique, dentaire…)
    for (const p of candidats) {
      if (p.specifique && p.reMatch.test(plein) && (!p.reExclude || !p.reExclude.test(plein))) {
        return p.creerMed(lirePoidsSomelog());
      }
    }

    // 2. Détermine l'intention demandée : 1ère intention PAR DÉFAUT, 2e intention UNIQUEMENT si explicitement précisée
    const veutCI = RE_CI_BETA.test(plein) || /\b(?:pristinam|pyostac)/i.test(ligne);
    const veut2e = RE_2E_INT.test(plein)
      || (/\ballergie\b/i.test(ligne) && !/\b(?:pas\s+d['’]|sans)\s*allergie\b/i.test(ligne))
      || /\b(?:dentaire|comorb|grippe|[eé]chec|fdr|s[eé]v[eè]re)\b/i.test(ligne)
      || /\b(?:c[eé]furox|zinnat|cefpo|orelox|augmentin|clav|clarithro|doxy|selexid|pivm|cipro)\b/i.test(ligne);
    const ordres = veutCI ? [3, 2] : veut2e ? [2] : [1];

    for (const intent of ordres) {
      for (const p of candidats) {
        if (p.specifique || p.intention !== intent) continue;
        if (p.reMatch.test(plein) && (!p.reExclude || !p.reExclude.test(plein))) {
          return p.creerMed(lirePoidsSomelog());
        }
      }
    }
    return null;
  }

  function lireAllergiesSomelog() {
    const els = [...document.querySelectorAll('.cssALPAllergieTD, [class*="Allergie"], [id*="Allergie"]')].filter((e) => !estUI(e) && estVisible(e));
    const txts = els.map((e) => propre(e.textContent)).filter((t) => t && !/^ALL\s*:\s*0$/i.test(t) && !/^aucune?$/i.test(t));
    // Cherche aussi « ALL : ... » dans l'en-tête Somelog
    const mAll = (document.body?.textContent || '').match(/\bALL\s*:\s*([^\n/]{2,80})/i);
    if (mAll && !/^0\b|^non\b|^aucun/i.test(propre(mAll[1]))) txts.push(propre(mAll[1]));
    return propre(txts.join(' ; '));
  }

  const CLASSES_ALLERGIES = [
    { classe: 'Pénicillines / Bêta-lactamines', reAll: /p[eé]nicill|amox|augmentin|clamoxyl|b[eê]ta[\s-]*lactam|c[eé]phalospor|oroken|cefpodox|orelox/i, reMed: /amox|augmentin|clamoxyl|p[eé]nicill|oracill|cefpodox|orelox|cefix|oroken|cefurox|zinnat|ceftriax|roceph/i },
    { classe: 'AINS / Aspirine', reAll: /\bains\b|ibuprof|advil|nurofen|k[eé]toprof|bi-?profenid|naprox|diclof|voltar|aspirin|salicyl/i, reMed: /ibuprof|advil|nurofen|k[eé]toprof|profenid|naprox|diclof|voltar|flurbiprof|antadys|aspirin|aspegic|kardegic/i },
    { classe: 'Paracétamol', reAll: /parac[eé]tamol|doliprane|dafalgan|efferalgan/i, reMed: /parac[eé]tamol|doliprane|dafalgan|efferalgan|ixprim|izalg|klipal|lamaline/i },
    { classe: 'Macrolides', reAll: /macrolid|azithro|zithromax|clarithro|zeclar|josacine|rovamyc|spiramyc|erythromyc/i, reMed: /azithro|zithromax|clarithro|zeclar|josacine|rovamyc|spiramyc|erythromyc|roxithro/i },
    { classe: 'Fluoroquinolones', reAll: /quinolon|oflox|ciproflox|l[eé]voflox|ciflox|oflocet|tavanic/i, reMed: /oflox|ciproflox|l[eé]voflox|ciflox|oflocet|tavanic|norflox/i },
    { classe: 'Sulfamides', reAll: /sulfamid|bactrim|cotrimox/i, reMed: /bactrim|cotrimox|sulfam/i },
    { classe: 'Codéine / Tramadol', reAll: /cod[eé]in|tramadol|opio/i, reMed: /cod[eé]in|klipal|dafalgan cod|tramadol|ixprim|topalgic|contramal|izalg/i },
  ];

  function detecterConflitAllergie(medNom, allergiesTxt) {
    if (!allergiesTxt) return '';
    const allNorm = simple(allergiesTxt);
    const medNorm = simple(medNom);
    for (const c of CLASSES_ALLERGIES) {
      if (c.reAll.test(allergiesTxt) && c.reMed.test(medNom)) return `Allergie ${c.classe} (${allergiesTxt})`;
    }
    const motMed = medNorm.split(' ')[0];
    if (motMed && motMed.length >= 4 && allNorm.includes(motMed)) return `Allergie directe : ${allergiesTxt}`;
    return '';
  }

  /* =========================================================================
     PARSEUR DE DICTÉE ORDONNANCE (FRANÇAIS NATUREL OU FORMAT STRUCTURÉ |)
     Cible les options exactes du menu Somelog « Fréquence... » après clic « Poso »
     ========================================================================= */
  const REGLES_FREQUENCE = [
    { re: /\bimm[eé]diat(?:ement)?\b/i, freq: 'Immédiatement' },
    { re: /\b(?:en\s+)?une\s+seule\s+prise\b|\bprise\s+unique\b|\bdose\s+unique\b|\b1\s*prise\s+unique\b/i, freq: 'En une seule prise' },
    { re: /\btoutes?\s+les?\s+2\s*h(?:eures?)?\b|\btt[es]*\s*(?:les?\s*)?2\s*h\b|\/\s*2\s*h\b/i, freq: 'Toutes les 2 heures' },
    { re: /\btoutes?\s+les?\s+3\s*h(?:eures?)?\b|\btt[es]*\s*(?:les?\s*)?3\s*h\b|\/\s*3\s*h\b/i, freq: 'Toutes les 3 heures' },
    { re: /\btoutes?\s+les?\s+4\s*h(?:eures?)?\b|\btt[es]*\s*(?:les?\s*)?4\s*h\b|\/\s*4\s*h\b/i, freq: 'Toutes les 4 heures' },
    { re: /\btoutes?\s+les?\s+6\s*h(?:eures?)?\b|\btt[es]*\s*(?:les?\s*)?6\s*h\b|\/\s*6\s*h\b|\b4\s*(?:fois|x|prises?)\s*(?:par|\/)?\s*j(?:our)?\b|\ben\s+4\s*prises?\b/i, freq: 'Toutes les 6 heures' },
    { re: /\btoutes?\s+les?\s+8\s*h(?:eures?)?\b|\btt[es]*\s*(?:les?\s*)?8\s*h\b|\/\s*8\s*h\b|\b3\s*(?:fois|x|prises?)\s*(?:par|\/)?\s*j(?:our)?\b|\ben\s+3\s*prises?\b|\bmatin[\s,]+midi\s+et\s+soir\b|\b1\s*-\s*1\s*-\s*1\b/i, freq: 'Toutes les 8 heures' },
    { re: /\btoutes?\s+les?\s+12\s*h(?:eures?)?\b|\btt[es]*\s*(?:les?\s*)?12\s*h\b|\/\s*12\s*h\b|\b2\s*(?:fois|x|prises?)\s*(?:par|\/)?\s*j(?:our)?\b|\ben\s+2\s*prises?\b|\bmatin\s+et\s+soir\b|\b1\s*-\s*0\s*-\s*1\b/i, freq: 'Toutes les 12 heures' },
    { re: /\btoutes?\s+les?\s+heures?\b|\/\s*1\s*h\b/i, freq: 'Toutes les heures' },
    { re: /\btoutes?\s+les?\s+48\s*h(?:eures?)?\b/i, freq: 'Toutes les 48 heures' },
    { re: /\btous?\s+les?\s+2\s*jours?\b|\b1\s*jour\s*sur\s*2\b/i, freq: 'Tous les 2 jours' },
    { re: /\btoutes?\s+les?\s+72\s*h(?:eures?)?\b|\btous?\s+les?\s+3\s*jours?\b/i, freq: 'Toutes les 72 heures' },
    { re: /\bpar\s+24\s*h(?:eures?)?\b|\/\s*24\s*h\b/i, freq: 'Par 24 heures' },
    { re: /\btoutes?\s+les?\s+2\s*semaines?\b/i, freq: 'Toutes les 2 semaines' },
    { re: /\btoutes?\s+les?\s+3\s*semaines?\b/i, freq: 'Toutes les 3 semaines' },
    { re: /\btoutes?\s+les?\s+4\s*semaines?\b/i, freq: 'Toutes les 4 semaines' },
    { re: /\bpar\s+semaine\b|\b1\s*(?:fois|x)\s*(?:par|\/)\s*sem(?:aine)?\b|\bhebdo/i, freq: 'Par semaine' },
    { re: /\bpar\s+mois\b|\b1\s*(?:fois|x)\s*(?:par|\/)\s*mois\b/i, freq: 'Par mois' },
    { re: /\bpar\s+jour\b|\b1\s*(?:fois|x)\s*(?:par|\/)\s*j(?:our)?\b|\/\s*j(?:our)?\b|\ble\s+matin\b|\ble\s+soir\b|\bau\s+coucher\b/i, freq: 'Par jour' },
  ];

  // Raccourcis de recherche Vidal courts (fiables en recherche « Par Spécialité » Somelog) + cible exacte pour le scoring auto
  const ALIAS_RECHERCHE_VIDAL = [
    { re: /doliprane\s*2[.,]4|parac[eé]tamol.*sirop|doliprane.*sirop|dose[\s-]*poids/i, recherche: 'doliprane', cible: 'doliprane 2,4 % susp buv', unite: 'dose-poids', tranchePed: true },
    { re: /parac[eé]tamol\s*1\s*g|doliprane\s*1\s*g|parac[eé]tamol\s*1000|doliprane\s*1000/i, recherche: 'paracetamol', cible: 'paracetamol 1000 mg 1 g cp' },
    { re: /parac[eé]tamol\s*500|doliprane\s*500/i, recherche: 'paracetamol', cible: 'paracetamol 500 mg cp' },
    { re: /amoxicilline\s*500\s*mg\s*\/\s*5|amox(?:icilline)?\s*500.*(?:sirop|susp|buv)/i, recherche: 'amoxicilline 500', cible: 'amoxicilline 500 mg/5 ml susp buv', tranchePed: true },
    { re: /amoxicilline\s*250\s*mg\s*\/\s*5|amox(?:icilline)?\s*250/i, recherche: 'amoxicilline 250', cible: 'amoxicilline 250 mg/5 ml susp buv', tranchePed: true },
    { re: /amoxicilline\s*125\s*mg\s*\/\s*5|amox(?:icilline)?\s*125/i, recherche: 'amoxicilline 125', cible: 'amoxicilline 125 mg/5 ml susp buv', tranchePed: true },
    { re: /amoxicilline\s*1\s*g|amox\s*1\s*g|amoxicilline\s*1000/i, recherche: 'amoxicilline 1 g', cible: 'amoxicilline 1 g cp' },
    { re: /amoxicilline\s*500|amox\s*500/i, recherche: 'amoxicilline 500', cible: 'amoxicilline 500 mg gel' },
    { re: /augmentin\s*1\s*g|amox.*clav.*1\s*g/i, recherche: 'augmentin', cible: 'amoxicilline acide clavulanique 1 g 125 mg' },
    { re: /clarithromycine\s*500|zeclar\s*500/i, recherche: 'clarithromycine 500', cible: 'clarithromycine 500 mg cp' },
    { re: /clarithromycine\s*250|zeclar\s*250/i, recherche: 'clarithromycine 250', cible: 'clarithromycine 250 mg cp' },
    { re: /c[eé]furoxime\s*250|zinnat\s*250/i, recherche: 'cefuroxime 250', cible: 'cefuroxime 250 mg cp' },
    { re: /cefpodoxime\s*100|orelox\s*100/i, recherche: 'cefpodoxime 100', cible: 'cefpodoxime 100 mg cp' },
    { re: /pristinamycine|pyostacine/i, recherche: 'pyostacine', cible: 'pyostacine 500 mg cp' },
    { re: /ibuprof[eè]ne\s*400|advil\s*400/i, recherche: 'ibuprofene 400', cible: 'ibuprofene 400 mg cp' },
    { re: /ibuprof[eè]ne\s*200|advil\s*200/i, recherche: 'ibuprofene 200', cible: 'ibuprofene 200 mg cp' },
    { re: /naprox[eè]ne.*550|apranax\s*550/i, recherche: 'naproxene', cible: 'naproxene 550 mg cp' },
    { re: /naprox[eè]ne.*275|apranax\s*275/i, recherche: 'naproxene', cible: 'naproxene 275 mg cp' },
    { re: /k[eé]toprof[eè]ne\s*100|bi-?prof[eé]nid/i, recherche: 'ketoprofene', cible: 'ketoprofene 100 mg cp' },
    { re: /fosfomycine|monuril/i, recherche: 'fosfomycine', cible: 'fosfomycine 3 g' },
    { re: /pivm[eé]cillinam|selexid/i, recherche: 'selexid', cible: 'selexid 200 mg' },
    { re: /furadantine|nitrofuranto/i, recherche: 'furadantine', cible: 'furadantine 50 mg gel' },
    { re: /doxycycline/i, recherche: 'doxycycline', cible: 'doxycycline 100 mg cp' },
    { re: /azithromycine|zithromax/i, recherche: 'azithromycine', cible: 'azithromycine 250 mg cp' },
    { re: /clindamycine|dalacine/i, recherche: 'clindamycine', cible: 'clindamycine 300 mg' },
    { re: /mupirocine|mupiderm/i, recherche: 'mupirocine', cible: 'mupirocine 2 %' },
    { re: /m[eé]tronidazole|flagyl/i, recherche: 'metronidazole', cible: 'metronidazole 500 mg cp' },
    { re: /cotrimoxazole|bactrim/i, recherche: 'bactrim', cible: 'bactrim forte' },
    { re: /l[eé]vofloxacine|tavanic/i, recherche: 'levofloxacine 500', cible: 'levofloxacine 500 mg cp' },
    { re: /ciprofloxacine|ciflox/i, recherche: 'ciprofloxacine 500', cible: 'ciprofloxacine 500 mg cp' },
    { re: /ceftriaxone|roc[eé]phine/i, recherche: 'ceftriaxone', cible: 'ceftriaxone 1 g' },
    { re: /c[eé]fixime|oroken/i, recherche: 'cefixime', cible: 'cefixime 200 mg cp' },
    { re: /c[eé]falexine|k[eé]foral/i, recherche: 'cefalexine', cible: 'cefalexine 500 mg' },
    { re: /[eé]conazole|gyno-?pevaryl/i, recherche: 'econazole 150', cible: 'econazole 150 mg ovule' },
    { re: /prednisolone\s*20|solupred\s*20/i, recherche: 'prednisolone 20', cible: 'prednisolone 20 mg' },
    { re: /prednisolone\s*5|solupred\s*5/i, recherche: 'prednisolone 5', cible: 'prednisolone 5 mg' },
    { re: /phloroglucinol|spasfon/i, recherche: 'phloroglucinol', cible: 'phloroglucinol 80 mg' },
    { re: /ondans[eé]tron|zophren/i, recherche: 'ondansetron', cible: 'ondansetron' },
    { re: /m[eé]toclopramide|primperan/i, recherche: 'metoclopramide', cible: 'metoclopramide' },
    { re: /rac[eé]cadotril|tiorfan/i, recherche: 'tiorfan', cible: 'tiorfan 100 mg gel' },
    { re: /vogalib|m[eé]topimazine/i, recherche: 'vogalib', cible: 'vogalib' },
    { re: /c[eé]lest[eè]ne|b[eé]tam[eé]thasone/i, recherche: 'celestene', cible: 'celestene' },
    { re: /smecta|diosmectite/i, recherche: 'smecta', cible: 'smecta' },
    { re: /ultra[\s-]*levure/i, recherche: 'ultra-levure', cible: 'ultra-levure' },
    { re: /adiaril|solut[eé]\s*de\s*r[eé]hydratation|sro/i, recherche: 'adiaril', cible: 'adiaril' },
    { re: /gaviscon/i, recherche: 'gaviscon', cible: 'gaviscon' },
    { re: /inexium|[eé]som[eé]prazole/i, recherche: 'esomeprazole', cible: 'esomeprazole 20 mg' },
    { re: /acupan|n[eé]fopam/i, recherche: 'acupan', cible: 'acupan' },
    { re: /c[eé]ruly?se/i, recherche: 'cerulyse', cible: 'cerulyse' },
    { re: /otipax/i, recherche: 'otipax', cible: 'otipax' },
    { re: /polydexa/i, recherche: 'polydexa', cible: 'polydexa' },
    { re: /om[eé]prazole\s*20/i, recherche: 'omeprazole 20', cible: 'omeprazole 20 mg' },
    { re: /c[eé]tirizine|zyrtec/i, recherche: 'cetirizine', cible: 'cetirizine 10 mg' },
    { re: /desloratadine|aerius/i, recherche: 'desloratadine', cible: 'desloratadine 5 mg' },
    { re: /ventoline|salbutamol/i, recherche: 'ventoline', cible: 'ventoline 100' },
    { re: /oflocet.*auric|ofloxacine.*auric|gouttes?\s+auric/i, recherche: 'oflocet', cible: 'oflocet auriculaire' },
    { re: /azithromycine\s*250|zithromax/i, recherche: 'azithromycine 250', cible: 'azithromycine 250 mg' },
  ];

  function deduireFrequence(txt) {
    for (const r of REGLES_FREQUENCE) {
      if (r.re.test(txt)) return r.freq;
    }
    return '';
  }

  function deduireDuree(txt) {
    const m = txt.match(/(?:pendant|dur[eé]e|pour|x)?\s*(\d+(?:[.,]\d+)?)\s*(j(?:ours?)?|sem(?:aines?)?|mois)\b/i);
    if (!m) return { duree: '', uniteDuree: 'Jour' };
    const u = m[2].toLowerCase();
    const uniteDuree = u.startsWith('s') ? 'Semaine' : u.startsWith('m') ? 'Mois' : 'Jour';
    return { duree: m[1].replace(',', '.'), uniteDuree };
  }

  function deduireRecherche(nomBrut, tranche, estMgKg = false) {
    if ((estMgKg || tranche !== 'adulte') && /\bamox(?:icilline)?\s*500\b/i.test(nomBrut)) {
      return { recherche: 'amoxicilline 500', cible: 'amoxicilline 500 mg/5 ml susp buv', unite: '' };
    }
    if ((estMgKg || tranche !== 'adulte') && /\bamox(?:icilline)?\s*250\b/i.test(nomBrut)) {
      return { recherche: 'amoxicilline 250', cible: 'amoxicilline 250 mg/5 ml susp buv', unite: '' };
    }
    if ((estMgKg || tranche !== 'adulte') && /\bamox(?:icilline)?\s*125\b/i.test(nomBrut)) {
      return { recherche: 'amoxicilline 125', cible: 'amoxicilline 125 mg/5 ml susp buv', unite: '' };
    }
    if ((estMgKg || tranche !== 'adulte') && /\b(?:doliprane|parac[eé]tamol)\b/i.test(nomBrut) && !/\b(?:500|1\s*g|1000)\b/i.test(nomBrut)) {
      return { recherche: 'doliprane', cible: 'doliprane 2,4 % susp buv', unite: 'dose-poids' };
    }
    if (tranche !== 'adulte' && /\b(?:tiorfan|rac[eé]cadotril)\b/i.test(nomBrut)) {
      const dos = tranche === 'nourrisson' ? '10 mg' : '30 mg';
      return { recherche: 'tiorfan', cible: `tiorfan ${dos} ${tranche} sachet`, unite: '' };
    }
    for (const a of ALIAS_RECHERCHE_VIDAL) {
      if (a.re.test(nomBrut)) return { recherche: a.recherche, cible: a.cible || a.recherche, unite: a.unite || '' };
    }
    // Garde les 2-3 premiers mots significatifs (nom + dosage éventuel)
    const propreNom = propre(nomBrut)
      .replace(/^[-•*–—\d.)\s]+/, '')
      .replace(/\b(?:comprim[eé]s?|cp|g[eé]lules?|g[eé]l|sachets?|flacons?|sirop|gouttes?|suppo(?:sitoire)?s?)\b/gi, '')
      .replace(/\s+/g, ' ')
      .trim();
    const mots = propreNom.split(' ');
    const rech = mots.slice(0, 3).join(' ');
    return { recherche: rech, cible: propreNom || rech, unite: '' };
  }

  function extraireDoseMgKg(txt) {
    const m = txt.match(/(\d+(?:[.,]\d+)?)\s*mg\s*(?:\/|par)\s*kg(?:\s*(?:\/|par)\s*(j(?:our)?|prise))?/i);
    if (!m) return { doseMgKg: null, doseParPrise: false };
    const doseMgKg = parseFloat(m[1].replace(',', '.'));
    const doseParPrise = Boolean(m[2] && /^prise/i.test(m[2]));
    return { doseMgKg: Number.isFinite(doseMgKg) ? doseMgKg : null, doseParPrise };
  }

  function parserLigneOrdo(ligne, tranche, contexteDiag = '') {
    const l = propre(ligne).replace(/^[-•*–—]+\s*/, '').replace(/^\d+[.)]\s*/, '').trim();
    if (!l || l.length < 3) return null;

    // Format structuré recommandé : « Nom | qte ou 80 mg/kg/j | Fréquence | durée | texte libre »
    if (l.includes('|')) {
      const parts = l.split('|').map(propre);
      const nom = parts[0] || '';
      if (!nom) return null;
      const qteCol = parts[1] || '';
      const freqRaw = parts[2] || '';
      const durRaw = parts[3] || '';
      const noteCol = parts.slice(4).filter(Boolean).join(' · ');

      // Si « Protocole ... » / « antibiothérapie » OU antibiotique dicté sans poso/durée -> complète via Antibioclic
      if (/^protocole\b|\b(?:antibioth[eé]rapie|antibio(?:tique)?|atb)\b/i.test(nom) || (!qteCol && !freqRaw && !durRaw)) {
        const proto = resoudreProtocoleAntibioclic(`${nom} ${noteCol}`, tranche, contexteDiag);
        if (proto) return proto;
      }

      const { doseMgKg, doseParPrise } = extraireDoseMgKg(qteCol + ' ' + l);
      const qte = doseMgKg ? '' : (qteCol.replace(/[^\d.,]/g, '').replace(',', '.') || '1');
      const freq = deduireFrequence(freqRaw) || freqRaw || 'Par jour';
      const { duree, uniteDuree } = deduireDuree(durRaw);
      const dureeNum = duree || durRaw.replace(/[^\d]/g, '');
      const { recherche, cible, unite } = deduireRecherche(nom, tranche, Boolean(doseMgKg));
      return { nom, recherche, cible, qte, doseMgKg, doseParPrise, frequence: freq, duree: dureeNum, uniteDuree, unite: unite || (/dose[\s-]*poids/i.test(l) ? 'dose-poids' : ''), texte: noteCol };
    }

    // Format français naturel : « protocole OMA », « amoxicilline pour OMA », « amoxicilline 500 80 mg/kg par jour en 2 prises 5 jours » ou « doliprane 1g 1cp tt 6h 7j »
    const { doseMgKg, doseParPrise } = extraireDoseMgKg(l);
    const freqExplicite = deduireFrequence(l);
    const { duree, uniteDuree } = deduireDuree(l);
    const mQte = l.match(/(?:,|\s)(\d+(?:[.,]\d+)?)\s*(?:cp|comprim[eé]s?|g[eé]lules?|g[eé]l|sachets?|doses?[\s-]*poids|doses?|bouff[eé]es?|gouttes?|pulv[eé]risations?|cuill[eè]res?|ampoules?|suppos?|ml)\b/i);

    if (/^protocole\b|\b(?:antibioth[eé]rapie|antibio(?:tique)?|atb)\b/i.test(l) || (!doseMgKg && !freqExplicite && !duree && !mQte)) {
      const proto = resoudreProtocoleAntibioclic(l, tranche, contexteDiag);
      if (proto) return proto;
    }

    const freq = freqExplicite || 'Par jour';
    const qte = doseMgKg ? '' : (mQte ? mQte[1].replace(',', '.') : '1');
    const unite = /dose[\s-]*poids/i.test(l) ? 'dose-poids' : '';

    // Extrait le nom avant la virgule / dose mg/kg / quantité / fréquence / pendant
    let nom = l.split(/[,;]/)[0];
    nom = nom.replace(/\b\d+(?:[.,]\d+)?\s*mg\s*(?:\/|par)\s*kg.*$/i, '').trim();
    nom = nom.replace(/\b(?:pendant|toutes?\s+les?|tt[es]*\s*\d|tous?\s+les?|par\s+(?:jour|semaine|mois|24)|en\s+\d\s*prises?|en\s+une\s+seule\s+prise|matin\s+et\s+soir|\d+\s*(?:fois|x)\s*(?:par|\/)).*$/i, '').trim();
    if (mQte && nom.includes(mQte[0].trim())) nom = nom.slice(0, nom.indexOf(mQte[0].trim())).trim();
    if (!nom) nom = l.split(/\s+/).slice(0, 3).join(' ');

    // Texte libre éventuel (ex. « si fièvre ou douleur », « au cours des repas », « le matin »)
    const mNote = l.match(/\b(si\s+[^.;]+|en\s+cas\s+de\s+[^.;]+|au\s+cours\s+des?\s+repas[^.;]*|pendant\s+les?\s+repas[^.;]*|[àa]\s+distance\s+des?\s+repas[^.;]*|avant\s+les?\s+repas[^.;]*|jusqu['’][àa]\s+[^.;]+|max(?:imum)?\s+\d+[^.;]*)/i);
    const texte = mNote ? propre(mNote[1]) : '';

    const { recherche, cible, unite: uAlias } = deduireRecherche(nom, tranche, Boolean(doseMgKg));
    return { nom, recherche, cible, qte, doseMgKg, doseParPrise, frequence: freq, duree, uniteDuree, unite: unite || uAlias, texte };
  }

  function extraireBlocOrdonnance(texte, contexteDiag = '') {
    const t = String(texte || '').trim();
    if (!t) return [];
    const tranche = lireTrancheAge();

    // Si le texte contient un en-tête « ORDONNANCE : » / « PRESCRIPTION : » / « TRAITEMENT : »
    const mHead = t.match(/^[ \t]*\*{0,2}(?:ORDONNANCE|PRESCRIPTION|TRAITEMENT)[ \t]*\*{0,2}[ \t]*:[ \t]*\*{0,2}[ \t]*(.*)$/im);
    let zone = t;
    if (mHead) {
      const debut = mHead.index + mHead[0].length;
      const reste = t.slice(debut);
      const mSuiv = reste.match(/^[ \t]*\*{0,2}(?:EXAMEN|OBSERVATION|CONDUITE|CAT|DIAGNOSTIC|COTATION|HOSPIT|BIO|IMAGERIE|COURRIER)[ \t]*\*{0,2}[ \t]*:/im);
      zone = (mHead[1] ? mHead[1] + '\n' : '') + (mSuiv ? reste.slice(0, mSuiv.index) : reste);
    }

    const lignes = zone.split(/\n+/).map((x) => x.trim()).filter((x) => x.length >= 3 && !/^(?:aucun|rien|néant|n[eé]ant|pas d['’]ordonnance)/i.test(x));
    const meds = [];
    for (const l of lignes) {
      const m = parserLigneOrdo(l, tranche, contexteDiag);
      if (m) meds.push(m);
    }
    return meds;
  }

  /* =========================================================================
     PILOTAGE SOMELOG VIDAL — SÉLECTEURS DOM ÉPROUVÉS + MODE BLEU « POSO »
     ========================================================================= */
  function selectsPharmacie() {
    return [...document.querySelectorAll('select')].filter(
      (s) => !estUI(s) && [...s.options].some((o) => /Sp[eé]cialit[eé]/i.test(o.text))
    );
  }

  function zoneRecherchePharmacie() {
    const listes = selectsPharmacie();
    let repli = null;
    for (let idx = listes.length - 1; idx >= 0; idx--) {
      for (let bloc = listes[idx]?.parentElement; bloc; bloc = bloc.parentElement) {
        const champs = [...bloc.querySelectorAll('input[type=text], input:not([type])')].filter((i) => !estUI(i));
        const champ = champs.filter((i) => estVisible(i)).pop() || champs.pop();
        if (!champ) continue;
        const bouton = [...bloc.querySelectorAll('button, input[type=button], input[type=submit], a, div, span, td')]
          .find((b) => !estUI(b) && (b.children.length === 0 || b.tagName === 'BUTTON') && propre(b.textContent || b.value) === 'Rechercher');
        const z = { champ, bouton };
        if (estVisible(champ)) return z;
        if (!repli) repli = z;
        break;
      }
    }
    return repli;
  }

  function estSurCAT() {
    const z = zoneRecherchePharmacie();
    if (z && estVisible(z.champ)) return true;
    return selectsPharmacie().some((s) => estVisible(s));
  }

  async function allerSurCAT() {
    await attendreServeurLibre();
    if (estSurCAT()) return true;

    const candidats = feuilles('CAT');
    const onglet = candidats.find((e) => estVisible(e)) || candidats[0];
    if (onglet) {
      cliquable(onglet).click();
      await attendre(() => estSurCAT() || Boolean(zoneRecherchePharmacie()), 3500);
      await attendreServeurLibre(3500);
    }
    if (estSurCAT() || zoneRecherchePharmacie()) return true;

    // Si la section Pharmacie est repliée sur CAT, tente de l'ouvrir
    const ph = feuilles('Pharmacie').find((e) => estVisible(e));
    if (ph) {
      cliquable(ph).click();
      await attendre(() => estSurCAT() || Boolean(zoneRecherchePharmacie()), 2500);
    }
    return Boolean(zoneRecherchePharmacie());
  }

  // Repère tous les blocs médicaments VISIBLES ajoutés (en mode Matin/Midi/Soir OU en mode Poso/Fréquence)
  function blocsMedicaments() {
    const vus = new Set();
    const out = [];
    for (const d of feuilles('Durée')) {
      if (!estVisible(d)) continue;
      for (let b = d.parentElement; b && b !== document.body; b = b.parentElement) {
        if (!estVisible(b)) continue;
        const aMatin = feuilles('Matin', b).some((e) => estVisible(e));
        const aPoso = Boolean(trouverSelectFrequence(b) || feuilles('Poso', b).some((e) => estVisible(e)));
        const nbSelects = [...b.querySelectorAll('select')].filter((s) => estVisible(s)).length;
        const h = b.getBoundingClientRect().height;
        if ((aMatin || aPoso) && nbSelects >= 2 && h > 40 && h < 750) {
          if (!vus.has(b)) { vus.add(b); out.push(b); }
          break;
        }
      }
    }
    return out;
  }

  function texteLibreBloc(bloc) {
    return [...document.querySelectorAll('textarea')].find((t) => !estUI(t) && estVisible(t)
      && !(t.placeholder || '').startsWith('Commentaire')
      && (bloc.contains(t) || (bloc.compareDocumentPosition(t) & Node.DOCUMENT_POSITION_FOLLOWING)));
  }

  const RE_VIDAL = /(?:%|\b\d+(?:[.,]\d+)?\s*(?:mg|g|µg|ug|mcg|ml|ui|u)(?:\b|\/)|\b(?:cp|comp|g[eé]l|pdre|poudre|susp|sol|sach|sirop|cr[eè]me|pom|collyre|gttes?|gouttes?|spray|pulv|fl|amp|supp|suppo|dose|patch|ovule|inhal|lyoc|unidose|bain|emuls|mousse|shamp|gran|past|dispers|efferv|buv|inj)\b)/i;
  const RE_BRUIT_SOMELOG = /^(?:[A-Z]?\d{1,4}:\d{2}\b|\d{2}\/\d{2}\/\d{2,4}\b|0\d[\s.\d]{8,}|[\d,.]+\s*€)/i;

  function lignesResultatsVidal() {
    const blocs = blocsMedicaments();
    const cellules = [...document.querySelectorAll('td, li, span, div, a, [onclick]')].filter((e) => {
      if (estUI(e) || !estVisible(e)) return false;
      if (blocs.some((b) => b.contains(e))) return false;
      const t = propre(e.textContent).replace(/\s*-\s*[\d,.]+\s*€.*$/i, '').trim();
      if (t.length < 5 || t.length > 150) return false;
      if (/non disponible/i.test(t) || RE_BRUIT_SOMELOG.test(t) || /^\S+:\d{2}$/.test(t)) return false;
      return /[A-ZÀ-Ý]{3,}/.test(t) && RE_VIDAL.test(t);
    });
    return cellules.filter((c) => !cellules.some((d) => d !== c && c.contains(d)));
  }

  function choisirMeilleurResultatVidal(lignes, med, tranche) {
    if (!lignes.length) return null;
    if (lignes.length === 1) return lignes[0];

    const prefs = lirePrefsGeneriques();
    const clePref = `${tranche}|${simple(med.cible || med.recherche)}`;
    const prefExacte = prefs[clePref];
    if (prefExacte) {
      const mPref = lignes.find((l) => simple(propre(l.textContent)) === simple(prefExacte));
      if (mPref) return mPref;
    }

    // Scoring précis : molécule + dosage exact + forme galénique adaptée à l'âge / mg/kg
    const refTexte = simple(med.cible || med.recherche || med.nom);
    const motsCibles = refTexte.split(' ').filter((w) => w.length >= 2);
    const estPed = tranche !== 'adulte' || Boolean(med.doseMgKg) || /mg\/5|2[.,]4|sirop|susp|buv/.test(refTexte);
    const veut1g = /\b1000\s*mg\b|\b1\s*g\b|\b1000\b/.test(refTexte);
    const veut500 = /\b500\b/.test(refTexte);
    const veut250 = /\b250\b/.test(refTexte);
    const veut125 = /\b125\b/.test(refTexte);

    const notes = lignes.map((el) => {
      const t = simple(el.textContent);
      let score = 0;
      for (const m of motsCibles) if (t.includes(m)) score += 3;
      if (veut1g) score += (/\b1000\s*mg\b|\b1\s*g\b/.test(t) ? 8 : -6);
      if (veut500) score += (/\b500\b/.test(t) ? 8 : -6);
      if (veut250) score += (/\b250\b/.test(t) ? 8 : -6);
      if (veut125) score += (/\b125\b/.test(t) ? 8 : -6);
      if (estPed) {
        if (/mg\/5|sirop|susp|buv|2[.,]4/.test(t)) score += 9;
        if (/\b(?:cp|comprime|gel|gelule|suppo)\b/.test(t) && !/\b(?:cp|gel)\b/i.test(med.nom)) score -= 5;
      } else {
        if (/\b(?:cp|comprime|gel|gelule|sachet)\b/.test(t) && !/sirop|susp|nourrisson|enfant|buv/.test(t)) score += 5;
        if (/sirop|susp|nourrisson|enfant|buv|suppo|inj/.test(t)) score -= 6;
      }
      if (/\b(?:efferv|orodispers|lyoc|dispers)\b/.test(t) && !/efferv|orodispers|lyoc|dispers/i.test(med.nom)) score -= 3;
      return { el, score, txt: propre(el.textContent) };
    }).sort((a, b) => b.score - a.score);

    // Sélectionne automatiquement le meilleur résultat (y compris parmi des génériques équivalents : ALMUS, BIOGARAN, EG…)
    const top = notes[0];
    if (top.score >= 5) return top.el;
    return null;
  }

  function trouverSelectFrequence(bloc) {
    return [...bloc.querySelectorAll('select')].find((s) =>
      estVisible(s) && [...s.options].some((o) => /Fr[eé]quence|Toutes les 6 heures|Toutes les 8 heures|Toutes les 12 heures|Par jour/i.test(o.text))
    ) || null;
  }

  function trouverLienPoso(bloc) {
    return feuilles('Poso', bloc).find((e) => estVisible(e))
      || [...bloc.querySelectorAll('a, span, button, td, [onclick]')].find((e) => estVisible(e) && /^Poso$/i.test(propre(e.textContent)))
      || null;
  }

  async function basculerEnModePosoFrequence(blocInit) {
    let bloc = blocInit?.isConnected && estVisible(blocInit) ? blocInit : blocsMedicaments().slice(-1)[0];
    if (!bloc) return null;
    if (trouverSelectFrequence(bloc)) return bloc;

    for (let essai = 0; essai < 2; essai++) {
      bloc = bloc?.isConnected && estVisible(bloc) ? bloc : blocsMedicaments().slice(-1)[0];
      if (!bloc) return null;
      if (trouverSelectFrequence(bloc)) return bloc;
      const lienPoso = trouverLienPoso(bloc);
      if (!lienPoso) return null;
      const cibleClic = lienPoso.tagName === 'A' || lienPoso.hasAttribute('onclick') ? lienPoso : cliquable(lienPoso);
      cibleClic.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      cibleClic.click();
      cibleClic.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      await pause(160);
      await attendreServeurLibre(4500);
      const ok = await attendre(() => {
        const c = bloc.isConnected && estVisible(bloc) ? bloc : blocsMedicaments().slice(-1)[0];
        return c && trouverSelectFrequence(c) ? c : null;
      }, 2800);
      if (ok) return ok;
    }
    return null;
  }

  function remplirMatinMidiSoirRepli(bloc, qte, freq) {
    let zone = feuilles('Matin', bloc).find((e) => estVisible(e));
    while (zone && zone !== bloc && zone.querySelectorAll('input').length < 5) zone = zone.parentElement;
    if (!zone) return false;
    const cases = [...zone.querySelectorAll('input[type=text], input:not([type]), input[type=number]')].filter((i) => estVisible(i)).slice(0, 5);
    if (cases.length < 3) return false;
    const f = simple(freq || '');
    let schema = [qte, '', qte, '', '']; // défaut : 2 prises (Matin + Soir)
    if (/toutes les 6 heures|4\s*prises/.test(f)) schema = [qte, qte, qte, qte, ''];
    else if (/toutes les 8 heures|3\s*prises/.test(f)) schema = [qte, qte, qte, '', ''];
    else if (/toutes les 12 heures|2\s*prises/.test(f)) schema = [qte, '', qte, '', ''];
    else if (/par jour|24 heures|une seule prise|tous les 2 jours|matin/.test(f)) schema = [qte, '', '', '', ''];
    let rempli = false;
    schema.forEach((v, i) => {
      if (v && cases[i]) { setValueComplet(cases[i], v); rempli = true; }
    });
    return rempli;
  }

  async function remplirBlocModePoso(blocInit, med) {
    await attendreServeurLibre(4500);
    let bloc = blocInit?.isConnected && estVisible(blocInit) ? blocInit : blocsMedicaments().slice(-1)[0];
    if (!bloc) return { ok: false, raison: 'Bloc médicament introuvable' };

    const titreBloc = propre(bloc.querySelector('a, [style*="green"], span')?.textContent || '');

    // 0. Calcule quantité + unité avant toute saisie (et change l'unité EN PREMIER au cas où Vidal fasse un postback sur le <select> unité)
    let qteFinale = med.qte || '1';
    let uniteFinale = med.unite || '';
    let noteAuto = '';
    if (med.doseMgKg) {
      const selFreqTemp = trouverSelectFrequence(bloc);
      const selectsUnite = [...bloc.querySelectorAll('select')].filter((s) => estVisible(s) && s !== selFreqTemp);
      const aDosePoids = med.unite === 'dose-poids' && selectsUnite.some((s) => [...s.options].some((o) => /dose[\s-]*poids|pipette|grad/i.test(propre(o.text))));
      const poids = lirePoidsSomelog();
      const calc = calculerDoseAuPoids(med, titreBloc, poids);
      if (aDosePoids) {
        qteFinale = '1';
        uniteFinale = 'dose-poids';
        if (calc) noteAuto = calc.note;
      } else if (calc) {
        noteAuto = calc.note;
        if (calc.ml) {
          const aMl = selectsUnite.some((s) => [...s.options].some((o) => /^(?:ml|millilitres?)\b|millilitre/i.test(propre(o.text))));
          const aCm = selectsUnite.some((s) => [...s.options].some((o) => /cuill?[eè]?r|c\.?\s*mes/i.test(propre(o.text))));
          const aMg = selectsUnite.some((s) => [...s.options].some((o) => /^mg$|milligramme/i.test(propre(o.text))));
          if (aMl) {
            qteFinale = String(calc.ml).replace('.', ',');
            uniteFinale = 'ml';
          } else if (aCm) {
            qteFinale = String(calc.cm).replace('.', ',');
            uniteFinale = 'cuillère';
          } else if (aMg && calc.mgParPrise) {
            qteFinale = String(calc.mgParPrise);
            uniteFinale = 'milligramme';
          } else {
            qteFinale = String(calc.ml).replace('.', ',');
          }
        } else if (calc.qteSolide) {
          qteFinale = String(calc.qteSolide).replace('.', ',');
        }
      }
    }

    // 1. Unité de prise en premier (ex. millilitre / cuillère-mesure / dose-poids) + attente éventuel postback Vidal
    if (uniteFinale) {
      const reU = uniteFinale === 'ml'
        ? /^(?:ml|millilitres?)\b|millilitre/i
        : uniteFinale === 'cuillère'
          ? /cuill?[eè]?r|c\.?\s*mes/i
          : uniteFinale === 'dose-poids'
            ? /dose[\s-]*poids|pipette|grad/i
            : new RegExp(uniteFinale.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/[- ]/g, '.?'), 'i');
      const selFreqAvant = trouverSelectFrequence(bloc);
      for (const s of [...bloc.querySelectorAll('select')].filter((x) => estVisible(x) && x !== selFreqAvant)) {
        const o = [...s.options].find((x) => reU.test(propre(x.text)));
        if (o) {
          if (s.value !== o.value) {
            setValueComplet(s, o.value);
            await pause(120);
            await attendreServeurLibre(3500);
          }
          break;
        }
      }
      bloc = bloc.isConnected && estVisible(bloc) ? bloc : blocsMedicaments().slice(-1)[0];
      if (!bloc) return { ok: false, raison: 'Bloc perdu après changement d’unité' };
    }

    // 2. Bascule en mode Poso / Fréquence (2 essais), sinon repli propre Matin/Midi/Soir
    const resMode = await basculerEnModePosoFrequence(bloc);
    bloc = (resMode && resMode instanceof Element && estVisible(resMode))
      ? resMode
      : (bloc.isConnected && estVisible(bloc) ? bloc : blocsMedicaments().slice(-1)[0]);
    if (!bloc) return { ok: false, raison: 'Bloc perdu après bascule Poso' };

    const selFreq = trouverSelectFrequence(bloc);
    let posoRemplie = false;
    if (selFreq) {
      if (qteFinale) {
        const SEL_INP_QTE = 'input:not([type=checkbox]):not([type=radio]):not([type=hidden]):not([type=button]):not([type=submit])';
        let row = selFreq.parentElement;
        while (row && row !== bloc && !row.querySelector(SEL_INP_QTE)) row = row.parentElement;
        const inpQte = row ? [...row.querySelectorAll(SEL_INP_QTE)].find((i) => estVisible(i)) : null;
        if (inpQte) {
          setValueComplet(inpQte, qteFinale);
          posoRemplie = Boolean(inpQte.value.trim());
        }
      }
      if (med.frequence) {
        const cible = simple(med.frequence);
        const opt = [...selFreq.options].find((o) => simple(o.text) === cible)
          || [...selFreq.options].find((o) => simple(o.text).includes(cible));
        if (opt) setValueComplet(selFreq, opt.value);
      }
    } else if (qteFinale) {
      posoRemplie = remplirMatinMidiSoirRepli(bloc, qteFinale, med.frequence);
    }

    // 3. Durée (ex. « 5 ») + unité durée (« Jour » / « Semaine » / « Mois ») + validation différée anti-blocage Vidal
    let dZone = feuilles('Durée', bloc).find((e) => estVisible(e)) || feuilles('Durée', bloc)[0];
    while (dZone && dZone !== bloc && !dZone.querySelector('input')) dZone = dZone.parentElement;
    const inpDuree = dZone ? [...dZone.querySelectorAll('input[type=number], input[type=text], input:not([type])')].find((i) => estVisible(i)) : null;
    let dureeRemplie = !med.duree;
    if (med.duree && inpDuree) {
      setValueComplet(inpDuree, med.duree);
      dureeRemplie = Boolean(inpDuree.value.trim());
      setTimeout(() => {
        if (!inpDuree.isConnected) return;
        try { inpDuree.focus(); } catch { /* */ }
        inpDuree.click();
        inpDuree.dispatchEvent(new KeyboardEvent('keyup', { key: String(med.duree).slice(-1) || '7', bubbles: true }));
        inpDuree.dispatchEvent(new Event('input', { bubbles: true }));
        inpDuree.dispatchEvent(new Event('change', { bubbles: true }));
        inpDuree.dispatchEvent(new Event('blur', { bubbles: true }));
        try { inpDuree.blur(); } catch { /* */ }
      }, 90);
    }
    if (med.uniteDuree && dZone) {
      const selDur = [...dZone.querySelectorAll('select')].find((s) => estVisible(s) && [...s.options].some((o) => /^Jour$/i.test(propre(o.text))));
      if (selDur) {
        const oD = [...selDur.options].find((o) => simple(o.text) === simple(med.uniteDuree));
        if (oD && selDur.value !== oD.value) setValueComplet(selDur, oD.value);
      }
    }

    // 4. Texte libre éventuel (consigne dictée + transparence calcul mg/kg)
    const texteComplet = [med.texte, noteAuto].filter(Boolean).join(' — ');
    if (texteComplet) {
      const taLibre = texteLibreBloc(bloc);
      if (taLibre && !taLibre.value.includes(texteComplet)) setValueComplet(taLibre, texteComplet);
    }

    return {
      ok: posoRemplie || dureeRemplie,
      mode: selFreq ? 'poso' : 'matin-soir',
      raison: !posoRemplie && !dureeRemplie ? 'Champs posologie non remplis dans Vidal' : '',
    };
  }

  let fileEnCours = false;
  let itemsFile = []; // [{ med, statut: 'attente'|'en_cours'|'ok'|'allergie'|'erreur', msg }]

  async function prescrireUnItem(item) {
    if (item.med.pasDatb) {
      item.statut = 'erreur';
      item.msg = item.med.protocole || 'Antibioclic : pas d’antibiotique recommandé pour cet âge';
      if (panneauEl) panneauEl.hidden = false;
      rendreUI();
      return false;
    }
    // Information allergie non bloquante (le médecin vérifie à posteriori)
    const allergies = lireAllergiesSomelog();
    const conflit = detecterConflitAllergie(item.med.nom, allergies);
    const besoinPoids = item.med.doseMgKg && item.med.unite !== 'dose-poids';
    if (besoinPoids && !lirePoidsSomelog()) {
      item.statut = 'erreur';
      item.msg = `Poids (kg) requis pour calculer ${item.med.doseMgKg} mg/kg — saisis le poids ci-dessus`;
      if (panneauEl) panneauEl.hidden = false;
      rendreUI();
      return false;
    }

    item.statut = 'en_cours';
    item.msg = 'Recherche Vidal…';
    rendreUI();

    const okCat = await allerSurCAT();
    if (!okCat) {
      item.statut = 'erreur';
      item.msg = 'Barre Pharmacie introuvable';
      if (panneauEl) panneauEl.hidden = false;
      rendreUI();
      return false;
    }

    const zone = zoneRecherchePharmacie();
    const avant = blocsMedicaments().length;
    const dejaLa = new Set(lignesResultatsVidal());

    const lancerRechercheVidal = async (requete) => {
      const z = zoneRecherchePharmacie() || zone;
      setChampRecherche(z.champ, requete);
      await pause(40);
      if (z.bouton) cliquable(z.bouton).click();
      else z.champ.dispatchEvent(new KeyboardEvent('keypress', { key: 'Enter', keyCode: 13, which: 13, bubbles: true }));
      await pause(120);
      await attendreServeurLibre(6000);
      return attendre(() => {
        const l = lignesResultatsVidal().filter((e) => !dejaLa.has(e));
        return l.length ? l : null;
      }, 3500);
    };

    let lignes = await lancerRechercheVidal(item.med.recherche);
    // Repli auto sur le 1er mot (molécule seule) si la recherche avec dosage ne renvoie rien dans Vidal
    const premierMot = item.med.recherche.split(/\s+/)[0];
    if ((!lignes || !lignes.length) && premierMot && premierMot !== item.med.recherche) {
      item.msg = `Repli recherche Vidal (« ${premierMot} »)…`;
      rendreUI();
      lignes = await lancerRechercheVidal(premierMot);
    }

    if (!lignes || !lignes.length) {
      item.statut = 'erreur';
      item.msg = `Introuvable dans Vidal (« ${item.med.recherche} »)`;
      if (panneauEl) panneauEl.hidden = false;
      rendreUI();
      return false;
    }

    const tranche = lireTrancheAge();
    const cleGen = `${tranche}|${simple(item.med.cible || item.med.recherche)}`;
    const choix = choisirMeilleurResultatVidal(lignes, item.med, tranche);
    if (choix) {
      const txtChoix = propre(choix.textContent);
      await attendreServeurLibre(4000);
      (choix.closest('[onclick], a') || choix).click();
      sauverPrefGenerique(cleGen, txtChoix);
    } else {
      item.msg = `${lignes.length} boîtes dans Vidal : clique celle souhaitée (remplissage Poso auto juste après)…`;
      if (panneauEl) panneauEl.hidden = false;
      rendreUI();
    }

    // Attend l'apparition du nouveau bloc médicament (jusqu'à 25 s si choix manuel de boîte)
    const bloc = await attendre(() => {
      const bs = blocsMedicaments();
      return bs.length > avant ? bs[bs.length - 1] : null;
    }, choix ? 6000 : 25000);

    if (!bloc) {
      item.statut = 'erreur';
      item.msg = 'Bloc médicament non apparu';
      rendreUI();
      return false;
    }

    // Mémorise la spécialité cliquée manuellement si besoin
    if (!choix) {
      const titreBloc = propre(bloc.querySelector('a, [style*="green"], span')?.textContent || '');
      if (titreBloc.length >= 6) sauverPrefGenerique(cleGen, titreBloc);
    }

    item.msg = 'Remplissage Poso + Fréquence…';
    rendreUI();
    await pause(150);
    await attendreServeurLibre(4500);
    const resRempl = await remplirBlocModePoso(bloc, item.med);

    if (!resRempl?.ok) {
      item.statut = 'erreur';
      item.msg = `${resRempl?.raison || 'Poso non remplie'} — clique ↻ pour réessayer`;
      if (panneauEl) panneauEl.hidden = false;
      rendreUI();
      return false;
    }

    item.statut = 'ok';
    item.msg = conflit ? `Prescrit ✓ (Info : ${conflit})` : (item.med.protocole ? `${item.med.protocole} ✓` : 'Prescrit ✓');
    rendreUI();
    await pause(220);
    return true;
  }

  async function executerFile(patientAttendu = '') {
    if (fileEnCours) return;
    const cible = patientAttendu || clePatientSomelog();
    fileEnCours = true;
    rendreUI();
    try {
      for (const it of itemsFile) {
        if (it.statut === 'ok' || it.statut === 'allergie') continue;
        // Verrou sécurité : abandon immédiat si le dossier patient ouvert a changé
        const actuel = clePatientSomelog();
        if (cible && actuel && actuel !== cible) {
          it.statut = 'erreur';
          it.msg = 'Arrêt sécurité : changement de patient détecté';
          break;
        }
        await prescrireUnItem(it);
      }
    } finally {
      fileEnCours = false;
      rendreUI();
    }
  }

  /* =========================================================================
     RÉCEPTION TEMPS RÉEL DU LANCEUR MAC (--ordo -> 127.0.0.1:8914/dictee)
     VERROU ANTI-AUTRE-PATIENT :
       1) ID mémorisé globalement (GM_setValue + localStorage, tous onglets)
       2) Dictée fraîche uniquement (age <= 15 s)
       3) Texte EXAM/CAT de la dictée présent dans CE dossier Somelog
       4) Même patient avant ET pendant toute la prescription
     ========================================================================= */
  const estMobile = () => /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent);
  const CLE_DERNIER_ID = 'cp-beta-ordo-mac-id-global';
  const lireDernierIdGlobal = () => {
    let gm = 0;
    try { gm = Number(GM_getValue(CLE_DERNIER_ID, 0) || 0); } catch { /* */ }
    let ls = 0;
    try { ls = Number(localStorage.getItem(CLE_DERNIER_ID) || 0); } catch { /* */ }
    return Math.max(gm, ls);
  };
  const sauverDernierIdGlobal = (id) => {
    try { GM_setValue(CLE_DERNIER_ID, id); } catch { /* */ }
    try { localStorage.setItem(CLE_DERNIER_ID, String(id)); } catch { /* */ }
  };

  function dicteeCorrespondAuDossier(d) {
    const extraits = [d.examen, d.cat]
      .map((s) => simple(s || '').slice(0, 28))
      .filter((s) => s.length >= 12);
    if (!extraits.length) return false;
    const textesDossier = [
      ...[...document.querySelectorAll('textarea')].filter((t) => !estUI(t)).map((t) => simple(t.value || '')),
      simple(document.body?.textContent || ''),
    ].join(' ');
    return extraits.some((ext) => textesDossier.includes(ext));
  }

  let pontMacOk = false;
  setInterval(() => {
    if (document.hidden) return;
    // Au repos (file vide et pas de poids saisi), zéro lecture DOM
    if (itemsFile.length > 0 || poidsDicteKg !== null) verifierChangementPatient();
    if (estMobile() || typeof GM_xmlhttpRequest !== 'function') return;
    GM_xmlhttpRequest({
      method: 'GET',
      url: 'http://127.0.0.1:8914/dictee',
      timeout: 1500,
      onerror: () => { if (pontMacOk) { pontMacOk = false; rendreUI(); } },
      ontimeout: () => { if (pontMacOk) { pontMacOk = false; rendreUI(); } },
      onload: (r) => {
        if (r.status !== 200) return;
        if (!pontMacOk) { pontMacOk = true; rendreUI(); }
        let d;
        try { d = JSON.parse(r.responseText); } catch { return; }
        if (!d || !d.id) return;
        const dejaVu = lireDernierIdGlobal();
        if (d.id <= dejaVu) return;
        if (!Array.isArray(d.ordonnance) || !d.ordonnance.length) return;

        // Ignore définitivement toute dictée ancienne (> 15 s) pour ne JAMAIS prescrire à posteriori sur un autre patient
        if (Number.isFinite(d.age) && d.age > 15) {
          sauverDernierIdGlobal(d.id);
          return;
        }
        // Exige un dossier patient réellement ouvert (pas la liste d'attente)
        const patientAuDepart = clePatientSomelog();
        if (!patientAuDepart) return;

        // Vérifie que la dictée correspond bien à CE dossier (texte collé dans EXAM/CAT)
        if (!dicteeCorrespondAuDossier(d)) return;

        sauverDernierIdGlobal(d.id);
        if (Number.isFinite(Number(d.poids_kg)) && Number(d.poids_kg) >= 2) {
          poidsDicteKg = Number(d.poids_kg);
          if (inpPoidsEl) inpPoidsEl.value = String(poidsDicteKg);
        }
        const texteOrdo = d.ordonnance.join('\n');
        const ctxDiag = Array.isArray(d.diagnostics) ? d.diagnostics.join(' ; ') : '';
        if (taEl) taEl.value = texteOrdo;
        const meds = extraireBlocOrdonnance(texteOrdo, ctxDiag);
        if (!meds.length) return;
        chargerMedsDansFile(meds, true);

        if (lireCfg().lancerAutoApresDictee) {
          setTimeout(async () => {
            // Re-vérifie que le MÊME patient est toujours ouvert avant d'appuyer sur Vidal
            if (clePatientSomelog() !== patientAuDepart) return;
            await attendreServeurLibre(6000);
            if (clePatientSomelog() !== patientAuDepart) return;
            executerFile(patientAuDepart);
          }, 2200);
        }
      },
    });
  }, 1500);

  // Réapplication manuelle depuis l'historique Dictées de Copilote V2 (action explicite du médecin)
  window.addEventListener('cp-reappliquer-ordo', (e) => {
    const d = e?.detail || {};
    const lignes = Array.isArray(d.ordonnance) ? d.ordonnance : [];
    if (!lignes.length) return;
    if (Number.isFinite(Number(d.poids_kg)) && Number(d.poids_kg) >= 2) {
      poidsDicteKg = Number(d.poids_kg);
      if (inpPoidsEl) inpPoidsEl.value = String(poidsDicteKg);
    }
    const texteOrdo = lignes.join('\n');
    const ctxDiag = Array.isArray(d.diagnostics) ? d.diagnostics.join(' ; ') : '';
    if (taEl) taEl.value = texteOrdo;
    const meds = extraireBlocOrdonnance(texteOrdo, ctxDiag);
    if (!meds.length) return;
    chargerMedsDansFile(meds, true);
    executerFile(clePatientSomelog());
  });

  let dernierTexteDetecte = '';
  document.addEventListener('input', (e) => {
    if (!lireCfg().ecouterDicteeExam) return;
    const ta = e.target;
    if (!(ta instanceof HTMLTextAreaElement) || estUI(ta)) return;
    if (!(ta.placeholder || '').startsWith('Commentaire')) return;
    const val = ta.value || '';
    if (!/^[ \t]*\*{0,2}(?:ORDONNANCE|PRESCRIPTION)[ \t]*\*{0,2}[ \t]*:/im.test(val)) return;
    if (val === dernierTexteDetecte) return;
    dernierTexteDetecte = val;

    const meds = extraireBlocOrdonnance(val);
    if (!meds.length) return;
    chargerMedsDansFile(meds, true);
    if (lireCfg().lancerAutoApresDictee) {
      executerFile();
    }
  }, true);

  function chargerMedsDansFile(meds, ouvrirTiroir = true) {
    const allergies = lireAllergiesSomelog();
    itemsFile = meds.map((med) => {
      const conflit = detecterConflitAllergie(med.nom, allergies);
      return { med, statut: 'attente', msg: conflit ? `Info : ${conflit}` : (med.protocole || '') };
    });
    if (ouvrirTiroir && panneauEl) panneauEl.hidden = false;
    rendreUI();
  }

  /* =========================================================================
     INTERFACE BÊTA INDÉPENDANTE (#cp-beta-ordo — EXCLUE DE barreDuBas())
     ========================================================================= */
  const PROMPT_DICTEE_EXEMPLE = `Ajoute si une ordonnance est dictée un bloc à la fin :
ORDONNANCE :
- Nom médicament et dosage | quantité | Fréquence (ex: Toutes les 6 heures, Toutes les 8 heures, Toutes les 12 heures, Par jour, En une seule prise) | durée (ex: 7 jours) | consigne courte facultative`;

  const css = document.createElement('style');
  css.id = 'cp-beta-ordo-css';
  css.textContent = `
    #cp-beta-ordo { position: fixed; right: 12px; bottom: 162px; z-index: 2147483050; display: flex; flex-direction: column;
      align-items: flex-end; gap: 6px; font: 12px/1.35 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color: #1d2a3a; pointer-events: none; }
    #cp-beta-ordo * { box-sizing: border-box; }
    #cp-beta-ordo .bo-pill { pointer-events: auto; border: 1.5px solid #2e9678; border-radius: 999px; background: #fff; color: #1f6e58;
      padding: 5px 11px; font: inherit; font-weight: 700; font-size: 11.5px; cursor: pointer; box-shadow: 0 2px 8px rgba(0,0,0,.15); }
    #cp-beta-ordo .bo-pill.has { background: #2e9678; color: #fff; }
    #cp-beta-ordo .bo-panel { pointer-events: auto; width: min(92vw, 355px); max-height: 70vh; overflow-y: auto;
      background: #fff; border: 1.5px solid #2e9678; border-radius: 10px; box-shadow: 0 10px 28px rgba(0,0,0,.22); }
    #cp-beta-ordo .bo-panel[hidden] { display: none; }
    #cp-beta-ordo .bo-head { background: #2e9678; color: #fff; padding: 7px 10px; font-weight: 700; font-size: 12px;
      display: flex; justify-content: space-between; align-items: center; gap: 6px; }
    #cp-beta-ordo .bo-body { padding: 9px 10px; display: flex; flex-direction: column; gap: 7px; }
    #cp-beta-ordo textarea { width: 100%; min-height: 78px; border: 1px solid #cbd5e1; border-radius: 7px; padding: 6px 8px;
      font: inherit; font-size: 12px; resize: vertical; outline: none; }
    #cp-beta-ordo textarea:focus { border-color: #2e9678; }
    #cp-beta-ordo .bo-row { display: flex; gap: 5px; flex-wrap: wrap; }
    #cp-beta-ordo .bo-btn { flex: 1; border: 1px solid #cbd5e1; border-radius: 6px; padding: 6px 8px; background: #fff; color: #1e293b;
      font: inherit; font-size: 11.5px; font-weight: 600; cursor: pointer; text-align: center; }
    #cp-beta-ordo .bo-btn.ok { background: #2e9678; border-color: #2e9678; color: #fff; font-weight: 700; }
    #cp-beta-ordo .bo-btn.ok:disabled { opacity: .55; cursor: wait; }
    #cp-beta-ordo .bo-list { display: flex; flex-direction: column; gap: 4px; }
    #cp-beta-ordo .bo-item { border: 1px solid #e2e8f0; border-radius: 7px; padding: 6px 8px; background: #f8fafc;
      display: flex; justify-content: space-between; align-items: center; gap: 6px; }
    #cp-beta-ordo .bo-item.ok { background: #f0fdf4; border-color: #bbf7d0; }
    #cp-beta-ordo .bo-item.allergie { background: #fef2f2; border-color: #fca5a5; color: #991b1b; }
    #cp-beta-ordo .bo-item.erreur { background: #fffbeb; border-color: #fcd34d; }
    #cp-beta-ordo .bo-it-nom { font-weight: 700; font-size: 12px; color: #0f172a; }
    #cp-beta-ordo .bo-it-sub { font-size: 11px; color: #475569; }
    #cp-beta-ordo .bo-it-msg { font-size: 10.5px; font-weight: 600; margin-top: 2px; }
    #cp-beta-ordo .bo-mini { border: 1px solid #cbd5e1; background: #fff; border-radius: 5px; padding: 3px 7px; font-size: 11px; font-weight: 700; cursor: pointer; }
    #cp-beta-ordo .bo-protos { display: flex; flex-wrap: wrap; gap: 4px; }
    #cp-beta-ordo .bo-proto { border: 1px solid #99d6c2; background: #f0fdf8; color: #165e4a; border-radius: 6px; padding: 3px 7px; font: inherit; font-size: 10.5px; font-weight: 700; cursor: pointer; }
    #cp-beta-ordo .bo-proto:hover { background: #2e9678; color: #fff; border-color: #2e9678; }
    #cp-beta-ordo .bo-note { font-size: 10.5px; color: #64748b; }
  `;

  let panneauEl = null;
  let pillEl = null;
  let taEl = null;
  let inpPoidsEl = null;
  let btnAutoEl = null;
  let pontEl = null;
  let protosEl = null;
  let listEl = null;
  let btnRunEl = null;

  let montrer2eInt = false;

  function rendreUI() {
    if (!pillEl) return;
    const enAtt = itemsFile.filter((i) => i.statut === 'attente' || i.statut === 'en_cours').length;
    const nbErr = itemsFile.filter((i) => i.statut === 'erreur').length;
    pillEl.textContent = enAtt > 0 ? `Ordo β (${enAtt})` : nbErr > 0 ? `Ordo β (!)` : 'Ordo β';
    pillEl.classList.toggle('has', enAtt > 0);
    if (pontEl) {
      pontEl.textContent = pontMacOk ? 'Mac ✓' : 'Mac off';
      pontEl.style.opacity = pontMacOk ? '1' : '.65';
    }
    if (btnAutoEl) {
      const on = lireCfg().lancerAutoApresDictee !== false;
      btnAutoEl.textContent = on ? 'Auto ON' : 'Auto OFF';
      btnAutoEl.style.background = on ? 'rgba(255,255,255,.26)' : 'rgba(0,0,0,.2)';
    }

    if (protosEl) {
      protosEl.innerHTML = '';
      const tous = protocolesPourAge(lireAgeAns());
      const affiches = montrer2eInt ? tous : tous.filter((p) => p.intention === 1);
      for (const p of affiches) {
        const b = Object.assign(document.createElement('button'), { type: 'button', className: 'bo-proto', textContent: p.label });
        if (p.intention > 1) { b.style.borderColor = '#cbd5e1'; b.style.background = '#f8fafc'; b.style.color = '#334155'; }
        b.title = 'Prescrire ce protocole Antibioclic dans Vidal (1 clic)';
        b.disabled = fileEnCours;
        b.onclick = () => {
          const med = p.creerMed(lirePoidsSomelog());
          const it = { med, statut: 'attente', msg: med.protocole || '' };
          itemsFile.push(it);
          rendreUI();
          executerFile();
        };
        protosEl.append(b);
      }
      if (tous.some((p) => p.intention > 1)) {
        const b2 = Object.assign(document.createElement('button'), {
          type: 'button', className: 'bo-proto', textContent: montrer2eInt ? '− 2e int.' : '+ 2e int.',
        });
        b2.style.cssText = 'border:1px dashed #94a3b8;background:#fff;color:#475569;border-radius:6px;padding:3px 7px;font:inherit;font-size:10.5px;font-weight:700;cursor:pointer';
        b2.onclick = () => { montrer2eInt = !montrer2eInt; rendreUI(); };
        protosEl.append(b2);
      }
    }

    if (!listEl) return;
    listEl.innerHTML = '';
    const poidsAct = lirePoidsSomelog();
    for (const it of itemsFile) {
      const box = document.createElement('div');
      box.className = 'bo-item ' + it.statut;
      const info = document.createElement('div');
      info.style.flex = '1';
      let resumeDose = `Poso ${it.med.qte || '1'}`;
        if (it.med.doseMgKg) {
        const calc = calculerDoseAuPoids(it.med, it.med.cible || it.med.recherche, poidsAct);
        resumeDose = calc
          ? `${it.med.doseMgKg} mg/kg (${poidsAct} kg → ${calc.ml ? `${calc.ml} mL` : `${calc.qteSolide} u`})`
          : `${it.med.doseMgKg} mg/kg (poids ?)`;
      }
      info.append(
        Object.assign(document.createElement('div'), { className: 'bo-it-nom', textContent: it.med.nom }),
        Object.assign(document.createElement('div'), {
          className: 'bo-it-sub',
          textContent: [
            resumeDose,
            !it.med.doseMgKg && it.med.unite,
            it.med.frequence,
            it.med.duree && `${it.med.duree} ${it.med.uniteDuree}`,
            it.med.texte,
          ].filter(Boolean).join(' · '),
        }),
      );
      if (it.msg) {
        info.append(Object.assign(document.createElement('div'), {
          className: 'bo-it-msg',
          style: it.statut === 'allergie' ? 'color:#b91c1c' : it.statut === 'ok' ? 'color:#15803d' : 'color:#92400e',
          textContent: it.msg,
        }));
      }
      box.append(info);

      if (it.statut !== 'ok' && it.statut !== 'allergie') {
        const bOne = Object.assign(document.createElement('button'), { type: 'button', className: 'bo-mini', textContent: '+' });
        bOne.title = 'Prescrire ce médicament dans Vidal';
        bOne.disabled = fileEnCours;
        bOne.onclick = () => {
          fileEnCours = true;
          prescrireUnItem(it).finally(() => { fileEnCours = false; rendreUI(); });
        };
        box.append(bOne);
      }
      if (blocsMedicaments().length > 0 && !it.med.pasDatb) {
        const bPoso = Object.assign(document.createElement('button'), { type: 'button', className: 'bo-mini', textContent: '↻' });
        bPoso.title = 'Ré-appliquer la posologie sur le dernier médicament ouvert dans Vidal';
        bPoso.disabled = fileEnCours;
        bPoso.onclick = async () => {
          const b = blocsMedicaments().slice(-1)[0];
          if (!b) return;
          fileEnCours = true;
          rendreUI();
          try {
            const r = await remplirBlocModePoso(b, it.med);
            if (r?.ok) {
              it.statut = 'ok';
              it.msg = it.med.protocole ? `${it.med.protocole} ✓` : 'Posologie remplie ✓';
            } else {
              it.statut = 'erreur';
              it.msg = r?.raison || 'Poso non remplie';
            }
          } finally {
            fileEnCours = false;
            rendreUI();
          }
        };
        box.append(bPoso);
      }
      listEl.append(box);
    }

    if (btnRunEl) {
      const aFaire = itemsFile.filter((i) => i.statut === 'attente' || i.statut === 'erreur').length;
      btnRunEl.disabled = fileEnCours || aFaire === 0;
      btnRunEl.textContent = fileEnCours ? 'Prescription en cours…' : aFaire ? `Prescrire tout (${aFaire})` : 'Prescrire dans Vidal';
    }
  }

  function monterUI() {
    if (document.getElementById('cp-beta-ordo')) return;
    if (!document.getElementById('cp-beta-ordo-css')) document.head.appendChild(css);

    const root = document.createElement('div');
    root.id = 'cp-beta-ordo';

    panneauEl = document.createElement('div');
    panneauEl.className = 'bo-panel';
    panneauEl.hidden = true;

    const head = document.createElement('div');
    head.className = 'bo-head';
    head.append(Object.assign(document.createElement('span'), { textContent: `Ordo Bêta v${VERSION} (Poso)` }));
    const headR = document.createElement('span');
    headR.style.cssText = 'display:inline-flex;gap:4px;align-items:center';
    pontEl = Object.assign(document.createElement('span'), { textContent: 'Mac…' });
    pontEl.style.cssText = 'font-size:10px;padding:1px 5px;border-radius:4px;background:rgba(0,0,0,.18);font-weight:700';
    btnAutoEl = Object.assign(document.createElement('button'), { type: 'button', textContent: 'Auto ON' });
    btnAutoEl.style.cssText = 'border:1px solid rgba(255,255,255,.4);background:rgba(255,255,255,.26);color:#fff;border-radius:5px;padding:1px 6px;font-size:10.5px;font-weight:700;cursor:pointer';
    btnAutoEl.title = 'Prescrire automatiquement dans Vidal dès réception d’une dictée';
    btnAutoEl.onclick = () => {
      const c = lireCfg();
      ecrireCfg({ ...c, lancerAutoApresDictee: !(c.lancerAutoApresDictee !== false) });
      rendreUI();
    };
    const bX = Object.assign(document.createElement('button'), { type: 'button', textContent: '×' });
    bX.style.cssText = 'border:0;background:rgba(255,255,255,.22);color:#fff;border-radius:5px;padding:1px 7px;font-size:15px;cursor:pointer';
    bX.onclick = () => { panneauEl.hidden = true; };
    headR.append(pontEl, btnAutoEl, bX);
    head.append(headR);

    const body = document.createElement('div');
    body.className = 'bo-body';

    const rowPoids = document.createElement('div');
    rowPoids.style.cssText = 'display:flex;align-items:center;gap:6px;font-size:11.5px;color:#475569';
    inpPoidsEl = Object.assign(document.createElement('input'), {
      type: 'number', step: '0.5', min: '2', max: '200', placeholder: 'auto',
    });
    inpPoidsEl.style.cssText = 'width:68px;padding:3px 6px;border:1px solid #cbd5e1;border-radius:6px;font:inherit;text-align:right';
    inpPoidsEl.addEventListener('input', () => {
      const v = parseFloat(inpPoidsEl.value);
      poidsDicteKg = Number.isFinite(v) && v >= 2 ? v : null;
      rendreUI();
    });
    rowPoids.append(
      Object.assign(document.createElement('span'), { textContent: 'Poids enfant (kg) :', style: 'font-weight:600' }),
      inpPoidsEl,
      Object.assign(document.createElement('span'), { textContent: '(détecté auto dans la dictée)', style: 'font-size:10.5px;color:#94a3b8' }),
    );
    body.append(rowPoids);

    protosEl = document.createElement('div');
    protosEl.className = 'bo-protos';
    body.append(protosEl);

    taEl = document.createElement('textarea');
    taEl.placeholder = 'Dicte ou colle ton ordo ici (avant ou pendant le CR) :\nEx: Paracétamol 1g 1 cp toutes les 6 heures pendant 7 jours si fièvre\nAmoxicilline 1g 1 cp toutes les 12 heures pendant 6 jours';
    taEl.addEventListener('input', () => {
      const meds = extraireBlocOrdonnance(taEl.value);
      chargerMedsDansFile(meds, false);
    });

    listEl = document.createElement('div');
    listEl.className = 'bo-list';

    const row = document.createElement('div');
    row.className = 'bo-row';
    btnRunEl = Object.assign(document.createElement('button'), { type: 'button', className: 'bo-btn ok', textContent: 'Prescrire dans Vidal', disabled: true });
    btnRunEl.onclick = executerFile;

    const btnClr = Object.assign(document.createElement('button'), { type: 'button', className: 'bo-btn', textContent: 'Vider' });
    btnClr.style.flex = '0 0 auto';
    btnClr.onclick = () => { taEl.value = ''; itemsFile = []; rendreUI(); };

    const btnPrompt = Object.assign(document.createElement('button'), { type: 'button', className: 'bo-btn', textContent: 'Prompt IA' });
    btnPrompt.style.flex = '0 0 auto';
    btnPrompt.title = 'Copier le petit bout de prompt à ajouter dans ton outil de dictée';
    btnPrompt.onclick = async () => {
      try {
        await navigator.clipboard.writeText(PROMPT_DICTEE_EXEMPLE);
        btnPrompt.textContent = 'Copié ✓';
        setTimeout(() => { btnPrompt.textContent = 'Prompt IA'; }, 1400);
      } catch {
        window.prompt('Copie ce bloc dans ton outil de dictée :', PROMPT_DICTEE_EXEMPLE);
      }
    };
    row.append(btnRunEl, btnClr, btnPrompt);

    const note = Object.assign(document.createElement('div'), {
      className: 'bo-note',
      textContent: 'Bêta indépendante : clique automatiquement « Poso » → quantité + Fréquence + Durée. Contrôle allergies actif.',
    });

    body.append(taEl, listEl, row, note);
    panneauEl.append(head, body);

    pillEl = Object.assign(document.createElement('button'), { type: 'button', className: 'bo-pill', textContent: 'Ordo β' });
    pillEl.title = 'Ouvrir le launcher Bêta Dictée → Ordo Vidal (mode Poso / Fréquence)';
    pillEl.onclick = () => {
      panneauEl.hidden = !panneauEl.hidden;
      if (!panneauEl.hidden) { rendreUI(); taEl.focus(); }
    };

    root.append(panneauEl, pillEl);
    document.body.appendChild(root);
    rendreUI();
  }

  if (document.body) monterUI();
  else document.addEventListener('DOMContentLoaded', monterUI);
})();

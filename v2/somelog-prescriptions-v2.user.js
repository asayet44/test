// ==UserScript==
// @name         [V2] Somelog Prescriptions intelligentes (auto-apprentissage)
// @namespace    copilote-prescriptions-v2
// @version      2.10
// @description  Apprend automatiquement tes prescriptions (sans aucune donnée patient) selon tranche d'âge (nourrisson/enfant/adulte) + motif d'appel Somelog + diagnostic, et les suggère en 1 clic sur le côté.
// @match        https://somenor.net/*
// @grant        GM_getValue
// @grant        GM_setValue
// @updateURL    https://raw.githubusercontent.com/asayet44/test/main/v2/somelog-prescriptions-v2.user.js
// @downloadURL  https://raw.githubusercontent.com/asayet44/test/main/v2/somelog-prescriptions-v2.user.js
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  const CLE_DB = 'copilote-v2-rx-db';
  const CLE_CFG = 'copilote-v2-rx-cfg';

  const DEFAUT_CFG = {
    apprentissageAuto: true,
    ouvrirSurCAT: false,
  };
  const lireCfg = () => {
    try { return { ...DEFAUT_CFG, ...JSON.parse(localStorage.getItem(CLE_CFG) || '{}') }; }
    catch { return { ...DEFAUT_CFG }; }
  };
  const ecrireCfg = (c) => {
    try { localStorage.setItem(CLE_CFG, JSON.stringify(c)); } catch { /* rien */ }
  };

  /* =========================================================================
     BASE DE DÉPART (exemples par tranche d'âge — enrichie automatiquement
     à chaque prescription que tu fais à la main dans Somelog)
     ========================================================================= */
  const BASE_DEPART = [
    {
      id: 'seed|adulte|paracetamol-1g',
      nom: 'Paracétamol 1 g',
      tranche: 'adulte',
      recherche: 'paracetamol',
      ligne: 'PARACETAMOL EVOLUGEN PHARMA 1000 mg cp',
      poso: ['1', '1', '1', '', ''],
      duree: '7',
      motifs: { FIEVRE: 2, 'DIV ORL': 2, 'DL OREILLE': 2, CEPHALEE: 2, LUMBAGO: 2 },
      diags: { 'Syndrôme grippal': 2, 'Rhino-pharyngite virale': 2, Angine: 2, OMA: 2 },
      totalCount: 2,
      epingle: true,
      seed: true,
    },
    {
      id: 'seed|adulte|furadantine-50',
      nom: 'Furadantine 50 mg (Cystite risque)',
      tranche: 'adulte',
      recherche: 'furadantine',
      ligne: 'FURADANTINE 50 mg gél',
      ligneRegex: '^FURADANTINE 50 mg gél',
      poso: ['2', '2', '2', '', ''],
      duree: '7',
      texte: 'Antibioclic cystite à risque (DFG > 45) — adapter à l\'antibiogramme',
      motifs: { CYSTITE: 3, URINAIRE: 3, 'DL URINAIRE': 3, SFU: 3 },
      diags: { 'Cystite aigue': 3 },
      totalCount: 3,
      epingle: false,
      seed: true,
    },
    {
      id: 'seed|adulte|fosfomycine-3g',
      nom: 'Fosfomycine 3 g (Cystite 1re int.)',
      tranche: 'adulte',
      recherche: 'fosfomycine',
      ligne: 'FOSFOMYCINE 3 g granul p sol buv',
      ligneRegex: '^FOSFOMYCINE.*3 ?g',
      poso: ['1', '', '', '', ''],
      duree: '1',
      texte: 'Antibioclic cystite simple (1 sachet à jeun) · Homme SPILF 2026 : J1, J3, J5',
      motifs: { CYSTITE: 4, URINAIRE: 4, 'DL URINAIRE': 4, SFU: 4 },
      diags: { 'Cystite aigue': 4 },
      totalCount: 4,
      epingle: false,
      seed: true,
    },
    {
      id: 'seed|adulte|selexid-200',
      nom: 'Selexid 200 mg (Pivmécillinam 400 ×2)',
      tranche: 'adulte',
      recherche: 'selexid',
      ligne: 'SELEXID 200 mg cp',
      ligneRegex: '^SELEXID 200 mg',
      poso: ['2', '', '2', '', ''],
      duree: '3',
      texte: 'Antibioclic cystite simple 3j (7j si à risque / grossesse / homme)',
      motifs: { CYSTITE: 2, URINAIRE: 2, SFU: 2 },
      diags: { 'Cystite aigue': 2 },
      totalCount: 2,
      epingle: false,
      seed: true,
    },
    {
      id: 'seed|adulte|amox-1g-angine',
      nom: 'Amoxicilline 1 g ×2/j (Angine 6j)',
      tranche: 'adulte',
      recherche: 'amoxicilline 1 g',
      ligne: 'AMOXICILLINE 1 g cp',
      ligneRegex: '^AMOXICILLINE.*1 ?g',
      poso: ['1', '', '1', '', ''],
      duree: '6',
      texte: 'Antibioclic angine TDR+ / scarlatine (1 g ×2/j, 6j)',
      motifs: { 'MAL DE GORGE': 4, ANGINE: 4, 'DIV ORL': 2, FIEVRE: 2 },
      diags: { Angine: 4, Scarlatine: 4 },
      totalCount: 4,
      epingle: false,
      seed: true,
    },
    {
      id: 'seed|adulte|amox-1g-x3',
      nom: 'Amoxicilline 1 g ×3/j (ORL/PAC/Érysipèle)',
      tranche: 'adulte',
      recherche: 'amoxicilline 1 g',
      ligne: 'AMOXICILLINE 1 g cp',
      ligneRegex: '^AMOXICILLINE.*1 ?g',
      poso: ['1', '1', '1', '', ''],
      duree: '7',
      texte: 'Antibioclic Sinusite/PAC/Érysipèle 7j (OMA/BPCO : 5j)',
      motifs: { SINUSITE: 4, 'DL OREILLE': 3, TOUX: 3, DYSPNEE: 2, ERYSIPELE: 4, BPCO: 3 },
      diags: { 'Sinusite aigue': 4, OMA: 3, Pneumopathie: 4, 'Exacerbation BPCO': 3, Erysipele: 4 },
      totalCount: 4,
      epingle: false,
      seed: true,
    },
    {
      id: 'seed|adulte|augmentin-1g',
      nom: 'Augmentin 1 g/125 mg ×3/j',
      tranche: 'adulte',
      recherche: 'augmentin',
      ligne: 'AMOXICILLINE/ACIDE CLAVULANIQUE 1 g/125 mg',
      ligneRegex: '(?:AMOXICILLINE.*CLAVULANIQUE|AUGMENTIN).*1 ?g',
      poso: ['1', '1', '1', '', ''],
      duree: '7',
      texte: 'Antibioclic PAC comorb / Sinusite frontale-dentaire 7j (BPCO FDR / Morsure / Inhalation : 5j)',
      motifs: { MORSURE: 5, SINUSITE: 2, BPCO: 3, TOUX: 2, DIVERTICULITE: 3 },
      diags: { 'Morsure animale': 5, Pneumopathie: 3, 'Sinusite aigue': 2, 'Exacerbation BPCO': 3, Diverticulite: 3 },
      totalCount: 3,
      epingle: false,
      seed: true,
    },
    {
      id: 'seed|adulte|pyostacine-500',
      nom: 'Pyostacine 500 mg (1 g ×3/j · CI β-lact)',
      tranche: 'adulte',
      recherche: 'pyostacine',
      ligne: 'PYOSTACINE 500 mg cp',
      ligneRegex: '^PYOSTACINE 500 mg',
      poso: ['2', '2', '2', '', ''],
      duree: '7',
      texte: 'Antibioclic CI β-lact : Érysipèle/PAC 7j · Abcès/Furoncle 5j (OMA 1g×2 5j, Sinusite 1g×2 4j)',
      motifs: { ERYSIPELE: 3, ABCES: 4, FURONCLE: 4, PANARIS: 4 },
      diags: { Erysipele: 3, 'Abces cutane': 4, Furoncle: 4, Panaris: 4 },
      totalCount: 3,
      epingle: false,
      seed: true,
    },
    {
      id: 'seed|adulte|doxycycline-100',
      nom: 'Doxycycline 100 mg ×2/j (Lyme/IST/Morsure)',
      tranche: 'adulte',
      recherche: 'doxycycline',
      ligne: 'DOXYCYCLINE 100 mg cp',
      ligneRegex: '^DOXYCYCLINE.*100 mg',
      poso: ['1', '', '1', '', ''],
      duree: '10',
      texte: 'Antibioclic Lyme 10j (HAS 2025) · Urétrite/Cervicite 7j · Morsure allergie 5j',
      motifs: { LYME: 5, TIQUE: 5, URETRITE: 4, IST: 4 },
      diags: { 'Maladie de Lyme': 5, 'Erytheme migrant': 5, Uretrite: 4, Cervicite: 4 },
      totalCount: 3,
      epingle: false,
      seed: true,
    },
    {
      id: 'seed|adulte|clarithromycine-500',
      nom: 'Clarithromycine 500 mg ×2/j (PAC atyp/Coq)',
      tranche: 'adulte',
      recherche: 'clarithromycine 500',
      ligne: 'CLARITHROMYCINE 500 mg cp',
      ligneRegex: '^CLARITHROMYCINE.*500 mg',
      poso: ['1', '', '1', '', ''],
      duree: '7',
      texte: 'Antibioclic PAC atypique / Coqueluche 7j (Angine CI β-lact : 250 mg ×2/j 5j)',
      motifs: { TOUX: 2, COQUELUCHE: 5 },
      diags: { Pneumopathie: 2, Coqueluche: 5 },
      totalCount: 2,
      epingle: false,
      seed: true,
    },
    {
      id: 'seed|adulte|mupirocine-pommade',
      nom: 'Mupirocine 2 % pommade (Impétigo 5j)',
      tranche: 'adulte',
      recherche: 'mupirocine',
      ligne: 'MUPIROCINE 2 % pom',
      ligneRegex: '^MUPIROCINE|MUPIDERM',
      poso: ['1', '1', '1', '', ''],
      duree: '5',
      texte: 'Antibioclic impétigo localisé (×2 à 3/j pendant 5 jours)',
      motifs: { IMPETIGO: 5, DERMATO: 2 },
      diags: { Impetigo: 5 },
      totalCount: 3,
      epingle: false,
      seed: true,
    },
    {
      id: 'seed|adulte|metronidazole-500',
      nom: 'Métronidazole 500 mg (Vaginose/Trichomonase)',
      tranche: 'adulte',
      recherche: 'metronidazole',
      ligne: 'METRONIDAZOLE 500 mg cp',
      ligneRegex: '^METRONIDAZOLE.*500 mg|^FLAGYL 500',
      poso: ['1', '', '1', '', ''],
      duree: '7',
      texte: 'Antibioclic Trichomonase 500 ×2/j 7j · Vaginose : 2 g prise unique (4 cp)',
      motifs: { VAGINOSE: 4, LEUCORRHEES: 3, GYNECO: 2 },
      diags: { Vaginose: 4, Vaginite: 3, Trichomonase: 4 },
      totalCount: 2,
      epingle: false,
      seed: true,
    },
    {
      id: 'seed|nourrisson|amox-500-5ml',
      nom: 'Amoxicilline 500 mg/5 ml (OMA/PAC)',
      tranche: 'nourrisson',
      recherche: 'amoxicilline 500',
      ligne: 'AMOXICILLINE 500 mg/5 ml pdre p susp buv',
      ligneRegex: '^AMOXICILLINE.*500 mg/5 ml',
      poso: ['1', '', '1', '', ''],
      duree: '10',
      texte: 'Antibioclic OMA <2a : 80 mg/kg/j en 2 prises 10j · PAC : 80-100 mg/kg/j en 2 prises 5j',
      motifs: { 'DL OREILLE': 4, OTITE: 4, FIEVRE: 2, TOUX: 2 },
      diags: { OMA: 4, Pneumopathie: 3 },
      totalCount: 3,
      epingle: false,
      seed: true,
    },
    {
      id: 'seed|enfant|amox-500-5ml',
      nom: 'Amoxicilline 500 mg/5 ml (OMA/Angine/PAC)',
      tranche: 'enfant',
      recherche: 'amoxicilline 500',
      ligne: 'AMOXICILLINE 500 mg/5 ml pdre p susp buv',
      ligneRegex: '^AMOXICILLINE.*500 mg/5 ml',
      poso: ['1', '', '1', '', ''],
      duree: '5',
      texte: 'Antibioclic OMA >2a 80 mg/kg/j 5j · Angine ≥3a 50 mg/kg/j 6j · PAC 80-100 mg/kg/j 5j',
      motifs: { 'DL OREILLE': 4, OTITE: 4, ANGINE: 4, 'MAL DE GORGE': 3, TOUX: 2 },
      diags: { OMA: 4, Angine: 4, Pneumopathie: 3, Scarlatine: 4 },
      totalCount: 4,
      epingle: false,
      seed: true,
    },
    {
      id: 'seed|enfant|augmentin-ped',
      nom: 'Augmentin pédiatrique (1 dose-poids ×3/j)',
      tranche: 'enfant',
      recherche: 'augmentin',
      ligne: 'AUGMENTIN 100 mg/12,5 mg/ml enfant',
      ligneRegex: '(?:AUGMENTIN|AMOXICILLINE.*CLAVULANIQUE).*100 mg/12,5',
      poso: ['1', '1', '1', '', ''],
      duree: '5',
      unite: 'dose-poids',
      texte: 'Antibioclic Otite-conjonctivite / Cystite / Morsure 5j · Érysipèle / Impétigo grave 7j',
      motifs: { CYSTITE: 4, MORSURE: 5, ERYSIPELE: 4, OTITE: 2 },
      diags: { 'Cystite aigue': 4, OMA: 2, Erysipele: 4, 'Morsure animale': 5 },
      totalCount: 3,
      epingle: false,
      seed: true,
    },
    {
      id: 'seed|enfant|cefpodoxime-ped',
      nom: 'Cefpodoxime enfant (Allergie péni · 1 DP ×2)',
      tranche: 'enfant',
      recherche: 'cefpodoxime',
      ligne: 'CEFPODOXIME 40 mg/5 ml enfant',
      ligneRegex: '^CEFPODOXIME.*40 mg/5 ml',
      poso: ['1', '', '1', '', ''],
      duree: '5',
      unite: 'dose-poids',
      texte: 'Antibioclic allergie bénigne péni enfant (8 mg/kg/j = 1 DP ×2/j : OMA/Angine 5j, Sinusite 10j)',
      motifs: { 'DL OREILLE': 2, ANGINE: 2, SINUSITE: 2 },
      diags: { OMA: 2, Angine: 2, 'Sinusite aigue': 2 },
      totalCount: 2,
      epingle: false,
      seed: true,
    },
    {
      id: 'seed|nourrisson|doliprane-24',
      nom: 'Doliprane 2,4 % (dose-poids)',
      tranche: 'nourrisson',
      recherche: 'doliprane',
      ligne: 'DOLIPRANE 2,4 %',
      ligneRegex: '^DOLIPRANE 2,4 ?%',
      poso: ['1', '1', '1', '', ''],
      duree: '7',
      unite: 'dose-poids',
      motifs: { FIEVRE: 3, 'DIV ORL': 3, 'DL OREILLE': 3 },
      diags: { 'Rhino-pharyngite virale': 3, OMA: 3, 'Syndrôme viral': 3 },
      totalCount: 3,
      epingle: true,
      seed: true,
    },
    {
      id: 'seed|enfant|doliprane-24',
      nom: 'Doliprane 2,4 % (dose-poids)',
      tranche: 'enfant',
      recherche: 'doliprane',
      ligne: 'DOLIPRANE 2,4 %',
      ligneRegex: '^DOLIPRANE 2,4 ?%',
      poso: ['1', '1', '1', '', ''],
      duree: '7',
      unite: 'dose-poids',
      motifs: { FIEVRE: 3, 'DIV ORL': 3, 'DL OREILLE': 3 },
      diags: { 'Rhino-pharyngite virale': 3, OMA: 3, Angine: 3 },
      totalCount: 3,
      epingle: true,
      seed: true,
    },
  ];

  function lireDB() {
    let db = null;
    try { db = GM_getValue(CLE_DB, null); } catch { db = null; }
    if (Array.isArray(db) && db.length) {
      // Ajoute en douceur les nouveaux seeds Antibioclic absents sans écraser les prescriptions apprises par l'utilisateur
      const idsPresents = new Set(db.map((x) => x.id));
      let ajoute = false;
      for (const s of BASE_DEPART) {
        if (!idsPresents.has(s.id)) {
          db.push({ ...s, motifs: { ...s.motifs }, diags: { ...s.diags } });
          ajoute = true;
        }
      }
      if (ajoute) ecrireDB(db);
      return db;
    }
    return BASE_DEPART.map((x) => ({ ...x, motifs: { ...x.motifs }, diags: { ...x.diags } }));
  }

  function ecrireDB(db) {
    try { GM_setValue(CLE_DB, db); return true; } catch { return false; }
  }

  /* =========================================================================
     OUTILS DOM & SYNCHRONISATION SERVEUR SOMELOG
     ========================================================================= */
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const propre = (t) => (t || '').replace(/[\u200b-\u200d\ufeff\u00a0]/g, ' ').replace(/\s+/g, ' ').trim();
  const simple = (t) => propre(t).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/\s+/g, ' ').trim();
  const estUI = (e) => !!e.closest('[id^="copilote-"], [id^="sr-"], [id^="cp-"]');
  const cliquable = (el) => el?.closest('[onclick], button, a, label, td') || el;
  const texteDirect = (e) => propre([...e.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join(' '));
  const feuilles = (t, racine = document) => {
    const root = racine === document ? (document.body || document.documentElement) : racine;
    if (!root) return [];
    const out = [];
    const vus = new Set();
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = w.nextNode())) {
      if (!n.nodeValue || !n.nodeValue.includes(t)) continue;
      const el = n.parentElement;
      if (!el || vus.has(el) || el.tagName === 'SCRIPT' || el.tagName === 'STYLE' || el.tagName === 'OPTION') continue;
      if (texteDirect(el) === t && !estUI(el)) { vus.add(el); out.push(el); }
    }
    return out;
  };

  const estVisibleEl = (el) => {
    if (!el || !el.isConnected) return false;
    const cs = getComputedStyle(el);
    return cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity) > 0.01
      && (el.offsetWidth > 0 || el.offsetHeight > 0);
  };

  function serveurOccupe() {
    return !![...document.querySelectorAll('div, span, td, p, b, strong')].find(
      (e) => !estUI(e) && e.children.length <= 2 && /Acc[eè]s au serveur en cours/i.test(e.textContent || '') && estVisibleEl(e)
    );
  }

  async function attendreServeurLibre(maxMs = 6000) {
    if (!serveurOccupe()) return;
    const debut = Date.now();
    while (serveurOccupe() && Date.now() - debut < maxMs) await pause(80);
    await pause(60);
  }

  // Attente réactive via MutationObserver (quasi instantanée dès que Somelog injecte le DOM)
  function attendre(trouver, maxMs = 6000) {
    const deja = trouver();
    if (deja) return Promise.resolve(deja);
    return new Promise((resolve) => {
      let fini = false;
      const clore = (val) => {
        if (fini) return;
        fini = true;
        obs.disconnect();
        clearInterval(iv);
        clearTimeout(to);
        resolve(val);
      };
      const verifier = () => {
        const r = trouver();
        if (r) clore(r);
      };
      const obs = new MutationObserver(verifier);
      if (document.body) obs.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class'] });
      const iv = setInterval(verifier, 120);
      const to = setTimeout(() => clore(null), maxMs);
    });
  }

  function setValue(el, v) {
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

  // Champ de recherche Pharmacie : input + keyup uniquement (évite un double PostBack ASP.NET avant clic Rechercher)
  function setChampRecherche(el, v) {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, v);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true }));
  }

  /* =========================================================================
     LECTURE DU CONTEXTE CLINIQUE SOMELOG (ÂGE + MOTIF + ALLERGIE + DIAGS)
     Zéro identité patient extraite ni enregistrée.
     ========================================================================= */
  function parserLigneMotif(texte) {
    // Exemples réels Somelog :
    // "H 22m 4j FIEVRE / DIV ORL"
    // "F 45a 9m VERTIGES / (Vertiges lors de c)"
    // "H 46a 5m DIV ORL"
    const lignes = (texte || '').split('\n').map(propre).filter(Boolean);
    const re = /^([MFH])\s+(?:(\d+)\s*a(?:ns?)?)?\s*(?:(\d+)\s*m(?:ois)?)?\s*(?:(\d+)\s*j(?:ours?)?)?\s+(.+)$/i;
    for (const l of lignes) {
      if (l.length > 130 || /\(\d{2}\/\d{2}\/\d{4}\)/.test(l)) continue;
      const m = l.match(re);
      if (!m) continue;
      const ans = parseInt(m[2] || '0', 10);
      const mois = parseInt(m[3] || '0', 10);
      const jours = parseInt(m[4] || '0', 10);
      if (ans === 0 && mois === 0 && jours === 0) continue;

      const ageAns = ans + mois / 12 + jours / 365;
      const tranche = ageAns < 2 ? 'nourrisson' : ageAns < 15 ? 'enfant' : 'adulte';
      const ageLabel = ans > 0 ? `${ans}a${mois ? ' ' + mois + 'm' : ''}` : mois > 0 ? `${mois}m${jours ? ' ' + jours + 'j' : ''}` : `${jours}j`;

      // Nettoie les commentaires entre parenthèses ex. "(Vertiges lors de c)" et découpe sur "/"
      const brutMotif = m[5].replace(/\([^)]*\)/g, '').trim();
      const motifs = brutMotif.split(/\s*\/\s*|\s*,\s*/).map(simple).filter((x) => x.length >= 2);
      return { tranche, ageLabel, ageAns, motifs };
    }
    return null;
  }

  function detecterAllergie(texte) {
    const m = (texte || '').match(/ALL\s*:\s*([^\n/]+)/i);
    if (!m) return { present: false, texte: '' };
    const val = propre(m[1]);
    const aucune = !val || /^(0|NON|AUCUNE?|RAS|NEANT|NÉANT|-)$/i.test(val);
    return { present: !aucune, texte: aucune ? '' : val };
  }

  function lireContextePatient() {
    const texte = document.body?.textContent || '';
    const info = parserLigneMotif(texte) || { tranche: 'adulte', ageLabel: '', ageAns: 30, motifs: [] };
    const allergie = detecterAllergie(texte);
    return { ...info, allergie, signature: `${info.tranche}|${info.ageLabel}|${info.motifs.join('/')}` };
  }

  const LABEL_TRANCHE = {
    nourrisson: '👶 Nourrisson (< 2a)',
    enfant: '🧒 Enfant (2–14a)',
    adulte: '🧑 Adulte',
  };

  /* =========================================================================
     REPÉRAGE & PRESCRIPTION DANS LA SECTION PHARMACIE DE SOMELOG
     ========================================================================= */
  function selectsPharmacie() {
    return [...document.querySelectorAll('select')].filter((s) => !estUI(s) && [...s.options].some((o) => /Sp[eé]cialit[eé]/i.test(o.text)));
  }

  function zoneRecherche() {
    const listes = selectsPharmacie();
    let repli = null;
    // Parcourt de la dernière à la première (en Somelog, la dernière est la ligne vide à remplir)
    // et privilégie celle dont le champ texte est réellement visible
    for (let idx = listes.length - 1; idx >= 0; idx--) {
      for (let bloc = listes[idx]?.parentElement; bloc; bloc = bloc.parentElement) {
        const champs = [...bloc.querySelectorAll('input[type=text], input:not([type])')].filter((i) => !estUI(i));
        const champ = champs.filter((i) => estVisibleEl(i)).pop() || champs.pop();
        if (!champ) continue;
        const bouton = [...bloc.querySelectorAll('button, input[type=button], input[type=submit], a, div, span, td')]
          .find((b) => !estUI(b) && (b.children.length === 0 || b.tagName === 'BUTTON') && propre(b.textContent || b.value) === 'Rechercher');
        const z = { champ, bouton };
        if (estVisibleEl(champ)) return z;
        if (!repli) repli = z;
        break;
      }
    }
    return repli;
  }

  function estSurCAT() {
    const z = zoneRecherche();
    if (z && estVisibleEl(z.champ)) return true;
    return selectsPharmacie().some((s) => estVisibleEl(s));
  }

  async function allerSurCAT() {
    if (estSurCAT()) return { ok: true };

    const candidats = feuilles('CAT');
    const onglet = candidats.find((e) => estVisibleEl(e)) || candidats[0];
    if (onglet) {
      cliquable(onglet).click();
      await attendre(() => estSurCAT() || !!zoneRecherche(), 3000);
      await attendreServeurLibre(3000);
    }

    if (estSurCAT() || zoneRecherche()) return { ok: true };

    // Si la section Pharmacie est repliée sur CAT, tente de l'ouvrir une fois
    const ph = feuilles('Pharmacie').find((e) => estVisibleEl(e));
    if (ph) {
      cliquable(ph).click();
      await attendre(() => estSurCAT() || !!zoneRecherche(), 2500);
    }

    if (zoneRecherche()) return { ok: true };
    return { ok: false, raison: onglet ? 'barre de recherche Pharmacie introuvable sur CAT' : 'onglet CAT introuvable' };
  }

  function blocsPoso() {
    return feuilles('Matin').map((m) => {
      for (let b = m.parentElement; b; b = b.parentElement) {
        const cases = [...b.querySelectorAll('input[type=text], input:not([type]), input[type=number]')];
        if (cases.length >= 6 && feuilles('Durée', b).length) return b;
      }
      return null;
    }).filter(Boolean);
  }

  function texteLibre(bloc) {
    return [...document.querySelectorAll('textarea')].find((t) => !estUI(t)
      && !(t.placeholder || '').startsWith('Commentaire')
      && (bloc.contains(t) || bloc.compareDocumentPosition(t) & Node.DOCUMENT_POSITION_FOLLOWING));
  }

  function lignesResultat(med) {
    const re = med.ligneRegex ? new RegExp(med.ligneRegex, 'i') : null;
    const ciblePropre = nettoyerLigneVidal(med.ligne);
    const cibleNorm = simple(ciblePropre);
    const poso = blocsPoso();
    const filtrer = (predicat) => {
      const cellules = [...document.querySelectorAll('td, li, span, div, a, [onclick]')].filter(
        (e) => !estUI(e) && estVisibleEl(e) && !poso.some((b) => b.contains(e)) && predicat(propre(e.textContent))
      );
      return cellules.filter((c) => !cellules.some((d) => d !== c && c.contains(d)));
    };
    // 1. Exact d'abord (évite les faux résultats ambigus quand l'intitulé Vidal exact est déjà connu)
    const exact = filtrer((t) => nettoyerLigneVidal(t) === ciblePropre && !/non disponible/i.test(t));
    if (exact.length) return exact;
    // 2. Normalisé (sans accents/casse)
    const norm = filtrer((t) => simple(nettoyerLigneVidal(t)) === cibleNorm && !/non disponible/i.test(t));
    if (norm.length) return norm;
    // 3. Regex (pour les exemples de départ génériques comme ^DOLIPRANE 2,4 ?%)
    if (re) return filtrer((t) => re.test(t) && !/non disponible/i.test(t));
    return [];
  }

  function lireBlocPoso(bloc) {
    let zone = feuilles('Matin', bloc)[0];
    while (zone && zone.querySelectorAll('input').length < 5) zone = zone.parentElement;
    const poso = zone
      ? [...zone.querySelectorAll('input[type=text], input:not([type]), input[type=number]')].slice(0, 5).map((c) => c.value.trim())
      : ['', '', '', '', ''];
    let d = feuilles('Durée', bloc)[0];
    while (d && !d.querySelector?.('input')) d = d.parentElement;
    const duree = d?.querySelector('input')?.value.trim() || '';
    const listes = [...bloc.querySelectorAll('select')].map((s) => propre(s.selectedOptions[0]?.text));
    const texte = texteLibre(bloc)?.value.trim() || '';
    return { poso, duree, listes, texte };
  }

  function remplirPoso(bloc, med) {
    let zone = feuilles('Matin', bloc)[0];
    while (zone && zone.querySelectorAll('input').length < 5) zone = zone.parentElement;
    const cases = zone
      ? [...zone.querySelectorAll('input[type=text], input:not([type]), input[type=number]')].slice(0, 5)
      : [];
    (med.poso || []).forEach((v, i) => { if (v !== '' && cases[i]) setValue(cases[i], v); });

    let d = feuilles('Durée', bloc)[0];
    while (d && !d.querySelector?.('input')) d = d.parentElement;
    const duree = d?.querySelector('input[type=number], input[type=text], input:not([type])');
    if (med.duree && duree) {
      setValue(duree, med.duree);
      // Validation différée sur la case Durée (ex. « 7 » jours) pour que Vidal.js débloque la validation d'ordonnance
      setTimeout(() => {
        if (!duree.isConnected) return;
        try { duree.focus(); } catch { /* */ }
        duree.click();
        duree.dispatchEvent(new KeyboardEvent('keyup', { key: String(med.duree).slice(-1) || '7', bubbles: true }));
        duree.dispatchEvent(new Event('input', { bubbles: true }));
        duree.dispatchEvent(new Event('change', { bubbles: true }));
        duree.dispatchEvent(new Event('blur', { bubbles: true }));
        try { duree.blur(); } catch { /* */ }
      }, 90);
    }

    if (med.unite) {
      const reU = new RegExp(med.unite.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/[- ]/g, '.?'), 'i');
      for (const s of bloc.querySelectorAll('select')) {
        const o = [...s.options].find((x) => reU.test(x.text));
        if (o) { setValue(s, o.value); break; }
      }
    }
    if (med.listes?.length) {
      [...bloc.querySelectorAll('select')].forEach((s, i) => {
        const o = [...s.options].find((x) => propre(x.text) === med.listes[i]);
        if (o && s.value !== o.value) setValue(s, o.value);
      });
    }
    const libre = texteLibre(bloc);
    if (med.texte && libre && !libre.value.includes(med.texte)) setValue(libre, med.texte);
    return cases.length === 5;
  }

  let prescriptionEnCours = false;
  const blocsPlugin = new WeakSet(); // blocs posologie créés par le plugin (ne pas ré-apprendre)

  async function prescrire(med, btnEl) {
    if (prescriptionEnCours) {
      afficherToast('⏳ Prescription déjà en cours…');
      return;
    }
    prescriptionEnCours = true;
    // Purge tout contexte de capture manuelle en cours pour éviter un mélange de médicaments
    derniereLigne = null;
    derniereRecherche = '';
    blocEnEdition = null;
    clearTimeout(timerCapture);

    btnEl?.classList.add('encours');
    afficherToast(`⏳ ${med.nom}…`);
    let termine = false;
    const fin = (ok, raison) => {
      if (termine) return;
      termine = true;
      prescriptionEnCours = false;
      btnEl?.classList.remove('encours');
      btnEl?.classList.add(ok ? 'fait' : 'err');
      setTimeout(() => btnEl?.classList.remove('fait', 'err'), 1100);
      if (!ok) afficherToast(`⚠ ${med.nom} : ${raison}`, true);
      else afficherToast(`✔ ${med.nom} prescrit`);
    };

    try {
      await attendreServeurLibre();
      const nav = await allerSurCAT();
      if (!nav.ok) return fin(false, nav.raison || 'onglet CAT introuvable');
      const zone = zoneRecherche();
      if (!zone) return fin(false, 'barre de recherche Pharmacie introuvable');

      const avant = blocsPoso().length;
      const dejaLa = new Set(lignesResultat(med));

      setChampRecherche(zone.champ, med.recherche);
      await pause(30);
      if (zone.bouton) cliquable(zone.bouton).click();
      else zone.champ.dispatchEvent(new KeyboardEvent('keypress', { key: 'Enter', keyCode: 13, which: 13, bubbles: true }));

      // Réagit dès l'apparition du résultat Vidal (MutationObserver, pas de sleep fixe)
      const lignes = await attendre(() => {
        const l = lignesResultat(med).filter((e) => !dejaLa.has(e));
        return l.length ? l : null;
      }, 6000);
      if (!lignes) return fin(false, 'introuvable dans les résultats Vidal');
      if (lignes.length > 1) return fin(false, `${lignes.length} résultats ambigus (aucun cliqué)`);

      await attendreServeurLibre();
      (lignes[0].closest('[onclick]') || lignes[0]).click();

      // Réagit dès l'apparition du nouveau bloc posologie
      const bloc = await attendre(() => {
        const bs = blocsPoso();
        return bs.length > avant ? bs[bs.length - 1] : null;
      }, 6000);
      if (!bloc) return fin(false, 'bloc posologie non apparu');
      blocsPlugin.add(bloc);
      await pause(50);
      remplirPoso(bloc, med);

      // Met à jour silencieusement le compteur d'usage pour le contexte actuel
      enregistrerUsage(med, lireContextePatient());
      fin(true);
    } catch (err) {
      fin(false, err?.message || 'erreur inattendue');
    } finally {
      if (!termine) {
        prescriptionEnCours = false;
        btnEl?.classList.remove('encours');
      }
    }
  }

  /* =========================================================================
     CAPTURE PASSIVE AUTOMATIQUE (AU FUR ET À MESURE DE TA PRATIQUE)
     ========================================================================= */
  let derniereRecherche = '';
  let derniereRechercheTs = 0;
  let derniereLigne = null; // { recherche, ligne, ts }
  let blocEnEdition = null;
  let timerCapture = null;
  const blocVersLigne = new WeakMap(); // lie chaque bloc posologie à son propre médicament cliqué
  const dejaCompteFiche = new Set();

  const estCaseRecherchePharmacie = (el) => {
    if (!(el instanceof HTMLInputElement) || el.type === 'number' || el.type === 'button') return false;
    for (let b = el.parentElement, i = 0; b && i < 6; b = b.parentElement, i++) {
      if ([...b.querySelectorAll('select')].some((s) => [...s.options].some((o) => /Sp[eé]cialit[eé]/i.test(o.text)))) return true;
    }
    return false;
  };

  // Filtre strict Vidal : rejette codes horaires/dossiers (ex. "N122:08", "18:30", prix seuls, numéros)
  const RE_INDICE_VIDAL = /(?:%|\b\d+(?:[.,]\d+)?\s*(?:mg|g|µg|ug|mcg|ml|ui|u)(?:\b|\/)|\b(?:cp|comp|g[eé]l|pdre|poudre|susp|sol|sach|sirop|cr[eè]me|pom|collyre|gttes?|gouttes?|spray|pulv|fl|amp|supp|suppo|dose|patch|ovule|inhal|lyoc|unidose|bain|emuls|mousse|shamp|gran|past|dispers|efferv|buv|inj|or[a-z]*|cut)\b)/i;
  const RE_BRUIT_SOMELOG = /^(?:[A-Z]?\d{1,4}:\d{2}\b|\d{2}\/\d{2}\/\d{2,4}\b|0\d[\s.\d]{8,}|[\d,.]+\s*€)/i;

  function nettoyerLigneVidal(t) {
    return propre(t).replace(/\s*-\s*[\d,.]+\s*€.*$/i, '').trim();
  }

  function ressembleLigneVidal(t) {
    const s = nettoyerLigneVidal(t);
    if (s.length < 5 || s.length > 150) return false;
    if (RE_BRUIT_SOMELOG.test(s)) return false;
    if (/^\S+:\d{2}$/.test(s)) return false; // ex. N122:08
    if (!/[A-ZÀ-Ý]{3,}/.test(s)) return false; // au moins un mot en majuscules (nom spécialité/DCI Vidal)
    return RE_INDICE_VIDAL.test(s);
  }

  function nomCourtVidal(ligne) {
    return nettoyerLigneVidal(ligne)
      .replace(/\b(BIOGARAN|EG|SANDOZ|TEVA|MYLAN|VIATRIS|ARROW|ZENTIVA|CRISZ|CRISTERS|EVOLUGEN PHARMA|EVOLUGEN|ALTER|SUN)\b/gi, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 38);
  }

  function trouverEntreeExistante(db, tranche, ligne) {
    const norm = simple(nettoyerLigneVidal(ligne));
    return db.find((x) => {
      if (x.tranche !== tranche) return false;
      if (simple(nettoyerLigneVidal(x.ligne)) === norm) return true;
      if (x.ligneRegex) {
        try { if (new RegExp(x.ligneRegex, 'i').test(ligne)) return true; } catch { /* ignore */ }
      }
      return false;
    }) || null;
  }

  function enregistrerUsage(medData, ctx, manuel = false) {
    const db = lireDB();
    const lignePropre = nettoyerLigneVidal(medData.ligne);
    const posoKey = (medData.poso || []).join('-');
    const id = `${ctx.tranche}|${simple(lignePropre)}|${posoKey}|${medData.duree || ''}`;
    let entree = db.find((x) => x.id === id) || trouverEntreeExistante(db, ctx.tranche, lignePropre);
    const estNouveau = !entree;

    const cleFiche = `${ctx.signature}|${simple(lignePropre)}`;
    const dejaVu = dejaCompteFiche.has(cleFiche);

    if (!entree) {
      entree = {
        id,
        nom: medData.nom || nomCourtVidal(lignePropre),
        tranche: ctx.tranche,
        recherche: medData.recherche,
        ligne: lignePropre,
        ligneRegex: medData.ligneRegex || '',
        poso: medData.poso || ['', '', '', '', ''],
        duree: medData.duree || '',
        unite: medData.unite || '',
        listes: medData.listes || [],
        texte: medData.texte || '',
        motifs: {},
        diags: {},
        totalCount: 0,
        epingle: false,
        lastUsed: Date.now(),
      };
      db.push(entree);
    } else {
      // Met à jour la dernière posologie/durée si modifiée sans créer de doublon
      if (medData.poso?.some(Boolean)) entree.poso = medData.poso;
      if (medData.duree) entree.duree = medData.duree;
      if (medData.listes?.length) entree.listes = medData.listes;
      if (medData.texte) entree.texte = medData.texte;
      entree.lastUsed = Date.now();
    }

    if (!dejaVu || manuel) {
      dejaCompteFiche.add(cleFiche);
      entree.totalCount = (entree.totalCount || 0) + 1;
      for (const mot of ctx.motifs || []) {
        entree.motifs[mot] = (entree.motifs[mot] || 0) + 1;
      }
    }

    ecrireDB(db);
    majUI();
    return { entree, estNouveau };
  }

  function capturerDernierMed(manuel = false) {
    if (prescriptionEnCours) return null;
    const bloc = blocEnEdition?.isConnected ? blocEnEdition : blocsPoso().pop();
    if (bloc && !manuel && blocsPlugin.has(bloc)) return null;

    const infoLigne = (bloc && blocVersLigne.get(bloc)) || derniereLigne;
    if (!infoLigne || !bloc || !ressembleLigneVidal(infoLigne.ligne)) {
      if (manuel) alert('Prescris d’abord un médicament à la main dans Pharmacie (recherche + clic Vidal + posologie), puis clique « Capturer ».');
      return null;
    }
    const vals = lireBlocPoso(bloc);
    // En capture passive auto, on attend qu'au moins une poso ou une durée soit renseignée
    if (!manuel && !vals.poso.some(Boolean) && !vals.duree) return null;

    const ctx = lireContextePatient();
    let nom = nomCourtVidal(infoLigne.ligne);
    if (manuel) {
      const saisi = prompt(
        `Enregistrer pour ${LABEL_TRANCHE[ctx.tranche]} (${ctx.motifs.join(' / ') || 'tous motifs'}) :\n${infoLigne.ligne}\nPoso ${vals.poso.map((v) => v || '0').join('-')}${vals.duree ? ', ' + vals.duree + ' j' : ''}`,
        nom
      );
      if (!saisi) return null;
      nom = saisi.trim();
    }

    blocVersLigne.set(bloc, infoLigne);
    const { entree, estNouveau } = enregistrerUsage({ nom, ...infoLigne, ...vals }, ctx, manuel);
    if (manuel) afficherToast(`💾 Enregistré : ${entree.nom}`);
    else if (estNouveau) afficherToast(`🧠 Nouveau appris : ${entree.nom} (${ctx.motifs[0] || ctx.tranche})`);
    // Si déjà connu : mise à jour silencieuse (pas de toast répétitif)
    return entree;
  }

  // Écoute frappe recherche Pharmacie & saisie posologie (0 scan DOM hors Pharmacie/Vidal)
  let timerSaisiePoso = null;
  for (const type of ['input', 'change']) {
    document.addEventListener(type, (e) => {
      if (!e.isTrusted || prescriptionEnCours) return;
      const tgt = e.target;
      if (estUI(tgt)) return;
      // Ignore immédiatement la frappe dans les grandes zones Commentaire (EXAM / CAT)
      if (tgt instanceof HTMLTextAreaElement && (tgt.placeholder || '').startsWith('Commentaire')) return;
      if (estCaseRecherchePharmacie(tgt) && propre(tgt.value)) {
        derniereRecherche = propre(tgt.value);
        derniereRechercheTs = Date.now();
        return;
      }
      // Ne scanne les blocs poso QUE si une ligne Vidal a été cliquée récemment ou qu'un bloc est déjà suivi
      if (!derniereLigne && !blocEnEdition) return;
      if (!lireCfg().apprentissageAuto) return;
      clearTimeout(timerSaisiePoso);
      timerSaisiePoso = setTimeout(() => {
        if (!tgt.isConnected) return;
        const bs = blocsPoso();
        const b = bs.find((x) => x.contains(tgt));
        if (b && !blocsPlugin.has(b)) {
          if (!blocVersLigne.has(b) && derniereLigne && Date.now() - derniereLigne.ts < 90_000) {
            blocVersLigne.set(b, derniereLigne);
            derniereLigne = null;
          }
          if (blocVersLigne.has(b)) {
            blocEnEdition = b;
            clearTimeout(timerCapture);
            timerCapture = setTimeout(() => capturerDernierMed(false), 2500);
          }
        }
      }, 220);
    }, true);
  }

  // Écoute clic manuel sur une ligne de résultat Vidal (strictement hors blocs poso + recherche récente)
  document.addEventListener('click', (e) => {
    if (!e.isTrusted || estUI(e.target) || prescriptionEnCours) return;
    if (!derniereRecherche || Date.now() - derniereRechercheTs > 60_000) return;
    if (e.target.matches?.('input, select, textarea, button')) return;
    const poso = blocsPoso();
    if (poso.some((b) => b.contains(e.target))) return;

    for (let el = e.target, i = 0; el && el !== document.body && i < 6; el = el.parentElement, i++) {
      if (poso.some((b) => b.contains(el))) return;
      if (!el.matches('tr, td, li, a, [onclick], span, div')) continue;
      const brut = el.matches('tr') ? el.cells[0]?.textContent : el.textContent;
      const texte = nettoyerLigneVidal(brut);
      if (ressembleLigneVidal(texte) && (el.matches('[onclick], tr, td, li, a') || el.closest('[onclick], tr'))) {
        derniereLigne = { recherche: derniereRecherche, ligne: texte, ts: Date.now() };
        blocEnEdition = null;
        return;
      }
    }
  }, true);

  // Nettoie automatiquement d'anciennes entrées parasites (ex. "N122:08") et fusionne les doublons V2.0/2.1
  function nettoyerDBInvalides() {
    const db = lireDB();
    const valides = db.filter((x) => x && (x.seed || x.epingle || ressembleLigneVidal(x.ligne)));
    const fusionnes = [];
    for (const item of valides) {
      const existant = trouverEntreeExistante(fusionnes, item.tranche, item.ligne);
      if (!existant) {
        fusionnes.push(item);
      } else {
        // Fusionne le doublon dans l'entrée existante (garde l'intitulé Vidal le plus précis pour éviter l'ambiguïté)
        if (item.ligne && item.ligne.length > (existant.ligne || '').length && ressembleLigneVidal(item.ligne)) {
          existant.ligne = nettoyerLigneVidal(item.ligne);
        }
        if (item.epingle) existant.epingle = true;
        if (!existant.unite && item.unite) existant.unite = item.unite;
        existant.totalCount = Math.max(existant.totalCount || 0, item.totalCount || 0);
        for (const [m, c] of Object.entries(item.motifs || {})) {
          existant.motifs[m] = Math.max(existant.motifs[m] || 0, c);
        }
      }
    }
    if (fusionnes.length !== db.length) ecrireDB(fusionnes);
  }
  nettoyerDBInvalides();

  /* =========================================================================
     MOTEUR DE SUGGESTIONS (CLASSEMENT PAR TRANCHE D'ÂGE + MOTIF + FRÉQUENCE)
     ========================================================================= */
  function suggererPour(ctx) {
    const db = lireDB().filter((m) => m.tranche === ctx.tranche); // cloisonnement strict par âge !
    const motifsSet = new Set(ctx.motifs || []);

    const scores = db.map((m) => {
      let scoreMotif = 0;
      for (const [k, v] of Object.entries(m.motifs || {})) {
        if (motifsSet.has(k)) scoreMotif += v * 10;
        else if ([...motifsSet].some((cm) => cm.includes(k) || k.includes(cm))) scoreMotif += v * 5;
      }
      const total = m.totalCount || 1;
      const pertinent = scoreMotif > 0;
      return { med: m, scoreMotif, scoreGlobal: scoreMotif * 10 + (m.epingle ? 30 : 0) + total, pertinent };
    });

    const contextuels = scores.filter((x) => x.pertinent).sort((a, b) => b.scoreGlobal - a.scoreGlobal);
    const autres = scores.filter((x) => !x.pertinent).sort((a, b) => b.scoreGlobal - a.scoreGlobal);
    return { contextuels, autres };
  }

  /* =========================================================================
     EXPORT / IMPORT BASE JSON (SAUVEGARDE & SYNCHRO MAC ↔ ANDROID)
     ========================================================================= */
  function exporterDB() {
    const json = JSON.stringify(lireDB(), null, 2);
    const blob = new Blob([json], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `prescriptions-somelog-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1500);
    afficherToast('⬇ Base exportée en JSON');
  }

  function importerDB() {
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = '.json,application/json';
    inp.onchange = async () => {
      const f = inp.files?.[0];
      if (!f) return;
      try {
        const data = JSON.parse(await f.text());
        if (!Array.isArray(data)) throw new Error('Format JSON invalide');
        // Fusionne proprement sans écraser
        const actuelle = lireDB();
        const parId = new Map(actuelle.map((x) => [x.id, x]));
        for (const item of data) {
          if (item && item.id && item.ligne && item.tranche) parId.set(item.id, item);
        }
        ecrireDB([...parId.values()]);
        majUI();
        afficherToast(`⬆ ${data.length} prescriptions importées`);
      } catch (e) {
        alert('Import impossible : ' + e.message);
      }
    };
    inp.click();
  }

  /* =========================================================================
     INTERFACE : BULLE 💊 + TIROIR DE SUGGESTIONS CONTEXTUELLES
     ========================================================================= */
  const css = document.createElement('style');
  css.textContent = `
    #copilote-rx { position: fixed; right: 10px; bottom: 225px; z-index: 99997; pointer-events: none;
      display: flex; flex-direction: column; align-items: flex-end; gap: 6px; font: 13px/1.3 system-ui, sans-serif; color: #1d2a3a; }
    #copilote-rx button { pointer-events: auto; cursor: pointer; font: inherit; border: 0; border-radius: 8px; }
    #copilote-rx .bulle { position: relative; width: 48px; height: 48px; border-radius: 999px; font-size: 21px;
      background: #2e9678; color: #fff; box-shadow: 0 3px 10px rgba(0,0,0,.22); display: flex; align-items: center; justify-content: center; }
    #copilote-rx .badge { position: absolute; top: -4px; right: -4px; min-width: 18px; height: 18px; padding: 0 4px;
      border-radius: 999px; background: #e08a00; color: #fff; font-size: 11px; font-weight: 700; display: flex; align-items: center; justify-content: center; }
    #copilote-rx .badge[hidden] { display: none; }
    #copilote-rx .panneau { pointer-events: auto; width: min(88vw, 310px); max-height: 58vh; overflow-y: auto;
      background: rgba(255,255,255,.98); border: 2px solid #2e9678; border-radius: 12px;
      box-shadow: 0 8px 24px rgba(0,0,0,.2); padding: 9px 10px; display: flex; flex-direction: column; gap: 7px; }
    #copilote-rx .panneau[hidden] { display: none; }
    #copilote-rx .hdr { display: flex; justify-content: space-between; align-items: center; font-weight: 700; color: #2e9678; font-size: 12px; }
    #copilote-rx .ctx { font-size: 11px; padding: 4px 7px; border-radius: 7px; background: #eef6ff; color: #1d4e89; font-weight: 600; }
    #copilote-rx .warn-all { font-size: 11px; padding: 5px 7px; border-radius: 7px; background: #fdeaea; color: #9c1c1c; border: 1px solid #f5b5b5; font-weight: 700; }
    #copilote-rx .warn-ped { font-size: 11px; padding: 4px 7px; border-radius: 7px; background: #fff6e5; color: #7a4c00; border: 1px solid #f0c980; }
    #copilote-rx .sec-t { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: .03em; color: #556; margin-top: 2px; }
    #copilote-rx .row { display: flex; gap: 4px; align-items: stretch; }
    #copilote-rx .med-btn { flex: 1; text-align: left; padding: 6px 8px; background: #eef4f2; color: #17362c; font-weight: 600; font-size: 12px; }
    #copilote-rx .med-btn:hover { background: #dcece6; }
    #copilote-rx .med-btn.encours { background: #cfe3ff; }
    #copilote-rx .med-btn.fait { background: #2e9e5b; color: #fff; }
    #copilote-rx .med-btn.err { background: #d64545; color: #fff; }
    #copilote-rx .med-sub { display: block; font-size: 10px; font-weight: 400; opacity: .78; }
    #copilote-rx .ico { padding: 4px 6px; background: #f2f4f7; color: #556; font-size: 12px; }
    #copilote-rx .ico.pin { color: #d98200; background: #fff5df; }
    #copilote-rx .ico.del { color: #b55; }
    #copilote-rx .outils { display: flex; flex-wrap: wrap; gap: 4px; border-top: 1px solid #e4e8ee; padding-top: 6px; }
    #copilote-rx .outil { background: #f2f4f7; color: #334; font-size: 11px; padding: 4px 7px; }
    #copilote-rx .toast { pointer-events: none; padding: 5px 9px; border-radius: 8px; background: #1e6e3a; color: #fff; font-size: 11px; font-weight: 600; box-shadow: 0 2px 8px rgba(0,0,0,.2); }
    #copilote-rx .toast.err { background: #b3261e; }
  `;

  let racine = null;
  let panneau = null;
  let badgeEl = null;
  let toastEl = null;
  let toastTimer = null;
  let ouvert = false;
  let voirAutres = false;
  let derniereSigFiche = '';
  let dernierRenduCle = '';

  function afficherToast(msg, erreur = false) {
    if (!toastEl) return;
    toastEl.textContent = msg;
    toastEl.className = 'toast' + (erreur ? ' err' : '');
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { if (toastEl) toastEl.hidden = true; }, erreur ? 4500 : 2500);
  }

  function creerLigneMed(item) {
    const { med } = item;
    const row = document.createElement('div');
    row.className = 'row';

    const b = document.createElement('button');
    b.className = 'med-btn';
    const posoTxt = (med.poso || []).some(Boolean) ? med.poso.map((v) => v || '0').slice(0, 3).join('-') : '';
    const sub = [posoTxt, med.duree && `${med.duree}j`, med.unite, med.totalCount > 1 && `×${med.totalCount}`].filter(Boolean).join(' · ');
    b.textContent = med.nom;
    if (sub) {
      const s = document.createElement('span');
      s.className = 'med-sub';
      s.textContent = sub;
      b.append(s);
    }
    b.onclick = () => prescrire(med, b);

    const pin = document.createElement('button');
    pin.className = 'ico' + (med.epingle ? ' pin' : '');
    pin.textContent = med.epingle ? '★' : '☆';
    pin.title = 'Épingler en favori';
    pin.onclick = () => {
      const db = lireDB();
      const target = db.find((x) => x.id === med.id);
      if (target) { target.epingle = !target.epingle; ecrireDB(db); majUI(); }
    };

    const del = document.createElement('button');
    del.className = 'ico del';
    del.textContent = '✕';
    del.title = 'Supprimer de la base';
    del.onclick = () => {
      if (!confirm(`Supprimer « ${med.nom} » de tes suggestions ?`)) return;
      ecrireDB(lireDB().filter((x) => x.id !== med.id));
      majUI();
    };

    row.append(b, pin, del);
    return row;
  }

  function majUI(forcer = false) {
    if (!panneau || !badgeEl) return;
    const ctx = lireContextePatient();
    if (ctx.signature !== derniereSigFiche) {
      derniereSigFiche = ctx.signature;
      dejaCompteFiche.clear();
      derniereLigne = null;
      derniereRecherche = '';
      blocEnEdition = null;
      clearTimeout(timerCapture);
    }

    const { contextuels, autres } = suggererPour(ctx);
    badgeEl.textContent = String(contextuels.length);
    badgeEl.hidden = contextuels.length === 0;

    if (!ouvert) return;

    const cfg = lireCfg();
    // Empêche de détruire/recréer les boutons quand rien n'a changé (évite les clics perdus pendant un MutationObserver)
    const resumeListe = (arr) => arr.map(({ med }) => `${med.id}:${med.nom}:${(med.poso || []).join('-')}:${med.duree}:${med.epingle ? 1 : 0}:${med.totalCount}`).join('|');
    const cleRendu = [
      ctx.signature, ctx.allergie.texte, voirAutres ? 1 : 0,
      cfg.apprentissageAuto ? 1 : 0, cfg.ouvrirSurCAT ? 1 : 0,
      resumeListe(contextuels.slice(0, 8)),
      voirAutres ? resumeListe(autres.slice(0, 12)) : autres.length,
    ].join('##');
    if (!forcer && cleRendu === dernierRenduCle) return;
    dernierRenduCle = cleRendu;

    panneau.replaceChildren();
    const hdr = document.createElement('div');
    hdr.className = 'hdr';
    const closeBtn = document.createElement('button');
    closeBtn.textContent = '✕';
    closeBtn.style.cssText = 'background:transparent;color:#556;font-size:14px;padding:0 4px';
    closeBtn.onclick = () => { ouvert = false; panneau.hidden = true; };
    hdr.append('💊 Prescriptions V2 (auto)', closeBtn);
    panneau.append(hdr);

    const ctxDiv = document.createElement('div');
    ctxDiv.className = 'ctx';
    ctxDiv.textContent = `${LABEL_TRANCHE[ctx.tranche]}${ctx.ageLabel ? ' (' + ctx.ageLabel + ')' : ''}${ctx.motifs.length ? ' · ' + ctx.motifs.join(' / ') : ''}`;
    panneau.append(ctxDiv);

    if (ctx.allergie.present) {
      const a = document.createElement('div');
      a.className = 'warn-all';
      a.textContent = `⚠ ALLERGIE AU DOSSIER : ${ctx.allergie.texte}`;
      panneau.append(a);
    }
    if (ctx.tranche !== 'adulte') {
      const p = document.createElement('div');
      p.className = 'warn-ped';
      p.textContent = '👶 Pédiatrie : vérifier posologie et dose-poids après clic.';
      panneau.append(p);
    }

    if (contextuels.length) {
      const t = document.createElement('div');
      t.className = 'sec-t';
      t.textContent = `Suggérés pour ce motif (${contextuels.length})`;
      panneau.append(t);
      contextuels.slice(0, 8).forEach((item) => panneau.append(creerLigneMed(item)));
    } else {
      const vide = document.createElement('div');
      vide.style.cssText = 'font-size:11px;color:#667';
      vide.textContent = 'Aucune habitude enregistrée pour ce motif : prescris à la main, le plugin l’apprendra automatiquement !';
      panneau.append(vide);
    }

    if (autres.length) {
      const tog = document.createElement('button');
      tog.className = 'outil';
      tog.textContent = voirAutres ? `▾ Masquer autres (${autres.length})` : `▸ Autres favoris ${ctx.tranche} (${autres.length})`;
      tog.onclick = () => { voirAutres = !voirAutres; majUI(); };
      panneau.append(tog);
      if (voirAutres) autres.slice(0, 12).forEach((item) => panneau.append(creerLigneMed(item)));
    }

    const outils = document.createElement('div');
    outils.className = 'outils';
    const mk = (txt, fn) => { const b = document.createElement('button'); b.className = 'outil'; b.textContent = txt; b.onclick = fn; return b; };
    outils.append(
      mk('➕ Capturer dernier', () => capturerDernierMed(true)),
      mk(cfg.apprentissageAuto ? '🧠 Auto : ON' : '🧠 Auto : OFF', () => { ecrireCfg({ ...lireCfg(), apprentissageAuto: !cfg.apprentissageAuto }); majUI(); }),
      mk(cfg.ouvrirSurCAT ? 'CAT auto : ON' : 'CAT auto : OFF', () => { ecrireCfg({ ...lireCfg(), ouvrirSurCAT: !cfg.ouvrirSurCAT }); majUI(); }),
      mk('⬇ Export JSON', exporterDB),
      mk('⬆ Import JSON', importerDB),
    );
    panneau.append(outils);
  }

  function creerUI() {
    if (!document.getElementById('copilote-rx-css')) {
      css.id = 'copilote-rx-css';
      document.head.appendChild(css);
    }
    racine = document.createElement('div');
    racine.id = 'copilote-rx';

    toastEl = document.createElement('div');
    toastEl.className = 'toast';
    toastEl.hidden = true;

    panneau = document.createElement('div');
    panneau.className = 'panneau';
    panneau.hidden = true;

    const bulle = document.createElement('button');
    bulle.className = 'bulle';
    bulle.title = 'Prescriptions intelligentes V2';
    bulle.textContent = '💊';
    badgeEl = document.createElement('span');
    badgeEl.className = 'badge';
    badgeEl.hidden = true;
    bulle.append(badgeEl);
    bulle.onclick = () => {
      ouvert = !ouvert;
      panneau.hidden = !ouvert;
      if (ouvert) majUI(true);
    };

    document.addEventListener('pointerdown', (e) => {
      if (e.isTrusted && racine?.isConnected && !racine.contains(e.target) && ouvert) {
        ouvert = false;
        panneau.hidden = true;
      }
    }, true);

    racine.append(toastEl, panneau, bulle);
    document.body.appendChild(racine);
    majUI();
  }

  function verifierPresence() {
    const present = [...document.querySelectorAll('textarea')].some((t) => (t.placeholder || '').startsWith('Commentaire') && !estUI(t));
    const ui = document.getElementById('copilote-rx');
    if (present && !ui) creerUI();
    else if (!present && ui) { ui.remove(); racine = null; panneau = null; badgeEl = null; ouvert = false; }
    else if (present) {
      if (lireCfg().ouvrirSurCAT && estSurCAT() && !ouvert) {
        ouvert = true;
        panneau.hidden = false;
      }
      majUI();
    }
  }

  let timerPres = null;
  new MutationObserver((muts) => {
    // Ignore les mutations provenant de nos propres panneaux (#copilote- / #sr- / #cp-)
    if (muts.every((m) => m.target instanceof Element && estUI(m.target))) return;
    if (timerPres) return;
    timerPres = setTimeout(() => { timerPres = null; verifierPresence(); }, 300);
  }).observe(document.documentElement, { childList: true, subtree: true });

  setInterval(() => { if (!document.hidden && racine?.isConnected && ouvert) majUI(); }, 3000);
  verifierPresence();
})();

// ==UserScript==
// @name         [V2] Somelog Régulation (Bilans, ECBU, Remise en attente & CAT express)
// @namespace    copilote-regulation-v2
// @version      2.0
// @description  Module dédié à la régulation Somelog (menu R) : filtres/tags ECBU sur la file, accès 1-clic dernier bilan / dernier passage, analyseur local des bilans APICRYPT & ECBU, phrases CAT express, validation 1-clic et remise en attente rapide. Ne touche pas aux constantes.
// @match        https://somenor.net/*
// @updateURL    https://raw.githubusercontent.com/asayet44/test/main/v2/somelog-regulation-v2.user.js
// @downloadURL  https://raw.githubusercontent.com/asayet44/test/main/v2/somelog-regulation-v2.user.js
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  const CLE_CFG = 'copilote-v2-regul-cfg';
  const CLE_TAGS = 'copilote-v2-regul-tags';
  const CLE_MODE_REGUL = 'copilote-v2-mode-regul';
  const TAG_TTL_MS = 36 * 60 * 60 * 1000;

  const DEFAUT_PHRASES = [
    { id: 'norm', label: 'Bio normale', texte: 'Bio normale, pas de modification thérapeutique.', valider: false },
    { id: 'mt', label: 'Mineure → MT', texte: 'Résultat vu, anomalie mineure sans caractère d’urgence. À transmettre au médecin traitant pour suivi.', valider: false },
    { id: 'ecbu0', label: 'ECBU stérile', texte: 'ECBU stérile / négatif. Pas d’antibiothérapie indiquée.', valider: false },
    { id: 'ecbuok', label: 'ECBU + ATB OK', texte: 'ECBU positif, germe sensible à l’antibiothérapie en cours. Poursuite du traitement.', valider: false },
    { id: 'tel', label: 'Patient appelé', texte: 'Patient contacté par téléphone : résultats communiqués et consignes données.', valider: false },
    { id: 'msg', label: 'Injoignable', texte: 'Patient injoignable par téléphone, message vocal laissé.', valider: false },
  ];

  const DEFAUT_CFG = {
    ouvrirBilanAuto: false,
    hospitNonAuto: true,
    motifDefautAttente: 'En attente',
    replierDefaut: false,
  };

  const lireCfg = () => {
    try { return { ...DEFAUT_CFG, ...JSON.parse(localStorage.getItem(CLE_CFG) || '{}') }; }
    catch { return { ...DEFAUT_CFG }; }
  };
  const ecrireCfg = (c) => {
    try { localStorage.setItem(CLE_CFG, JSON.stringify(c)); } catch { /* rien */ }
  };

  /* =========================================================================
     OUTILS DOM, TEXTE & ASP.NET UPDATEPANEL
     ========================================================================= */
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const propre = (t) => (t || '').replace(/[\u200b-\u200d\ufeff\u00a0]/g, ' ').replace(/\s+/g, ' ').trim();
  const simple = (t) => propre(t).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[’']/g, "'").replace(/[-–—]/g, ' ').replace(/\s+/g, ' ').trim();
  const estUi = (e) => !!e?.closest('[id^="copilote-"], [id^="sr-"]');
  const estVisible = (el) => {
    if (!el || !el.isConnected) return false;
    const cs = getComputedStyle(el);
    return cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity) > 0.01
      && (el.offsetWidth > 0 || el.offsetHeight > 0);
  };
  const cliquable = (el) => el?.closest('[onclick], a, button, label, input[type=button], input[type=submit]') || el;
  const texteDirect = (e) => propre([...e.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join(' '));
  const parTexte = (t, racine = document) => [...racine.querySelectorAll('*')].filter(
    (e) => texteDirect(e) === t && !estUi(e) && !e.closest('.cssALPAllergieTD'),
  );

  function setValue(el, v) {
    if (!el) return;
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype
      : el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v);
    for (const type of ['input', 'keyup', 'change', 'blur']) {
      el.dispatchEvent(type === 'keyup' ? new KeyboardEvent('keyup', { bubbles: true }) : new Event(type, { bubbles: true }));
    }
  }

  async function attendre(fn, maxMs = 4500, pas = 120) {
    for (let t = 0; t < maxMs; t += pas) {
      const r = fn();
      if (r) return r;
      await pause(pas);
    }
    return null;
  }

  function banniereServeurVisible() {
    return [...document.querySelectorAll('div, span, td, p, b, strong')].find(
      (e) => !estUi(e) && e.children.length <= 2 && /Acc[eè]s au serveur en cours/i.test(e.textContent || '') && estVisible(e),
    ) || null;
  }

  async function attendreServeurLibre(apresClic = false, maxMs = 9000) {
    if (apresClic) await pause(260);
    const debut = Date.now();
    while (banniereServeurVisible() && Date.now() - debut < maxMs) await pause(140);
    await pause(220);
  }

  /* =========================================================================
     TAGS LOCAUX SUR LA FILE D'ATTENTE (ECBU / À RAPPELER / BIO / VU)
     ========================================================================= */
  function lireTags() {
    try {
      const obj = JSON.parse(localStorage.getItem(CLE_TAGS) || '{}');
      const now = Date.now();
      let mod = false;
      for (const [k, v] of Object.entries(obj)) {
        if (!v || !v.t || now - v.t > TAG_TTL_MS) { delete obj[k]; mod = true; }
      }
      if (mod) localStorage.setItem(CLE_TAGS, JSON.stringify(obj));
      return obj;
    } catch { return {}; }
  }

  function sauverTag(clePatient, tag, note = '') {
    if (!clePatient) return;
    const k = simple(clePatient);
    if (!k) return;
    const tags = lireTags();
    if (!tag) delete tags[k];
    else tags[k] = { tag, note, t: Date.now() };
    try { localStorage.setItem(CLE_TAGS, JSON.stringify(tags)); } catch { /* rien */ }
  }

  function lireTag(clePatient) {
    if (!clePatient) return null;
    const k = simple(clePatient);
    const tags = lireTags();
    if (tags[k]) return tags[k];
    // Correspondance souple sur le nom de famille + prénom
    const mots = k.split(' ').filter((w) => w.length >= 3);
    if (mots.length >= 2) {
      for (const [tk, tv] of Object.entries(tags)) {
        if (mots.slice(0, 2).every((m) => tk.includes(m))) return tv;
      }
    }
    return null;
  }

  /* =========================================================================
     DÉTECTION DES ÉCRANS SOMELOG (FILE R vs FICHE DE RÉGULATION)
     ========================================================================= */
  const estSurFileR = () => {
    const t = document.body?.innerText || '';
    return /\bR[eé]gulations\b/.test(t) && /\bRappels conseils\b/.test(t) && /\bR[eé]sultats\b/.test(t);
  };

  function commentaireVisible() {
    const champs = [...document.querySelectorAll('textarea')].filter((t) => (t.placeholder || '').startsWith('Commentaire') && !estUi(t));
    return champs.find((t) => estVisible(t)) || champs[0] || null;
  }

  // Les 5 gros onglets icônes bleus en haut de fiche : [0]=(i), [1]=📎, [2]=👨‍⚕️, [3]=🪪, [4]=✏️
  function barre5Icones() {
    // Cherche la rangée horizontale de 5 cellules/boutons de largeur similaire (~55-120px, hauteur ~45-90px) juste au-dessus d'ATCD/EXAM/CAT ou du contenu fiche
    const conteneurs = [...document.querySelectorAll('tr, div, table')].filter((c) => !estUi(c) && estVisible(c));
    for (const c of conteneurs) {
      const enfants = [...c.children].filter((ch) => estVisible(ch));
      if (enfants.length !== 5) continue;
      const rects = enfants.map((ch) => ch.getBoundingClientRect());
      const memeLigne = rects.every((r) => Math.abs(r.top - rects[0].top) < 12 && r.height >= 36 && r.height <= 95 && r.width >= 38 && r.width <= 140);
      if (!memeLigne) continue;
      const avecImageOuClick = enfants.filter((ch) => ch.querySelector('img, svg, [onclick], a, input') || ch.hasAttribute('onclick')).length;
      if (avecImageOuClick >= 4) {
        return enfants.map((ch) => ch.querySelector('[onclick], a, button') || ch);
      }
    }
    return null;
  }

  const aComptabilite = () => [...document.querySelectorAll('.cssModePaiement')].some((e) => !estUi(e) && estVisible(e));
  const aZoneRappelPatient = () => {
    const t = document.body?.innerText || '';
    return /Rappeler\s+le\s+patient/i.test(t) && /Note\s+perso/i.test(t);
  };

  function lireModeRegulSession() {
    try { return sessionStorage.getItem(CLE_MODE_REGUL) === '1'; } catch { return false; }
  }
  function fixerModeRegulSession(v) {
    try { sessionStorage.setItem(CLE_MODE_REGUL, v ? '1' : '0'); } catch { /* rien */ }
    document.dispatchEvent(new CustomEvent('copilote-v2-mode-regul-maj', { detail: { regul: v } }));
  }

  function estFicheRegulation() {
    if (estSurFileR()) return false;
    const surFiche = Boolean(barre5Icones() || commentaireVisible() || aZoneRappelPatient());
    if (!surFiche) return false;
    if (aComptabilite()) {
      if (lireModeRegulSession()) fixerModeRegulSession(false);
      return false;
    }
    if (aZoneRappelPatient()) {
      if (!lireModeRegulSession()) fixerModeRegulSession(true);
      return true;
    }
    const t = document.body?.innerText || '';
    if (/RESULTATS D['’]EXAMENS|RAPPEL CONSEIL|DIV GENERAL/i.test(t) && !aComptabilite()) {
      if (!lireModeRegulSession()) fixerModeRegulSession(true);
      return true;
    }
    return lireModeRegulSession();
  }

  /* =========================================================================
     LECTURE EN-TÊTE FICHE (PATIENT, TÉLÉPHONE, MOTIF)
     ========================================================================= */
  function lireInfosPatientFiche() {
    const t = document.body?.innerText || '';
    const mTel = t.match(/\b(0[1-9](?:[\s.-]?\d{2}){4})\b/);
    const tel = mTel ? mTel[1].replace(/[^\d]/g, '') : '';
    const telFmt = tel ? tel.replace(/(\d{2})(?=\d)/g, '$1 ').trim() : '';

    // Nom patient : souvent en haut de la fiche ou dans l'en-tête APICRYPT
    let nom = '';
    const lignes = t.split('\n').map(propre).filter(Boolean);
    const idxPat = lignes.findIndex((l) => /^Patient\b/i.test(l) || /^[MFH]\s+\d+\s*(?:a|ans?|m|mois)/i.test(l));
    if (idxPat > 0) {
      for (let i = Math.max(0, idxPat - 4); i < idxPat; i++) {
        if (/^[A-ZÀ-Ÿ][A-ZÀ-Ÿ\s'-]{2,}\s+[A-ZÀ-Ÿa-zà-ÿ'-]{2,}$/.test(lignes[i]) && !/^(ATCD|EXAM|CAT|MT|SOS|NANTES|PATIENT)/i.test(lignes[i])) {
          nom = lignes[i];
          break;
        }
      }
    }
    if (!nom) {
      const mNomPdf = t.match(/([A-ZÀ-Ÿ][A-ZÀ-Ÿ\s_-]+_[A-Za-zÀ-ÿ-]+)\.pdf/);
      if (mNomPdf) nom = mNomPdf[1].replace(/_/g, ' ');
    }
    if (!nom && etat.dernierNomDepuisFile) nom = etat.dernierNomDepuisFile;

    const mAge = t.match(/\b([MFH]\s+\d+\s*(?:a|ans?|m|mois)(?:\s+\d+\s*(?:m|mois|j))?)\b/);
    const age = mAge ? mAge[1] : '';

    const mMotif = t.match(/\b[MFH]\s+\d+\s*(?:a|ans?|m|mois)(?:\s+\d+\s*(?:m|mois|j))?\s+([^\n]{3,220})/);
    const motif = mMotif ? propre(mMotif[1]) : (/RESULTATS D['’]EXAMENS/i.test(t) ? 'RESULTATS D’EXAMENS' : '');

    return { nom, age, tel, telFmt, motif };
  }

  /* =========================================================================
     ANALYSEUR LOCAL DES BILANS INTÉGRÉS (APICRYPT / BIOLIANCE / ECBU / PDF)
     100 % local dans le navigateur : zéro donnée envoyée vers l'extérieur.
     ========================================================================= */
  const RE_BRUIT_MINEUR = /anisocytose|basophile|volume plaquettaire|v\.?p\.?m|t\.?c\.?m\.?h|c\.?c\.?m\.?h|r\.?d\.?w|eosinophile|monocyte/i;
  const RE_ECBU_CLES = /\b(ECBU|UROCULTURE|CYTOLOGIE URINAIRE|BACT[EÉ]RIOLOGIE URINAIRE|EXAMEN CYTOBACT[EÉ]RIOLOGIQUE DES URINES|LEUCOCYTURIE|H[EÉ]MATURIE|ANTIBIOGRAMME|UFC\/mL|ESCHERICHIA COLI|E\.\s*COLI|KLEBSIELLA|PROTEUS|ENTEROCOCCUS|ENTEROBACTER|PSEUDOMONAS|STAPHYLOCOCCUS SAPROPHYTICUS|STREPTOCOCCUS AGALACTIAE|CULTURE ST[EÉ]RILE|FLORE POLYMORPHE)\b/i;

  const ESSENTIELS_DEF = [
    { label: 'Hb', re: /H[eé]moglobine\s+([*]?\s*\d+(?:[.,]\d+)?)/i },
    { label: 'Leuco', re: /LEUCOCYTES?\s+(?:\d+\/mm3[^\n]*?\n)?([*]?\s*\d+(?:[.,]\d+)?)\s*(?:G\/L|\/mm3)/i },
    { label: 'PNN', re: /Neutrophiles\s+(?:\d+(?:[.,]\d+)?%\s+)?([*]?\s*\d+(?:[.,]\d+)?)\s*(?:\/mm3|G\/L)/i },
    { label: 'Plaq', re: /PLAQUETTES?\s+(?:\d+\/mm3[^\n]*?\n)?([*]?\s*\d+(?:[.,]\d+)?)\s*(?:G\/L|\/mm3)/i },
    { label: 'CRP', re: /\bCRP\b[^\d*]{0,20}([*]?\s*<?\s*\d+(?:[.,]\d+)?)\s*mg/i },
    { label: 'Créat', re: /Cr[eé]atinine\s+([*]?\s*\d+(?:[.,]\d+)?)/i },
    { label: 'DFG', re: /(?:DFG|CKD-?EPI|MDRD)[^\d*]{0,20}([*]?\s*>?\s*\d+(?:[.,]\d+)?)/i },
    { label: 'K+', re: /Potassium\s+([*]?\s*\d+(?:[.,]\d+)?)/i },
    { label: 'Na+', re: /Sodium\s+([*]?\s*\d+(?:[.,]\d+)?)/i },
    { label: 'TSH', re: /\bTSH\b[^\d*]{0,20}([*]?\s*\d+(?:[.,]\d+)?)/i },
    { label: 'Tropo', re: /Troponine[^\d*]{0,25}([*]?\s*<?\s*\d+(?:[.,]\d+)?)/i },
    { label: 'D-Dim', re: /D-?Dim[eè]res?[^\d*]{0,20}([*]?\s*<?\s*\d+(?:[.,]\d+)?)/i },
    { label: 'ASAT', re: /\b(?:ASAT|TGO)\b[^\d*]{0,15}([*]?\s*\d+(?:[.,]\d+)?)/i },
    { label: 'ALAT', re: /\b(?:ALAT|TGP)\b[^\d*]{0,15}([*]?\s*\d+(?:[.,]\d+)?)/i },
    { label: 'GGT', re: /\b(?:GGT|Gamma[\s-]*GT)\b[^\d*]{0,15}([*]?\s*\d+(?:[.,]\d+)?)/i },
    { label: 'Lipase', re: /\bLipase\b[^\d*]{0,15}([*]?\s*\d+(?:[.,]\d+)?)/i },
    { label: 'INR', re: /\bINR\b[^\d*]{0,15}([*]?\s*\d+(?:[.,]\d+)?)/i },
  ];

  function trouverLienPdf() {
    return [...document.querySelectorAll('a, [onclick]')].find(
      (el) => !estUi(el) && estVisible(el) && /\.pdf\b/i.test((el.textContent || '') + ' ' + (el.getAttribute('href') || '') + ' ' + (el.getAttribute('onclick') || '')),
    ) || null;
  }

  function extraireTexteBilan() {
    // Cherche la zone contenant un compte-rendu labo (APICRYPT / BIOLIANCE / HEMATOLOGIE / BIOCHIMIE / ECBU)
    const bodyTxt = document.body?.innerText || '';
    if (!/(Analyses Sanguines|HEMATOLOGIE|BIOCHIMIE|HEMOGRAMME|BACTERIOLOGIE|ECBU|UROCULTURE|Laboratoire de Biologie|Edition\s*:\s*Compl|pr[eé]lev[eé] le|ACCREDITATION NF EN ISO)/i.test(bodyTxt)) {
      return '';
    }
    return bodyTxt;
  }

  function analyserBilanDansPage() {
    const lienPdf = trouverLienPdf();
    const pdfNom = lienPdf ? propre(lienPdf.textContent) || 'Bilan.pdf' : '';
    const texte = extraireTexteBilan();
    if (!texte) {
      return lienPdf ? { present: true, pdfSeul: true, pdfNom, lienPdf, estEcbu: /ecbu|urin/i.test(pdfNom) } : null;
    }

    const estEcbu = RE_ECBU_CLES.test(texte);
    const lignes = texte.split('\n').map(propre).filter(Boolean);

    // 1. Hors normes : lignes avec * (marqueur labo APICRYPT) OU valeur hors intervalle "(min à max)" / "(< max)" / "(> min)"
    const anomaliesMajeures = [];
    const anomaliesMineures = [];
    const vusAnom = new Set();

    // Rejoint les lignes coupées au milieu d'une unité (ex. "Polynucléaires Basophiles 1.1% * 88/mm3(<" + "60)")
    const lignesJointes = [];
    for (let i = 0; i < lignes.length; i++) {
      let l = lignes[i];
      if ((l.endsWith('(') || l.endsWith('<') || l.endsWith('>') || /\/$/.test(l) || /\([^)]+$/.test(l)) && i + 1 < lignes.length) {
        l = `${l} ${lignes[++i]}`;
      }
      lignesJointes.push(l);
    }

    for (const l of lignesJointes) {
      if (l.length < 6 || l.length > 160) continue;
      if (/^(Tous les r[eé]sultats|ACCREDITATION|Liste des sites|Laboratoire|Biologiste|Tel:|Edit[eé] le|Dossier n)/i.test(l)) continue;

      let horsNorme = /\s\*\s*\d|\d\s*\*\s|\*\s*[<>]?\s*\d/.test(l);

      // Vérif numérique directe sur "(min à max)" ou "(< max)" ou "(> min)"
      if (!horsNorme) {
        const mPlage = l.match(/(\d+(?:[.,]\d+)?)\s*(?:[a-zA-Z%µ/³°²]*)\s*\(\s*(\d+(?:[.,]\d+)?)\s*[àa-]\s*(\d+(?:[.,]\d+)?)\s*\)/);
        if (mPlage) {
          const v = parseFloat(mPlage[1].replace(',', '.'));
          const lo = parseFloat(mPlage[2].replace(',', '.'));
          const hi = parseFloat(mPlage[3].replace(',', '.'));
          if (Number.isFinite(v) && Number.isFinite(lo) && Number.isFinite(hi) && (v < lo || v > hi)) horsNorme = true;
        }
        const mMax = !horsNorme && l.match(/(\d+(?:[.,]\d+)?)\s*(?:[a-zA-Z%µ/³°²]*)\s*\(\s*<\s*(\d+(?:[.,]\d+)?)\s*\)/);
        if (mMax) {
          const v = parseFloat(mMax[1].replace(',', '.'));
          const hi = parseFloat(mMax[2].replace(',', '.'));
          if (Number.isFinite(v) && Number.isFinite(hi) && v >= hi) horsNorme = true;
        }
        const mMin = !horsNorme && l.match(/(\d+(?:[.,]\d+)?)\s*(?:[a-zA-Z%µ/³°²]*)\s*\(\s*>\s*(\d+(?:[.,]\d+)?)\s*\)/);
        if (mMin) {
          const v = parseFloat(mMin[1].replace(',', '.'));
          const lo = parseFloat(mMin[2].replace(',', '.'));
          if (Number.isFinite(v) && Number.isFinite(lo) && v <= lo) horsNorme = true;
        }
      }

      if (horsNorme) {
        const clean = l.replace(/\s*\d{2}\/\d{2}\/\d{2,4}\)?\s*$/, '').replace(/\s+\d+(?:[.,]\d+)?\s*\(\d{2}\/\d{2}\/\d{2,4}\)$/, '').trim();
        const k = simple(clean).slice(0, 45);
        if (vusAnom.has(k)) continue;
        vusAnom.add(k);
        if (RE_BRUIT_MINEUR.test(clean)) anomaliesMineures.push(clean);
        else anomaliesMajeures.push(clean);
      }
    }

    // 2. Essentiels bio (même quand normaux, pour rassurer d'un coup d'œil)
    const essentiels = [];
    for (const def of ESSENTIELS_DEF) {
      const m = texte.match(def.re);
      if (m) {
        const val = propre(m[1]).replace(/^\*\s*/, '');
        essentiels.push(`${def.label} ${val}`);
      }
    }

    // 3. Bloc spécifique ECBU (leucocyturie, hématurie, germe, antibiogramme S / R)
    let ecbu = null;
    if (estEcbu) {
      const leuco = (texte.match(/Leucocytes[^\n]{0,40}/i) || [''])[0];
      const hemat = (texte.match(/H[eé]maties[^\n]{0,40}/i) || [''])[0];
      const germes = lignesJointes.filter((l) => /\b(Escherichia|Klebsiella|Proteus|Enterococcus|Enterobacter|Pseudomonas|Staphylococcus|Streptococcus|Candida|Citrobacter|Morganella|Serratia|Culture st[eé]rile|Absence de germe|Flore polymorphe|UFC)\b/i.test(l)).slice(0, 3);
      const atbS = [];
      const atbR = [];
      const reAtb = /\b(Amoxicilline(?:\s*\+\s*ac\.?\s*clav)?|Augmentin|Pivm[eé]cillinam|M[eé]cillinam|Fosfomycine|Nitrofuranto[iï]ne|Furadantine|C[eé]fixime|Ceftriaxone|C[eé]fotaxime|Ofloxacine|Ciprofloxacine|Cotrimoxazole|Trim[eé]thoprime|Bactrim)\b[^\n]{0,25}\b([SRI])\b/gi;
      for (const m of texte.matchAll(reAtb)) {
        const nomAtb = propre(m[1]);
        if (m[2].toUpperCase() === 'S' && !atbS.includes(nomAtb)) atbS.push(nomAtb);
        else if (m[2].toUpperCase() === 'R' && !atbR.includes(nomAtb)) atbR.push(nomAtb);
      }
      ecbu = { leuco: propre(leuco), hemat: propre(hemat), germes, atbS: atbS.slice(0, 8), atbR: atbR.slice(0, 6) };
    }

    return {
      present: true,
      pdfSeul: false,
      pdfNom,
      lienPdf,
      estEcbu,
      anomaliesMajeures: anomaliesMajeures.slice(0, 8),
      anomaliesMineures: anomaliesMineures.slice(0, 4),
      essentiels: essentiels.slice(0, 8),
      ecbu,
    };
  }

  /* =========================================================================
     ACTIONS RAPIDES DANS SOMELOG (NAVIGATION, CAT, HOSPIT NON, VALIDATION, REMISE EN LISTE)
     ========================================================================= */
  async function cliquerOngletIcone(index) {
    await attendreServeurLibre(false);
    const barre = barre5Icones();
    if (!barre || !barre[index]) return false;
    cliquable(barre[index]).click();
    await attendreServeurLibre(true);
    return true;
  }

  // Ouvre 📎 puis clique automatiquement sur la 1re ligne labo (🧪 / labo / apicr / bio)
  async function ouvrirDernierBilan() {
    etat.statut = 'Ouverture du bilan…';
    majUI(true);
    if (!await cliquerOngletIcone(1)) {
      etat.statut = 'Onglet pièces jointes introuvable';
      return majUI(true);
    }
    // Si le bilan est déjà ouvert (1 seule PJ auto-ouverte), on analyse directement
    const deja = analyserBilanDansPage();
    if (deja && !deja.pdfSeul) {
      etat.bilan = deja;
      etat.statut = '';
      return majUI(true);
    }
    // Sinon clique la 1re ligne de la liste des PJ (en privilégiant labo / apicr / bio)
    const candidats = [...document.querySelectorAll('tr, div, td, li')].filter((el) => {
      if (estUi(el) || !estVisible(el)) return false;
      const t = propre(el.textContent);
      if (t.length < 5 || t.length > 140) return false;
      if (!/\d{2}\s+(?:janv|f[eé]vr|mars|avr|mai|juin|juil|ao[uû]t|sept|oct|nov|d[eé]c)/i.test(t)) return false;
      return Boolean(el.hasAttribute('onclick') || el.closest('[onclick]'));
    });
    const labo = candidats.find((el) => /labo|apicr|bio|ecbu|bilan/i.test(el.textContent || '')) || candidats[0];
    if (labo) {
      cliquable(labo).click();
      await attendreServeurLibre(true);
    }
    etat.bilan = analyserBilanDansPage();
    if (etat.bilan?.estEcbu && etat.infos?.nom) {
      sauverTag(etat.infos.nom, 'ECBU');
    }
    etat.statut = etat.bilan ? '' : 'Aucun bilan texte détecté (regarde les PJ)';
    majUI(true);
  }

  // Ouvre 👨‍⚕️ puis clique sur le dernier passage SOS (ligne la plus récente)
  async function ouvrirDernierPassage() {
    etat.statut = 'Ouverture du dernier passage…';
    majUI(true);
    if (!await cliquerOngletIcone(2)) {
      etat.statut = 'Onglet historique introuvable';
      return majUI(true);
    }
    const lignes = [...document.querySelectorAll('tr, div, td')].filter((el) => {
      if (estUi(el) || !estVisible(el)) return false;
      const t = propre(el.textContent);
      if (t.length < 8 || t.length > 160) return false;
      if (!/\d{2}\s+(?:janv|f[eé]vr|mars|avr|mai|juin|juil|ao[uû]t|sept|oct|nov|d[eé]c)/i.test(t)) return false;
      return Boolean(el.hasAttribute('onclick') || el.closest('[onclick]'));
    });
    if (lignes[0]) {
      cliquable(lignes[0]).click();
      await attendreServeurLibre(true);
      etat.statut = '';
    } else {
      etat.statut = 'Historique affiché';
    }
    majUI(true);
  }

  async function allerSurCAT() {
    await attendreServeurLibre(false);
    // Si le champ CAT n'est pas visible, repasse d'abord sur l'onglet ✏️ (index 4)
    if (!commentaireVisible()) {
      await cliquerOngletIcone(4);
    }
    const ongCat = parTexte('CAT')[0];
    if (ongCat && estVisible(ongCat)) {
      cliquable(ongCat).click();
      await attendreServeurLibre(true);
    }
    return commentaireVisible();
  }

  function cocherHospitNon() {
    const elsNon = [...document.querySelectorAll('td, span, label, div, b, strong')].filter(
      (e) => !estUi(e) && estVisible(e) && propre(e.textContent) === 'NON' && ![...e.children].some((c) => propre(c.textContent) === 'NON'),
    );
    for (const mot of elsNon) {
      const z = mot.closest('table, div');
      if (!z || !/Hospitalisation/i.test(z.textContent || '')) continue;
      if ([...z.querySelectorAll('input[type=radio]')].some((r) => r.checked)) return true;
      const cellule = mot.closest('label, td, span, div') || mot;
      const radio = cellule.querySelector('input[type=radio], img, [onclick], i')
        || [...z.querySelectorAll('input[type=radio], img, [onclick]')].find((r) => mot.compareDocumentPosition(r) & Node.DOCUMENT_POSITION_FOLLOWING);
      if (radio) {
        if (radio.tagName === 'INPUT' && radio.type === 'radio') {
          radio.click();
          radio.dispatchEvent(new Event('change', { bubbles: true }));
        } else {
          cliquable(radio).click();
        }
        return true;
      }
      cliquable(mot).click();
      return true;
    }
    return false;
  }

  async function insererTexteCAT(texte, remplacerSiVide = true) {
    const champ = await allerSurCAT();
    if (!champ) {
      etat.statut = 'Champ CAT introuvable';
      return majUI(true);
    }
    const actuel = propre(champ.value);
    const nouveau = !actuel || (!remplacerSiVide && false)
      ? texte
      : (actuel.includes(texte.slice(0, 24)) ? actuel : `${actuel}\n${texte}`);
    setValue(champ, nouveau.slice(0, 1000));
    if (lireCfg().hospitNonAuto) cocherHospitNon();
    etat.statut = 'CAT remplie';
    majUI(true);
    return true;
  }

  function barreDuBas() {
    const h = window.innerHeight;
    const vus = new Set();
    return [...document.querySelectorAll('img, svg, i, a, button, span, div, [onclick]')]
      .filter((e) => !estUi(e) && estVisible(e))
      .map((e) => cliquable(e))
      .filter((c) => {
        if (!c || vus.has(c) || !c.matches('[onclick], a, button')) return false;
        const r = c.getBoundingClientRect();
        if (!(r.width && r.height < 130 && r.width < 200 && r.top > h - 150 && r.bottom <= h + 5)) return false;
        vus.add(c);
        return true;
      })
      .sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);
  }

  function boutonValiderSomelog() {
    const barre = barreDuBas();
    const parNom = barre.filter((c) => /valid|check|ok\b|termin|clotur/i.test(
      [...c.attributes].map((a) => a.value).join(' ') + ' ' + [...c.querySelectorAll('*')].map((x) => x.getAttribute('class') || '').join(' '),
    ));
    if (parNom.length === 1) return parNom[0];
    return barre.length === 4 ? barre[3] : null;
  }

  async function validerFicheRegulation() {
    const champ = await allerSurCAT();
    if (!champ || !propre(champ.value)) {
      if (!window.confirm('Le champ CAT est vide. Valider quand même cette fiche de régulation ?')) return;
    }
    if (lireCfg().hospitNonAuto) cocherHospitNon();
    await pause(180);
    const v = boutonValiderSomelog();
    if (!v) return alert('Bouton ✔ de validation introuvable');
    if (etat.infos?.nom) sauverTag(etat.infos.nom, ''); // retire le tag en attente une fois validé
    const confirmer = window.confirm;
    window.confirm = (m) => (/Terminer la fiche/i.test(m || '') ? true : confirmer.call(window, m));
    v.click();
    const ok = await attendre(() => {
      const q = parTexte('Terminer la fiche ?')[0] || parTexte('Terminer la fiche')[0];
      if (!q) return null;
      for (let b = q.parentElement; b; b = b.parentElement) {
        const btn = parTexte('Ok', b)[0] || parTexte('OK', b)[0];
        if (btn) return btn;
      }
      return null;
    }, 3500);
    if (ok) cliquable(ok).click();
    window.confirm = confirmer;
  }

  // Remise en attente rapide : tague le patient localement + pilote « > » -> « Liste » -> motif -> valider
  async function remettreEnAttente(tag, motif) {
    if (etat.infos?.nom) sauverTag(etat.infos.nom, tag, motif);
    etat.statut = `Remise en attente (${tag})…`;
    majUI(true);

    // 1. Cherche la poignée « > » sur le bord droit de la colonne Somelog
    const poignee = [...document.querySelectorAll('div, span, td, a, button, [onclick]')].find((el) => {
      if (estUi(el) || !estVisible(el)) return false;
      const t = propre(el.textContent);
      if (t !== '>' && t !== '›' && t !== '»') return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.width < 60 && r.height > 15;
    });
    if (poignee) {
      cliquable(poignee).click();
      await pause(300);
    }

    // 2. Cherche le bouton « Liste » ou « Remettre » dans le menu latéral qui vient de s'ouvrir
    const btnListe = await attendre(() => [...document.querySelectorAll('a, button, div, span, td, [onclick], input[type=button]')].find((el) => {
      if (estUi(el) || !estVisible(el)) return false;
      const t = propre(el.value || el.textContent);
      return /^(Liste|Remettre|En attente|Retour liste|Mettre en attente)$/i.test(t)
        && ![...el.children].some((c) => /^(Liste|Remettre)/i.test(propre(c.textContent)));
    }), 2000, 120);

    if (!btnListe) {
      etat.statut = `Tag « ${tag} » enregistré — clique sur « > » puis Liste`;
      return majUI(true);
    }
    cliquable(btnListe).click();
    await attendreServeurLibre(true);

    // 3. Si une boîte demande un motif de remise en attente, le remplit automatiquement et valide
    const champMotif = await attendre(() => [...document.querySelectorAll('input[type=text], input:not([type]), textarea')].find((i) => {
      if (estUi(i) || !estVisible(i) || i === commentaireVisible()) return false;
      const ctx = simple((i.placeholder || '') + ' ' + (i.id || '') + ' ' + (i.name || '') + ' ' + (i.parentElement?.textContent || ''));
      return /motif|attente|comment|raison|liste/i.test(ctx) || i.closest('[role=dialog], .modal, [style*="z-index"]');
    }), 2000, 120);

    if (champMotif) {
      setValue(champMotif, motif || tag || lireCfg().motifDefautAttente);
      await pause(150);
      const zone = champMotif.closest('div, table, form') || document;
      const bOk = [...zone.querySelectorAll('button, input[type=button], input[type=submit], a, [onclick]')].find(
        (b) => !estUi(b) && estVisible(b) && /^(Ok|Valider|Confirmer|Enregistrer|Remettre)$/i.test(propre(b.value || b.textContent)),
      );
      if (bOk) cliquable(bOk).click();
    }
  }

  /* =========================================================================
     AMÉLIORATION DE LA FILE D'ATTENTE « R » (BADGES ECBU + FILTRES 1-CLIC)
     ========================================================================= */
  let filtreFileActif = 'tous';

  function lignesFileR() {
    // Chaque ligne de patient dans R contient une heure HH:MM, un nom, un âge (H 26a / F 27a) et une flèche verte cliquable
    const res = [];
    const vus = new Set();
    for (const el of document.querySelectorAll('tr, div, table')) {
      if (estUi(el) || !estVisible(el)) continue;
      const t = propre(el.textContent);
      if (t.length < 18 || t.length > 220) continue;
      if (!/\b\d{2}:\d{2}\b/.test(t) || !/\b[MFH]\s+\d+\s*(?:a|m|j)\b/i.test(t)) continue;
      // Ignore un conteneur englobant plusieurs patients
      if ((t.match(/\b\d{2}:\d{2}\b/g) || []).length > 1) continue;
      if ([...el.children].some((c) => /\b\d{2}:\d{2}\b/.test(propre(c.textContent)) && /\b[MFH]\s+\d+\s*(?:a|m|j)\b/i.test(propre(c.textContent)))) continue;
      if (vus.has(el)) continue;
      vus.add(el);

      const lignesTxt = (el.innerText || '').split('\n').map(propre).filter(Boolean);
      const nom = lignesTxt.find((l) => !/^\d{2}:\d{2}$/.test(l) && !/^[MFH]\s+\d+/.test(l)) || lignesTxt[0] || '';
      const tagObj = lireTag(nom);
      res.push({ el, nom, texte: t, tag: tagObj?.tag || '' });
    }
    return res;
  }

  function majFileR() {
    if (!estSurFileR()) {
      document.getElementById('copilote-regul-filebar')?.remove();
      return;
    }

    const lignes = lignesFileR();
    let nbEcbu = 0;
    let nbRappel = 0;
    let nbNonVus = 0;

    for (const item of lignes) {
      if (item.tag === 'ECBU') nbEcbu++;
      else if (item.tag === 'À rappeler') nbRappel++;
      if (!item.tag) nbNonVus++;

      // Ajoute / met à jour un petit badge discret sur la ligne du patient
      let badge = item.el.querySelector('.cp-reg-tag');
      if (item.tag) {
        if (!badge) {
          badge = document.createElement('span');
          badge.className = 'cp-reg-tag';
          badge.style.cssText = 'display:inline-block;margin-left:6px;padding:1px 6px;border-radius:4px;font-size:10px;font-weight:700;vertical-align:middle';
          item.el.append(badge);
        }
        badge.textContent = item.tag;
        badge.style.background = item.tag === 'ECBU' ? '#dbeafe' : item.tag === 'À rappeler' ? '#fef3c7' : '#e2e8f0';
        badge.style.color = item.tag === 'ECBU' ? '#1e40af' : item.tag === 'À rappeler' ? '#92400e' : '#334155';
      } else if (badge) {
        badge.remove();
      }

      // Filtre visuel
      const visibleParFiltre = filtreFileActif === 'tous'
        || (filtreFileActif === 'ecbu' && item.tag === 'ECBU')
        || (filtreFileActif === 'rappel' && item.tag === 'À rappeler')
        || (filtreFileActif === 'nonvus' && !item.tag);
      item.el.style.display = visibleParFiltre ? '' : 'none';
    }

    // Barre de filtres compacte en haut à droite sur la file R
    let bar = document.getElementById('copilote-regul-filebar');
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'copilote-regul-filebar';
      bar.style.cssText = 'position:fixed;top:56px;right:10px;z-index:99997;background:#fff;border:2px solid #2e9678;border-radius:11px;box-shadow:0 6px 18px rgba(0,0,0,.15);padding:8px 9px;width:230px;font:12px/1.3 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#1d2a3a;display:flex;flex-direction:column;gap:6px';
      document.body.appendChild(bar);
    }

    const sigBar = `${filtreFileActif}|${lignes.length}|${nbEcbu}|${nbRappel}|${nbNonVus}`;
    if (bar.dataset.sig === sigBar) return;
    bar.dataset.sig = sigBar;
    bar.replaceChildren();

    const titre = document.createElement('div');
    titre.style.cssText = 'display:flex;justify-content:space-between;align-items:center;font-weight:700;color:#2e9678;font-size:12.5px';
    titre.textContent = `Régulation · ${lignes.length} dossier(s)`;
    bar.append(titre);

    const grid = document.createElement('div');
    grid.style.cssText = 'display:grid;grid-template-columns:1fr 1fr;gap:4px';
    const mkFiltre = (cle, label) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      const on = filtreFileActif === cle;
      b.style.cssText = on
        ? 'padding:5px 6px;border:1px solid #2e9678;border-radius:6px;background:#2e9678;color:#fff;font-size:11px;font-weight:700;cursor:pointer'
        : 'padding:5px 6px;border:1px solid #cbd5e1;border-radius:6px;background:#f8fafc;color:#334155;font-size:11px;font-weight:600;cursor:pointer';
      b.onclick = () => { filtreFileActif = cle; bar.dataset.sig = ''; majFileR(); };
      return b;
    };
    grid.append(
      mkFiltre('tous', `Tous (${lignes.length})`),
      mkFiltre('nonvus', `Non vus (${nbNonVus})`),
      mkFiltre('ecbu', `ECBU (${nbEcbu})`),
      mkFiltre('rappel', `À rappeler (${nbRappel})`),
    );
    bar.append(grid);
  }

  /* =========================================================================
     INTERFACE PANNEAU RÉGULATION V2.0 (VERT #2e9678, COHÉRENT AVEC COPILOTE)
     ========================================================================= */
  const css = document.createElement('style');
  css.id = 'copilote-regul-css';
  css.textContent = `
    #copilote-regul { position: fixed; top: 56px; right: 10px; z-index: 99998; width: 292px;
      background: #fff; border: 2px solid #2e9678; border-radius: 12px;
      box-shadow: 0 6px 20px rgba(0,0,0,.16); font: 12.5px/1.35 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      color: #1d2a3a; overflow: hidden; }
    #copilote-regul.replie { width: auto; }
    #copilote-regul .tete { display: flex; justify-content: space-between; align-items: center; gap: 6px;
      padding: 6px 10px; background: #2e9678; color: #fff; font-weight: 700; cursor: pointer; user-select: none; }
    #copilote-regul .tete button { border: 0; background: rgba(255,255,255,.22); color: #fff;
      border-radius: 5px; padding: 2px 6px; cursor: pointer; font-size: 11px; font-weight: 600; }
    #copilote-regul .corps { padding: 8px 9px; display: flex; flex-direction: column; gap: 7px; max-height: 78vh; overflow-y: auto; }
    #copilote-regul.replie .corps { display: none; }
    #copilote-regul .card { padding: 7px 8px; border-radius: 8px; background: #f8fafc; border: 1px solid #e2e8f0;
      display: flex; flex-direction: column; gap: 5px; }
    #copilote-regul .sec-t { font-size: 10.5px; font-weight: 700; text-transform: uppercase; letter-spacing: .3px; color: #64748b; }
    #copilote-regul .row { display: flex; gap: 5px; }
    #copilote-regul .row > button { flex: 1; }
    #copilote-regul .grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 4px; }
    #copilote-regul .btn { border: 1px solid transparent; border-radius: 7px; padding: 6px 8px; font: inherit; font-size: 11.5px; font-weight: 600; cursor: pointer; text-align: center; }
    #copilote-regul .btn-ok { background: #2e9678; color: #fff; }
    #copilote-regul .btn-ok:hover { background: #257d64; }
    #copilote-regul .btn-blue { background: #2f6fd6; color: #fff; }
    #copilote-regul .btn-warn { background: #e08a00; color: #fff; }
    #copilote-regul .btn-sec { background: #fff; color: #1e293b; border-color: #cbd5e1; }
    #copilote-regul .btn-sec:hover { background: #f1f5f9; }
    #copilote-regul .btn-ecbu { background: #eff6ff; color: #1e40af; border-color: #bfdbfe; }
    #copilote-regul .btn-ecbu:hover { background: #dbeafe; }
    #copilote-regul .anom { padding: 5px 7px; border-radius: 6px; background: #fef2f2; border: 1px solid #fecaca; color: #991b1b; font-size: 11px; font-weight: 600; }
    #copilote-regul .mineur { padding: 4px 7px; border-radius: 6px; background: #f1f5f9; border: 1px solid #e2e8f0; color: #64748b; font-size: 10.5px; }
    #copilote-regul .ok-box { padding: 5px 7px; border-radius: 6px; background: #e8f6ee; border: 1px solid #9dd9b6; color: #1a6d3c; font-size: 11px; font-weight: 600; }
    #copilote-regul .ecbu-box { padding: 6px 8px; border-radius: 6px; background: #eff6ff; border: 1px solid #bfdbfe; color: #1e3a8a; font-size: 11px; display: flex; flex-direction: column; gap: 3px; }
    #copilote-regul .tel-btn { border: 1px solid #9dd9b6; background: #e8f6ee; color: #1a6d3c; border-radius: 5px; padding: 2px 7px; font-size: 11px; font-weight: 700; cursor: pointer; }
    #copilote-regul .cfg { display: flex; flex-direction: column; gap: 5px; padding: 7px; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 7px; font-size: 11.5px; }
    #copilote-regul .cfg label { display: flex; justify-content: space-between; align-items: center; gap: 6px; }
    #copilote-regul .bulle-mob { display: none; width: 48px; height: 48px; border: 0; border-radius: 999px;
      background: #2e9678; color: #fff; font-size: 13px; font-weight: 700; cursor: pointer;
      align-items: center; justify-content: center; box-shadow: 0 4px 12px rgba(0,0,0,.24); }
    #copilote-regul.mobile { top: auto; left: auto; right: 10px; bottom: 282px; width: min(92vw, 314px); }
    #copilote-regul.mobile.replie { right: 66px; bottom: 225px; width: 48px; height: 48px; border: 0; background: transparent; box-shadow: none; overflow: visible; }
    #copilote-regul.mobile.replie .tete { display: none; }
    #copilote-regul.mobile.replie .bulle-mob { display: flex; }
  `;

  const estMobile = () => /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent) || window.innerWidth <= 760;

  const etat = {
    signature: '',
    dernierNomDepuisFile: '',
    infos: null,
    bilan: null,
    statut: '',
    autoOuvertPourSig: '',
  };

  let racine = null;
  let corps = null;
  let reglagesOuverts = false;
  let replie = estMobile() ? true : lireCfg().replierDefaut;
  let dernierRenduCle = '';

  function mkBtn(texte, cls, fn) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'btn ' + cls;
    b.textContent = texte;
    b.onclick = fn;
    return b;
  }

  function majUI(forcer = false) {
    if (!corps) return;
    if (racine) racine.classList.toggle('mobile', estMobile());
    if (replie) return;

    const infos = lireInfosPatientFiche();
    etat.infos = infos;
    const bilanLive = analyserBilanDansPage();
    if (bilanLive) {
      etat.bilan = bilanLive;
      if (bilanLive.estEcbu && infos.nom && !lireTag(infos.nom)) {
        sauverTag(infos.nom, 'ECBU');
      }
    }
    const tagActuel = infos.nom ? (lireTag(infos.nom)?.tag || '') : '';

    const cle = JSON.stringify({
      infos,
      tagActuel,
      statut: etat.statut,
      reglagesOuverts,
      bilan: etat.bilan ? {
        pdfSeul: etat.bilan.pdfSeul,
        pdfNom: etat.bilan.pdfNom,
        estEcbu: etat.bilan.estEcbu,
        maj: etat.bilan.anomaliesMajeures,
        min: etat.bilan.anomaliesMineures,
        ess: etat.bilan.essentiels,
        ecbu: etat.bilan.ecbu,
      } : null,
    });
    if (!forcer && cle === dernierRenduCle) return;
    dernierRenduCle = cle;

    corps.replaceChildren();

    // 1. Carte Patient + Téléphone 1-clic + Motif
    const cardPat = document.createElement('div');
    cardPat.className = 'card';
    const topPat = document.createElement('div');
    topPat.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:6px';
    const nomEl = document.createElement('span');
    nomEl.style.cssText = 'font-weight:700;font-size:12px;color:#1d2a3a;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
    nomEl.textContent = [infos.nom || 'Fiche régulation', infos.age].filter(Boolean).join(' · ');
    topPat.append(nomEl);
    if (infos.telFmt) {
      const bTel = document.createElement('button');
      bTel.type = 'button';
      bTel.className = 'tel-btn';
      bTel.textContent = infos.telFmt;
      bTel.title = 'Copier le numéro de téléphone';
      bTel.onclick = () => {
        navigator.clipboard?.writeText(infos.tel).catch(() => {});
        bTel.textContent = 'Copié';
        setTimeout(() => { bTel.textContent = infos.telFmt; }, 900);
      };
      topPat.append(bTel);
    }
    cardPat.append(topPat);
    if (infos.motif) {
      const mEl = document.createElement('div');
      mEl.style.cssText = 'font-size:11px;color:#475569';
      mEl.textContent = infos.motif.slice(0, 140);
      cardPat.append(mEl);
    }
    corps.append(cardPat);

    // 2. Navigation 1-clic (Dernier bilan | Dernier passage | CAT)
    const rowNav = document.createElement('div');
    rowNav.className = 'row';
    rowNav.append(
      mkBtn('Dernier bilan', 'btn-ok', ouvrirDernierBilan),
      mkBtn('Dernier passage', 'btn-blue', ouvrirDernierPassage),
      mkBtn('CAT', 'btn-sec', () => allerSurCAT()),
    );
    corps.append(rowNav);

    // 3. Synthèse locale du bilan (si ouvert)
    if (etat.bilan) {
      const b = etat.bilan;
      const cardBio = document.createElement('div');
      cardBio.className = 'card';

      const headBio = document.createElement('div');
      headBio.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:6px';
      headBio.append(Object.assign(document.createElement('span'), {
        className: 'sec-t',
        textContent: b.estEcbu ? 'ECBU détecté' : (b.pdfSeul ? 'Bilan PDF' : 'Synthèse bilan'),
        style: b.estEcbu ? 'color:#1e40af' : '',
      }));
      if (b.lienPdf && b.lienPdf.isConnected) {
        const bPdf = document.createElement('button');
        bPdf.type = 'button';
        bPdf.className = 'tel-btn';
        bPdf.style.cssText = 'background:#eff6ff;color:#1e40af;border-color:#bfdbfe';
        bPdf.textContent = 'Ouvrir PDF';
        bPdf.onclick = () => cliquable(b.lienPdf).click();
        headBio.append(bPdf);
      }
      cardBio.append(headBio);

      if (b.estEcbu && b.ecbu) {
        const eb = document.createElement('div');
        eb.className = 'ecbu-box';
        const parts = [
          b.ecbu.leuco,
          b.ecbu.hemat,
          ...b.ecbu.germes,
          b.ecbu.atbS.length ? `Sensible (S) : ${b.ecbu.atbS.join(', ')}` : '',
          b.ecbu.atbR.length ? `Résistant (R) : ${b.ecbu.atbR.join(', ')}` : '',
        ].filter(Boolean);
        eb.textContent = parts.length ? parts.join('\n') : 'ECBU détecté — consulte les détails sur la page.';
        eb.style.whiteSpace = 'pre-line';
        cardBio.append(eb);
      }

      if (!b.pdfSeul) {
        if (b.anomaliesMajeures.length) {
          for (const a of b.anomaliesMajeures) {
            const d = document.createElement('div');
            d.className = 'anom';
            d.textContent = a;
            cardBio.append(d);
          }
          cardBio.append(mkBtn('Insérer anomalies dans CAT', 'btn-sec', () => {
            const resumeTxt = 'Bio : ' + b.anomaliesMajeures.slice(0, 4).join(' ; ');
            insererTexteCAT(resumeTxt);
          }));
        } else if (!b.estEcbu) {
          const ok = document.createElement('div');
          ok.className = 'ok-box';
          ok.textContent = 'Aucune anomalie majeure détectée';
          cardBio.append(ok);
        }

        if (b.essentiels.length) {
          const ess = document.createElement('div');
          ess.style.cssText = 'font-size:11px;color:#334155;font-weight:500';
          ess.textContent = b.essentiels.join(' · ');
          cardBio.append(ess);
        }

        if (b.anomaliesMineures.length) {
          const min = document.createElement('div');
          min.className = 'mineur';
          min.textContent = 'Variations mineures : ' + b.anomaliesMineures.join(' | ');
          cardBio.append(min);
        }
      }
      corps.append(cardBio);
    }

    // 4. Phrases types CAT (1 clic)
    const secCat = document.createElement('div');
    secCat.className = 'card';
    secCat.append(Object.assign(document.createElement('div'), { className: 'sec-t', textContent: 'CAT rapide (1 clic)' }));
    const gridCat = document.createElement('div');
    gridCat.className = 'grid2';
    for (const p of DEFAUT_PHRASES) {
      gridCat.append(mkBtn(p.label, p.id.startsWith('ecbu') ? 'btn-ecbu' : 'btn-sec', () => insererTexteCAT(p.texte)));
    }
    secCat.append(gridCat);
    corps.append(secCat);

    // 5. Remise en attente / Batching (ECBU, À rappeler, En attente)
    const secAtt = document.createElement('div');
    secAtt.className = 'card';
    secAtt.append(Object.assign(document.createElement('div'), {
      className: 'sec-t',
      textContent: `Remettre en liste${tagActuel ? ' · Tag : ' + tagActuel : ''}`,
    }));
    const rowAtt = document.createElement('div');
    rowAtt.className = 'row';
    rowAtt.append(
      mkBtn('→ ECBU', 'btn-ecbu', () => remettreEnAttente('ECBU', 'ECBU')),
      mkBtn('→ Rappel', 'btn-sec', () => remettreEnAttente('À rappeler', 'À rappeler')),
      mkBtn('→ Attente', 'btn-sec', () => remettreEnAttente('En attente', lireCfg().motifDefautAttente)),
    );
    secAtt.append(rowAtt);
    corps.append(secAtt);

    // 6. Validation express
    const rowVal = document.createElement('div');
    rowVal.className = 'row';
    rowVal.append(
      mkBtn('Bio normale → Valider', 'btn-sec', async () => {
        await insererTexteCAT('Bio normale');
        await pause(150);
        await validerFicheRegulation();
      }),
      mkBtn('Valider la fiche', 'btn-ok', validerFicheRegulation),
    );
    corps.append(rowVal);

    if (etat.statut) {
      const s = document.createElement('div');
      s.style.cssText = 'font-size:11px;color:#475569;text-align:center';
      s.textContent = etat.statut;
      corps.append(s);
    }

    // 7. Réglages
    if (reglagesOuverts) {
      const cfg = lireCfg();
      const box = document.createElement('div');
      box.className = 'cfg';
      const opt = (lib, cleOpt) => {
        const l = document.createElement('label');
        l.textContent = lib;
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = !!cfg[cleOpt];
        cb.onchange = () => { ecrireCfg({ ...lireCfg(), [cleOpt]: cb.checked }); majUI(true); };
        l.append(cb);
        return l;
      };
      box.append(
        opt('Ouvrir le dernier bilan auto', 'ouvrirBilanAuto'),
        opt('Hospitalisation NON auto', 'hospitNonAuto'),
        mkBtn('Basculer sur Copilote Consult', 'btn-sec', () => {
          fixerModeRegulSession(false);
          verifierPresence();
        }),
      );
      corps.append(box);
    }
  }

  function creerInterface() {
    if (!document.getElementById('copilote-regul-css')) document.head.appendChild(css);
    racine = document.createElement('div');
    racine.id = 'copilote-regul';
    if (estMobile()) racine.classList.add('mobile');
    if (replie) racine.classList.add('replie');

    const tete = document.createElement('div');
    tete.className = 'tete';
    const titre = document.createElement('span');
    titre.textContent = 'Régulation · v2.0';

    const actions = document.createElement('span');
    actions.style.cssText = 'display:flex;gap:4px';
    const bCfg = document.createElement('button');
    bCfg.type = 'button';
    bCfg.textContent = 'Config';
    bCfg.onclick = (e) => {
      e.stopPropagation();
      reglagesOuverts = !reglagesOuverts;
      if (replie) { replie = false; racine.classList.remove('replie'); bPli.textContent = '–'; }
      majUI(true);
    };
    const bPli = document.createElement('button');
    bPli.type = 'button';
    bPli.textContent = replie ? '+' : '–';
    const basculerPli = () => {
      replie = !replie;
      racine.classList.toggle('replie', replie);
      bPli.textContent = replie ? '+' : '–';
      if (!replie) majUI(true);
    };
    bPli.onclick = (e) => { e.stopPropagation(); basculerPli(); };
    actions.append(bCfg, bPli);
    tete.append(titre, actions);
    tete.onclick = basculerPli;

    const bulleMob = document.createElement('button');
    bulleMob.type = 'button';
    bulleMob.className = 'bulle-mob';
    bulleMob.textContent = 'R';
    bulleMob.title = 'Module Régulation';
    bulleMob.onclick = (e) => { e.stopPropagation(); basculerPli(); };

    corps = document.createElement('div');
    corps.className = 'corps';
    racine.append(bulleMob, tete, corps);
    document.body.appendChild(racine);
    majUI(true);
  }

  /* =========================================================================
     SUIVI DES CLICS SUR LA FILE R / V / C ET CYCLE DE VIE
     ========================================================================= */
  document.addEventListener('click', (e) => {
    if (!e.isTrusted || estUi(e.target)) return;
    if (estSurFileR()) {
      // Mémorise que le dossier ouvert provient de l'onglet Régulation (R) + son nom
      const ligne = lignesFileR().find((x) => x.el.contains(e.target));
      if (ligne) {
        etat.dernierNomDepuisFile = ligne.nom;
        fixerModeRegulSession(true);
      }
    } else if (/^Visites|^Consultations/i.test(document.body?.innerText || '')) {
      fixerModeRegulSession(false);
    }
  }, true);

  function verifierPresence() {
    majFileR();
    const actif = estFicheRegulation();
    const ui = document.getElementById('copilote-regul');

    if (actif && !ui) {
      creerInterface();
    } else if (!actif && ui) {
      ui.remove();
      racine = null;
      corps = null;
      etat.bilan = null;
      etat.statut = '';
      dernierRenduCle = '';
    }

    if (actif) {
      const infos = lireInfosPatientFiche();
      const sig = `${infos.nom}|${infos.tel}|${infos.age}`;
      if (sig !== etat.signature && (infos.nom || infos.tel)) {
        etat.signature = sig;
        etat.bilan = null;
        etat.statut = '';
        if (lireCfg().ouvrirBilanAuto && etat.autoOuvertPourSig !== sig && /RESULTATS D['’]EXAMENS/i.test(infos.motif)) {
          etat.autoOuvertPourSig = sig;
          setTimeout(() => ouvrirDernierBilan(), 350);
        }
      }
      majUI();
    }
  }

  let prevu = false;
  new MutationObserver(() => {
    if (prevu) return;
    prevu = true;
    requestAnimationFrame(() => { prevu = false; verifierPresence(); });
  }).observe(document.documentElement, { childList: true, subtree: true });

  setInterval(verifierPresence, 1200);
  verifierPresence();
})();

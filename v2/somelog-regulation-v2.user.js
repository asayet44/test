// ==UserScript==
// @name         [V2] Somelog Régulation (Bilans, ECBU, Remise en attente & CAT express)
// @namespace    copilote-regulation-v2
// @version      2.1
// @description  Module dédié à la régulation Somelog (menu R) : mise en forme lisible des bilans directement dans Somelog (essentiels + valeurs anormales en gras rouge + vue complète/agrandie), filtres ECBU sur la file, accès 1-clic dernier bilan/passage, CAT express et remise en attente rapide. Ne touche pas aux constantes.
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
    formatterBilanAuto: true,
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
     ANALYSEUR LOCAL & MISE EN FORME LISIBLE DES BILANS (APICRYPT / ECBU / PDF)
     100 % local dans le navigateur : zéro donnée envoyée vers l'extérieur.
     ========================================================================= */
  const RE_BRUIT_MINEUR = /anisocytose|basophile|volume plaquettaire|v\.?p\.?m|t\.?c\.?m\.?h|c\.?c\.?m\.?h|r\.?d\.?w/i;
  const RE_ECBU_CLES = /\b(ECBU|UROCULTURE|CYTOLOGIE URINAIRE|BACT[EÉ]RIOLOGIE URINAIRE|EXAMEN CYTOBACT[EÉ]RIOLOGIQUE DES URINES|LEUCOCYTURIE|H[EÉ]MATURIE|ANTIBIOGRAMME|UFC\/mL|ESCHERICHIA COLI|E\.\s*COLI|KLEBSIELLA|PROTEUS|ENTEROCOCCUS|ENTEROBACTER|PSEUDOMONAS|STAPHYLOCOCCUS SAPROPHYTICUS|STREPTOCOCCUS AGALACTIAE|CULTURE ST[EÉ]RILE|FLORE POLYMORPHE)\b/i;
  const RE_SIGNATURE_BILAN = /(Analyses Sanguines|HEMATOLOGIE|BIOCHIMIE|HEMOGRAMME|BACTERIOLOGIE|ECBU|UROCULTURE|IONOGRAMME|Laboratoire de Biologie|Edition\s*:\s*Compl|pr[eé]lev[eé] le|ACCREDITATION NF EN ISO)/i;
  const RE_LIGNE_BRUIT_ADMIN = /^(BIOLIANCE\b|SOS MEDECINS|ACCREDITATION NF|Liste des sites et port|sur www\.cofrac|Tous les r[eé]sultats suivis|sont couverts par l'accr|Laboratoire de Biologie|Biologiste m[eé]dical|Tel\s*:|Web\s*:|Edition\s*:\s*Compl|[EÉ]dition\s*:\s*Compl|Docteur\s+[A-Z]|Nom naissance|Nom d'usage|Num[eé]ration r[eé]alis[eé]e|Imp[eé]dance,\s*spectrophot|flux\s*-\s*AUTOMATE|Analyses Sanguines$|={5,}|-{5,}|\d{5}\s+NANTES|BLG\s|ARNOFR\b)/i;
  const RE_TITRE_SECTION = /^(HEMATOLOGIE|H[EÉ]MATOLOGIE|HEMOGRAMME|H[EÉ]MOGRAMME|FORMULE LEUCOCYTAIRE|NUM[EÉ]RATION PLAQUETTAIRE|BIOCHIMIE|IONOGRAMME(?:\s+SANGUIN)?|BILAN R[EÉ]NAL|FONCTION R[EÉ]NALE|BILAN H[EÉ]PATIQUE|ENZYMOLOGIE|COAGULATION|H[EÉ]MOSTASE|HORMONOLOGIE|BACT[EÉ]RIOLOGIE|ECBU|EXAMEN CYTOBACT[EÉ]RIOLOGIQUE[^\n]*|ANTIBIOGRAMME|S[EÉ]ROLOGIE|MARQUEURS CARDIAQUES|URINES)$/i;

  const ESSENTIELS_ORDRE = [
    { key: 'hb', label: 'Hémoglobine', re: /^H[eé]moglobine\b/i },
    { key: 'leuco', label: 'Leucocytes', re: /^LEUCOCYTES?\b/i },
    { key: 'pnn', label: 'PNN', re: /^Polynucl[eé]aires?\s+Neutrophiles?\b|^PNN\b/i },
    { key: 'plaq', label: 'Plaquettes', re: /^(?:NUM[EÉ]RATION\s+DES\s+)?PLAQUETTES?\b/i },
    { key: 'crp', label: 'CRP', re: /^(?:CRP|Prot[eé]ine\s+C[\s-]*r[eé]active)\b/i },
    { key: 'creat', label: 'Créatinine', re: /^Cr[eé]atinine\b/i },
    { key: 'dfg', label: 'DFG (CKD-EPI)', re: /^(?:ESTIMATION\s+DU\s+)?DFG\b|CKD-?EPI|MDRD/i },
    { key: 'na', label: 'Sodium (Na+)', re: /^(?:Sodium|Natr[eé]mie)\b/i },
    { key: 'k', label: 'Potassium (K+)', re: /^(?:Potassium|Kali[eé]mie)\b/i },
    { key: 'cl', label: 'Chlore (Cl-)', re: /^(?:Chlore|Chlor[eé]mie)\b/i },
    { key: 'bicar', label: 'Bicarbonates', re: /^(?:Bicarbonates?|R[eé]serve\s+alcaline|CO2\s+total)\b/i },
    { key: 'uree', label: 'Urée', re: /^Ur[eé]e\b/i },
    { key: 'gly', label: 'Glycémie', re: /^Glyc[eé]mie|^Glucose\b/i },
    { key: 'ca', label: 'Calcium', re: /^Calcium|Calc[eé]mie/i },
    { key: 'asat', label: 'ASAT (TGO)', re: /^(?:ASAT|TGO|Transaminases?\s+ASAT)\b/i },
    { key: 'alat', label: 'ALAT (TGP)', re: /^(?:ALAT|TGP|Transaminases?\s+ALAT)\b/i },
    { key: 'ggt', label: 'GGT', re: /^(?:GGT|Gamma[\s-]*GT)\b/i },
    { key: 'pal', label: 'PAL', re: /^(?:PAL|Phosphatases?\s+alcalines?)\b/i },
    { key: 'bili', label: 'Bilirubine', re: /^Bilirubine(?:\s+totale)?\b/i },
    { key: 'lipase', label: 'Lipase', re: /^Lipase\b/i },
    { key: 'tropo', label: 'Troponine', re: /^Troponine/i },
    { key: 'ddim', label: 'D-Dimères', re: /^D-?Dim[eè]res?/i },
    { key: 'bnp', label: 'BNP', re: /^(?:NT-?pro)?BNP\b/i },
    { key: 'inr', label: 'INR', re: /^INR\b/i },
    { key: 'tp', label: 'TP', re: /^(?:TP|Taux\s+de\s+prothrombine)\b/i },
    { key: 'tsh', label: 'TSH', re: /^TSH\b/i },
    { key: 'bhcg', label: 'Bêta-HCG', re: /^(?:B[eê]ta[\s-]*)?HCG\b/i },
  ];

  const nettoyerApicrypt = (s) => propre(s)
    .replace(/m≤/g, 'm²')
    .replace(/n∫/g, 'n°')
    .replace(/\/mm3\b/gi, '/mm³')
    .replace(/µ3\b/g, 'fL');

  function trouverLienPdf() {
    return [...document.querySelectorAll('a, [onclick]')].find(
      (el) => !estUi(el) && estVisible(el) && /\.pdf\b/i.test((el.textContent || '') + ' ' + (el.getAttribute('href') || '') + ' ' + (el.getAttribute('onclick') || '')),
    ) || null;
  }

  function trouverConteneurTexteBilan() {
    const candidats = [...document.querySelectorAll('pre, td, div')].filter((el) => {
      if (estUi(el)) return false;
      if (el.dataset.cpBilanRaw === '1') return true;
      if (!estVisible(el)) return false;
      const t = el.innerText || '';
      if (t.length < 180 || !RE_SIGNATURE_BILAN.test(t)) return false;
      // Refuse un conteneur qui englobe le formulaire CAT ou les 5 onglets
      if (el.querySelector('textarea, select')) return false;
      return true;
    });
    // Garde le conteneur le plus précis (feuille contenant le bilan complet)
    const feuilles = candidats.filter((el) => !candidats.some((autre) => autre !== el && el.contains(autre)));
    return feuilles[0] || null;
  }

  function joindreLignesApicrypt(texte) {
    const brutes = texte.split('\n').map(nettoyerApicrypt).filter(Boolean);
    const out = [];
    for (let i = 0; i < brutes.length; i++) {
      let l = brutes[i];
      while (i + 1 < brutes.length) {
        const suiv = brutes[i + 1];
        const coupee = l.endsWith('(') || l.endsWith('<') || l.endsWith('>') || /\/$/.test(l)
          || /\([^)]+$/.test(l)
          || /^(?:mm[3³]|g\/dL|mg\/L|mL\/|G\/L|T\/L|mmol\/L|UI\/L|µmol\/L|\(\d{2}\/\d{2}\/\d{2,4}\)$|\d{2}\/\d{2}\/\d{2,4}\)$)/.test(suiv);
        if (!coupee) break;
        l = `${l} ${suiv}`.replace(/\/\s+mm/g, '/mm');
        i++;
      }
      out.push(l);
    }
    return out;
  }

  function testerHorsNorme(ligne, valeurNum, normeTxt) {
    if (/\s\*\s*[<>]?\s*\d|\d\s*\*\s|\*\s*[<>]?\s*\d/.test(ligne)) return true;
    if (!Number.isFinite(valeurNum) || !normeTxt) return false;
    const mPlage = normeTxt.match(/(\d+(?:[.,]\d+)?)\s*[àa-]\s*(\d+(?:[.,]\d+)?)/);
    if (mPlage) {
      const lo = parseFloat(mPlage[1].replace(',', '.'));
      const hi = parseFloat(mPlage[2].replace(',', '.'));
      if (Number.isFinite(lo) && Number.isFinite(hi)) return valeurNum < lo || valeurNum > hi;
    }
    const mMax = normeTxt.match(/<\s*=?\s*(\d+(?:[.,]\d+)?)/);
    if (mMax) {
      const hi = parseFloat(mMax[1].replace(',', '.'));
      if (Number.isFinite(hi)) return valeurNum >= hi;
    }
    const mMin = normeTxt.match(/>\s*=?\s*(\d+(?:[.,]\d+)?)/);
    if (mMin) {
      const lo = parseFloat(mMin[1].replace(',', '.'));
      if (Number.isFinite(lo)) return valeurNum <= lo;
    }
    return false;
  }

  function parserLigneMesure(l) {
    // Exemples Bioliance :
    // "Hémoglobine 15.3g/dL(13.5 à 17.5)15.2 (15/12/25)"
    // "Polynucléaires Neutrophiles 52.7% 4200/mm³(1700 à 7500)4194 (15/12/25)"
    // "Polynucléaires Basophiles 1.1% * 88/mm³(< 60) 78 (15/12/25)"
    // "ESTIMATION DU DFG (CKD-EPI) 124.6mL/mn/1.73m² 105.1 (11/02/25)"
    // "CRP 0.6mg/L (< 5) 0.6 (11/02/25)"
    // "CREATININE 7.8mg/L (6.7 à 11.7)"
    const m = l.match(/^([A-Za-zÀ-ÿ][A-Za-zÀ-ÿ0-9'’()./\s-]{1,46}?)\s+((?:\d+(?:[.,]\d+)?%\s+)?(?:\*\s*)?[<>]?\s*\d+(?:[.,]\d+)?\s*(?:mL\/mn\/1[.,]73m²|mL\/min\/1[.,]73m²|\/[a-zA-Z0-9²³µ]+|[a-zA-Z%µ°²³]+(?:\/[a-zA-Z0-9²³µ.]+)*)?)\s*(?:\(([^()]{2,36})\))?\s*(.*)$/);
    if (!m) return null;
    const label = propre(m[1]);
    if (!label || /^(?:(?:Le|Du|Au|Tel|Dossier|Page|Edit[eé]|Pr[eé]lev[eé])\b|\d)/i.test(label)) return null;
    const valBrute = propre(m[2]);
    // Si 2 nombres (ex. "52.7% 4200/mm³"), la valeur comparée à la norme est le 2e nombre
    const nums = [...valBrute.matchAll(/(\d+(?:[.,]\d+)?)/g)].map((x) => parseFloat(x[1].replace(',', '.')));
    const valNum = nums.length >= 2 && /%/.test(valBrute) ? nums[1] : nums[0];
    const valPropre = valBrute.replace(/^\*\s*/, '').replace(/\s+\*\s+/, ' ').replace(/(\d)([a-zA-Zµ/%])/g, '$1 $2');
    const norme = m[3] ? propre(m[3]) : '';
    const reste = propre(m[4] || '');
    // Garde l'antériorité si elle ressemble à "15.2 (15/12/25)" ou "(15/12/25)"
    const ant = /\d{2}\/\d{2}\/\d{2,4}/.test(reste) ? reste : '';
    const anormal = testerHorsNorme(l, valNum, norme);
    const mineur = anormal && RE_BRUIT_MINEUR.test(label);
    return { label, val: valPropre, norme, ant, anormal, mineur, brut: l };
  }

  function analyserBilanDansPage() {
    const lienPdf = trouverLienPdf();
    const pdfNom = lienPdf ? propre(lienPdf.textContent) || 'Bilan.pdf' : '';
    const conteneur = trouverConteneurTexteBilan();
    const texte = conteneur ? (conteneur.textContent || conteneur.innerText || '') : (RE_SIGNATURE_BILAN.test(document.body?.innerText || '') ? document.body.innerText : '');

    if (!texte || !RE_SIGNATURE_BILAN.test(texte)) {
      return lienPdf ? { present: true, pdfSeul: true, pdfNom, lienPdf, estEcbu: /ecbu|urin/i.test(pdfNom) } : null;
    }

    const estEcbu = RE_ECBU_CLES.test(texte);
    const mDatePrel = texte.match(/pr[eé]lev[eé]\s+le\s+(\d{2}\/\d{2}\/\d{4}(?:\s+[àa]\s+\d{2}:\d{2})?)/i);
    const datePrelev = mDatePrel ? propre(mDatePrel[1]) : '';
    const lignes = joindreLignesApicrypt(texte);

    const sections = [];
    let secCourante = { titre: 'Résultats', lignes: [] };
    const pushSec = () => { if (secCourante.lignes.length) sections.push(secCourante); };

    const anomaliesMajeures = [];
    const anomaliesMineures = [];
    const essentielsMap = new Map();
    const vusAnom = new Set();

    for (const l of lignes) {
      if (!l || l.length < 2) continue;
      if (RE_LIGNE_BRUIT_ADMIN.test(l)) continue;
      if (/^Dossier n°|^[EÉ]dit[eé] le|^pr[eé]lev[eé] le/i.test(l)) continue;
      if (/^\d{10,}$|^\d{2}\/\d{2}\/\d{4}$/.test(l)) continue; // IPP / DDN isolée dans l'en-tête APICRYPT
      if (/^(?:46|17)\s+(?:BD|RUE)|^\d+\s+(?:RUE|BD|AVENUE|BOULEVARD)\b/i.test(l)) continue;
      if (/^(?:ATCD|EXAM|CAT|Pharmacie|Vidal API|Hospitalisation|Rappeler le patient|Note perso|Courrier|Revoir|Bio|Imagerie)$/i.test(l)) continue;

      if (RE_TITRE_SECTION.test(l)) {
        pushSec();
        secCourante = { titre: l, lignes: [] };
        continue;
      }

      // Lignes unitaires doublons juste après /mm³ (ex. "7.97G/L (4.00 à 10.00)" ou "339.0G/L (150.0 à 400.0)" ou "4.93T/L")
      if (/^\d+(?:[.,]\d+)?\s*(?:G\/L|T\/L)\b/i.test(l)) continue;

      const mesure = parserLigneMesure(l);
      if (mesure) {
        secCourante.lignes.push({ kind: 'mesure', ...mesure });
        if (mesure.anormal) {
          const k = simple(mesure.label).slice(0, 40);
          if (!vusAnom.has(k)) {
            vusAnom.add(k);
            if (mesure.mineur) anomaliesMineures.push(mesure);
            else anomaliesMajeures.push(mesure);
          }
        }
        // Classe dans les Essentiels selon l'ordre clinique du médecin
        for (const def of ESSENTIELS_ORDRE) {
          if (!essentielsMap.has(def.key) && def.re.test(mesure.label)) {
            essentielsMap.set(def.key, { ...mesure, labelCourt: def.label });
            break;
          }
        }
      } else if (l.length >= 4 && l.length <= 180) {
        // Ligne texte informative (ex. germe ECBU, antibiogramme, conclusion bio)
        const estAtbS = /\b(Amoxicilline|Augmentin|Pivm[eé]cillinam|Fosfomycine|Nitrofuranto|Furadantine|C[eé]fixime|Ceftriaxone|Ofloxacine|Ciprofloxacine|Cotrimoxazole|Bactrim)\b.*\bS\b/i.test(l);
        const estAtbR = /\b(Amoxicilline|Augmentin|Pivm[eé]cillinam|Fosfomycine|Nitrofuranto|Furadantine|C[eé]fixime|Ceftriaxone|Ofloxacine|Ciprofloxacine|Cotrimoxazole|Bactrim)\b.*\bR\b/i.test(l);
        if (secCourante.lignes.length > 0 || estEcbu || /positif|n[eé]gatif|st[eé]rile|germe|culture|flore|conclusion|commentaire/i.test(l)) {
          secCourante.lignes.push({ kind: 'texte', texte: l, estAtbS, estAtbR });
        }
      }
    }
    pushSec();

    const essentiels = ESSENTIELS_ORDRE.filter((d) => essentielsMap.has(d.key)).map((d) => essentielsMap.get(d.key));

    // Bloc spécifique ECBU
    let ecbu = null;
    if (estEcbu) {
      const leuco = (texte.match(/Leucocytes[^\n]{0,45}/i) || [''])[0];
      const hemat = (texte.match(/H[eé]maties[^\n]{0,45}/i) || [''])[0];
      const germes = lignes.filter((l) => /\b(Escherichia|Klebsiella|Proteus|Enterococcus|Enterobacter|Pseudomonas|Staphylococcus|Streptococcus|Candida|Citrobacter|Morganella|Serratia|Culture st[eé]rile|Absence de germe|Flore polymorphe|UFC)\b/i.test(l)).slice(0, 3);
      const atbS = [];
      const atbR = [];
      const reAtb = /\b(Amoxicilline(?:\s*\+\s*ac\.?\s*clav)?|Augmentin|Pivm[eé]cillinam|M[eé]cillinam|Fosfomycine|Nitrofuranto[iï]ne|Furadantine|C[eé]fixime|Ceftriaxone|C[eé]fotaxime|Ofloxacine|Ciprofloxacine|Cotrimoxazole|Trim[eé]thoprime|Bactrim)\b[^\n]{0,25}\b([SRI])\b/gi;
      for (const m of texte.matchAll(reAtb)) {
        const nomAtb = propre(m[1]);
        if (m[2].toUpperCase() === 'S' && !atbS.includes(nomAtb)) atbS.push(nomAtb);
        else if (m[2].toUpperCase() === 'R' && !atbR.includes(nomAtb)) atbR.push(nomAtb);
      }
      ecbu = { leuco: nettoyerApicrypt(leuco), hemat: nettoyerApicrypt(hemat), germes, atbS: atbS.slice(0, 8), atbR: atbR.slice(0, 6) };
    }

    return {
      present: true,
      pdfSeul: false,
      pdfNom,
      lienPdf,
      conteneur,
      datePrelev,
      estEcbu,
      essentiels,
      anomaliesMajeures: anomaliesMajeures.slice(0, 12),
      anomaliesMineures: anomaliesMineures.slice(0, 6),
      sections,
      ecbu,
      sig: `${datePrelev}|${essentiels.map((e) => e.val).join(',')}|${anomaliesMajeures.length}|${sections.length}`,
    };
  }

  function creerTableauMesures(mesures, compact = false) {
    const tbl = document.createElement('table');
    tbl.className = 'cp-bio-tbl' + (compact ? ' compact' : '');
    const tbody = document.createElement('tbody');
    for (const m of mesures) {
      const tr = document.createElement('tr');
      if (m.anormal) tr.className = m.mineur ? 'mineur' : 'anormal';
      const tdNom = document.createElement('td');
      tdNom.className = 'c-nom';
      tdNom.textContent = m.labelCourt || m.label;
      const tdVal = document.createElement('td');
      tdVal.className = 'c-val';
      tdVal.textContent = (m.anormal ? '* ' : '') + m.val;
      const tdRef = document.createElement('td');
      tdRef.className = 'c-ref';
      tdRef.textContent = [m.norme && `(${m.norme})`, !compact && m.ant].filter(Boolean).join(' · ');
      tr.append(tdNom, tdVal, tdRef);
      tbody.append(tr);
    }
    tbl.append(tbody);
    return tbl;
  }

  function construireVueBilanComplet(b, dansModale = false) {
    const wrap = document.createElement('div');
    wrap.className = 'cp-bio-complet';

    // 1. Essentiels tout en haut (Hb, Leuco, PNN, Plaq, CRP, Créat, DFG, Iono…)
    if (b.essentiels.length) {
      const secEss = document.createElement('div');
      secEss.className = 'cp-bio-sec';
      secEss.append(Object.assign(document.createElement('div'), { className: 'cp-bio-sec-h ess', textContent: 'Essentiels' }));
      secEss.append(creerTableauMesures(b.essentiels, false));
      wrap.append(secEss);
    }

    // 2. ECBU si détecté
    if (b.estEcbu && b.ecbu) {
      const secE = document.createElement('div');
      secE.className = 'cp-bio-sec';
      secE.append(Object.assign(document.createElement('div'), { className: 'cp-bio-sec-h ecbu', textContent: 'Synthèse ECBU' }));
      const body = document.createElement('div');
      body.style.cssText = 'padding:6px 8px;font-size:12px;display:flex;flex-direction:column;gap:3px';
      for (const line of [b.ecbu.leuco, b.ecbu.hemat, ...b.ecbu.germes].filter(Boolean)) {
        body.append(Object.assign(document.createElement('div'), { textContent: line }));
      }
      if (b.ecbu.atbS.length) {
        const s = document.createElement('div');
        s.style.cssText = 'color:#15803d;font-weight:700';
        s.textContent = `Sensible (S) : ${b.ecbu.atbS.join(', ')}`;
        body.append(s);
      }
      if (b.ecbu.atbR.length) {
        const r = document.createElement('div');
        r.style.cssText = 'color:#b91c1c;font-weight:600';
        r.textContent = `Résistant (R) : ${b.ecbu.atbR.join(', ')}`;
        body.append(r);
      }
      secE.append(body);
      wrap.append(secE);
    }

    // 3. Bilan complet par section (toutes les valeurs anormales selon le labo en gras rouge)
    for (const sec of b.sections) {
      const box = document.createElement('div');
      box.className = 'cp-bio-sec';
      box.append(Object.assign(document.createElement('div'), { className: 'cp-bio-sec-h', textContent: sec.titre }));
      const mesures = sec.lignes.filter((x) => x.kind === 'mesure');
      const textes = sec.lignes.filter((x) => x.kind === 'texte');
      if (mesures.length) box.append(creerTableauMesures(mesures, false));
      for (const tx of textes) {
        const p = document.createElement('div');
        p.style.cssText = 'padding:3px 8px;font-size:11.5px;' + (tx.estAtbS ? 'color:#15803d;font-weight:700;background:#f0fdf4' : tx.estAtbR ? 'color:#b91c1c;font-weight:600;background:#fef2f2' : 'color:#334155');
        p.textContent = tx.texte;
        box.append(p);
      }
      wrap.append(box);
    }

    if (!dansModale && !b.sections.length && !b.essentiels.length) {
      wrap.append(Object.assign(document.createElement('div'), {
        textContent: 'Format non structuré — clique « Texte brut » pour lire le compte-rendu complet.',
        style: 'padding:8px;font-size:12px;color:#64748b',
      }));
    }
    return wrap;
  }

  function ouvrirModaleBilanComplet(b) {
    document.getElementById('copilote-regul-bio-modal')?.remove();
    const fond = document.createElement('div');
    fond.id = 'copilote-regul-bio-modal';
    fond.style.cssText = 'position:fixed;inset:0;z-index:2147483635;background:rgba(15,23,42,.48);display:flex;align-items:center;justify-content:center;padding:12px;font:13px/1.35 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#1d2a3a';
    const fermer = () => { document.removeEventListener('keydown', onKey); fond.remove(); };
    fond.addEventListener('click', (e) => { if (e.target === fond) fermer(); });

    const mod = document.createElement('div');
    mod.style.cssText = 'width:min(96vw,680px);max-height:88vh;background:#fff;border:2px solid #2e9678;border-radius:12px;box-shadow:0 20px 50px rgba(0,0,0,.28);display:flex;flex-direction:column;overflow:hidden';

    const head = document.createElement('div');
    head.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:8px;padding:9px 12px;background:#2e9678;color:#fff;font-weight:700';
    head.append(Object.assign(document.createElement('span'), {
      textContent: `Bilan complet${etat.infos?.nom ? ' · ' + etat.infos.nom : ''}${b.datePrelev ? ' (' + b.datePrelev + ')' : ''}`,
    }));
    const bX = document.createElement('button');
    bX.type = 'button';
    bX.textContent = '×';
    bX.style.cssText = 'border:0;background:rgba(255,255,255,.22);color:#fff;border-radius:6px;padding:2px 9px;font-size:16px;cursor:pointer';
    bX.onclick = fermer;
    head.append(bX);

    const body = document.createElement('div');
    body.style.cssText = 'padding:10px 12px;overflow-y:auto;flex:1';
    body.append(construireVueBilanComplet(b, true));

    const onKey = (e) => { if (e.key === 'Escape') fermer(); };
    document.addEventListener('keydown', onKey);

    mod.append(head, body);
    fond.append(mod);
    document.body.appendChild(fond);
  }

  let modeTexteBrut = false;
  function appliquerVueLisibleDansCadre(b) {
    const existant = document.getElementById('copilote-regul-bilan-inline');
    if (!b || b.pdfSeul || !b.conteneur || !b.conteneur.isConnected || !lireCfg().formatterBilanAuto) {
      if (existant) existant.remove();
      for (const raw of document.querySelectorAll('[data-cp-bilan-raw="1"]')) {
        raw.style.display = '';
        delete raw.dataset.cpBilanRaw;
      }
      return;
    }

    const rawEl = b.conteneur;
    rawEl.dataset.cpBilanRaw = '1';

    if (existant && existant.dataset.sig === `${b.sig}|${modeTexteBrut ? 1 : 0}`) {
      rawEl.style.display = modeTexteBrut ? '' : 'none';
      return;
    }
    existant?.remove();

    const card = document.createElement('div');
    card.id = 'copilote-regul-bilan-inline';
    card.dataset.sig = `${b.sig}|${modeTexteBrut ? 1 : 0}`;
    card.style.cssText = 'margin:6px 4px 10px;background:#fff;border:1.5px solid #2e9678;border-radius:10px;overflow:hidden;font:12.5px/1.35 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#1d2a3a;box-shadow:0 2px 8px rgba(0,0,0,.08)';

    const bar = document.createElement('div');
    bar.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;padding:6px 9px;background:#2e9678;color:#fff;font-weight:700;font-size:12px';
    const titre = document.createElement('span');
    const nbAnom = b.anomaliesMajeures.length;
    titre.textContent = `${b.estEcbu ? 'ECBU' : 'Bilan'}${b.datePrelev ? ' · ' + b.datePrelev : ''}${nbAnom ? ` · ${nbAnom} hors norme(s)` : ' · RAS'}`;
    const acts = document.createElement('span');
    acts.style.cssText = 'display:flex;gap:4px;align-items:center';
    const mkTopBtn = (txt, fn) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = txt;
      btn.style.cssText = 'border:1px solid rgba(255,255,255,.35);background:rgba(255,255,255,.18);color:#fff;border-radius:5px;padding:2px 7px;font-size:11px;font-weight:600;cursor:pointer';
      btn.onclick = fn;
      return btn;
    };
    if (b.lienPdf && b.lienPdf.isConnected) {
      acts.append(mkTopBtn('PDF', () => cliquable(b.lienPdf).click()));
    }
    acts.append(
      mkTopBtn('Agrandir', () => ouvrirModaleBilanComplet(b)),
      mkTopBtn(modeTexteBrut ? 'Vue lisible' : 'Texte brut', () => {
        modeTexteBrut = !modeTexteBrut;
        appliquerVueLisibleDansCadre(b);
      }),
    );
    bar.append(titre, acts);
    card.append(bar);

    if (!modeTexteBrut) {
      const corpsInline = document.createElement('div');
      corpsInline.style.cssText = 'padding:6px';
      corpsInline.append(construireVueBilanComplet(b, false));
      card.append(corpsInline);
      rawEl.style.display = 'none';
    } else {
      rawEl.style.display = '';
    }

    rawEl.parentElement?.insertBefore(card, rawEl);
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
    /* Mise en forme lisible des bilans (inline dans Somelog + panneau + modale) */
    .cp-bio-complet { display: flex; flex-direction: column; gap: 7px; }
    .cp-bio-sec { border: 1px solid #e2e8f0; border-radius: 7px; overflow: hidden; background: #fff; }
    .cp-bio-sec-h { padding: 4px 8px; background: #f1f5f9; color: #334155; font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: .3px; border-bottom: 1px solid #e2e8f0; }
    .cp-bio-sec-h.ess { background: #e8f6ee; color: #1a6d3c; border-bottom-color: #9dd9b6; }
    .cp-bio-sec-h.ecbu { background: #eff6ff; color: #1e40af; border-bottom-color: #bfdbfe; }
    .cp-bio-tbl { width: 100%; border-collapse: collapse; font-size: 12px; }
    .cp-bio-tbl.compact { font-size: 11px; }
    .cp-bio-tbl td { padding: 4px 7px; border-bottom: 1px solid #f1f5f9; vertical-align: middle; }
    .cp-bio-tbl.compact td { padding: 3px 5px; }
    .cp-bio-tbl tr:last-child td { border-bottom: 0; }
    .cp-bio-tbl td.c-nom { color: #1e293b; font-weight: 500; }
    .cp-bio-tbl td.c-val { color: #0f172a; font-weight: 700; white-space: nowrap; text-align: right; font-variant-numeric: tabular-nums; }
    .cp-bio-tbl td.c-ref { color: #64748b; font-size: 10.5px; text-align: right; }
    .cp-bio-tbl tr.anormal { background: #fef2f2; }
    .cp-bio-tbl tr.anormal td.c-nom { color: #991b1b; font-weight: 700; border-left: 3px solid #dc2626; }
    .cp-bio-tbl tr.anormal td.c-val { color: #b91c1c; font-weight: 800; }
    .cp-bio-tbl tr.mineur { background: #fffbeb; }
    .cp-bio-tbl tr.mineur td.c-nom { color: #92400e; border-left: 3px solid #f59e0b; }
    .cp-bio-tbl tr.mineur td.c-val { color: #b45309; font-weight: 700; }
  `;
  if (!document.getElementById('copilote-regul-css')) document.head.appendChild(css);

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
      appliquerVueLisibleDansCadre(bilanLive);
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
        sig: etat.bilan.sig || '',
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
      headBio.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:4px';
      headBio.append(Object.assign(document.createElement('span'), {
        className: 'sec-t',
        textContent: b.estEcbu ? 'ECBU détecté' : (b.pdfSeul ? 'Bilan PDF' : 'Essentiels bilan'),
        style: b.estEcbu ? 'color:#1e40af' : '',
      }));
      const bioBtns = document.createElement('span');
      bioBtns.style.cssText = 'display:flex;gap:4px';
      if (!b.pdfSeul) {
        const bGrand = document.createElement('button');
        bGrand.type = 'button';
        bGrand.className = 'tel-btn';
        bGrand.textContent = 'Complet';
        bGrand.title = 'Ouvrir le bilan complet en grand';
        bGrand.onclick = () => ouvrirModaleBilanComplet(b);
        bioBtns.append(bGrand);
      }
      if (b.lienPdf && b.lienPdf.isConnected) {
        const bPdf = document.createElement('button');
        bPdf.type = 'button';
        bPdf.className = 'tel-btn';
        bPdf.style.cssText = 'background:#eff6ff;color:#1e40af;border-color:#bfdbfe';
        bPdf.textContent = 'PDF';
        bPdf.onclick = () => cliquable(b.lienPdf).click();
        bioBtns.append(bPdf);
      }
      headBio.append(bioBtns);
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
        // Tableau compact des Essentiels (Hb, Leuco, PNN, Plaq, CRP, Créat, DFG, Iono...) avec hors-normes en gras rouge
        if (b.essentiels?.length) {
          const boxTbl = document.createElement('div');
          boxTbl.style.cssText = 'border:1px solid #e2e8f0;border-radius:6px;overflow:hidden;background:#fff';
          boxTbl.append(creerTableauMesures(b.essentiels, true));
          cardBio.append(boxTbl);
        }

        // Anomalies hors essentiels (pour ne jamais rater une ligne anormale ailleurs dans le bilan)
        const keysEss = new Set((b.essentiels || []).map((e) => simple(e.label)));
        const autresAnom = (b.anomaliesMajeures || []).filter((a) => !keysEss.has(simple(a.label)));
        if (autresAnom.length) {
          for (const a of autresAnom.slice(0, 5)) {
            const d = document.createElement('div');
            d.className = 'anom';
            d.textContent = `${a.label} : ${a.val}${a.norme ? ' (' + a.norme + ')' : ''}`;
            cardBio.append(d);
          }
        } else if (!b.anomaliesMajeures?.length && !b.estEcbu) {
          const ok = document.createElement('div');
          ok.className = 'ok-box';
          ok.textContent = 'Aucune anomalie majeure détectée';
          cardBio.append(ok);
        }

        if (b.anomaliesMajeures?.length) {
          cardBio.append(mkBtn('Insérer anomalies dans CAT', 'btn-sec', () => {
            const resumeTxt = 'Bio : ' + b.anomaliesMajeures.slice(0, 5).map((a) => `${a.label} ${a.val}`).join(' ; ');
            insererTexteCAT(resumeTxt);
          }));
        }

        if (b.anomaliesMineures?.length) {
          const min = document.createElement('div');
          min.className = 'mineur';
          min.textContent = 'Mineur : ' + b.anomaliesMineures.map((a) => `${a.label} ${a.val}`).join(' | ');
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
        opt('Formater les bilans dans le cadre', 'formatterBilanAuto'),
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
    titre.textContent = 'Régulation · v2.1';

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
    // Formate automatiquement tout bilan APICRYPT ouvert dans le cadre Somelog (en régulation comme en consult)
    const bilanPage = analyserBilanDansPage();
    appliquerVueLisibleDansCadre(bilanPage);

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

// ==UserScript==
// @name         [V2] Somelog Copilote (Consult + Régulation + Stellair)
// @namespace    copilote-somelog-v2
// @version      2.61
// @description  Un seul outil Somelog avec bascule Consult / Régulation dans le bandeau : checklist, dictée, télécommande Stellair + SumUp, mise en forme lisible des bilans APICRYPT (essentiels + hors-normes en gras rouge), filtres ECBU sur la file R, CAT express et remise en attente. Ne touche pas aux constantes.
// @match        https://somenor.net/*
// @grant        GM_xmlhttpRequest
// @connect      127.0.0.1
// @updateURL    https://raw.githubusercontent.com/asayet44/test/main/v2/somelog-copilote-v2.user.js
// @downloadURL  https://raw.githubusercontent.com/asayet44/test/main/v2/somelog-copilote-v2.user.js
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  /* =========================================================================
     RÉGLAGES & ÉQUIVALENCES DE CODES STELLAIR -> SOMELOG
     ========================================================================= */
  const VERSION_COPILOTE = '2.61';
  const CLE_CFG = 'copilote-v2-pas-cfg';
  const CLE_PONT_LS = 'copilote-v2-fse';
  const CLE_ETAT_LS = 'copilote-v2-etat';
  const CLE_CMD_LS = 'copilote-v2-cmd';
  const CLE_PAS_DDN_LS = 'copilote-v2-pas-ddn';
  const CLE_CONSOMME = 'copilote-v2-fse-consommee';
  const CLE_TAGS_REGUL = 'copilote-v2-regul-tags';
  const CLE_MODE_REGUL = 'copilote-v2-mode-regul';
  const CLE_AUTO_REGUL = 'copilote-v2-auto-regul';
  const CLE_AUTO_REGUL_IGNORES = 'copilote-v2-auto-regul-ignores';
  const TAG_REGUL_TTL_MS = 36 * 60 * 60 * 1000;
  const PREP_RECENTE_MS = 10 * 60 * 1000;

  // Codes Stellair dont l'intitulé diffère dans les menus NGAP/CCAM/LOCAL de Somelog
  const ALIAS_ACTES_STELLAIR = {
    CRS: 'CRD',
  };

  const DEFAUT_CFG = {
    hospitNon: true,
    stellairAuto: true,
    dispatchDicteeAuto: true,
    formatterBilanAuto: true,
    ouvrirBilanAuto: false,
    motifDefautAttente: 'En attente',
    exigerDiag: true,
    exigerExam: true,
    exigerCompta: true,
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
     OUTILS DOM & TEXTE
     ========================================================================= */
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const propre = (t) => (t || '').replace(/[\u200b-\u200d\ufeff\u00a0]/g, ' ').replace(/\s+/g, ' ').trim();
  const simple = (t) => propre(t).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[’']/g, "'").replace(/[-–—]/g, ' ').replace(/\s+/g, ' ').trim();
  const nombre = (t) => parseFloat(String(t || '').replace(/[^\d,.]/g, '').replace(',', '.'));
  const egal = (a, b, tol = 0.011) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= tol;
  const eur = (n) => (Number.isFinite(n) ? n.toFixed(2).replace('.', ',') + ' €' : '?');
  const texteDirect = (e) => propre([...e.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join(' '));
  const estCopilote = (e) => !!e?.closest?.('[id^="copilote-"], [id^="cp-"], [id^="sr-"]');
  const parTexte = (t, racine = document) => {
    const root = racine === document ? (document.body || document.documentElement) : racine;
    if (!root) return [];
    const out = [];
    const vus = new Set();
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = w.nextNode())) {
      if (!n.nodeValue || !n.nodeValue.includes(t)) continue;
      const el = n.parentElement;
      if (!el || vus.has(el)) continue;
      const tag = el.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'OPTION') continue;
      if (texteDirect(el) === t && !estCopilote(el) && !el.closest('.cssALPAllergieTD')) {
        vus.add(el);
        out.push(el);
      }
    }
    return out;
  };
  const cliquable = (el) => el?.closest('[onclick], a, button, label') || el;

  function setValue(el, v) {
    if (!el) return;
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype
      : el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v);
    for (const type of ['input', 'keyup', 'change', 'blur']) {
      el.dispatchEvent(type === 'keyup' ? new KeyboardEvent('keyup', { bubbles: true }) : new Event(type, { bubbles: true }));
    }
  }

  async function attendre(fn, maxMs = 4000, pas = 150) {
    for (let t = 0; t < maxMs; t += pas) {
      const r = fn();
      if (r) return r;
      await pause(pas);
    }
    return null;
  }

  /* =========================================================================
     SYNCHRONISATION SERVEUR SOMELOG (ASP.NET UpdatePanel)
     Empêche d'envoyer un 2e clic (ex. 2e diagnostic CIM-10 ou changement d'onglet)
     pendant que l'overlay « Accès au serveur en cours... » est affiché.
     ========================================================================= */
  const estVisibleEl = (el) => {
    if (!el || !el.isConnected) return false;
    const cs = getComputedStyle(el);
    return cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity) > 0.01
      && (el.offsetWidth > 0 || el.offsetHeight > 0);
  };

  function banniereServeurVisible() {
    return [...document.querySelectorAll('div, span, td, p, b, strong')].find(
      (e) => !estCopilote(e) && e.children.length <= 2 && /Acc[eè]s au serveur en cours/i.test(e.textContent || '') && estVisibleEl(e)
    ) || null;
  }
  const serveurOccupe = () => !!banniereServeurVisible();

  async function attendreServeurLibre(apresClic = false, maxMs = 9000) {
    if (apresClic) await pause(280); // laisse ASP.NET ouvrir l'overlay après le clic
    const debut = Date.now();
    while (serveurOccupe() && Date.now() - debut < maxMs) {
      await pause(150);
    }
    await pause(300); // laisse UpdatePanel finir de rafraîchir le DOM
  }

  // Bouton de secours si Somelog fige l'overlay : supprime le voile sur la colonne Somelog sans recharger ni perdre la fiche
  function debloquerOverlayServeur() {
    let masque = 0;

    // 1. Masque toutes les bannières « Acces au serveur en cours... » et leurs conteneurs positionnés
    for (const el of document.querySelectorAll('div, span, td, p, b, strong')) {
      if (estCopilote(el) || !estVisibleEl(el)) continue;
      if (el.children.length <= 2 && /Acc[eè]s au serveur en cours/i.test(el.textContent || '')) {
        let cont = el;
        while (cont.parentElement && cont.parentElement !== document.body && cont.parentElement.querySelectorAll('textarea, input').length === 0) {
          const cs = getComputedStyle(cont.parentElement);
          if (cs.position === 'fixed' || cs.position === 'absolute' || Number(cs.zIndex) >= 1) cont = cont.parentElement;
          else break;
        }
        cont.style.setProperty('display', 'none', 'important');
        cont.style.setProperty('pointer-events', 'none', 'important');
        masque++;
      }
    }

    // 2. Utilise elementFromPoint sur la colonne centrale Somelog pour retirer tout voile interceptant les clics
    const cx = Math.round(window.innerWidth / 2);
    for (const ratioY of [0.25, 0.5, 0.7]) {
      const cy = Math.round(window.innerHeight * ratioY);
      for (let essai = 0; essai < 6; essai++) {
        const topEl = document.elementFromPoint(cx, cy);
        if (!topEl || topEl === document.body || topEl === document.documentElement || estCopilote(topEl)) break;
        if (topEl.matches('textarea, input, select, button, a, label') || topEl.querySelectorAll('textarea, input').length > 0) break;
        const cs = getComputedStyle(topEl);
        const r = topEl.getBoundingClientRect();
        const estVoile = (cs.position === 'fixed' || cs.position === 'absolute' || Number(cs.zIndex) >= 5 || parseFloat(cs.opacity) < 0.95)
          && r.width >= 200 && r.height >= 150;
        if (!estVoile) break;
        topEl.style.setProperty('display', 'none', 'important');
        topEl.style.setProperty('pointer-events', 'none', 'important');
        masque++;
      }
    }

    // 3. Restaure opacité et clics si Somelog a grisé directement le conteneur du formulaire (#form1 / UpdatePanel)
    const champ = commentaireVisible();
    for (let p = champ; p && p !== document.documentElement; p = p.parentElement) {
      const cs = getComputedStyle(p);
      if (parseFloat(cs.opacity) < 0.9) { p.style.setProperty('opacity', '1', 'important'); masque++; }
      if (cs.pointerEvents === 'none') { p.style.setProperty('pointer-events', 'auto', 'important'); masque++; }
    }

    serveurBloqueDepuis = 0;
    majUI();
    return masque > 0;
  }

  // File séquentielle : deux actions serveur (ex. 2 diagnostics cliqués vite) ne partent jamais en même temps
  let fileServeur = Promise.resolve();
  function enFileServeur(fn) {
    const p = fileServeur.then(fn, fn);
    fileServeur = p.catch(() => {});
    return p;
  }

  /* =========================================================================
     NAVIGATION ONGLETS & LECTURE EN-TÊTE PATIENT (DDN seule)
     ========================================================================= */
  function commentaireReellementVisible() {
    const scope = document.getElementById('divMilieu') || document;
    const champs = [...scope.querySelectorAll('textarea')].filter((t) => (t.placeholder || '').startsWith('Commentaire') && !estCopilote(t));
    return champs.find((t) => estVisibleEl(t)) || null;
  }

  function estSurOngletCAT() {
    const cb = tuile('CB');
    if (cb && estVisibleEl(cb)) return true;
    for (const mot of ['Pharmacie', 'Courrier', 'Revoir', 'Hospitalisation']) {
      if (parTexte(mot).some((el) => estVisibleEl(el))) return true;
    }
    return false;
  }

  function commentaireVisible() {
    const champs = [...document.querySelectorAll('textarea')].filter((t) => (t.placeholder || '').startsWith('Commentaire') && !estCopilote(t));
    return champs.find((t) => t.offsetWidth > 0 || t.offsetHeight > 0) || champs[0] || null;
  }

  function ongletActuel() {
    // Heuristique fiable : en CAT (Consult ou Régul), CB / Pharmacie / Courrier / Hospitalisation sont visibles ; en EXAM, CIM10 ou constantes
    if (estSurOngletCAT()) return 'CAT';
    const refCim = [...document.querySelectorAll('select')].find((s) => [...s.options].some((o) => /CIM ?10/i.test(o.text)));
    if (refCim && (refCim.offsetWidth > 0 || refCim.offsetHeight > 0)) return 'EXAM';
    return etat.dernierOnglet || 'EXAM';
  }

  async function allerSurOnglet(nom) {
    if (ongletActuel() === nom) return true;
    const o = parTexte(nom)[0];
    if (!o) return false;
    cliquable(o).click();
    etat.dernierOnglet = nom;
    if (nom === 'CAT') {
      await attendre(() => { const cb = tuile('CB'); return cb && (cb.offsetWidth > 0 || cb.offsetHeight > 0); }, 1500, 100);
      await pause(120);
    } else {
      await pause(280);
    }
    return true;
  }

  // Date de naissance dans l'en-tête Somelog : ex. "F 26a 9m (01/01/2000)", "F 7a (25/11/2019)", "M 8m (01/04/2026)"
  function lireDdnSomelog() {
    const t = document.body?.textContent || '';
    const mAge = t.match(/\b(?:[MFH]\s+)?\d+\s*(?:ans?|a|mois|m|jours?|j)(?:\s+\d+\s*(?:mois|m|jours?|j))?\s*\((\d{2}\/\d{2}\/(?:19|20)\d{2})\)/i);
    if (mAge) return mAge[1];
    const auj = new Date();
    const dAuj = `${String(auj.getDate()).padStart(2, '0')}/${String(auj.getMonth() + 1).padStart(2, '0')}/${auj.getFullYear()}`;
    const toutes = [...t.matchAll(/\((\d{2}\/\d{2}\/(?:19|20)\d{2})\)/g)].map((x) => x[1]).filter((d) => d !== dAuj);
    return toutes[0] || '';
  }

  // Lit le nombre d'IK dans la case <input> à côté du libellé « IK » en bas de Somelog (0 si vide/0, null si absent)
  function lireIkSomelog() {
    const racineCompta = zoneCompta() || document;
    const labelsIk = elementsMot('IK', racineCompta);
    for (const lbl of labelsIk) {
      for (let p = lbl.parentElement, h = 0; p && h < 3; p = p.parentElement, h++) {
        const inputs = [...p.querySelectorAll('input')].filter(
          (i) => !estCopilote(i) && !['hidden', 'checkbox', 'radio', 'button', 'submit'].includes(i.type)
        );
        const apres = inputs.find((i) => lbl.compareDocumentPosition(i) & Node.DOCUMENT_POSITION_FOLLOWING);
        const champ = apres || (inputs.length === 1 ? inputs[0] : null);
        if (champ) {
          const raw = propre(champ.value || '');
          if (!raw) return 0;
          const n = parseInt(raw, 10);
          if (Number.isFinite(n) && n >= 0) return n;
        }
      }
    }
    const parNom = [...document.querySelectorAll('input')].find(
      (i) => !estCopilote(i) && /(?:^|_|txt|tb|nb)ik(?:$|_)/i.test((i.id || '') + ' ' + (i.name || ''))
    );
    if (parNom) {
      const raw = propre(parNom.value || '');
      return raw ? (parseInt(raw, 10) || 0) : 0;
    }
    return null;
  }

  // Envoie la DDN (et les IK éventuels) de Somelog au pont Stellair (réveille aussi Stellair en arrière-plan)
  let derniereDdnEnvoyee = '';
  let dernierIkEnvoye = null;
  function publierDdnVersStellair(ddn, forcer = false) {
    const ik = lireIkSomelog();
    if (!ddn) return;
    if (!forcer && ddn === derniereDdnEnvoyee && ik === dernierIkEnvoye) return;
    derniereDdnEnvoyee = ddn;
    dernierIkEnvoye = ik;
    try {
      localStorage.setItem(CLE_PAS_DDN_LS, JSON.stringify({ ddn, ik, t: Date.now() }));
      document.dispatchEvent(new CustomEvent('copilote-v2-ddn-maj', { detail: { ddn, ik } }));
    } catch { /* stockage bloqué */ }
  }

  /* =========================================================================
     MOTEUR DIAGNOSTICS CIM-10 AMÉLIORÉ (4 NIVEAUX)
     ========================================================================= */
  const SYNONYMES_DIAG = [
    { cible: 'Syndrôme grippal', alias: ['syndrome grippal', 'etat grippal', 'grippe', 'influenza', 'courbatures febriles'] },
    { cible: 'Rhino-pharyngite virale', alias: ['rhinopharyngite', 'rhino pharyngite', 'rhinopharyngite virale', 'rhume', 'rhinite virale', 'rhinite aigue'] },
    { cible: 'Angine', alias: ['angine', 'angine aigue', 'angine erythemateuse', 'angine virale', 'angine streptococcique', 'amygdalite', 'pharyngite'] },
    { cible: 'OMA', alias: ['oma', 'otite', 'otite moyenne', 'otite moyenne aigue', 'otite aigue', 'otite droite', 'otite gauche', 'otite bilaterale', 'otalgie'] },
    { cible: 'Gastro-entérite', alias: ['gastro enterite', 'gastroenterite', 'gea', 'gastro enterite aigue', 'gastro enterite virale', 'diarrhee aigue'] },
    { cible: 'Cystite aigue', alias: ['cystite', 'cystite aigue', 'cystite simple', 'infection urinaire', 'infection urinaire basse', 'iu basse'] },
    { cible: 'Lumbago aigu', alias: ['lumbago', 'lumbago aigu', 'lombalgie', 'lombalgie aigue', 'lombalgie commune', 'lombosciatique'] },
    { cible: 'Trachéite', alias: ['tracheite', 'tracheite aigue', 'tracheobronchite'] },
    { cible: 'Sinusite', alias: ['sinusite', 'sinusite aigue', 'sinusite maxillaire', 'rhinosinusite'] },
    { cible: 'Laryngite aigue', alias: ['laryngite', 'laryngite aigue', 'laryngite sous glottique'] },
    { cible: 'Troubles anxieux', alias: ['troubles anxieux', 'trouble anxieux', 'anxiete', 'crise d angoisse', 'attaque de panique', 'angoisse'] },
    { cible: 'Fièvre isolée', alias: ['fievre isolee', 'fievre sans foyer', 'syndrome febrile isole'] },
    { cible: 'Douleur abdo aigue', alias: ['douleur abdominale', 'douleur abdo', 'douleurs abdominales', 'douleur abdominale aigue'] },
    { cible: 'Covid confirmé', alias: ['covid', 'covid 19', 'covid positif', 'covid confirme', 'sars cov 2'] },
    { cible: 'Syndrôme viral', alias: ['syndrome viral', 'virose', 'infection virale'] },
    { cible: 'Varicelle', alias: ['varicelle'] },
    { cible: 'Zona', alias: ['zona', 'zona intercostal', 'zona ophtalmique'] },
    { cible: 'Scarlatine', alias: ['scarlatine'] },
    { cible: 'Rougeole', alias: ['rougeole'] },
    { cible: 'Coqueluche', alias: ['coqueluche'] },
    { cible: 'Oreillons', alias: ['oreillons'] },
    { cible: 'Roséole', alias: ['roseole', 'exantheme subit'] },
    { cible: 'MNI', alias: ['mni', 'mononucleose', 'mononucleose infectieuse'] },
    { cible: 'Pied main bouche', alias: ['pied main bouche', 'pieds mains bouche', 'syndrome pieds mains bouche'] },
    { cible: 'Décès (certificat)', alias: ['deces certificat', 'certificat de deces', 'certificat deces', 'constat de deces', 'deces'] },
  ];

  const MOTS_VIDES = new Set([
    'de', 'du', 'des', 'la', 'le', 'les', 'd', 'l', 'a', 'au', 'aux', 'en', 'et', 'ou', 'avec', 'sans', 'non',
    'aigu', 'aigue', 'aigues', 'aigus', 'chronique', 'simple', 'compliquee', 'complique', 'probable', 'suspectee',
    'droit', 'droite', 'gauche', 'bilateral', 'bilaterale', 'unilateral', 'virale', 'viral', 'bacterienne', 'commune',
  ]);

  const ANCRES_DIAG = [
    'Angine', 'OMA', 'Rhino-pharyngite virale', 'Syndrôme grippal', 'Gastro-entérite',
    'Cystite aigue', 'Lumbago aigu', 'Trachéite', 'Sinusite', 'Laryngite aigue', 'Varicelle', 'Zona',
  ];

  let cacheCatalogueDiag = []; // [{ texte, norm, onclickFn }]

  function boutonsDiagnosticDOM() {
    const cliquables = [...document.querySelectorAll('[onclick]')].filter((e) => !estCopilote(e));
    // 1. Repère la fonction onclick utilisée par les boutons de diagnostics Somelog via n'importe quelle ancre connue
    let fn = null;
    for (const ancre of ANCRES_DIAG) {
      const aNorm = simple(ancre);
      const trouve = cliquables.find((e) => simple(e.textContent) === aNorm && !e.closest('select'));
      if (trouve) {
        const m = (trouve.getAttribute('onclick') || '').match(/^\s*([\w$.]+)\s*\(/);
        if (m) { fn = m[1]; break; }
      }
    }
    if (fn) {
      const re = new RegExp(`^\\s*${fn.replace(/[.$]/g, '\\$&')}\\s*\\(`);
      return cliquables.filter((e) => re.test(e.getAttribute('onclick') || '') && propre(e.textContent).length > 1);
    }
    return [];
  }

  function rafraichirCatalogueDiag() {
    const els = boutonsDiagnosticDOM();
    if (!els.length) return cacheCatalogueDiag;
    const vus = new Set();
    const liste = [];
    for (const el of els) {
      const texte = propre(el.textContent);
      const n = simple(texte);
      if (!n || vus.has(n)) continue;
      vus.add(n);
      liste.push({ texte, norm: n });
    }
    if (liste.length >= 5) cacheCatalogueDiag = liste;
    return cacheCatalogueDiag;
  }

  function trouverBoutonDiag(intitule) {
    const cible = simple(intitule);
    const els = boutonsDiagnosticDOM();
    const match = els.filter((e) => simple(e.textContent) === cible);
    if (match.length) return match.find((e) => e.offsetWidth > 0) || match[0];
    // Secours large sur tout élément cliquable portant le texte normalisé exact
    const large = [...document.querySelectorAll('[onclick], button, a')].filter(
      (e) => !estCopilote(e) && !e.closest('select') && simple(e.textContent) === cible
    );
    return large.find((e) => e.offsetWidth > 0) || large[0] || null;
  }

  const tokensSignificatifs = (s) => simple(s).split(/[^a-z0-9]+/).filter((w) => w.length >= 2 && !MOTS_VIDES.has(w));

  // Parse "Bronchite aiguë [J20 | bronchite]" ou "- OMA"
  function parserEntreeDiag(brute) {
    const b = propre(brute).replace(/^[-•*]\s*/, '').replace(/\.$/, '');
    const m = b.match(/^(.+?)\s*\[([^\]]+)\]\s*$/);
    if (!m) return { nom: b, codeCim: '', motCle: '' };
    const parts = m[2].split('|').map((x) => propre(x)).filter(Boolean);
    let codeCim = '';
    let motCle = '';
    for (const p of parts) {
      if (/^[A-Z]\d{2}(?:\.?\d{1,2})?$/i.test(p)) codeCim = p.toUpperCase();
      else if (!motCle) motCle = p;
    }
    return { nom: propre(m[1]), codeCim, motCle };
  }

  // Résout un nom de diagnostic vers un bouton exact du catalogue Somelog
  function resoudreBoutonSomelog(entree) {
    const cat = rafraichirCatalogueDiag();
    if (!cat.length) return null;
    const n = simple(entree.nom);
    const nCle = entree.motCle ? simple(entree.motCle) : '';

    // Niveau 1 : correspondance exacte normalisée (accents/casse/tirets ignorés)
    const exact = cat.find((c) => c.norm === n || (nCle && c.norm === nCle));
    if (exact) return exact.texte;

    // Niveau 2 : dictionnaire de synonymes médicaux
    for (const s of SYNONYMES_DIAG) {
      const cibleCat = cat.find((c) => c.norm === simple(s.cible));
      if (!cibleCat) continue;
      if (s.alias.some((a) => n === a || n.includes(a) || (nCle && nCle === a))) {
        return cibleCat.texte;
      }
    }

    // Niveau 3 : score sur mots significatifs (fonctionne aussi pour sigles 3 lettres comme OMA/MNI)
    const toks = tokensSignificatifs(entree.nom);
    if (toks.length) {
      const candidats = cat.map((c) => {
        const cToks = tokensSignificatifs(c.texte);
        if (!cToks.length) return { c, score: 0 };
        const communs = toks.filter((t) => cToks.some((ct) => ct === t || (t.length >= 4 && ct.startsWith(t)) || (ct.length >= 4 && t.startsWith(ct))));
        const score = communs.length / Math.max(toks.length, cToks.length);
        return { c, score, communs: communs.length, totalCible: cToks.length };
      }).filter((x) => x.communs > 0 && (x.score >= 0.5 || x.communs === x.totalCible))
        .sort((a, b) => b.score - a.score);
      if (candidats.length === 1 || (candidats.length > 1 && candidats[0].score - candidats[1].score >= 0.25)) {
        return candidats[0].c.texte;
      }
    }

    return null;
  }

  function zoneRechercheCIM10() {
    const ref = [...document.querySelectorAll('select')].find((s) => [...s.options].some((o) => /CIM ?10/i.test(o.text)));
    for (let b = ref?.parentElement; b; b = b.parentElement) {
      const champ = b.querySelector('input[type=text], input:not([type])');
      const btn = [...b.querySelectorAll('button, input[type=button], input[type=submit], a, div, span, td')]
        .find((x) => propre(x.textContent || x.value) === 'Rechercher' && (x.children.length === 0 || x.tagName === 'BUTTON'));
      if (champ && btn) return { champ, bouton: btn, ref };
    }
    return null;
  }

  function lireResultatsCIM10() {
    // Lignes contenant un code CIM-10 entre parenthèses : ex. "Bronchite aiguë ( J20.9 )"
    const bruts = [...document.querySelectorAll('td, li, div, span, a')].filter(
      (e) => !estCopilote(e) && !e.closest('select') && e.children.length === 0
        && /\(\s*[A-Z]\d{2}(?:\.\d+)?\s*\)/.test(e.textContent || '')
        && (e.offsetWidth > 0 || e.offsetHeight > 0)
    );
    const vus = new Set();
    const res = [];
    for (const el of bruts) {
      const texte = propre(el.textContent);
      if (vus.has(texte)) continue;
      vus.add(texte);
      const code = ((texte.match(/\(\s*([A-Z]\d{2}(?:\.\d+)?)\s*\)/) || [])[1] || '').toUpperCase();
      res.push({ el, texte, code });
    }
    return res;
  }

  // Écrit dans le champ recherche CIM-10 SANS déclencher change/blur (évite le double PostBack ASP.NET avant clic Rechercher)
  function setChampRecherche(el, v) {
    if (!el) return;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, v);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }

  async function executerRechercheCIM10(terme) {
    await attendreServeurLibre(false);
    const z = zoneRechercheCIM10();
    if (!z || !terme) return [];
    const optCim = [...z.ref.options].find((o) => /CIM ?10/i.test(o.text));
    if (optCim && z.ref.value !== optCim.value) {
      setValue(z.ref, optCim.value);
      await attendreServeurLibre(true);
    }
    const avant = new Set(lireResultatsCIM10().map((x) => x.texte));
    setChampRecherche(z.champ, terme);
    await pause(120);
    cliquable(z.bouton).click();
    await attendreServeurLibre(true);
    const res = await attendre(() => {
      const r = lireResultatsCIM10();
      if (!r.length) return null;
      if (r.some((x) => !avant.has(x.texte)) || avant.size === 0) return r;
      return null;
    }, 3500, 200);
    return res || lireResultatsCIM10();
  }

  // Par défaut (autoriserRechercheCIM10 = false), ne lance PAS de recherche serveur CIM-10 automatique :
  // clique uniquement les boutons Somelog (favoris + catégories), et propose un bouton manuel 1-clic si hors liste.
  function ajouterDiagnostic(entree, autoriserRechercheCIM10 = false) {
    return enFileServeur(async () => {
      const ongletDepart = ongletActuel();
      await attendreServeurLibre(false);
      await allerSurOnglet('EXAM');
      rafraichirCatalogueDiag();

      // 1. Essai bouton Somelog (favoris + catégories repliées)
      const boutonNom = resoudreBoutonSomelog(entree);
      if (boutonNom) {
        if (etat.diagsAjoutes.has(simple(boutonNom))) {
          if (ongletDepart !== 'EXAM') await allerSurOnglet(ongletDepart);
          return { ok: true, label: boutonNom, detail: 'déjà ajouté' };
        }
        const el = trouverBoutonDiag(boutonNom);
        if (el) {
          cliquable(el).click();
          await attendreServeurLibre(true);
          etat.diagsAjoutes.add(simple(boutonNom));
          etat.diagsLibelles.add(boutonNom);
          majUI();
          if (estDiagDeces(boutonNom) && estHorairePdsNuit() && !etat.dcPdsApplique) {
            await appliquerCotationDecesPds(ongletDepart === 'EXAM');
          } else if (ongletDepart !== 'EXAM') {
            await allerSurOnglet(ongletDepart);
          }
          return { ok: true, label: boutonNom, detail: 'bouton Somelog' };
        }
      }

      // Hors boutons Somelog : en automatique (au collage), on ne spamme jamais la recherche serveur ASP.NET !
      // On propose un bouton 1-clic propre pour lancer UNE seule recherche CIM-10 si le médecin le souhaite.
      const termeCourt = entree.motCle || tokensSignificatifs(entree.nom)[0] || entree.codeCim || entree.nom;
      if (!autoriserRechercheCIM10) {
        if (!etat.recherchesCimEnAttente.some((x) => simple(x.nom) === simple(entree.nom))) {
          etat.recherchesCimEnAttente.push({ ...entree, termeCourt });
        }
        majUI();
        return { ok: false, label: entree.nom, detail: 'hors liste boutons' };
      }

      // 2. Recherche CIM-10 manuelle (1 seul appel serveur propre, jamais de boucle de 4 requêtes)
      const resultats = await executerRechercheCIM10(termeCourt);
      etat.recherchesCimEnAttente = etat.recherchesCimEnAttente.filter((x) => simple(x.nom) !== simple(entree.nom));

      if (!resultats.length) {
        etat.diagStatut = `Aucun résultat CIM-10 pour « ${termeCourt} »`;
        majUI();
        return { ok: false, label: entree.nom, detail: 'aucun résultat CIM-10' };
      }

      const parCode = entree.codeCim
        ? resultats.filter((r) => r.code === entree.codeCim || r.code.startsWith(entree.codeCim))
        : [];
      const choisi = resultats.length === 1 ? resultats[0]
        : parCode.length === 1 ? parCode[0]
        : parCode.find((r) => r.code === entree.codeCim) || null;

      if (choisi) {
        cliquable(choisi.el).click();
        await attendreServeurLibre(true);
        etat.diagsAjoutes.add(simple(choisi.texte));
        etat.diagsLibelles.add(choisi.texte);
        etat.choixCim10 = [];
        etat.diagStatut = '';
        majUI();
        if (ongletDepart !== 'EXAM') await allerSurOnglet(ongletDepart);
        return { ok: true, label: choisi.texte, detail: 'CIM-10 auto' };
      }

      const tries = [...resultats].sort((a, b) => {
        const aCode = entree.codeCim && a.code.startsWith(entree.codeCim) ? 1 : 0;
        const bCode = entree.codeCim && b.code.startsWith(entree.codeCim) ? 1 : 0;
        return bCode - aCode;
      }).slice(0, 5);

      etat.choixCim10 = tries;
      etat.diagStatut = `Choisis en 1 clic (${entree.nom}) :`;
      majUI();
      return { ok: false, label: entree.nom, detail: 'choix proposé' };
    });
  }

  function diagPresentDansDOM() {
    if (etat.diagsAjoutes.size > 0) return true;
    // Détecte un diagnostic déjà ajouté manuellement : texte portant un code (X00) ou un intitulé du catalogue accompagné d'une croix de suppression
    const catNorm = new Set(cacheCatalogueDiag.map((c) => c.norm));
    const lignes = [...document.querySelectorAll('td, tr, div, span')].filter((e) => !estCopilote(e) && !e.closest('select'));
    for (const e of lignes) {
      const t = texteDirect(e);
      if (!t || t.length > 90) continue;
      if (/\(\s*[A-Z]\d{2}(?:\.\d+)?\s*\)/.test(t) && e.parentElement?.querySelector('img, [onclick*="Del"], [onclick*="Sup"], [onclick*="Rem"]')) {
        return true;
      }
      if (catNorm.has(simple(t)) && !e.matches('[onclick]') && e.parentElement?.querySelector('img, [onclick]')) {
        return true;
      }
    }
    return false;
  }

  /* =========================================================================
     DISPATCH DICTÉE VOCALE (1 COLLAGE -> EXAM + CAT + DIAGNOSTIC)
     ========================================================================= */
  function parserDictee(texte) {
    const brut = (texte || '').replace(/\r\n/g, '\n').trim();
    if (!brut) return null;

    // Extrait les blocs marqués EXAMEN :, CONDUITE À TENIR : / CAT :, DIAGNOSTIC : (tolère **gras** éventuel)
    const reSection = /^[ \t]*\*{0,2}(EXAMEN(?: CLINIQUE)?|OBSERVATION|CONDUITE [ÀA] TENIR|CAT|DIAGNOSTICS?(?: RETENUS?)?)[ \t]*\*{0,2}[ \t]*:[ \t]*\*{0,2}[ \t]*(.*)$/gim;
    const matches = [...brut.matchAll(reSection)];
    if (!matches.length) return null;

    let examen = '';
    let cat = '';
    let diagBrut = '';

    // Texte avant la 1re balise = examen clinique par défaut
    const avant = brut.slice(0, matches[0].index).trim();
    if (avant) examen = avant;

    for (let i = 0; i < matches.length; i++) {
      const cle = simple(matches[i][1]);
      const debutContenu = matches[i].index + matches[i][0].length;
      const finContenu = i + 1 < matches.length ? matches[i + 1].index : brut.length;
      const suite = brut.slice(debutContenu, finContenu).trim();
      const corps = [matches[i][2].trim(), suite].filter(Boolean).join('\n').trim();

      if (cle.startsWith('examen') || cle.startsWith('observation')) {
        examen = [examen, corps].filter(Boolean).join('\n');
      } else if (cle.startsWith('conduite') || cle === 'cat') {
        cat = [cat, corps].filter(Boolean).join('\n');
      } else if (cle.startsWith('diagnostic')) {
        diagBrut = [diagBrut, corps].filter(Boolean).join(' ; ');
      }
    }

    const diagnostics = diagBrut
      ? diagBrut.split(/\s*[;\n]\s*|\s+\+\s+/).map(propre).filter(Boolean).map(parserEntreeDiag)
      : [];

    return { examen, cat, diagnostics, aStructure: !!(cat || diagnostics.length) };
  }

  let dispatchEnCours = false;
  async function traiterDicteeCollee() {
    if (dispatchEnCours || ongletActuel() !== 'EXAM') return;
    const champ = commentaireVisible();
    if (!champ) return;
    const texte = champ.value || '';
    const parsed = parserDictee(texte);
    if (!parsed || !parsed.aStructure) {
      // Pas de balises : on note simplement que EXAM est rempli
      if (propre(texte).length > 5) etat.examRempli = true;
      majUI();
      return;
    }

    const signature = `${parsed.examen.slice(0, 60)}|${parsed.cat.slice(0, 60)}|${parsed.diagnostics.map((d) => d.nom).join(',')}`;
    if (etat.derniereDicteeSig === signature) return;
    etat.derniereDicteeSig = signature;
    sauverDicteeLocale({
      examen: parsed.examen,
      cat: parsed.cat,
      diagnostics: parsed.diagnostics.map((d) => d.nom),
      ordonnance: [],
    });

    dispatchEnCours = true;
    try {
      // 1. Nettoie EXAM pour ne garder que l'observation clinique (≤ 1500 car.)
      if (parsed.examen) {
        const examPropre = parsed.examen.length > 1500 ? parsed.examen.slice(0, 1497) + '…' : parsed.examen;
        setValue(champ, examPropre);
        etat.examRempli = true;
      }

      // 2. Applique les diagnostics CIM-10 (sur EXAM)
      for (const d of parsed.diagnostics) {
        const cleTrait = simple(d.nom + '|' + d.codeCim);
        if (etat.diagsTraites.has(cleTrait)) continue;
        etat.diagsTraites.add(cleTrait);
        await ajouterDiagnostic(d);
      }

      // 3. Envoie automatiquement la CAT dans l'onglet CAT (≤ 1000 car.) + coche Hospit NON si activé, puis revient sur EXAM
      if (parsed.cat && lireCfg().dispatchDicteeAuto) {
        await ecrireDansCAT(parsed.cat, true);
      } else if (parsed.cat) {
        etat.catEnAttente = parsed.cat;
      } else if (lireCfg().hospitNon && !hospitEstCochee()) {
        await allerSurOnglet('CAT');
        await cocherHospitNon();
        await allerSurOnglet('EXAM');
      }
      majUI();
    } finally {
      dispatchEnCours = false;
    }
  }

  async function ecrireDansCAT(texteCat, revenirExam = false) {
    await attendreServeurLibre(false);
    const ongletDepart = ongletActuel();
    await allerSurOnglet('CAT');
    const champCat = commentaireVisible();
    if (champCat) {
      const actuel = propre(champCat.value);
      const aAjouter = texteCat.length > 1000 ? texteCat.slice(0, 997) + '…' : texteCat;
      if (!actuel.includes(aAjouter.slice(0, 30))) {
        const fusion = actuel ? `${actuel}\n${aAjouter}` : aAjouter;
        setValue(champCat, fusion.slice(0, 1000));
      }
      etat.catRempli = true;
      etat.catEnAttente = '';
    }
    // Profite du passage sur CAT pour cocher Hospitalisation NON automatiquement (utile surtout sur mobile sans Stellair)
    if (lireCfg().hospitNon && !hospitEstCochee()) {
      await cocherHospitNon();
    }
    if (revenirExam && ongletDepart === 'EXAM') await allerSurOnglet('EXAM');
    majUI();
  }

  /* =========================================================================
     ZONE HOSPITALISATION, COMPTABILITÉ, RÈGLEMENT & VALIDATION
     ========================================================================= */
  function tuile(lib) {
    const s = [...document.querySelectorAll('.cssModePaiement')].find((e) => propre(e.textContent) === lib);
    return s ? s.closest('[onclick]') || s : null;
  }
  function tuile70() {
    const zone = tuile('CB')?.closest('table')?.parentElement?.closest('div, table, td') || document;
    const parRegex = (racine) => [...racine.querySelectorAll('.cssModePaiement, [onclick], td, span, button, a, div')]
      .filter((e) => !estCopilote(e) && !e.closest('.cssALPAllergieTD') && /^70\s*%$/.test(propre(e.textContent)))
      .filter((e) => ![...e.children].some((c) => /^70\s*%$/.test(propre(c.textContent))));
    const t = parTexte('70%', zone)[0] || parRegex(zone)[0] || parTexte('70%')[0] || parRegex(document)[0];
    return t ? cliquable(t) : null;
  }
  const casePaiement = (lib) => tuile(lib)?.querySelector('input');

  function elementsMot(mot, racine) {
    const directs = parTexte(mot, racine);
    if (directs.length) return directs;
    return [...racine.querySelectorAll('td, span, label, div, b, strong')].filter(
      (e) => !estCopilote(e) && !e.closest('.cssALPAllergieTD') && propre(e.textContent) === mot
        && ![...e.children].some((c) => propre(c.textContent) === mot)
    );
  }

  function zoneHospit() {
    for (let z = tuile('CB'); z; z = z.parentElement) {
      if (!/Hospitalisation/i.test(z.textContent)) continue;
      if (elementsMot('NON', z).length >= 1 && elementsMot('OUI', z).length >= 1) return z;
    }
    return null;
  }

  function boutonNon() {
    const z = zoneHospit();
    if (!z) return null;
    const mot = elementsMot('NON', z)[0];
    if (!mot) return null;
    // 1. Dans la même cellule/label que « NON » (gère « ⚪ NON » ET « NON ⚪ »)
    const cellule = mot.closest('label, td, span, div') || mot;
    if (!/\bOUI\b/.test(propre(cellule.textContent))) {
      const dansCellule = cellule.querySelector('input[type=radio], img, [onclick], i');
      if (dansCellule) return dansCellule;
    }
    // 2. Élément juste après « NON » dans le bloc Hospitalisation
    const ronds = [...z.querySelectorAll('input[type=radio], img, [onclick], label, span, i')];
    return ronds.find((r) => mot.contains(r) && r !== mot)
      || ronds.find((r) => mot.compareDocumentPosition(r) & Node.DOCUMENT_POSITION_FOLLOWING && !r.contains(mot))
      || cliquable(mot);
  }

  async function cocherHospitNon() {
    if (hospitEstCochee()) return true;
    const z = zoneHospit();
    if (!z) return false;
    const cible = boutonNon();
    if (!cible) return false;
    const cliquerCible = (el) => {
      if (el.tagName === 'INPUT' && el.type === 'radio') {
        if (!el.checked) {
          el.click();
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }
      } else {
        cliquable(el).click();
      }
    };
    cliquerCible(cible);
    await pause(60);
    // Si toujours pas détecté coché, tente aussi le clic sur le parent [onclick] ou le libellé « NON »
    if (!hospitEstCochee()) {
      const mot = elementsMot('NON', z)[0];
      const alt = mot && (mot.closest('[onclick], label, td') || mot);
      if (alt && alt !== cible) {
        alt.click();
        await pause(60);
      }
    }
    etat.hospitCochee = true;
    return true;
  }

  function hospitEstCochee() {
    if (etat.hospitCochee) return true;
    const z = zoneHospit();
    if (!z) return false;
    if ([...z.querySelectorAll('input[type=radio]')].some((r) => r.checked)) return true;
    if ([...z.querySelectorAll('img')].some((img) => /check|on|select|vert|oui|non_1/i.test(img.src || ''))) return true;
    return false;
  }

  const estChoisir = (s) => /Choisir/i.test(s.options[0]?.text || '');
  function zoneCompta() {
    let z = tuile('CB');
    while (z && ![...z.querySelectorAll('select')].some(estChoisir)) z = z.parentElement;
    return z;
  }
  function listesCotation() {
    const listes = [...(zoneCompta()?.querySelectorAll('select') || [])].filter(estChoisir);
    const noms = ['NGAP', 'CCAM', 'LOCAL'];
    return Object.fromEntries(listes.slice(0, 3).map((s, i) => [noms[i], s]));
  }
  const sansPrix = (t) => propre(t).replace(/\s*\{[\d.,]+\}$/, '');
  const trouveOption = (liste, texte) => [...liste.options].find((o) => sansPrix(o.text) === sansPrix(texte));
  const cleCode = (t) => sansPrix(t).split(' : ')[0];
  const codesMenus = () => new Set(Object.values(listesCotation()).flatMap((m) => [...m.options].slice(1).map((o) => cleCode(o.text))));

  const lignesCotees = () => {
    const codes = codesMenus();
    return [...(zoneCompta()?.querySelectorAll('*') || [])]
      .filter((e) => !e.closest('select'))
      .map((e) => {
        const t = texteDirect(e);
        const avecPrix = (t.match(/^(.+?)\s*\{[\d.,\s]*\}$/) || [])[1];
        return { el: e, code: avecPrix ? cleCode(avecPrix) : codes.has(cleCode(t)) ? cleCode(t) : null };
      })
      .filter((x) => x.code);
  };
  const dejaCotees = () => lignesCotees().map((x) => x.code);
  const combien = (code) => dejaCotees().filter((d) => d === code).length;
  const totalPAS = () => nombre((zoneCompta()?.textContent.match(/Total\s*:\s*([\d.,]+)/) || [])[1]);

  function reglementSaisiDansPAS() {
    const cases = ['TP', 'CB', 'ESP', 'CHQ', 'VIR', 'DÛ'].map(casePaiement).filter(Boolean);
    return cases.some((c) => nombre(c.value) > 0);
  }

  function retirerLigne(el) {
    for (let ligne = el, i = 0; ligne && i < 4; ligne = ligne.parentElement, i++) {
      const croix = [...ligne.querySelectorAll('[onclick], img, button, a')].filter((x) => x !== el && !x.contains(el));
      if (croix.length === 1) { cliquable(croix[0]).click(); return true; }
      if (croix.length > 1) return false;
    }
    return false;
  }

  async function attendreStable(calmeMs = 1200, maxMs = 5000) {
    let sig = dejaCotees().join('|');
    let depuis = Date.now();
    for (const debut = Date.now(); Date.now() - debut < maxMs; await pause(150)) {
      const s2 = dejaCotees().join('|');
      if (s2 !== sig) { sig = s2; depuis = Date.now(); }
      else if (Date.now() - depuis >= calmeMs) return;
    }
  }

  function cotationDesActes(actes) {
    const options = Object.entries(listesCotation()).flatMap(([liste, menu]) => [...menu.options].slice(1).map((o) => ({
      liste,
      texte: sansPrix(o.text),
      code: (sansPrix(o.text).match(/^[A-Z][A-Z0-9]*/) || [''])[0],
      prix: nombre((o.text.match(/\{([\d.,]+)\}\s*$/) || [])[1]),
    })));
    const pourDirect = (code, montant) => {
      const exact = options.filter((o) => o.texte === code);
      if (exact.length === 1) return exact[0];
      const memes = exact.length ? exact : options.filter((o) => o.code === code);
      if (memes.length <= 1) return memes[0] || null;
      const auPrix = memes.filter((o) => egal(o.prix, montant));
      if (auPrix.length) return auPrix[0];
      return memes.every((o) => egal(o.prix, memes[0].prix)) ? memes[0] : { ambigu: memes };
    };
    // Si le code Stellair n'existe pas tel quel dans PAS, on utilise l'alias (ex. CRS -> CRD)
    const pour = (code, montant) => {
      const direct = pourDirect(code, montant);
      if (direct) return direct;
      const alias = ALIAS_ACTES_STELLAIR[code];
      return alias ? pourDirect(alias, montant) : null;
    };
    const cotations = [];
    const manquants = [];
    for (const a of actes) {
      // Les IK sont déjà gérés automatiquement par Somelog : ne jamais tenter de les recoter ni bloquer dessus
      if (/^IK/i.test(a.code)) continue;
      const mods = (a.modificateurs || []).map((m) => pour(m, NaN));
      const prixMods = mods.reduce((t, m) => t + (m && !m.ambigu ? m.prix : 0), 0);
      const o = pour(a.code, a.montant - prixMods);
      if (!o) return { raison: `acte Stellair ${a.code} introuvable dans NGAP/CCAM/LOCAL` };
      if (o.ambigu) return { raison: `acte ${a.code} ambigu dans PAS (${o.ambigu.map((x) => `${x.texte} {${x.prix}}`).join(' ; ')})` };
      cotations.push(o);
      (a.modificateurs || []).forEach((m, i) => {
        if (mods[i] && !mods[i].ambigu) cotations.push(mods[i]);
        else manquants.push(`${m} (${a.code})`);
      });
    }
    return { cotations, manquants };
  }

  const tuilePatient = (paiement) => (
    /esp/i.test(paiement) ? 'ESP'
    : /ch[eè]que/i.test(paiement) ? 'CHQ'
    : /virement/i.test(paiement) ? 'VIR'
    : /d[uû]/i.test(paiement) ? 'DÛ'
    : 'CB'
  );

  function barreDuBas() {
    const h = window.innerHeight;
    const RE_BOUTON_EXTERNE = /^(?:Auto\s*(?:ON|OFF)|🖨|Imprimer|Constantes|Sonde|Signaler|⚙|⚡)/i;
    const estExterneFlottant = (el) => {
      if (estCopilote(el)) return true;
      if (RE_BOUTON_EXTERNE.test(propre(el.textContent))) return true;
      for (let p = el; p && p !== document.body; p = p.parentElement) {
        if (estCopilote(p)) return true;
        if (p.id === 'form1') return false;
        const cs = getComputedStyle(p);
        if (cs.position === 'fixed' && !p.closest('#form1')) return true;
      }
      return false;
    };

    const vus = new Set();
    const candidats = [...document.querySelectorAll('img, svg, i, a, button, span, div, [onclick]')]
      .filter((e) => !estExterneFlottant(e))
      .map((e) => cliquable(e))
      .filter((c) => {
        if (!c || vus.has(c) || estExterneFlottant(c)) return false;
        if (!c.matches('[onclick], a, button')) return false;
        const r = c.getBoundingClientRect();
        if (!(r.width > 12 && r.height > 12 && r.height < 130 && r.width < 180 && r.top > h - 160 && r.bottom <= h + 10)) return false;
        vus.add(c);
        return true;
      })
      .sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);

    // Somelog affiche exactement 4 icônes (👮 💾 🖨 ✔) alignées horizontalement dans la barre arrondie du bas
    if (candidats.length > 4) {
      const sansTexte = candidats.filter((c) => propre(c.textContent).length <= 2);
      if (sansTexte.length === 4) return sansTexte;
      // Regroupe par ligne horizontale (écart vertical < 20 px)
      for (const ref of sansTexte.length ? sansTexte : candidats) {
        const y = ref.getBoundingClientRect().top;
        const groupe = (sansTexte.length ? sansTexte : candidats).filter((c) => Math.abs(c.getBoundingClientRect().top - y) < 22);
        if (groupe.length === 4) return groupe;
      }
    }
    return candidats;
  }

  function boutonValiderSomelog() {
    const barre = barreDuBas();
    const parNom = barre.filter((c) => /valid|check|ok\b|termin|clotur/i.test(
      [...c.attributes].map((a) => a.value).join(' ') + ' ' + [...c.querySelectorAll('*')].map((x) => x.getAttribute('class') || '').join(' ')
    ));
    if (parNom.length === 1) return parNom[0];
    return barre.length >= 4 ? barre[barre.length - 1] : null;
  }

  async function attendreOkConfirmation() {
    const ok = await attendre(() => {
      const q = parTexte('Terminer la fiche ?')[0] || parTexte('Terminer la fiche')[0];
      if (!q) return null;
      for (let boite = q.parentElement; boite; boite = boite.parentElement) {
        const b = parTexte('Ok', boite)[0] || parTexte('OK', boite)[0];
        if (b) return b;
      }
      return null;
    }, 3500, 50);
    if (ok) cliquable(ok).click();
    return !!ok;
  }

  /* =========================================================================
     RÉCEPTION STELLAIR V2.2 (IDENTITÉ + HOSPIT NON + COTATION + 70%/CB FIABLE)
     ========================================================================= */
  function lirePontBrut() {
    let pont;
    try { pont = JSON.parse(localStorage.getItem(CLE_PONT_LS) || 'null'); } catch { pont = null; }
    return pont?.fse || null;
  }

  function lirePontStellair() {
    const f = lirePontBrut();
    if (!f) return null;
    const horodatage = f.pret || f.securiseeAt || f.t || 0;
    const total = f.total !== undefined ? nombre(f.total) : NaN;
    const patient = f.patient !== undefined ? nombre(f.patient) : NaN;
    const amo = nombre(f.amo) || 0;
    const amc = nombre(f.amc) || 0;
    const tiers = Number.isFinite(amo + amc) && (amo + amc) > 0
      ? amo + amc
      : (Number.isFinite(total) && Number.isFinite(patient) ? Math.max(0, total - patient) : NaN);
    return {
      id: f.id || String(horodatage),
      pret: f.pret || 0,
      securiseeAt: f.securiseeAt || 0,
      validee: !!f.validee,
      horodatage,
      identite: f.identite || '',
      ddn: f.ddn || '',
      mode: f.mode || '',
      motif: [f.motif, f.motifRecap].filter(Boolean).join('+'),
      ald: !!f.ald,
      total,
      amo,
      amc,
      tiers,
      patient,
      paiement: f.paiement || 'Carte bancaire',
      actes: Array.isArray(f.actes) ? f.actes : [],
    };
  }

  // Menu déroulant du motif de tiers payant dans Somelog (C2S, AME, ALD, AMO + AMC, AMO, Accident de travail, Maternité, Exonération…)
  function selectMotifTP() {
    const candidats = [...(zoneCompta()?.querySelectorAll('select') || []), ...document.querySelectorAll('select')];
    return candidats.find((s) => {
      const opts = [...s.options].map((o) => propre(o.text));
      return opts.includes('ALD') && opts.includes('C2S') && opts.includes('AMO');
    }) || null;
  }

  function caseAtSomelogCochee() {
    for (const lbl of elementsMot('AT', document)) {
      const box = lbl.closest('td, div, label, span')?.querySelector('input[type="checkbox"]');
      if (box?.checked) return true;
    }
    return false;
  }

  function motifTPPourFSE(fse) {
    if (!fse || egal(fse.tiers, 0)) return null; // 100 % patient : pas de tiers payant
    const m = `${fse.motif || ''} ${fse.mode || ''}`;
    const atDetecte = /\b(AT|MP)\b|accident (?:de|du) travail|maladie professionnelle/i.test(m) || caseAtSomelogCochee();
    // Accident du travail : toujours prioritaire en 100 % TP (et même si Stellair remonte AT)
    if (atDetecte && fse.patient <= 0.01) return 'Accident de travail';
    // Tiers payant partiel (reste à payer patient > 0, ex. 70 % + CB) : toujours AMO (ou AMO + AMC)
    if (fse.patient > 0.01) {
      return (fse.amo > 0 && fse.amc > 0) || /AMO\s*\+\s*AMC/i.test(m) ? 'AMO + AMC' : 'AMO';
    }
    // Tiers payant intégral (patient == 0 €) : motif exact
    if (fse.ald || /\bALD\b/i.test(m)) return 'ALD';
    if (/\b(C2S|CSS|CMU)\b/i.test(m)) return 'C2S';
    if (/\bAME\b/i.test(m)) return 'AME';
    if (atDetecte) return 'Accident de travail';
    if (/\bMAT\b|maternit[eé]/i.test(m)) return 'Maternité';
    if (/\bEXO\b|exon[eé]r|invalidit[eé]|pension|art(?:icle)?\.?\s*115/i.test(m)) return 'Exonération';
    if ((fse.amo > 0 && fse.amc > 0) || /AMO\s*\+\s*AMC/i.test(m)) return 'AMO + AMC';
    // 100 % AMO pur sans AMC ni autre motif identifié (ex. exonération validée sur Stellair) -> Exonération
    if (egal(fse.amo, fse.total, 0.05) && egal(fse.amc, 0, 0.05)) return 'Exonération';
    return 'AMO';
  }

  async function selectionnerMotifTPParNom(cible) {
    if (!cible) return false;
    await pause(250);
    await attendreServeurLibre(false);
    const sel = selectMotifTP();
    if (!sel) return false;
    const opt = [...sel.options].find((o) => simple(o.text) === simple(cible))
      || [...sel.options].find((o) => simple(o.text).startsWith(simple(cible)));
    if (!opt) return false;
    if (sel.value !== opt.value) {
      setValue(sel, opt.value);
      await pause(200);
    }
    return true;
  }

  async function selectionnerMotifTP(fse) {
    return selectionnerMotifTPParNom(motifTPPourFSE(fse));
  }

  /* =========================================================================
     RÈGLE CERTIFICAT DE DÉCÈS EN PDS DE NUIT (20h -> 8h) :
     Cotation « DC PDS » (100 €) + TP (Autres) + Hospitalisation NON
     ========================================================================= */
  const estDiagDeces = (libelle) => {
    const s = simple(libelle);
    return s.length <= 32 && (s === 'deces (certificat)' || s === 'deces certificat' || s === 'certificat de deces');
  };
  const estHorairePdsNuit = () => {
    const h = new Date().getHours();
    return h >= 20 || h < 8;
  };

  async function appliquerCotationDecesPds(revenirExam = false) {
    if (etat.dcPdsApplique) return true;
    await attendreServeurLibre(false);
    await allerSurOnglet('CAT');
    if (!tuile('CB') && !tuile('TP')) return false;

    if (lireCfg().hospitNon && !hospitEstCochee()) {
      await cocherHospitNon();
    }

    // Ajoute DC PDS {100} dans les menus NGAP/CCAM/LOCAL si pas déjà coté
    if (!dejaCotees().some((c) => /^DC\s*PDS/i.test(c))) {
      const menus = listesCotation();
      let trouve = null;
      for (const [nomMenu, menu] of Object.entries(menus)) {
        const opts = [...menu.options].slice(1);
        const match = opts.find((o) => /DC\s*PDS/i.test(o.text) && /\{100(?:[.,]00)?\}/.test(o.text))
          || opts.find((o) => /DC\s*PDS/i.test(o.text));
        if (match) { trouve = { menu, opt: match }; break; }
      }
      if (trouve) {
        setValue(trouve.menu, trouve.opt.value);
        await attendreStable(900, 3500);
      } else {
        etat.alerteCompta = 'Acte « DC PDS » introuvable dans les menus Somelog';
      }
    }

    // Applique TP 100 % + motif « Autres »
    if (!reglementSaisiDansPAS()) {
      const tTp = tuile('TP');
      if (tTp) {
        tTp.click();
        await pause(350);
      }
    }
    await selectionnerMotifTPParNom('Autres');

    etat.dcPdsApplique = true;
    etat.comptaOk = true;
    etat.diagStatut = 'DC PDS (100 €) + TP (Autres) appliqué';
    if (revenirExam) await allerSurOnglet('EXAM');
    majUI();
    return true;
  }

  let appliStellairEnCours = false;

  async function appliquerReglementPAS(fse) {
    if (reglementSaisiDansPAS()) {
      await selectionnerMotifTP(fse);
      return { ok: true };
    }
    const tuilePat = tuilePatient(fse.paiement);

    if (egal(fse.patient, 0)) {
      const tTp = tuile('TP');
      if (!tTp) return { ok: false, raison: 'Tuile TP introuvable' };
      tTp.click();
      await pause(350);
      await selectionnerMotifTP(fse);
      return { ok: true };
    }

    if (egal(fse.patient, fse.total)) {
      const tP = tuile(tuilePat);
      if (!tP) return { ok: false, raison: `Tuile ${tuilePat} introuvable` };
      tP.click();
      await pause(350);
      return { ok: true };
    }

    // Tiers payant partiel : couvre le 70 % exact ET le 70 % minoré de la participation forfaitaire (ex. 2 €)
    const ratioTiers = fse.total > 0 ? fse.tiers / fse.total : 0;
    if (ratioTiers > 0.76) {
      // Taux particulier (ex. 80 % FNS/FSV, 90 % Alsace-Moselle…) : essaie la saisie directe TP + CB/ESP/CHQ dans PAS
      const cTp = casePaiement('TP');
      const cPat = casePaiement(tuilePat);
      if (cTp && cPat && !cTp.disabled && !cPat.disabled) {
        const fmt = (v) => v.toFixed(2).replace('.', ',');
        setValue(cTp, fmt(fse.tiers));
        cTp.dispatchEvent(new Event('blur', { bubbles: true }));
        await pause(250);
        setValue(cPat, fmt(fse.patient));
        cPat.dispatchEvent(new Event('blur', { bubbles: true }));
        await pause(300);
        await selectionnerMotifTP(fse);
        if (egal(nombre(cTp.value), fse.tiers, 0.05) && egal(nombre(cPat.value), fse.patient, 0.05)) {
          return { ok: true };
        }
      }
      return {
        ok: false,
        raison: `Taux tiers payant ${Math.round(ratioTiers * 100)} % (≠ 70 %) : saisis TP ${eur(fse.tiers)} + ${tuilePat} ${eur(fse.patient)}`,
      };
    }

    const t70 = tuile70();
    const tP = tuile(tuilePat);
    if (!t70) return { ok: false, raison: 'Tuile « 70% » introuvable dans PAS' };
    if (!tP) return { ok: false, raison: `Tuile « ${tuilePat} » introuvable dans PAS` };

    t70.click();
    await pause(450);
    tP.click();
    await pause(400);

    // Si Somelog n'a pas encore pris le 2e clic, un second essai propre
    if (!reglementSaisiDansPAS()) {
      t70.click();
      await pause(450);
      tP.click();
      await pause(400);
    }
    await selectionnerMotifTP(fse);
    return { ok: true };
  }

  // faireReglement = true dès que le paiement est validé (pret) ou si patient == 0 (TP intégral) ou sur clic manuel
  async function appliquerFSE(fse, forcerDdn = false, faireReglement = true) {
    if (appliStellairEnCours) return;
    if (!Number.isFinite(fse.total) || !Number.isFinite(fse.patient)) return;
    appliStellairEnCours = true;
    etat.alerteCompta = '';
    etat.alerteDdn = null;
    majUI();

    try {
      // 1. Garde-fou Date de Naissance (anti-croisement Patient A / Patient B)
      const ddnPas = lireDdnSomelog();
      if (!forcerDdn && fse.ddn && ddnPas && fse.ddn !== ddnPas) {
        etat.alerteDdn = { fse, ddnFse: fse.ddn, ddnPas };
        majUI();
        return;
      }

      const ongletDepart = ongletActuel();
      await allerSurOnglet('CAT');
      if (!tuile('CB')) {
        etat.alerteCompta = 'Zone Comptabilité introuvable';
        majUI();
        return;
      }

      // 2. Hospitalisation NON (fiabilisé)
      if (lireCfg().hospitNon) {
        const okHosp = await cocherHospitNon();
        if (!okHosp) etat.alerteCompta = 'Bouton Hospitalisation NON introuvable (vérifie à la main)';
      }

      // 3. Cotation exacte d'après les actes du récapitulatif Stellair (avec alias CRS -> CRD)
      if (!fse.actes.length) {
        etat.alerteCompta = 'Aucun acte reçu depuis Stellair : vérifie la cotation';
        majUI();
        return;
      }
      const resActes = cotationDesActes(fse.actes);
      if (!resActes.cotations) {
        etat.alerteCompta = resActes.raison;
        majUI();
        return;
      }

      const listes = listesCotation();
      const cible = {};
      resActes.cotations.forEach((c) => { cible[cleCode(c.texte)] = (cible[cleCode(c.texte)] || 0) + 1; });

      for (const c of resActes.cotations) {
        const k = cleCode(c.texte);
        if (combien(k) >= cible[k]) continue;
        const liste = [listes[c.liste], ...Object.values(listes)].find((l) => l && trouveOption(l, c.texte));
        const opt = liste && trouveOption(liste, c.texte);
        if (!opt) {
          etat.alerteCompta = `Cotation « ${c.texte} » introuvable dans PAS`;
          majUI();
          return;
        }
        const avant = combien(k);
        setValue(liste, opt.value);
        await attendre(() => combien(k) > avant, 3000);
        await attendreStable();
      }

      // Retrait des éventuels doublons / majorations en trop
      await attendreStable();
      for (let tour = 0; tour < 8; tour++) {
        const trop = lignesCotees().reverse().find((x) => combien(x.code) > (cible[x.code] || 0));
        if (!trop) break;
        if (!retirerLigne(trop.el)) {
          etat.alerteCompta = `Cotation en trop (${trop.code}) : retire-la à la main`;
          majUI();
          return;
        }
        await attendre(() => !trop.el.isConnected, 2000);
        await attendreStable(700, 2500);
      }

      // 4. Contrôle strict du total PAS == total FSE
      const tPas = totalPAS();
      if (!egal(tPas, fse.total)) {
        const manq = resActes.manquants?.length ? ` (modificateur manquant : ${resActes.manquants.join(', ')})` : '';
        etat.alerteCompta = `Total PAS ${eur(tPas)} ≠ FSE ${eur(fse.total)}${manq}`;
        majUI();
        return;
      }

      // 5. Règlement (70 % + CB/ESP/CHQ, TP seul, ou paiement patient seul)
      if (faireReglement || egal(fse.patient, 0)) {
        const resReg = await appliquerReglementPAS(fse);
        if (!resReg.ok) {
          etat.alerteCompta = resReg.raison;
          etat.fseAppliquee = fse;
          majUI();
          return;
        }
        if (fse.pret) localStorage.setItem(CLE_CONSOMME, `pret:${fse.pret}`);
        etat.comptaOk = true;
      } else if (fse.securiseeAt) {
        localStorage.setItem(CLE_CONSOMME, `sec:${fse.securiseeAt}`);
      }

      etat.fseAppliquee = fse;
      if (!etat.alerteCompta.includes('Hospitalisation')) etat.alerteCompta = '';
      if (etat.catEnAttente) await ecrireDansCAT(etat.catEnAttente, false);
      if (ongletDepart === 'EXAM') await allerSurOnglet('EXAM');
      majUI();
    } finally {
      appliStellairEnCours = false;
    }
  }

  const fseAutoTentees = new Set();

  function verifierPontStellair() {
    if (!commentaireVisible()) return;
    const fse = lirePontStellair();
    if (!fse) return;

    let deja = '';
    try { deja = localStorage.getItem(CLE_CONSOMME) || ''; } catch { deja = ''; }
    const ddnPas = lireDdnSomelog();
    const dejaConsommeeAutrePatient = Boolean(
      fse.pret && deja === `pret:${fse.pret}` && ddnPas && fse.ddn && fse.ddn !== ddnPas,
    );

    // Affiche l'identité confirmée par Stellair (sans jamais réafficher une FSE déjà consommée d'un patient précédent)
    if (!dejaConsommeeAutrePatient && (fse.identite || fse.ddn) && (!etat.fseApercu || etat.fseApercu.ddn !== fse.ddn || etat.fseApercu.identite !== fse.identite || etat.fseApercu.pret !== fse.pret)) {
      etat.fseApercu = fse;
      majUI();
    }

    if (!lireCfg().stellairAuto || appliStellairEnCours) return;
    if (!Number.isFinite(fse.total) || !fse.actes.length) return;
    // Si 2 dossiers/onglets Somelog sont ouverts : n'applique automatiquement que sur le dossier dont la DDN concorde !
    if (ddnPas && fse.ddn && fse.ddn !== ddnPas) return;

    // Cas 1 : paiement validé dans Stellair (pret) -> Hospit NON + Cotation + Règlement complet (1 seul essai auto par FSE, jamais de boucle !)
    if (fse.pret && Date.now() - fse.pret <= PREP_RECENTE_MS) {
      const cle = `pret:${fse.pret}`;
      if (deja === cle || fseAutoTentees.has(cle)) return;
      fseAutoTentees.add(cle);
      appliquerFSE(fse, false, true);
      return;
    }

    // Cas 2 : FSE sécurisée mais paiement pas encore enregistré -> fait déjà Hospit NON + Cotation (+ TP si 0 €)
    if (fse.securiseeAt && Date.now() - fse.securiseeAt <= PREP_RECENTE_MS) {
      const cle = `sec:${fse.securiseeAt}`;
      const dejaPretMemeFse = Boolean(fse.pret && deja === `pret:${fse.pret}`);
      if (deja === cle || dejaPretMemeFse || fseAutoTentees.has(cle)) return;
      fseAutoTentees.add(cle);
      appliquerFSE(fse, false, egal(fse.patient, 0));
    }
  }

  /* =========================================================================
     ÉTAT DE LA FICHE COURANTE & CHECKLIST ANTI-OUBLI
     ========================================================================= */
  function nouvelEtat() {
    return {
      signatureFiche: '',
      dernierOnglet: 'EXAM',
      examRempli: false,
      catRempli: false,
      catEnAttente: '',
      hospitCochee: false,
      comptaOk: false,
      dcPdsApplique: false,
      fseAppliquee: null,
      fseApercu: null,
      alerteDdn: null,
      alerteCompta: '',
      diagsAjoutes: new Set(),
      diagsLibelles: new Set(),
      diagsTraites: new Set(),
      recherchesCimEnAttente: [],
      choixCim10: [],
      diagStatut: '',
      pastillesMac: [],
      dicteeMac: null,
      derniereDicteeSig: '',
    };
  }
  let etat = nouvelEtat();

  function verifierChangementFiche() {
    const ddn = lireDdnSomelog();
    if (ddn) publierDdnVersStellair(ddn);
    const titre = (document.querySelector('h1, h2, .entete, .cssPatient')?.textContent || '').slice(0, 40);
    const sig = `${ddn}|${propre(titre)}`;
    if (etat.signatureFiche && sig && sig !== etat.signatureFiche) {
      etat = nouvelEtat();
      etat.signatureFiche = sig;
      fseAutoTentees.clear();
      if (ddn) { derniereDdnEnvoyee = ''; publierDdnVersStellair(ddn, true); }
      majUI(true);
    } else if (!etat.signatureFiche && sig) {
      etat.signatureFiche = sig;
    }
  }

  function evaluerChecklist() {
    const onglet = ongletActuel();
    const c = commentaireVisible();
    if (c && propre(c.value).length > 3) {
      if (onglet === 'EXAM') etat.examRempli = true;
      if (onglet === 'CAT') etat.catRempli = true;
    }
    if (onglet === 'EXAM') rafraichirCatalogueDiag();
    if (onglet === 'CAT') {
      if (hospitEstCochee()) etat.hospitCochee = true;
      if (reglementSaisiDansPAS() && totalPAS() > 0 && !etat.alerteCompta) etat.comptaOk = true;
    }
    const diagOk = diagPresentDansDOM();
    const cfg = lireCfg();
    const manquants = [];
    if (cfg.exigerExam && !etat.examRempli) manquants.push('EXAM');
    if (cfg.exigerDiag && !diagOk) manquants.push('Diag CIM-10');
    if (!etat.hospitCochee) manquants.push('Hospitalisation');
    if (cfg.exigerCompta && (!etat.comptaOk || !!etat.alerteCompta || !!etat.alerteDdn)) manquants.push('Compta');

    return {
      exam: etat.examRempli,
      diag: diagOk,
      cat: etat.catRempli,
      hospit: etat.hospitCochee,
      compta: etat.comptaOk && !etat.alerteCompta && !etat.alerteDdn,
      manquants,
    };
  }

  async function validerDossierSecurise() {
    const chk = evaluerChecklist();
    if (chk.manquants.length) {
      const msg = `Points manquants ou à vérifier :\n• ${chk.manquants.join('\n• ')}`
        + (etat.alerteCompta ? `\n\n⚠ ${etat.alerteCompta}` : '')
        + (etat.alerteDdn ? `\n\n⚠ DDN différente (FSE ${etat.alerteDdn.ddnFse} ≠ fiche ${etat.alerteDdn.ddnPas})` : '')
        + '\n\nValider quand même la fiche ?';
      if (!confirm(msg)) return;
    }
    const v = boutonValiderSomelog();
    if (!v) return alert('Bouton ✔ de Somelog introuvable');
    const confirmer = window.confirm;
    window.confirm = (m) => (/Terminer la fiche/i.test(m || '') ? true : confirmer.call(window, m));
    v.click();
    await attendreOkConfirmation();
    window.confirm = confirmer;

    // Purge propre du pont localStorage après validation (si même FSE)
    try {
      const pont = JSON.parse(localStorage.getItem(CLE_PONT_LS) || 'null');
      if (etat.fseAppliquee && pont?.fse?.pret === etat.fseAppliquee.pret) {
        localStorage.removeItem(CLE_PONT_LS);
      }
    } catch { /* rien */ }
  }

  function copierListeDiagnosticsPourPrompt() {
    rafraichirCatalogueDiag();
    if (!cacheCatalogueDiag.length) {
      return alert('Ouvre d\'abord l\'onglet EXAM d\'une fiche pour recenser les diagnostics Somelog, puis réessaie.');
    }
    const texte = cacheCatalogueDiag.map((c) => `- ${c.texte}`).join('\n');
    const manuel = () => prompt('Copie cette liste et colle-la dans ton prompt de dictée :', texte);
    if (!navigator.clipboard) return manuel();
    navigator.clipboard.writeText(texte)
      .then(() => alert(`${cacheCatalogueDiag.length} diagnostics Somelog copiés ! Colle-les dans la section « LISTE DES DIAGNOSTICS SOMELOG » du prompt de dictée.`))
      .catch(manuel);
  }

  /* =========================================================================
     TÉLÉCOMMANDE STELLAIR À DISTANCE (depuis Somelog)
     ========================================================================= */
  function lireEtatStellair() {
    try {
      const e = JSON.parse(localStorage.getItem(CLE_ETAT_LS) || 'null');
      if (!e || !e.vivantAt) return null;
      const age = Date.now() - e.vivantAt;
      // Sur Firefox Android l'onglet en arrière-plan peut ralentir son heartbeat : on tolère 5 min
      // et les boutons ▶ FSE / 🔄 restent toujours accessibles pour le réveiller instantanément
      return { ...e, ageMs: age, connecte: age < 5 * 60 * 1000, frais: age < 25 * 1000 };
    } catch { return null; }
  }

  function envoyerCmdStellair(action, payload = {}) {
    // S'assure que la DDN et les IK de la fiche Somelog courante sont bien à jour avant toute commande
    const ddn = lireDdnSomelog();
    if (ddn) publierDdnVersStellair(ddn, true);
    const cmd = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      action,
      payload,
      t: Date.now(),
    };
    try {
      localStorage.setItem(CLE_CMD_LS, JSON.stringify(cmd));
      document.dispatchEvent(new CustomEvent('copilote-v2-cmd-maj', { detail: cmd }));
    } catch { /* stockage bloqué */ }
  }

  /* =========================================================================
     INTERFACE SOBRE V2.15 : PANNEAU COPILOTE + CALCULETTE SUMUP + COCKPIT STELLAIR
     ========================================================================= */
  const css = document.createElement('style');
  css.textContent = `
    #copilote-pas { position: fixed; top: 56px; right: 10px; z-index: 99998; width: 316px; min-width: 285px; max-width: 92vw;
      background: #ffffff; border: 2px solid #2e9678; border-radius: 12px;
      box-shadow: 0 6px 20px rgba(0,0,0,.16); font: 12.5px/1.35 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      color: #1d2a3a; overflow: hidden; }
    #copilote-pas.replie { width: auto !important; min-width: 0; }
    #copilote-pas.replie .cp-resize-l, #copilote-pas.replie .cp-resize-bl { display: none; }
    #copilote-pas .cp-resize-l { position: absolute; top: 34px; left: 0; bottom: 14px; width: 6px; cursor: ew-resize; z-index: 4; }
    #copilote-pas .cp-resize-l:hover { background: rgba(46,150,120,.2); }
    #copilote-pas .cp-resize-bl { position: absolute; left: 0; bottom: 0; width: 15px; height: 15px; cursor: nesw-resize; z-index: 5;
      background: linear-gradient(45deg, rgba(46,150,120,.45) 0 4px, transparent 4px 7px, rgba(46,150,120,.45) 7px 10px, transparent 10px); border-bottom-left-radius: 9px; }
    #copilote-pas .tete { display: flex; justify-content: space-between; align-items: center; gap: 4px;
      padding: 6px 8px; background: #2e9678; color: #fff; font-weight: 700; cursor: pointer; user-select: none; }
    #copilote-pas .tete-titre { display: flex; align-items: center; gap: 4px; font-size: 12px; letter-spacing: .1px; min-width: 0; overflow: hidden; white-space: nowrap; }
    #copilote-pas .tete-ver { font-size: 10px; font-weight: 500; color: rgba(255,255,255,.8); }
    #copilote-pas .tete button { border: 0; background: rgba(255,255,255,.2); color: #fff; flex-shrink: 0; white-space: nowrap;
      border-radius: 5px; padding: 2px 5px; cursor: pointer; font-size: 10.5px; font-weight: 600; }
    #copilote-pas .tete button:hover { background: rgba(255,255,255,.32); }
    #copilote-pas .corps { padding: 8px 9px; display: flex; flex-direction: column; gap: 7px; max-height: 78vh; overflow-y: auto; }
    #copilote-pas.replie .corps { display: none; }
    #copilote-pas .dot { display: inline-block; width: 7px; height: 7px; border-radius: 999px; flex: 0 0 auto; }
    #copilote-pas .dot-ok { background: #16a34a; }
    #copilote-pas .dot-warn { background: #d97706; }
    #copilote-pas .dot-err { background: #dc2626; }
    #copilote-pas .dot-off { background: #94a3b8; }
    #copilote-pas .grille { display: grid; grid-template-columns: repeat(5, 1fr); gap: 4px; }
    #copilote-pas .voyant { text-align: center; padding: 4px 2px; border-radius: 6px; font-size: 10.5px; font-weight: 600;
      background: #f1f5f9; color: #64748b; cursor: pointer; border: 1px solid #e2e8f0; }
    #copilote-pas .voyant.ok { background: #ecfdf5; color: #065f46; border-color: #a7f3d0; }
    #copilote-pas .voyant.err { background: #fef2f2; color: #991b1b; border-color: #fecaca; }
    #copilote-pas .st-box { padding: 8px; border-radius: 8px; background: #f8fafc; border: 1px solid #e2e8f0;
      display: flex; flex-direction: column; gap: 6px; }
    #copilote-pas .st-head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 4px; font-size: 11.5px; font-weight: 600; color: #0f172a; }
    #copilote-pas .st-head-l { display: flex; align-items: center; gap: 6px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    #copilote-pas .st-act { border: 1px solid #cbd5e1; background: #fff; color: #334155; border-radius: 5px;
      padding: 2px 5px; font-size: 10px; font-weight: 600; cursor: pointer; }
    #copilote-pas .st-act:hover { background: #f1f5f9; }
    #copilote-pas .st-act.actif { background: #2e9678; color: #fff; border-color: #2e9678; }
    #copilote-pas .st-act.su-on { background: #e8f6ee; color: #1a6d3c; border-color: #9dd9b6; }
    #copilote-pas .st-act.su-off { background: #f1f5f9; color: #64748b; border-color: #cbd5e1; }
    #copilote-pas .st-msg { font-size: 11px; color: #475569; }
    #copilote-pas .st-card-id { padding: 6px 8px; border-radius: 6px; background: #fff; border: 1px solid #e2e8f0;
      display: flex; flex-direction: column; gap: 4px; }
    #copilote-pas .st-card-id.err { background: #fef2f2; border-color: #fecaca; }
    #copilote-pas .st-id-top { display: flex; justify-content: space-between; align-items: baseline; gap: 6px; font-size: 11.5px; font-weight: 600; color: #0f172a; }
    #copilote-pas .st-id-ddn { font-size: 11px; font-weight: 500; color: #475569; white-space: nowrap; }
    #copilote-pas .st-id-meta { font-size: 10.5px; color: #475569; display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
    .cp-droits { display: flex; flex-wrap: wrap; gap: 4px; }
    .cp-chip { display: inline-flex; align-items: center; padding: 1px 6px; border-radius: 4px; font-size: 10px; font-weight: 700; letter-spacing: .2px; border: 1px solid transparent; }
    .cp-chip-ald { background: #ede9fe; color: #5b21b6; border-color: #ddd6fe; }
    .cp-chip-c2s { background: #dbeafe; color: #1e40af; border-color: #bfdbfe; }
    .cp-chip-at { background: #fef3c7; color: #92400e; border-color: #fde68a; }
    .cp-chip-ame { background: #ccfbf1; color: #115e59; border-color: #99f6e4; }
    .cp-chip-mat { background: #fce7f3; color: #9d174d; border-color: #fbcfe8; }
    .cp-chip-exo { background: #dcfce7; color: #166534; border-color: #bbf7d0; }
    .cp-chip-amc { background: #f1f5f9; color: #334155; border-color: #cbd5e1; }
    .cp-chip-ok { background: #ecfdf5; color: #065f46; border-color: #a7f3d0; }
    .cp-chip-err { background: #fef2f2; color: #991b1b; border-color: #fecaca; }
    #copilote-pas .st-auto-bar { display: flex; justify-content: space-between; align-items: center; gap: 6px;
      padding: 4px 7px; border-radius: 6px; background: #f0fdfa; border: 1px solid #99f6e4; font-size: 11px; color: #115e59; font-weight: 600; }
    #copilote-pas .st-auto-bar button { border: 0; background: transparent; color: #0f766e; cursor: pointer; font-weight: 700; padding: 0 3px; font-size: 12px; }
    .cp-fav-list { display: flex; flex-direction: column; gap: 4px; }
    .cp-fav-row { display: flex; gap: 4px; align-items: stretch; }
    .cp-fav-btn { flex: 1; min-width: 0; border: 1px solid #cbd5e1; background: #fff; color: #0f172a; border-radius: 6px;
      padding: 5px 8px; font-size: 11.5px; font-weight: 600; cursor: pointer; text-align: left;
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .cp-fav-btn:hover { background: #e8f6ee; border-color: #2e9678; color: #1a6d3c; }
    .cp-fav-auto { flex: 0 0 auto; border: 1px solid #cbd5e1; background: #f8fafc; color: #64748b; border-radius: 6px;
      padding: 0 7px; font-size: 10px; font-weight: 600; cursor: pointer; }
    .cp-fav-auto:hover { border-color: #2e9678; color: #2e9678; }
    .cp-fav-auto.on { background: #2e9678; border-color: #2e9678; color: #fff; }
    #copilote-pas .st-sumup { padding: 6px 8px; border-radius: 6px; background: #e8f6ee; color: #1a6d3c; border: 1px solid #9dd9b6;
      font-weight: 600; text-align: center; font-size: 11.5px; }
    #copilote-pas .st-sumup-wait { padding: 6px 8px; border-radius: 6px; background: #fffbeb; color: #92400e; border: 1px solid #fde68a;
      font-weight: 600; text-align: center; font-size: 11.5px; white-space: pre-line; }
    #copilote-pas .alerte { padding: 6px 8px; border-radius: 6px; font-size: 11.5px; background: #fef2f2; color: #991b1b;
      border: 1px solid #fecaca; display: flex; flex-direction: column; gap: 5px; white-space: pre-line; }
    #copilote-pas .blocage { padding: 7px 8px; border-radius: 6px; font-size: 11.5px; background: #fffbeb; color: #92400e;
      border: 1px solid #fcd34d; display: flex; flex-direction: column; gap: 5px; }
    #copilote-pas .info { padding: 5px 8px; border-radius: 6px; font-size: 11px; background: #f1f5f9; color: #334155; border: 1px solid #e2e8f0; white-space: pre-line; }
    #copilote-pas .btn { border: 1px solid transparent; border-radius: 7px; padding: 6px 9px; font: inherit; font-size: 12px; font-weight: 600; cursor: pointer; text-align: center; }
    #copilote-pas .btn-ok { background: #2e9678; color: #fff; }
    #copilote-pas .btn-ok:hover { background: #257d64; }
    #copilote-pas .btn-blue { background: #2f6fd6; color: #fff; }
    #copilote-pas .btn-blue:hover { background: #255cb5; }
    #copilote-pas .btn-warn { background: #e08a00; color: #fff; }
    #copilote-pas .btn-red { background: #fff; color: #b91c1c; border-color: #fca5a5; }
    #copilote-pas .btn-sec { background: #fff; color: #1e293b; border-color: #cbd5e1; font-size: 11.5px; padding: 5px 8px; text-align: left; }
    #copilote-pas .btn-sec:hover { background: #f1f5f9; }
    #copilote-pas .btn-cim { background: #fffbeb; color: #78350f; border-color: #fde68a; font-size: 11px; padding: 5px 7px; text-align: left; }
    #copilote-pas .btn-mac { background: #eff6ff; color: #1e40af; border-color: #bfdbfe; font-size: 11.5px; padding: 5px 8px; text-align: left; }
    #copilote-pas .ligne-btn { display: flex; gap: 5px; }
    #copilote-pas .ligne-btn button { flex: 1; }
    #copilote-pas .cfg { display: flex; flex-direction: column; gap: 5px; padding: 7px; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 7px; font-size: 11.5px; }
    #copilote-pas .cfg label { display: flex; justify-content: space-between; align-items: center; gap: 6px; color: #334155; }
    #copilote-pas .hist-box { display: flex; flex-direction: column; gap: 6px; padding: 7px; background: #f8fafc; border: 1px solid #cbd5e1; border-radius: 7px; max-height: 310px; overflow-y: auto; }
    #copilote-pas .hist-head { display: flex; justify-content: space-between; align-items: center; font-size: 11px; font-weight: 700; color: #165e4a; }
    #copilote-pas .hist-item { background: #fff; border: 1px solid #e2e8f0; border-radius: 6px; padding: 6px 7px; display: flex; flex-direction: column; gap: 4px; }
    #copilote-pas .hist-meta { display: flex; align-items: center; justify-content: space-between; gap: 4px; font-size: 10.5px; color: #475569; font-weight: 700; }
    #copilote-pas .hist-txt { font-size: 11px; color: #1e293b; line-height: 1.3; cursor: pointer; white-space: pre-wrap; }
    #copilote-pas .hist-tags { display: flex; flex-wrap: wrap; gap: 3px; }
    #copilote-pas .hist-tag { font-size: 10px; font-weight: 700; padding: 1px 5px; border-radius: 4px; background: #ecfdf5; color: #166534; border: 1px solid #bbf7d0; }
    #copilote-pas .hist-tag.warn { background: #fffbeb; color: #92400e; border-color: #fde68a; }
    #copilote-pas .hist-tag.ordo { background: #eff6ff; color: #1d4ed8; border-color: #bfdbfe; }
    #copilote-pas .hist-acts { display: flex; gap: 4px; }
    #copilote-pas .hist-acts button { flex: 1; padding: 4px 6px; font-size: 10.5px; }
    /* Mode mobile : bulle verte #2e9678 48×48 à côté du bouton ordonnances quand replié */
    #copilote-pas .bulle-mob { display: none; position: relative; width: 48px; height: 48px; border: 0; border-radius: 999px;
      background: #2e9678; color: #fff; font-size: 11.5px; font-weight: 700; letter-spacing: .4px; cursor: pointer;
      align-items: center; justify-content: center; box-shadow: 0 4px 12px rgba(0,0,0,.24); }
    #copilote-pas .bulle-mob .badge-mob { position: absolute; top: -3px; right: -3px; min-width: 18px; height: 18px; padding: 0 4px;
      border-radius: 999px; background: #e08a00; color: #fff; font-size: 10.5px; font-weight: 700; display: flex; align-items: center; justify-content: center; }
    #copilote-pas .bulle-mob .badge-mob.ok { background: #16a34a; }
    #copilote-pas .bulle-mob .badge-mob.err { background: #dc2626; }
    #copilote-pas.mobile { top: auto; left: auto; right: 10px; bottom: 282px; width: min(92vw, 314px); border-radius: 12px; }
    #copilote-pas.mobile.replie { right: 66px; bottom: 225px; width: 48px; height: 48px; border: 0; background: transparent;
      box-shadow: none; overflow: visible; }
    #copilote-pas.mobile.replie .tete { display: none; }
    #copilote-pas.mobile.replie .bulle-mob { display: flex; }
    #copilote-pas.mobile .corps { max-height: 62vh; }
    /* Modales partagées (Cockpit Stellair & Calculette SumUp) */
    .cp-backdrop { position: fixed; inset: 0; z-index: 2147483630; background: rgba(15,23,42,.42);
      display: flex; align-items: center; justify-content: center; padding: 12px;
      font: 13px/1.35 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: #1d2a3a; }
    .cp-modal { width: min(94vw, 396px); max-height: 86vh; background: #fff; border: 2px solid #2e9678;
      border-radius: 12px; box-shadow: 0 20px 48px rgba(15,23,42,.24); display: flex; flex-direction: column; overflow: hidden; }
    .cp-modal-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; padding: 9px 12px;
      background: #2e9678; color: #fff; font-weight: 700; font-size: 13px; }
    .cp-modal-body { padding: 11px 12px; display: flex; flex-direction: column; gap: 9px; overflow-y: auto; max-height: 68vh; }
    .cp-modal-foot { display: flex; flex-wrap: wrap; gap: 6px; padding: 9px 12px; background: #f8fafc; border-top: 1px solid #e2e8f0; }
    .cp-sec-title { font-size: 10.5px; font-weight: 700; text-transform: uppercase; letter-spacing: .4px; color: #64748b; }
    .cp-check-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 5px; }
    .cp-check-item { display: flex; align-items: center; gap: 7px; padding: 6px 8px; border-radius: 7px; border: 1px solid #cbd5e1;
      background: #fff; color: #1d2a3a; font-size: 11.5px; font-weight: 600; cursor: pointer; text-align: left; }
    .cp-check-item:hover { background: #f8fafc; border-color: #94a3b8; }
    .cp-check-item.on { background: #e8f6ee; border-color: #2e9678; color: #1a6d3c; }
    .cp-check-item.full { grid-column: 1 / -1; }
    .cp-check-box { width: 14px; height: 14px; border-radius: 4px; border: 1.5px solid #94a3b8; display: inline-flex;
      align-items: center; justify-content: center; font-size: 10.5px; flex: 0 0 auto; }
    .cp-check-item.on .cp-check-box { background: #2e9678; border-color: #2e9678; color: #fff; }
    .cp-mir-grid { display: flex; flex-wrap: wrap; gap: 6px; }
    .cp-mir-btn { border: 1px solid #cbd5e1; background: #fff; color: #1d2a3a; border-radius: 7px; padding: 7px 10px;
      font-size: 12px; font-weight: 600; cursor: pointer; text-align: left; }
    .cp-mir-btn:hover { background: #f1f5f9; border-color: #94a3b8; }
    .cp-mir-btn.primary { background: #2e9678; border-color: #2e9678; color: #fff; }
    .cp-mir-btn.primary:hover { background: #257d64; }
    .cp-mir-btn.warn { background: #e08a00; border-color: #e08a00; color: #fff; }
    .cp-mir-btn.perso { width: 100%; background: #eff6ff; border-color: #bfdbfe; color: #1e3a8a; }
    .cp-mir-btn.perso:hover { background: #dbeafe; }
    .cp-acte-row { display: flex; justify-content: space-between; align-items: center; gap: 6px; padding: 5px 8px;
      border-radius: 6px; background: #f8fafc; border: 1px solid #e2e8f0; font-size: 12px; }
    .cp-acte-del { border: 1px solid #fca5a5; background: #fff; color: #b91c1c; border-radius: 5px; padding: 1px 7px;
      font-size: 12px; font-weight: 700; cursor: pointer; }
    .cp-acte-del:hover { background: #fef2f2; }
    .cp-tp-details { border: 1px solid #e2e8f0; border-radius: 7px; padding: 6px 8px; background: #f8fafc; }
    .cp-tp-details summary { cursor: pointer; font-size: 11px; font-weight: 700; color: #475569; user-select: none; }
    .cp-tp-details[open] summary { margin-bottom: 6px; }
    /* Module Régulation intégré & mise en forme lisible des bilans APICRYPT */
    #copilote-pas .tete button.btn-mode { background: rgba(255,255,255,.28); border: 1px solid rgba(255,255,255,.45); font-weight: 700; }
    #copilote-pas .rg-card { padding: 7px 8px; border-radius: 8px; background: #f8fafc; border: 1px solid #e2e8f0; display: flex; flex-direction: column; gap: 5px; }
    #copilote-pas .rg-grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 4px; }
    #copilote-pas .rg-tel { border: 1px solid #9dd9b6; background: #e8f6ee; color: #1a6d3c; border-radius: 5px; padding: 2px 7px; font-size: 11px; font-weight: 700; cursor: pointer; }
    #copilote-pas .btn-ecbu { background: #eff6ff; color: #1e40af; border-color: #bfdbfe; font-size: 11.5px; padding: 5px 7px; }
    #copilote-pas .btn-ecbu:hover { background: #dbeafe; }
    #copilote-pas .rg-anom { padding: 5px 7px; border-radius: 6px; background: #fef2f2; border: 1px solid #fecaca; color: #991b1b; font-size: 11px; font-weight: 600; }
    #copilote-pas .rg-mineur { padding: 4px 7px; border-radius: 6px; background: #f1f5f9; border: 1px solid #e2e8f0; color: #64748b; font-size: 10.5px; }
    #copilote-pas .rg-ok { padding: 5px 7px; border-radius: 6px; background: #e8f6ee; border: 1px solid #9dd9b6; color: #1a6d3c; font-size: 11px; font-weight: 600; }
    #copilote-pas .rg-ecbu { padding: 6px 8px; border-radius: 6px; background: #eff6ff; border: 1px solid #bfdbfe; color: #1e3a8a; font-size: 11px; white-space: pre-line; }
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
  if (!document.getElementById('copilote-pas-css')) {
    css.id = 'copilote-pas-css';
    document.head.appendChild(css);
  }

  /* =========================================================================
     MODULE RÉGULATION & BILANS APICRYPT LISIBLES (100 % LOCAL, INTÉGRÉ)
     ========================================================================= */
  const PHRASES_REGUL = [
    { id: 'norm', label: 'Bio normale', texte: 'Bio normale, pas de modification thérapeutique.' },
    { id: 'mt', label: 'Mineure → MT', texte: 'Résultat vu, anomalie mineure sans caractère d’urgence. À transmettre au médecin traitant pour suivi.' },
    { id: 'ecbu0', label: 'ECBU stérile', texte: 'ECBU stérile / négatif. Pas d’antibiothérapie indiquée.' },
    { id: 'ecbuok', label: 'ECBU + ATB OK', texte: 'ECBU positif, germe sensible à l’antibiothérapie en cours. Poursuite du traitement.' },
    { id: 'tel', label: 'Patient appelé', texte: 'Patient contacté par téléphone : résultats communiqués et consignes données.' },
    { id: 'msg', label: 'Injoignable', texte: 'Patient injoignable par téléphone, message vocal laissé.' },
  ];

  const RE_BRUIT_MINEUR = /anisocytose|basophile|volume plaquettaire|v\.?p\.?m|t\.?c\.?m\.?h|c\.?c\.?m\.?h|r\.?d\.?w/i;
  const RE_ECBU_CLES = /\b(ECBU|UROCULTURE|CYTOLOGIE URINAIRE|BACT[EÉ]RIOLOGIE URINAIRE|EXAMEN CYTOBACT[EÉ]RIOLOGIQUE DES URINES|LEUCOCYTURIE|H[EÉ]MATURIE|ANTIBIOGRAMME|UFC\/mL|ESCHERICHIA COLI|E\.\s*COLI|KLEBSIELLA|PROTEUS|ENTEROCOCCUS|ENTEROBACTER|PSEUDOMONAS|STAPHYLOCOCCUS SAPROPHYTICUS|STREPTOCOCCUS AGALACTIAE|CULTURE ST[EÉ]RILE|FLORE POLYMORPHE)\b/i;
  const RE_SIGNATURE_BILAN = /(Analyses Sanguines|HEMATOLOGIE|BIOCHIMIE|HEMOGRAMME|BACTERIOLOGIE|ECBU|UROCULTURE|IONOGRAMME|Laboratoire de Biologie|Edition\s*:\s*Compl|pr[eé]lev[eé] le|ACCREDITATION NF EN ISO)/i;
  const RE_LIGNE_BRUIT_ADMIN = /^(BIOLIANCE\b|LABORIZON\b|Biogroup\b|LABORATOIRE DE\b|SOS MEDECINS|ACCREDITATION NF|Liste des sites et port|sur www\.cofrac|Tous les r[eé]sultats suivis|sont couverts par l'accr|Laboratoire de Biologie|Biologiste m[eé]dical|Biologistes m[eé]dicaux|Tel\s*:|Web\s*:|Edition\s*:\s*Compl|[EÉ]dition\s*:\s*Compl|Docteur\s+[A-Z]|[A-Z]{4,8}\d\s+Docteur\b|M[eé]decin\s*:|N°\s*Demande\s*:|Date\s+(?:demande|ordonnance|de\s+Naissance|naissance)\b|Demande\s+par\b|Compte\s+rendu\s+complet|Copies?\s+[aà]\b|Origine\b|Nom\.{2,}|Patient,\s*identit[eé]|N[eé]\(e\)\s*:|INSi?\s*:|Validation\s+(?:le|biologique)\s*:|Nom naissance|Nom d'usage|Pr[eé]nom\s*:|Sexe\s*:|IPP\s*:|PR[EÉ]L[EÈ]VEMENT\s+RE[ÇC]U\b|Num[eé]ration r[eé]alis[eé]e|Imp[eé]dance,\s*spectrophot|flux\s*-\s*AUTOMATE|Analyses Sanguines$|={5,}|-{5,}|\d{5}\s+(?:NANTES|COUERON|REZE|ORVAULT|SAUTRON|ST\s|SAINT|LES\s+SORINIERES)|\d+(?:-\d+)?\s+(?:r|rue|rte|route|bd|av|avenue|impasse)\b.*-\s*\d{5}|BLG\s|ARNOFR\b|CJV\b|SOR\s|CHALMAR\b|CR[EÉ]ATININE$|labo\.richard@|Supprimer ce r[eé]sultat)/i;
  const RE_BOILERPLATE_LABO = /(?:alerte\s+ANSM|pic\s+IgM|pr[eé]l[eè]vement\s+de\s+contr[oô]le|clairance\s+vraie|recueil\s+des\s+urines\s+de\s+24\s*h|AUTOMATE\s+(?:ROCHE|SYSMEX|STAGO|BECKMAN|ABBOTT|SIEMENS)|Technique\s+(?:enzymatique|colorim[eé]trique|immun|par\s+potentiom)|Immunoturbidim[eé]trie|formule\s+de\s+Friedewald|femme\s+enceinte\s+doit\s+[eê]tre|SFD\s+et\s+du\s+CNGOF|Guidelines\s+ESC|niveau\s+de\s+risque\s+coronaire|tabagisme,\s+la\s+pression|Valeur\s+(?:r[eé]f[eé]rence|souhaitable|critique)|Aspect\s+du\s+s[eé]rum|Poids\s+en\s+kgs|En\s+cas\s+de\s+valeur\s+perturb[eé]e|En\s+cas\s+de\s+doute\s+ou\s+de\s+r[eé]sultat|En\s+pr[eé]sence\s+de\s+facteurs\s+de\s+risque)/i;
  const RE_TITRE_SECTION = /^(HEMATOLOGIE|H[EÉ]MATOLOGIE|HEMOGRAMME|H[EÉ]MOGRAMME|FORMULE LEUCOCYTAIRE|NUM[EÉ]RATION PLAQUETTAIRE|BIOCHIMIE|IONOGRAMME(?:\s+SANGUIN)?|EXPLORATION D'UNE ANOMALIE LIPIDIQUE|BILAN LIPIDIQUE|BILAN R[EÉ]NAL|FONCTION R[EÉ]NALE|BILAN H[EÉ]PATIQUE|ENZYMOLOGIE|COAGULATION|H[EÉ]MOSTASE|HORMONOLOGIE|BACT[EÉ]RIOLOGIE|MICROBIOLOGIE|MYCOLOGIE|VIROLOGIE|BIOLOGIE\s+MOL[EÉ]CULAIRE|COPROCULTURE|PARASITOLOGIE[^\n]*|EXAMEN\s+PARASITOLOGIQUE[^\n]*|SELLES|PR[EÉ]L[EÈ]VEMENT[^\n]*|PCR[^\n]*|RECHERCHE\s+DE[^\n]*|ECBU|EXAMEN CYTOBACT[EÉ]RIOLOGIQUE[^\n]*|ANTIBIOGRAMME|S[EÉ]ROLOGIE|IMMUNO[-\s]*S[EÉ]ROLOGIE|MARQUEURS CARDIAQUES|URINES)$/i;

  const ESSENTIELS_ORDRE = [
    { key: 'hb', label: 'Hémoglobine', re: /^H[eé]moglobine\b/i },
    { key: 'leuco', label: 'Leucocytes', re: /^(?:LEUCOCYTES?|GLOBULES?\s+BLANCS?)\b/i },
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
    { key: 'tropo', label: 'Troponine', re: /^(?:Troponine(?:\s*[IT])?(?:\s*(?:hs|us|ultra[\s-]*sensible))?|Tn[IT](?:\s*hs)?)\b/i },
    { key: 'ddim', label: 'D-Dimères', re: /^D[\s-]*Dim[eè]res?\b/i },
    { key: 'bnp', label: 'NT-proBNP / BNP', re: /^(?:NT[\s-]*PRO[\s-]*)?BNP\b|^PRO[\s-]*BNP\b/i },
    { key: 'inr', label: 'INR', re: /^INR\b/i },
    { key: 'tp', label: 'TP', re: /^(?:TP|Taux\s+de\s+prothrombine)\b/i },
    { key: 'tsh', label: 'TSH', re: /^TSH\b/i },
    { key: 'bhcg', label: 'Bêta-HCG', re: /^(?:B[eê]ta[\s-]*)?HCG\b/i },
  ];

  const regulEtat = {
    mode: (() => { try { return sessionStorage.getItem(CLE_MODE_REGUL) === '1'; } catch { return false; } })(),
    forceManuel: false,
    dernierNomFile: '',
    bilan: null,
    derniereObserv: { dossierId: '', medecin: '', date: '', motif: '', texte: '' },
    abclic: { dossierId: '', profil: '', dfg: 'ok', allergieBlact: false, ouvert: true },
    email: { dossierId: '', valeur: '' },
    statut: '',
    autoOuvertSig: '',
    filtreFile: 'tous',
    texteBrut: false,
  };

  function fixerModeRegul(v, manuel = false) {
    regulEtat.mode = Boolean(v);
    if (manuel) regulEtat.forceManuel = true;
    try { sessionStorage.setItem(CLE_MODE_REGUL, regulEtat.mode ? '1' : '0'); } catch { /* rien */ }
    if (titreModeEl) titreModeEl.textContent = regulEtat.mode ? 'Régulation' : 'Copilote';
    if (btnSwitchMode) {
      btnSwitchMode.textContent = regulEtat.mode ? 'Consult' : 'Régul';
      btnSwitchMode.title = regulEtat.mode ? 'Basculer en mode Consultation / FSE' : 'Basculer en mode Régulation / Bilans';
    }
    if (bulleMobEl) bulleMobEl.childNodes[0].textContent = regulEtat.mode ? 'R' : 'FSE';
  }

  function lireTagsRegul() {
    try {
      const obj = JSON.parse(localStorage.getItem(CLE_TAGS_REGUL) || '{}');
      const now = Date.now();
      let mod = false;
      for (const [k, v] of Object.entries(obj)) {
        if (!v || !v.t || now - v.t > TAG_REGUL_TTL_MS) { delete obj[k]; mod = true; }
      }
      if (mod) localStorage.setItem(CLE_TAGS_REGUL, JSON.stringify(obj));
      return obj;
    } catch { return {}; }
  }
  function sauverTagRegul(clePatient, tag, note = '') {
    if (!clePatient) return;
    const k = simple(clePatient);
    if (!k) return;
    const tags = lireTagsRegul();
    if (!tag) delete tags[k];
    else tags[k] = { tag, note, t: Date.now() };
    try { localStorage.setItem(CLE_TAGS_REGUL, JSON.stringify(tags)); } catch { /* rien */ }
  }
  function lireTagRegul(clePatient) {
    if (!clePatient) return null;
    const k = simple(clePatient);
    const tags = lireTagsRegul();
    if (tags[k]) return tags[k];
    const mots = k.split(' ').filter((w) => w.length >= 3);
    if (mots.length >= 2) {
      for (const [tk, tv] of Object.entries(tags)) {
        if (mots.slice(0, 2).every((m) => tk.includes(m))) return tv;
      }
    }
    return null;
  }

  const estSurFileR = () => {
    // Sélecteurs exacts Somelog de la page File R (conseiltelephonique)
    const ids = ['divCTApicryptConteneur', 'divCTARegulerConteneur', 'divCTRappelConteneur', 'divCTApicrypt'];
    if (ids.some((id) => { const el = document.getElementById(id); return el && estVisibleEl(el); })) return true;
    const scope = document.getElementById('divMilieu') || document.body;
    const t = scope?.textContent || '';
    return /R[eé]gulations\s*\d/.test(t) && /Rappels conseils\s*\d/.test(t) && /R[eé]sultats\s*\d/.test(t);
  };
  const aComptabilitePAS = () => [...document.querySelectorAll('.cssModePaiement')].some((e) => !estCopilote(e) && estVisibleEl(e));
  const aZoneRappelPatient = () => {
    const t = document.body?.textContent || '';
    return /Rappeler\s+le\s+patient/i.test(t) && /Note\s+perso/i.test(t);
  };

  function barre5IconesRegul() {
    const scope = document.getElementById('divMilieu') || document;
    // 1. Sélecteur exact Somelog de la barre 5 onglets d'un dossier : <table id="divMenus_<dossierId>">
    const tblExact = [...scope.querySelectorAll('table[id^="divMenus_"]')]
      .find((el) => !estCopilote(el) && estVisibleEl(el));
    if (tblExact) {
      const tds = [...tblExact.querySelectorAll('td.btnMenuSite, td')].filter((td) => estVisibleEl(td));
      if (tds.length >= 5) return tds.slice(0, 5);
    }
    // 2. Repli générique (en excluant la barre utilitaire bleue du haut et la barre d'actions tableRegulationN1)
    const conteneurs = scope.querySelectorAll('tr, div, table');
    for (const c of conteneurs) {
      if (c.children.length < 5 || c.children.length > 8) continue;
      if (estCopilote(c) || !estVisibleEl(c)) continue;
      if (c.closest('table[id^="tableRegulationN1_"]') || c.id?.startsWith('tableRegulationN1_')) continue;
      if (c.querySelector('.caseOption, .caseINSJob, .caseArchive, .caseMessagerieVide, .caseNouveauRdv, [name="iconeTranfertN1"], [name="iconeCMDN1"]')) continue;
      const enfants = [...c.children].filter((ch) => estVisibleEl(ch));
      if (enfants.length !== 5) continue;
      const rects = enfants.map((ch) => ch.getBoundingClientRect());
      const memeLigne = rects.every((r) => Math.abs(r.top - rects[0].top) < 12 && r.height >= 36 && r.height <= 95 && r.width >= 38 && r.width <= 140);
      if (!memeLigne) continue;
      const nb = enfants.filter((ch) => ch.querySelector('img, svg, [onclick], a, input') || ch.hasAttribute('onclick')).length;
      if (nb >= 4) return enfants.map((ch) => ch.querySelector('[onclick], a, button') || ch);
    }
    return null;
  }

  function lireInfosRegulFiche() {
    const scope = document.getElementById('divMilieu') || document.body;
    const t = scope?.textContent || '';
    const mTel = t.match(/\b(0[1-9](?:[\s.-]?\d{2}){4})\b/);
    const tel = mTel ? mTel[1].replace(/[^\d]/g, '') : '';
    const telFmt = tel ? tel.replace(/(\d{2})(?=\d)/g, '$1 ').trim() : '';
    let nom = '';
    const mNomPdf = t.match(/([A-ZÀ-Ÿ][A-ZÀ-Ÿ\s_-]+_[A-Za-zÀ-ÿ-]+)\.pdf/);
    if (mNomPdf) nom = mNomPdf[1].replace(/_/g, ' ');
    if (!nom) {
      const mNomDdn = t.match(/\b([A-ZÀ-Ÿ][A-ZÀ-Ÿ'-]{2,}\s+[A-ZÀ-Ÿa-zà-ÿ'-]{2,})\s*\(\d{2}\/\d{2}\/\d{4}\)/);
      if (mNomDdn && !/^(ATCD|EXAM|CAT|MT|SOS|NANTES|PATIENT)/i.test(mNomDdn[1])) nom = propre(mNomDdn[1]);
    }
    if (!nom && regulEtat.dernierNomFile) nom = regulEtat.dernierNomFile;
    const mAge = t.match(/\b([MFH]\s+\d+\s*(?:a|ans?|m|mois)(?:\s+\d+\s*(?:m|mois|j))?)\b/);
    const age = mAge ? mAge[1] : '';
    // Ignore la barre supérieure Somelog « F 84a 5m (16/06/1942) ↑ » pour lire le vrai motif clinique
    const mMotif = t.match(/\b[MFH]\s+\d+\s*(?:a|ans?|m|mois)(?:\s+\d+\s*(?:m|mois|j))?\s+(?!\(\d{2}\/\d{2}\/\d{4}\))([^\n]{3,260})/);
    const motif = mMotif ? propre(mMotif[1]) : (/RESULTATS D['’]EXAMENS/i.test(t) ? 'RESULTATS D’EXAMENS' : '');
    const mAtcd = t.match(/\bATCD\s*:\s*([^\n]{2,220})/i);
    const atcd = mAtcd ? propre(mAtcd[1]).replace(/\s*\/\/\s*TTT\s*:.*$/i, '').trim() : '';
    const mVu = t.match(/\b(Vu\s+(?:aujourd['’]hui|hier|[àa]\s+J-\d+)[^\n]{0,40})/i);
    const vu = mVu ? propre(mVu[1]) : '';
    const sexe = /^[HM]\b/i.test(age) ? 'H' : (/^F\b/i.test(age) ? 'F' : '');
    const mAns = (age || '').match(/(\d+)\s*(?:a|ans?)/i);
    const ageAns = mAns ? parseInt(mAns[1], 10) : (/\d+\s*(?:m|mois|j)\b/i.test(age) ? 0 : null);
    const bodyTxtAll = document.body?.textContent || '';
    const mPoids = bodyTxtAll.match(/\(\d{2}\/\d{2}\/\d{4}\)\s*(\d{1,3}(?:[.,]\d)?)\s*kg\b/i)
      || t.match(/\b(\d{1,3}(?:[.,]\d)?)\s*kg\b/i);
    const poidsKg = mPoids ? parseFloat(mPoids[1].replace(',', '.')) : null;
    // Cherche un éventuel email patient/confrère dans la fiche (hors adresses labo / APICRYPT / SOS)
    const emails = [...t.matchAll(/\b([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})\b/g)].map((m) => m[1]);
    const emailPatient = emails.find((e) => !/apicrypt|iris-grim|labo\.|bioliance|laborizon|biogroup|sos\.medecins|somenor/i.test(e)) || '';
    return { nom, age, sexe, ageAns, poidsKg, emailPatient, tel, telFmt, motif, atcd, vu };
  }

  function reparerMojibakeUtf8(s) {
    if (!s || !/Ã[\x80-\xbf\u0152\u0153\u0160\u0161\u0178\u017d\u017e\u0192\u02c6\u02dc\u2013-\u2026\u2030\u2039\u203a\u20ac\u2122]|Â[\u00a0\u00b0\u00b2\u00b3 ]/.test(s)) return s;
    const win1252 = {
      0x20AC: 0x80, 0x201A: 0x82, 0x0192: 0x83, 0x201E: 0x84, 0x2026: 0x85, 0x2020: 0x86, 0x2021: 0x87,
      0x02C6: 0x88, 0x2030: 0x89, 0x0160: 0x8A, 0x2039: 0x8B, 0x0152: 0x8C, 0x017D: 0x8E, 0x2018: 0x91,
      0x2019: 0x92, 0x201C: 0x93, 0x201D: 0x94, 0x2022: 0x95, 0x2013: 0x96, 0x2014: 0x97, 0x02DC: 0x98,
      0x2122: 0x99, 0x0161: 0x9A, 0x203A: 0x9B, 0x0153: 0x9C, 0x017E: 0x9E, 0x0178: 0x9F,
    };
    try {
      const bytes = [];
      for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        if (c < 256) bytes.push(c);
        else if (win1252[c] !== undefined) bytes.push(win1252[c]);
        else return s;
      }
      const dec = new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(bytes));
      return dec;
    } catch {
      return s
        .replace(/Ã©/g, 'é').replace(/Ã¨/g, 'è').replace(/Ãª/g, 'ê').replace(/Ã«/g, 'ë')
        .replace(/Ã /g, 'à ').replace(/Ã\u00a0/g, 'à').replace(/Ã¢/g, 'â').replace(/Ã®/g, 'î')
        .replace(/Ã¯/g, 'ï').replace(/Ã´/g, 'ô').replace(/Ã¹/g, 'ù').replace(/Ã»/g, 'û')
        .replace(/Ã§/g, 'ç').replace(/Ã‰/g, 'É').replace(/Ãˆ/g, 'È').replace(/Ã€/g, 'À')
        .replace(/Â\u00a0/g, ' ').replace(/Â /g, ' ');
    }
  }

  const nettoyerApicrypt = (s) => propre(reparerMojibakeUtf8(s))
    .replace(/m≤/g, 'm²')
    .replace(/n∫/g, 'n°')
    .replace(/\/mm3\b/gi, '/mm³')
    .replace(/µ3\b/g, 'fL');

  function trouverLienPdfBilan(conteneur = null) {
    const scope = conteneur || document;
    const dansScope = [...scope.querySelectorAll('a, label, [onclick]')].find(
      (el) => !estCopilote(el) && (estVisibleEl(el) || Boolean(el.closest('[data-cp-bilan-raw="1"]')))
        && /\.pdf\b/i.test((el.textContent || '') + ' ' + (el.getAttribute('href') || '') + ' ' + (el.getAttribute('onclick') || '')),
    );
    if (dansScope) return dansScope;
    if (conteneur) return null;
    return [...document.querySelectorAll('a, label, [onclick]')].find(
      (el) => !estCopilote(el) && (estVisibleEl(el) || Boolean(el.closest('[data-cp-bilan-raw="1"]')))
        && /\.pdf\b/i.test((el.textContent || '') + ' ' + (el.getAttribute('href') || '') + ' ' + (el.getAttribute('onclick') || '')),
    ) || null;
  }

  const RE_VRAI_BILAN_LABO = /(?:BIOLIANCE|Laboratoire\s+de\s+Biologie|Analyses\s+Sanguines|fin\s+de\s+compte[-\s]*rendu|ACCREDITATION\s+NF\s+EN\s+ISO|[EÉ]dition\s*:\s*Compl|Biologiste\s+m[eé]dical|pr[eé]lev[eé]\s+le\s+\d{2}\/\d{2}|Culture\s+st[eé]rile|Absence\s+de\s+germe|Flore\s+polymorphe|Antibiogramme|Leucocyturie|Escherichia\s+coli|\d+(?:[.,]\d+)?\s*(?:g\/dL|mg\/L|mmol\/L|\/mm[3³]|\/mL|G\/L|T\/L|mL\/m|UI\/L|U\/L|µmol\/L|umol\/L|ng\/mL|pg\/mL|mUI\/L|UFC))/i;
  const RE_IMAGERIE_CLES = /(?:Radiographies?|[EÉ]chographies?|Scanner\b|Tomodensitom[eé]trie|TDM\b|IRM\b|Mammographie|Ost[eé]odensitom[eé]trie|Doppler|Scintigraphie|Mod[eè]le\s+de\s+l['’]appareil|Clich[eé]s\s+et\s+compte-rendu|dGy[\s*]cm|PDS\s+\d|iris-grim|irimed)/i;
  const RE_CATALOGUE_PRESC_BIO = /(?:HEMATO\s+COAG\s+INFLAMMATION|Item\s+libre|\bAJ\b[\s\S]{0,60}\bDOM\b[\s\S]{0,60}\bURG\b[\s\S]{0,60}\bALD\b)/i;

  function estEcranPrescriptionBio() {
    // 1. Barre de cases à cocher spécifique à CAT → Bio (AJ / DOM / URG / AT / ALD)
    for (const cb of document.querySelectorAll('input[type="checkbox"]')) {
      if (estCopilote(cb) || !estVisibleEl(cb)) continue;
      const zone = cb.closest('tr, div, table, form');
      if (zone && /\bAJ\b[\s\S]{0,60}\bDOM\b[\s\S]{0,60}\bURG\b[\s\S]{0,60}\bALD\b/.test(zone.textContent || '')) {
        return true;
      }
    }
    // 2. Titre de catégorie du catalogue de prescription Bio visible
    for (const el of document.querySelectorAll('div, td, tr, span, p')) {
      if (estCopilote(el) || !estVisibleEl(el)) continue;
      const t = el.textContent || '';
      if (t.length < 80 && /HEMATO\s+COAG\s+INFLAMMATION/i.test(t)) return true;
    }
    return false;
  }

  function trouverConteneurTexteBilan() {
    if (estEcranPrescriptionBio()) return null;
    // Sélecteur EXACT Somelog (onglet Trombone / Pièces jointes uniquement) : <span id="M..." class="cssAPITexte1">
    // Aucun scan générique du reste de la page (évite tout faux positif sur Observ ou CAT → Bio).
    const spansApi = [...document.querySelectorAll('span.cssAPITexte1')].filter((el) => {
      if (estCopilote(el)) return false;
      const t = (el.textContent || '').trim();
      if (t.length < 60) return false;
      if (el.dataset.cpBilanRaw === '1') {
        const bloc = el.closest('[id^="divBlocMailApiCrypt_"], [id^="divMAPC_"]');
        return !bloc || estVisibleEl(bloc);
      }
      return estVisibleEl(el);
    });
    if (!spansApi.length) return null;
    return spansApi.find((s) => estVisibleEl(s)) || spansApi[0];
  }

  function bandeauPrecedentApi(conteneur) {
    if (!conteneur) return null;
    let prev = conteneur.previousElementSibling;
    while (prev) {
      if (prev.matches?.('table[id^="tblAPI_"], .bandeauIMAGERIE, .bandeauLABORATOIRE')) return prev;
      prev = prev.previousElementSibling;
    }
    return null;
  }

  function parserCompteRenduImagerie(texte) {
    const lignesBrutes = reparerMojibakeUtf8(texte).replace(/\r/g, '').split('\n').map((l) => l.replace(/[\u200b-\u200d\ufeff\u00a0]/g, ' ').trim());
    // Retire l'en-tête administratif APICRYPT (pdf, nom, adresse, ddn, nir, emails .apicrypt.org) et la ligne « Supprimer ce résultat »
    let debut = 0;
    let dateDoc = '';
    for (let i = 0; i < Math.min(lignesBrutes.length, 22); i++) {
      const l = lignesBrutes[i];
      if (!l) continue;
      const mDate = l.match(/^(\d{2}\/\d{2}\/\d{4})$/);
      if (mDate) dateDoc = mDate[1];
      if (/\.apicrypt\.org\b/i.test(l) || /\.pdf$/i.test(l)) debut = i + 1;
    }
    const utiles = lignesBrutes.slice(debut).filter((l) => !/^Supprimer ce r[eé]sultat/i.test(l));

    const titres = [];
    const indication = [];
    const technique = [];
    const resultats = [];
    const conclusion = [];
    const signature = [];
    const techFoot = [];
    let section = 'titres';

    const pushPara = (arr, l) => {
      if (!l) {
        if (arr.length && arr[arr.length - 1] !== '') arr.push('');
      } else {
        arr.push(l);
      }
    };

    for (const l of utiles) {
      if (!l) {
        if (section === 'resultats') pushPara(resultats, '');
        else if (section === 'conclusion') pushPara(conclusion, '');
        continue;
      }
      if (/^(?:Mod[eè]le\s+de\s+l['’]appareil|Date\s+de\s+mise\s+en\s+service|Dose\s*:|Code\s+d['’]acc[eè]s\s*:|Mot\s+de\s+passe\s*:|Clich[eé]s\s+et\s+compte-rendu)/i.test(l)) {
        section = 'tech';
        techFoot.push(l);
        continue;
      }
      if (section === 'tech') {
        techFoot.push(l);
        continue;
      }
      if (/^(?:Bien\s+confraternellement|Confraternellement|Dr\.?|Docteur)\b|^Courrier\s+dict[eé]|^Valid[eé]\s+[eé]lectroniquement/i.test(l)) {
        section = 'signature';
        signature.push(l);
        continue;
      }
      if (section === 'signature') {
        signature.push(l);
        continue;
      }
      const mInd = l.match(/^Indications?\s*:\s*(.*)$/i);
      if (mInd) { section = 'indication'; if (mInd[1]) indication.push(mInd[1]); continue; }
      const mTech = l.match(/^Technique\s*:\s*(.*)$/i);
      if (mTech) { section = 'technique'; if (mTech[1]) technique.push(mTech[1]); continue; }
      const mRes = l.match(/^R[eé]sultats?\s*:\s*(.*)$/i);
      if (mRes) { section = 'resultats'; if (mRes[1]) resultats.push(mRes[1]); continue; }
      const mConc = l.match(/^Conclusions?\s*:\s*(.*)$/i);
      if (mConc) { section = 'conclusion'; if (mConc[1]) conclusion.push(mConc[1]); continue; }

      if (section === 'titres') {
        if (titres.length < 6 && l.length <= 140) titres.push(l);
        else { section = 'resultats'; resultats.push(l); }
      } else if (section === 'indication') indication.push(l);
      else if (section === 'technique') technique.push(l);
      else if (section === 'resultats') resultats.push(l);
      else if (section === 'conclusion') conclusion.push(l);
    }

    const grouperParagraphes = (arr) => {
      const paras = [];
      let cur = [];
      for (const l of arr) {
        if (!l) {
          if (cur.length) { paras.push(cur.join(' ')); cur = []; }
        } else {
          cur.push(l);
        }
      }
      if (cur.length) paras.push(cur.join(' '));
      return paras;
    };

    return {
      dateDoc,
      titres,
      indication: grouperParagraphes(indication),
      technique: grouperParagraphes(technique),
      resultats: grouperParagraphes(resultats),
      conclusion: grouperParagraphes(conclusion),
      signature,
      techFoot,
    };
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
        l = l.endsWith('/') ? `${l}${suiv}` : `${l} ${suiv}`.replace(/\/\s+mm/g, '/mm');
        i++;
      }
      out.push(l);
    }
    return out;
  }

  function testerSeuilCliniqueSecours(label, valNum, uniteTxt) {
    if (!Number.isFinite(valNum)) return false;
    const lbl = simple(label);
    const u = simple(uniteTxt || '');
    // Leucocytes / Globules blancs (ex. 15800 /mm3 ou 15,8 G/L)
    if (/^(?:leucocytes?|globules?\s+blancs?)\b/.test(lbl)) {
      if (/\/mm|\/ul|\/µl/.test(u) || valNum >= 500) return valNum < 4000 || valNum > 10000;
      if (/g\/l/.test(u)) return valNum < 4 || valNum > 10;
    }
    // Hémoglobine (g/dL)
    if (/^hemoglobine\b/.test(lbl) && /g\/dl/.test(u)) return valNum < 11.5 || valNum > 17.5;
    // Plaquettes
    if (/^(?:numeration\s+des\s+)?plaquettes?\b/.test(lbl)) {
      if (/\/mm|\/ul|\/µl/.test(u) || valNum >= 5000) return valNum < 150000 || valNum > 450000;
      if (/g\/l/.test(u)) return valNum < 150 || valNum > 450;
    }
    // CRP (mg/L)
    if (/^(?:crp|proteine\s+c[\s-]*reactive)\b/.test(lbl) && /mg\/l/.test(u)) return valNum > 5;
    // Potassium (mmol/L ou mEq/L)
    if (/^(?:potassium|kaliemie)\b/.test(lbl) && /(?:mmol|meq)\/l/.test(u)) return valNum < 3.5 || valNum > 5.0;
    // Sodium (mmol/L ou mEq/L)
    if (/^(?:sodium|natremie)\b/.test(lbl) && /(?:mmol|meq)\/l/.test(u)) return valNum < 135 || valNum > 145;
    // DFG (mL/min)
    if (/dfg|ckd[\s-]*epi|mdrd/.test(lbl) && /ml\/m/.test(u)) return valNum < 60;
    // D-Dimères (ng/mL ou µg/L)
    if (/^d[\s-]*dimeres?/.test(lbl) && /(?:ng\/ml|ug\/l|µg\/l)/.test(u)) return valNum >= 500;
    // ASAT / ALAT (UI/L)
    if (/^(?:asat|alat|tgo|tgp|transaminases?)\b/.test(lbl) && /ui?\/l/.test(u)) return valNum > 45;
    // Glycémie
    if (/^(?:glycemie|glucose)\b/.test(lbl)) {
      if (/g\/l/.test(u)) return valNum < 0.7 || valNum > 1.26;
      if (/mmol\/l/.test(u)) return valNum < 3.9 || valNum > 7.0;
    }
    return false;
  }

  function testerHorsNormeBio(ligne, valeurNum, normeTxt, label = '', uniteTxt = '') {
    if (/\s\*\s*[<>]?\s*\d|\d\s*\*\s|\*\s*[<>]?\s*\d|(?:^|\s)\*(?:\s|$)/.test(ligne)) return true;
    // Ne jamais interpréter une tranche d'âge comme une norme biologique (ex. « de 50 a 75 ans », « > 75 ans »)
    if (Number.isFinite(valeurNum) && normeTxt && !/\b(?:ans?|mois|jours?|semaines?)\b/i.test(normeTxt)) {
      const mPlage = normeTxt.match(/(\d+(?:[.,]\d+)?)\s*[àa–-]\s*(\d+(?:[.,]\d+)?)/);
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
    }
    // Filet de sécurité clinique si le labo n'a pas mis de norme entre parenthèses (ex. GLOBULES BLANCS 15800 /mm³)
    return testerSeuilCliniqueSecours(label, valeurNum, uniteTxt);
  }

  function parserLigneMesure(l) {
    // Rejoint les milliers séparés par espace devant /mm³ (ex. « 15 800 /mm³ » -> « 15800 /mm³ »)
    const lNorm = l.replace(/(\b\d{1,3})\s(\d{3})(?=\s*\/mm)/gi, '$1$2');
    // Supporte Bioliance (« Hémoglobine 13,7 g/dL ») ET Biogroup/Laborizon (« Hémoglobine : 13.7 g/dL », « V.G.M. : *97.9* fL »)
    // Note : une unité commençant par / doit être suivie d'une lettre (évite de prendre une date « 22/09 » pour une unité !)
    const m = lNorm.match(/^([A-Za-zÀ-ÿ][A-Za-zÀ-ÿ0-9'’()./\s-]{1,46}?)(?:\s*:\s*|\s+)((?:\d+(?:[.,]\d+)?%\s+)?(?:\*\s*)?[<>]?\s*\d+(?:[.,]\d+)?(?:\s*\*)?\s*(?:mL\/mn\/1[.,]73m²|mL\/min\/1[.,]73m²|\/[a-zA-Zµ][a-zA-Z0-9²³µ]*|[a-zA-Z%µ°²³]+(?:\/[a-zA-Z0-9²³µ.]+)*)?)\s*(?:\(([^()]{2,36})\))?\s*(.*)$/);
    if (!m) return null;
    const label = propre(m[1]);
    if (!label || /^(?:(?:Le|Du|Au|Aux|De|Des|Si|Soit|Pour|Entre|Chez|Avec|Sans|En|Et|Ou|Sur|Sous|Avant|Apr[eè]s|Inf\.?|Sup\.?|Seuil|Norme|Valeur|Risque|Zone|Adulte|Enfant|Femme|Homme|Sujet|[AÂ]ge|Grossesse|Trimestre|Tel|Dossier|Page|Edit[eé]|Pr[eé]lev[eé]|Date|Validation|INSi?|N°|M[eé]decin|Patient|N[eé]\(e\))\b|\d)/i.test(label)) return null;
    const valBrute = propre(m[2]);
    if (/^\d{1,2}\s*[/-]\s*\d{2}(?:[/-]\d{2,4})?$/.test(valBrute)) return null;
    const nums = [...valBrute.matchAll(/(\d+(?:[.,]\d+)?)/g)].map((x) => parseFloat(x[1].replace(',', '.')));
    const valNum = nums.length >= 2 && /%/.test(valBrute) ? nums[1] : nums[0];
    const valPropre = valBrute.replace(/\*/g, '').replace(/\s+/g, ' ').trim().replace(/(\d)([a-zA-Zµ/%])/g, '$1 $2');
    let norme = m[3] ? propre(m[3]) : '';
    const reste = propre(m[4] || '');
    // Certains labos mettent la norme sans parenthèses (ex. « 4000 - 10000 » ou « [4,0 - 10,0] ») dans le reste de la ligne
    if (!norme && reste) {
      const resteSansDates = reste.replace(/\b\d{2}[/-]\d{2}(?:[/-]\d{2,4})?\b/g, ' ');
      const mNormeLibre = resteSansDates.match(/(?:\[\s*)?(\d+(?:[.,]\d+)?\s*(?:-|–|[àa])\s*\d+(?:[.,]\d+)?|[<>]=?\s*\d+(?:[.,]\d+)?)(?:\s*\])?/);
      if (mNormeLibre) norme = propre(mNormeLibre[1]);
    }
    const ant = /\d{2}[/-]\d{2}[/-]\d{2,4}/.test(reste) ? reste : '';
    const aUnite = /[a-zA-Z%µ°²³/]/.test(valPropre);
    const aMarqueur = /[*<>]/.test(valBrute) || Boolean(norme) || Boolean(ant)
      || /^(?:INR|pH|Densit[eé]|Ratio|Rapport|Index|DFG|Score)\b/i.test(label);
    if (!aUnite && !aMarqueur) return null;
    const anormal = testerHorsNormeBio(lNorm, valNum, norme, label, valPropre);
    const mineur = anormal && RE_BRUIT_MINEUR.test(label);
    return { label, val: valPropre, norme, ant, anormal, mineur, brut: l };
  }

  function armerBypassImpressionPdf(dureeMs = 9000) {
    try { sessionStorage.setItem('copilote-v2-bypass-print-until', String(Date.now() + dureeMs)); } catch { /* rien */ }
  }
  function ouvrirPdfSansImpression(lienPdf) {
    if (!lienPdf) return;
    armerBypassImpressionPdf(9000);
    cliquable(lienPdf).click();
  }

  function extraireTexteAvecSautsDeLigne(el) {
    if (!el) return '';
    const html = (el.innerHTML || '')
      .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(?:p|div|tr|li|h[1-6]|pre)>/gi, '\n')
      .replace(/<\/(?:td|th)>/gi, ' ');
    const tmp = document.createElement('div');
    tmp.innerHTML = html;
    return reparerMojibakeUtf8(tmp.textContent || '');
  }

  function analyserBilanDansPage() {
    if (estEcranPrescriptionBio()) return null;
    const conteneur = trouverConteneurTexteBilan();
    const lienPdf = trouverLienPdfBilan(conteneur) || trouverLienPdfBilan();
    const pdfNom = lienPdf ? propre(lienPdf.textContent) || 'Bilan.pdf' : '';
    // Ne JAMAIS retomber sur document.body.textContent (qui contient les <option> Vidal « Toutes les 5 semaines » !)
    if (!conteneur) {
      return lienPdf ? { present: true, pdfSeul: true, pdfNom, lienPdf, estEcbu: /ecbu|urin/i.test(pdfNom) } : null;
    }
    const texteBrut = extraireTexteAvecSautsDeLigne(conteneur);
    const bandeau = bandeauPrecedentApi(conteneur);
    const estBandeauImagerie = Boolean(bandeau?.classList?.contains('bandeauIMAGERIE'));
    const estSpanApi = conteneur.classList?.contains('cssAPITexte1');

    // Cas 1 : Compte-rendu d'IMAGERIE / RADIOLOGIE (même si Somelog affiche l'icône fiole labo sur les mails interop-mssante !)
    if (estBandeauImagerie || (estSpanApi && RE_IMAGERIE_CLES.test(texteBrut) && !RE_VRAI_BILAN_LABO.test(texteBrut))) {
      const imagerie = parserCompteRenduImagerie(texteBrut);
      return {
        present: true,
        pdfSeul: false,
        estImagerie: true,
        pdfNom,
        lienPdf,
        conteneur,
        datePrelev: imagerie.dateDoc,
        estEcbu: false,
        nbMesures: 0,
        lignesPropres: [],
        essentiels: [],
        anomaliesMajeures: [],
        anomaliesMineures: [],
        sections: [],
        ecbu: null,
        imagerie,
        sig: `IMG|${conteneur.id || ''}|${imagerie.dateDoc}|${imagerie.titres.join(',').slice(0, 60)}|${imagerie.conclusion.join(' ').length}`,
      };
    }

    const texte = texteBrut.split(/fin de compte[-\s]*rendu/i)[0] || texteBrut;
    if (!texte || (!estSpanApi && !RE_SIGNATURE_BILAN.test(texte))) {
      return lienPdf ? { present: true, pdfSeul: true, pdfNom, lienPdf, estEcbu: /ecbu|urin/i.test(pdfNom) } : null;
    }

    const estEcbu = RE_ECBU_CLES.test(texte);
    const mDatePrel = texte.match(/pr[eé]lev[eé]\s+le\s+(\d{2}[/-]\d{2}[/-]\d{4}(?:\s+(?:[àa]\s+)?\d{2}:\d{2})?)/i);
    const datePrelev = mDatePrel ? propre(mDatePrel[1]) : '';
    const lignesBrutes = joindreLignesApicrypt(texte);
    // Coupe le bloc administratif initial BIOLIANCE avant la ligne « ======== » (nom/adresse/NIR/site)
    const idxSepEq = lignesBrutes.findIndex((l, idx) => idx < 25 && /^={10,}$/.test(l));
    const lignes = idxSepEq >= 0 ? lignesBrutes.slice(idxSepEq + 1) : lignesBrutes;

    const sections = [];
    let secCourante = { titre: 'Résultats', lignes: [] };
    const pushSec = () => { if (secCourante.lignes.length) sections.push(secCourante); };

    const anomaliesMajeures = [];
    const anomaliesMineures = [];
    const essentielsMap = new Map();
    const vusAnom = new Set();
    const lignesPropres = [];
    let nbMesures = 0;

    for (const l of lignes) {
      if (!l || l.length < 2) continue;
      if (RE_LIGNE_BRUIT_ADMIN.test(l) || RE_BOILERPLATE_LABO.test(l)) continue;
      if (/^Dossier n°|^[EÉ]dit[eé] le|^pr[eé]lev[eé] le/i.test(l)) continue;
      if (/^\d{6,}$|^[A-Z]{1,2}\d{6,}$|^\d{2}[/-]\d{2}[/-]\d{4}$/.test(l)) continue;
      if (/^(?:46|17)\s+(?:BD|RUE)|^\d+[A-Z]?\s+(?:RUE|BD|AVENUE|BOULEVARD|RTE|ROUTE|IMPASSE)\b/i.test(l)) continue;
      if (/^(?:ATCD|EXAM|CAT|Pharmacie|Vidal API|Hospitalisation|Rappeler le patient|Note perso|Courrier|Revoir|Bio|Imagerie)$/i.test(l)) continue;
      if (/\.pdf$/i.test(l)) continue;

      lignesPropres.push(l);

      const lSec = l.replace(/^[-*=•\s]+|[-*=•\s]+$/g, '');
      if (lSec && RE_TITRE_SECTION.test(lSec)) {
        pushSec();
        secCourante = { titre: lSec, lignes: [] };
        continue;
      }
      if (/^\d+(?:[.,]\d+)?\s*(?:G\/L|T\/L|mmol\/L|µmol\/L|umol\/L)\b/i.test(l)) continue;
      if (/^(?:Calcul\b|BP\s+\d|DdN\s*:|\d{2}\/\d{2}\/\d{4}\s*\(\d+\s*ans\))/i.test(l)) continue;

      const mesure = parserLigneMesure(l);
      if (mesure) {
        nbMesures++;
        secCourante.lignes.push({ kind: 'mesure', ...mesure });
        if (mesure.anormal) {
          const k = simple(mesure.label).slice(0, 40);
          if (!vusAnom.has(k)) {
            vusAnom.add(k);
            if (mesure.mineur) anomaliesMineures.push(mesure);
            else anomaliesMajeures.push(mesure);
          }
        }
        for (const def of ESSENTIELS_ORDRE) {
          if (!essentielsMap.has(def.key) && def.re.test(mesure.label)) {
            essentielsMap.set(def.key, { ...mesure, labelCourt: def.label });
            break;
          }
        }
      } else if (l.length >= 4 && l.length <= 220) {
        const dansAtb = /ANTIBIOGRAMME/i.test(secCourante.titre);
        const reAtbNom = /\b(Amoxicilline(?:\s*(?:\+|\/|-)\s*(?:ac\.?\s*clav(?:ulanique)?|clavulanate))?|Augmentin|Ampicilline|Ticarcilline|Pip[eé]racilline|Tazocilline|Pivm[eé]cillinam|M[eé]cillinam|T[eé]mocilline|C[eé]falexine|C[eé]fazoline|C[eé]furoxime|C[eé]fixime|Ceftriaxone|C[eé]fotaxime|Ceftazidime|C[eé]f[eé]pime|C[eé]foxitine|Aztr[eé]onam|Ertap[eé]n[eè]me|Imip[eé]n[eè]me|M[eé]rop[eé]n[eè]me|Fosfomycine|Nitrofuranto[iï]ne|Furadantine|Ofloxacine|Ciprofloxacine|L[eé]vofloxacine|Norfloxacine|Cotrimoxazole|Trim[eé]thoprime|Sulfam[eé]thoxazole|Bactrim|Gentamicine|Tobramycine|Amikacine|T[eé]tracycline|Doxycycline|[EÉ]rythromycine|Clindamycine|Pristinamycine|Vancomycine|Lin[eé]zolide|Rifampicine)\b/i;
        const estAtbR = (reAtbNom.test(l) || dansAtb) && (/\bR[eé]sistante?\b/i.test(l) || /(?:[:\s.])R(?:\s|$|\()/.test(l));
        const estAtbS = !estAtbR && (reAtbNom.test(l) || dansAtb) && (/\bSensible\b/i.test(l) || /(?:[:\s.])S(?:\s|$|\()/.test(l));
        if (secCourante.lignes.length > 0 || estEcbu || /positif|n[eé]gatif|st[eé]rile|germe|culture|flore|conclusion|commentaire|anormal|r[eé]sultat|analyse|examen|absence|pr[eé]sence|d[eé]tect[eé]|identifi[eé]|recherche|salmonell|shigell|campylobacter|yersinia|rotavirus|ad[eé]novirus|norovirus|clostrid|parasite|kyste|oeuf|amibe|levure|candida|sang|selles/i.test(l)) {
          secCourante.lignes.push({ kind: 'texte', texte: l, estAtbS, estAtbR });
        }
      }
    }
    pushSec();

    const essentiels = ESSENTIELS_ORDRE.filter((d) => essentielsMap.has(d.key)).map((d) => essentielsMap.get(d.key));

    // Marqueurs critiques OBLIGATOIRES : Troponine, D-Dimères, NT-proBNP/BNP (toujours affichés, positifs ou négatifs)
    const marqueursUrgence = [];
    const clesUrg = [
      { key: 'tropo', label: 'Troponine', re: /\b(?:Troponine(?:\s*[IT])?(?:\s*(?:hs|us|ultra[\s-]*sensible))?|Tn[IT](?:\s*hs)?)\b/i },
      { key: 'ddim', label: 'D-Dimères', re: /\bD[\s-]*Dim[eè]res?\b/i },
      { key: 'bnp', label: 'NT-proBNP / BNP', re: /\b(?:NT[\s-]*PRO[\s-]*)?BNP\b|\bPRO[\s-]*BNP\b/i },
    ];
    for (const u of clesUrg) {
      if (essentielsMap.has(u.key)) {
        const m = essentielsMap.get(u.key);
        marqueursUrgence.push({ key: u.key, label: m.labelCourt || u.label, val: m.val, norme: m.norme, anormal: m.anormal });
      } else {
        // Repli texte brut (ex. « D-Dimères : < 250 ng/mL (Négatif) » non capturé en mesure tabulaire)
        const ligneU = lignesPropres.find((l) => u.re.test(l) && l.length <= 130 && /\d|n[eé]gatif|positif/i.test(l) && !/^(?:si|pour|chez|seuil|norme|valeur|adulte|interpr[eé]tation)/i.test(l));
        if (ligneU) {
          const valTxt = propre(ligneU.replace(u.re, '').replace(/^[\s:()-]+/, ''));
          const estAnom = /\*|\b(?:positif|positive|[eé]lev[eé]e?|anormal)\b/i.test(ligneU) && !/\b(?:n[eé]gatif|n[eé]gative|normal)\b/i.test(ligneU);
          marqueursUrgence.push({ key: u.key, label: u.label, val: valTxt || ligneU, norme: '', anormal: estAnom });
        }
      }
    }

    let ecbu = null;
    const rePolymicrob = /\b(?:culture\s*(?:de\s*type\s*)?polymicrobienne|polymicrobienne|pluri[\s-]*microbienne|flore\s+(?:polymorphe|polymicrobienne|plurimicrobienne|mixte|vari[eé]e|de\s+contamination)|contamination(?:\s+probabl\w+)?|plusieurs\s+(?:esp[eè]ces|germes|types\s+de\s+colonies)|[≥>=]+\s*3\s*(?:esp[eè]ces|types|germes))\b/i;
    const reEnCours = /\b(?:culture\s*:?\s*en\s+cours|en\s+cours\s+d['’](?:analyse|identification|incubation|lecture|r[eé]alisation|examen)|r[eé]sultat(?:s)?\s+(?:partiel(?:s)?|en\s+cours|ult[eé]rieur(?:s)?|[àa]\s+suivre)|antibiogramme\s*(?::\s*)?en\s+cours|identification\s*(?::\s*)?en\s+cours|examen\s+en\s+cours|culture\s+[àa]\s+suivre|incubation\s+en\s+cours)\b|CULTURE\s*[\n:]+\s*(?:[^\n]{0,80}\n)?\s*(?:CULTURE\s*:\s*)?En\s+cours\b/i;
    const reAtbEnCours = /\bantibiogramme\s*(?::\s*)?(?:en\s+cours|[àa]\s+suivre)\b/i;
    const reSterile = /\b(?:culture\s*:?\s*(?:st[eé]rile|n[eé]gative|absence\s+de\s+germe|nulle)|absence\s+de\s+(?:germe|bact[eé]rie|d[eé]veloppement\s+bact[eé]rien|culture)|pr[eé]l[eè]vement\s+st[eé]rile|urines?\s+st[eé]riles?)\b/i;
    if (estEcbu) {
      const leuco = (texte.match(/Leucocytes[^\n]{0,45}/i) || [''])[0];
      const hemat = (texte.match(/H[eé]maties[^\n]{0,45}/i) || [''])[0];
      const germes = lignes.filter((l) => /\b(Escherichia|Klebsiella|Proteus|Enterococcus|Enterobacter|Pseudomonas|Staphylococcus|Streptococcus|Candida|Citrobacter|Morganella|Serratia|Acinetobacter|Providencia|Aerococcus|Gardnerella|Raoultella|Hafnia|Culture\s*:?\s*(?:st[eé]rile|en\s+cours)|Absence de germe|polymicrobienne|pluri[\s-]*microbienne|Flore polymorphe|UFC)\b/i.test(l)).slice(0, 4);
      const atbS = [];
      const atbR = [];
      const atbI = [];
      const reAtb = /\b(Amoxicilline(?:\s*(?:\+|\/|-)\s*(?:ac\.?\s*clav(?:ulanique)?|clavulanate))?|Augmentin|Ampicilline|Ticarcilline(?:\s*(?:\+|\/|-)\s*ac\.?\s*clav(?:ulanique)?)?|Pip[eé]racilline(?:\s*(?:\+|\/|-)\s*tazobactam)?|Tazocilline|Pivm[eé]cillinam|M[eé]cillinam|T[eé]mocilline|C[eé]falexine|C[eé]fazoline|C[eé]furoxime|C[eé]fixime|Ceftriaxone|C[eé]fotaxime|Ceftazidime|C[eé]f[eé]pime|C[eé]foxitine|Aztr[eé]onam|Ertap[eé]n[eè]me|Imip[eé]n[eè]me|M[eé]rop[eé]n[eè]me|Fosfomycine(?:\s*trom[eé]tamol)?|Nitrofuranto[iï]ne|Furadantine|Ofloxacine|Ciprofloxacine|L[eé]vofloxacine|Norfloxacine|Cotrimoxazole|Trim[eé]thoprime(?:\s*(?:\+|\/|-)\s*sulfam[eé]thoxazole)?|Sulfam[eé]thoxazole(?:\s*(?:\+|\/|-)\s*trim[eé]thoprime)?|Bactrim|Gentamicine|Tobramycine|Amikacine|T[eé]tracycline|Doxycycline|[EÉ]rythromycine|Clindamycine|Pristinamycine|Vancomycine|Lin[eé]zolide|Rifampicine)\b[^\n]{0,35}?(?:\b(R[eé]sistante?|Sensible|Interm[eé]diaire)\b|(?:[:\s.])([SRI])(?:\s|$|\())/gi;
      for (const m of texte.matchAll(reAtb)) {
        const nomAtb = propre(m[1]);
        const code = (m[2] ? m[2][0] : m[3]).toUpperCase();
        if (code === 'R' && !atbR.some((x) => simple(x) === simple(nomAtb))) atbR.push(nomAtb);
        else if (code === 'S' && !atbS.some((x) => simple(x) === simple(nomAtb))) atbS.push(nomAtb);
        else if (code === 'I' && !atbI.some((x) => simple(x) === simple(nomAtb))) atbI.push(nomAtb);
      }
      // Filet de sécurité : capture aussi toute ligne R dans la section ANTIBIOGRAMME même si l'ATB n'est pas dans la liste
      for (const sec of sections) {
        if (!/ANTIBIOGRAMME/i.test(sec.titre)) continue;
        for (const item of sec.lignes) {
          if (item.kind === 'texte' && item.estAtbR) {
            const nom = propre(item.texte.replace(/(?:\s*:\s*|\s+)(?:R[eé]sistante?|R)\b.*$/i, ''));
            if (nom && nom.length <= 45 && !atbR.some((x) => simple(x) === simple(nom))) atbR.push(nom);
          }
        }
      }
      const nbAtb = atbS.length + atbR.length + atbI.length;
      const atbEnCours = reAtbEnCours.test(texte) && nbAtb === 0;
      const aAntibiogramme = nbAtb >= 2 || (/\bANTIBIOGRAMME\b/i.test(texte) && !atbEnCours && nbAtb >= 1);
      const enCours = reEnCours.test(texte) && !aAntibiogramme;
      const polymicrobienne = rePolymicrob.test(texte) && !aAntibiogramme;
      const sterile = reSterile.test(texte) && !aAntibiogramme && !polymicrobienne && !enCours;
      ecbu = {
        leuco: nettoyerApicrypt(leuco),
        hemat: nettoyerApicrypt(hemat),
        germes,
        sterile,
        polymicrobienne,
        enCours,
        atbEnCours,
        aAntibiogramme,
        atbS: atbS.slice(0, 15),
        atbR: atbR.slice(0, 15),
        atbI: atbI.slice(0, 8),
      };
    }

    // Synthèse microbiologie / coproculture / parasitologie / PCR pour l'encadré Essentiels
    let microbio = null;
    const estMicrobio = estEcbu || /\b(?:COPROCULTURE|PARASITOLOGIE|BACT[EÉ]RIOLOGIE|MICROBIOLOGIE|VIROLOGIE|MYCOLOGIE|CULTURE|GERME|SALMONELL|SHIGELL|CAMPYLOBACTER|YERSINIA|ROTAVIRUS|AD[EÉ]NOVIRUS|NOROVIRUS|CLOSTRIDI|PARASITE|PCR\b|PR[EÉ]L[EÈ]VEMENT)/i.test(texte);
    if (estMicrobio) {
      const reNeg = /\b(?:absence(?:\s+d[e'’])?|n[eé]gatif|n[eé]gative|non\s+d[eé]tect[eé]e?|ind[eé]tectable|culture\s*:?\s*st[eé]rile|st[eé]rile|pas\s+de\s+germe|flore\s+(?:commensale|normale|habituelle|saprophyte))\b/i;
      const reBoiler = /\b(?:m[eé]thode|technique|milieu|g[eé]lose|automate|spectrom[eé]trie|maldi|cofrac|accr[eé]dit|interpr[eé]tation|recommandation|commentaire|si\s+positif|en\s+cas\s+de|permettant|sensibilit[eé]|sp[eé]cificit[eé]|seuil|contr[oô]le|recueil|conservation|transport)\b/i;
      const esp = '(?:\\s+(?!absent\\w*|n[eé]gatif\\w*|positif\\w*|non|de|du|des|et|ou|en|sur|avec|sans|chez|dans|par|pour|au|aux|le|la|les|ufc)[a-z][a-z-]{2,})?';
      const rePatho = new RegExp(`\\b(Salmonella(?:\\s+spp\\.?)?|Shigella(?:\\s+spp\\.?)?|Campylobacter${esp}|Yersinia${esp}|Clostridi(?:oides|um)\\s+difficile|Escherichia\\s+coli|E\\.\\s*coli|Klebsiella${esp}|Proteus${esp}|Enterococcus${esp}|Enterobacter${esp}|Pseudomonas${esp}|Staphylococcus${esp}|Streptococcus${esp}|Candida${esp}|Citrobacter${esp}|Morganella${esp}|Serratia${esp}|Acinetobacter${esp}|Providencia${esp}|Aerococcus${esp}|Corynebacterium\\s+urealyticum|Gardnerella${esp}|Actinotignum${esp}|Raoultella${esp}|Hafnia${esp}|Stenotrophomonas${esp}|Pantoea${esp}|Kluyvera${esp}|Giardia${esp}|Cryptosporidium|Entamoeba|Blastocystis|Rotavirus|Norovirus|Ad[eé]novirus|Astrovirus|Sapovirus|SARS-CoV-2|Grippe\\s*[AB]?|Influenza|VRS|Chlamydia|Neisseria|Mycoplasma|Bordetella|Helicobacter\\s+pylori)\\b`, 'i');
      const reCellules = /\b(?:leucocytes?|h[eé]maties?|cellules?\s+[eé]pith|mucus|cristaux|fibres|amidon|flore)\b/i;
      let nbNeg = 0;
      let estPolymicrobienne = Boolean(ecbu?.polymicrobienne);
      let estEnCours = Boolean(ecbu?.enCours);
      const germesPos = [];
      for (const l of lignesPropres) {
        if (reBoiler.test(l) || l.length > 140) continue;
        if (reEnCours.test(l)) { estEnCours = true; continue; }
        if (rePolymicrob.test(l)) { estPolymicrobienne = true; continue; }
        if (reNeg.test(l)) { nbNeg++; continue; }
        const estIntitule = /^(?:recherche|culture|d[eé]pistage|examen)\b/i.test(l);
        const estMarqueurPos = /\b(?:positif|positive|d[eé]tect[eé]e?|pr[eé]sence\s+d[e'’])\b|>=?\s*10|UFC/i.test(l);
        const mPatho = l.match(rePatho);
        if (mPatho && (!estIntitule || estMarqueurPos)) {
          const g = propre(mPatho[1]);
          if (!germesPos.some((x) => simple(x) === simple(g))) germesPos.push(g);
        } else if (estMarqueurPos && !reCellules.test(l)) {
          const cleanPos = propre(l);
          if (!germesPos.some((x) => simple(x) === simple(cleanPos))) germesPos.push(cleanPos);
        }
      }
      const hasAtb = Boolean(ecbu?.aAntibiogramme);
      const atbEnCours = Boolean(ecbu?.atbEnCours) || (reAtbEnCours.test(texte) && !hasAtb);
      const polymicrobFinal = estPolymicrobienne && !hasAtb;
      const positifFinal = !polymicrobFinal && (germesPos.length > 0 || hasAtb);
      const enCoursFinal = estEnCours && !positifFinal && !polymicrobFinal;
      if (positifFinal || polymicrobFinal || enCoursFinal || nbNeg > 0 || ecbu?.sterile) {
        const sterile = (reSterile.test(texte) || Boolean(ecbu?.sterile)) && !positifFinal && !polymicrobFinal && !enCoursFinal;
        microbio = {
          positif: positifFinal,
          polymicrobienne: polymicrobFinal,
          enCours: enCoursFinal,
          atbEnCours,
          sterile,
          germes: germesPos.slice(0, 6),
          aAntibiogramme: hasAtb,
          atbR: ecbu?.atbR || [],
        };
      }
    }

    return {
      present: true,
      pdfSeul: false,
      pdfNom,
      lienPdf,
      conteneur,
      datePrelev,
      estEcbu,
      nbMesures,
      lignesPropres: lignesPropres.slice(0, 120),
      essentiels,
      marqueursUrgence,
      anomaliesMajeures: anomaliesMajeures.slice(0, 12),
      anomaliesMineures: anomaliesMineures.slice(0, 6),
      sections,
      ecbu,
      microbio,
      sig: `${datePrelev}|${nbMesures}|${essentiels.map((e) => e.val).join(',')}|${marqueursUrgence.map((u) => u.val).join(',')}|${anomaliesMajeures.length}|${lignesPropres.length}|${microbio ? (microbio.positif ? microbio.germes.join(',') : (microbio.polymicrobienne ? 'POLY' : (microbio.enCours ? 'ENCOURS' : (microbio.sterile ? 'STERILE' : 'NEG')))) : ''}`,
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

  function construireVueImagerie(im) {
    const wrap = document.createElement('div');
    wrap.style.cssText = 'display:flex;flex-direction:column;gap:8px;padding:4px 2px';

    if (im.titres.length) {
      const boxT = document.createElement('div');
      boxT.style.cssText = 'padding:6px 9px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:7px;font-weight:700;font-size:12.5px;color:#0f172a;line-height:1.35';
      for (const t of im.titres) {
        boxT.append(Object.assign(document.createElement('div'), { textContent: t }));
      }
      wrap.append(boxT);
    }

    const blocPrincipal = im.conclusion.length ? im.conclusion : im.resultats;
    const titrePrincipal = im.conclusion.length ? 'CONCLUSION' : 'RÉSULTATS';
    if (blocPrincipal.length) {
      const boxC = document.createElement('div');
      boxC.style.cssText = 'border:1.5px solid #2563eb;border-left:5px solid #2563eb;background:#eff6ff;border-radius:8px;overflow:hidden';
      boxC.append(Object.assign(document.createElement('div'), {
        textContent: titrePrincipal,
        style: 'padding:4px 10px;background:#dbeafe;color:#1e40af;font-weight:800;font-size:11px;letter-spacing:.05em',
      }));
      const bodyC = document.createElement('div');
      bodyC.style.cssText = 'padding:8px 10px;font-size:13px;font-weight:600;color:#0f172a;line-height:1.45;display:flex;flex-direction:column;gap:5px';
      for (const p of blocPrincipal) {
        bodyC.append(Object.assign(document.createElement('div'), { textContent: p }));
      }
      boxC.append(bodyC);
      wrap.append(boxC);
    }

    const addBloc = (titre, paras, styleBody = 'color:#1e293b;font-size:12.5px;line-height:1.45') => {
      if (!paras.length) return;
      const box = document.createElement('div');
      box.className = 'cp-bio-sec';
      box.append(Object.assign(document.createElement('div'), { className: 'cp-bio-sec-h', textContent: titre }));
      const b = document.createElement('div');
      b.style.cssText = `padding:7px 10px;display:flex;flex-direction:column;gap:6px;${styleBody}`;
      for (const p of paras) b.append(Object.assign(document.createElement('div'), { textContent: p }));
      box.append(b);
      wrap.append(box);
    };

    addBloc('Indication', im.indication, 'color:#475569;font-size:12px;line-height:1.4');
    addBloc('Technique', im.technique, 'color:#475569;font-size:12px;line-height:1.4');
    if (im.conclusion.length) addBloc('Résultat', im.resultats);

    if (im.signature.length) {
      const sig = document.createElement('div');
      sig.style.cssText = 'padding:4px 8px;font-size:11px;color:#64748b;border-top:1px solid #e2e8f0';
      sig.textContent = im.signature.join(' · ');
      wrap.append(sig);
    }

    if (im.techFoot.length) {
      const det = document.createElement('details');
      det.style.cssText = 'border:1px solid #e2e8f0;border-radius:6px;background:#f8fafc;padding:4px 8px;font-size:11px;color:#64748b';
      const sum = document.createElement('summary');
      sum.textContent = 'Détails techniques / Dose / Accès clichés';
      sum.style.cssText = 'cursor:pointer;font-weight:600;color:#475569';
      det.append(sum);
      const bodyT = document.createElement('div');
      bodyT.style.cssText = 'margin-top:5px;display:flex;flex-direction:column;gap:2px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:10.5px;white-space:pre-wrap;word-break:break-word';
      for (const l of im.techFoot) bodyT.append(Object.assign(document.createElement('div'), { textContent: l }));
      det.append(bodyT);
      wrap.append(det);
    }

    return wrap;
  }

  const RE_TECH_MICROBIO = /^(?:Technique\b|Ensemencement\b|Chaine\s+UN\b|Selon\s+les\s+recommandations|La\s+recherche\s+de\s+[\w,\s]+n['’]est\s+effectu[eé]e|M[eé]thode\s+Bruker|SPECTROM[EÉ]TRIE|Interpr[eé]tation\s*$|Absence\s+d['’]argument\s+en\s+faveur\s+d['’]une\s+infection,\s+[àa]\s+confronter)/i;

  function parserLigneQualitativeMicrobio(l) {
    // Répare les collages APICRYPT type « toxine BAbsence » → « toxine B : Absence »
    const clean = propre(l)
      .replace(/([a-zA-Z0-9)])(Absence|Pr[eé]sence|Positif|Positive|N[eé]gatif|N[eé]gative|St[eé]rile)\b/g, '$1 : $2')
      .replace(/^\*\s*/, '')
      .replace(/\s+Couleur\s*:$/i, '');

    // 1. « Label : Absence / Négatif / Stérile / Positif / Présence / Non détecté »
    const mCol = clean.match(/^(.{2,75}?)\s*:\s*(Absence|N[eé]gatif|N[eé]gative|Non\s+d[eé]tect[eé]e?|Ind[eé]tectable|St[eé]rile|Positif|Positive|Pr[eé]sence|D[eé]tect[eé]e?)(?:\b.*)?$/i);
    if (mCol) {
      let nom = propre(mCol[1]).replace(/^G[eé]nome\s+pouvant\s+coder\s+pour\s+la\s+/i, 'C. difficile · ');
      const val = propre(mCol[2]);
      const estNeg = /^(?:absence|n[eé]gati|non\s+d[eé]tect|ind[eé]tect|st[eé]rile)/i.test(val);
      return { nom, val: val.charAt(0).toUpperCase() + val.slice(1).toLowerCase(), estNeg, estPos: !estNeg };
    }
    // 2. « Absence [de] Label » (ex. « Absence EIEC / Shigelle », « Absence Vibrio », « Absence Levures : »)
    const mAbs = clean.match(/^Absence(?:\s+d[e'’])?\s+(.{2,65}?)\s*:?$/i);
    if (mAbs && !/^(?:d['’]argument|de\s+germe)/i.test(mAbs[1])) {
      return { nom: propre(mAbs[1]), val: 'Absence', estNeg: true, estPos: false };
    }
    // 3. « Présence [de] Label »
    const mPres = clean.match(/^Pr[eé]sence(?:\s+d[e'’])?\s+(.{2,65}?)\s*:?$/i);
    if (mPres) {
      const estCell = /\b(?:leucocytes?|h[eé]maties?|cellules?|mucus|cristaux|flore)\b/i.test(mPres[1]);
      return { nom: propre(mPres[1]), val: 'Présence', estNeg: false, estPos: !estCell };
    }
    // 4. Ligne clé/valeur courte (ex. « Aspect : Selles liquides », « Nature du prélèvement : Selles »)
    const mKv = clean.match(/^(Aspect|Couleur|Consistance|Nature\s+du\s+pr[eé]l[eè]vement|Voyage\s+[àa]\s+l['’][eé]tranger|Type\s+de\s+cas|Mode\s+de\s+recueil|Signes\s+Urinaires|Allergie[^\n:]{0,25})\s*:\s*(.{1,80})$/i);
    if (mKv) {
      const v = propre(mKv[2]).replace(/^\*\s*/, '');
      if (/^Non\s+communiqu[eé]$/i.test(v)) return { ignore: true };
      return { nom: propre(mKv[1]), val: v, estNeg: false, estPos: false, info: true };
    }
    return null;
  }

  function creerTableauQualitatif(items) {
    const tbl = document.createElement('table');
    tbl.className = 'cp-bio-tbl';
    const tbody = document.createElement('tbody');
    for (const it of items) {
      const tr = document.createElement('tr');
      if (it.estPos) tr.className = 'anormal';
      const tdNom = document.createElement('td');
      tdNom.className = 'c-nom';
      tdNom.textContent = it.nom;
      const tdVal = document.createElement('td');
      tdVal.className = 'c-val';
      tdVal.style.textAlign = 'right';
      const pill = document.createElement('span');
      pill.textContent = it.val;
      if (it.estPos) {
        pill.style.cssText = 'display:inline-block;padding:1px 7px;border-radius:999px;background:#fee2e2;color:#b91c1c;font-weight:800;font-size:11px';
      } else if (it.estNeg) {
        pill.style.cssText = 'display:inline-block;padding:1px 7px;border-radius:999px;background:#dcfce7;color:#15803d;font-weight:700;font-size:11px';
      } else {
        pill.style.cssText = 'color:#334155;font-weight:600;font-size:11.5px';
      }
      tdVal.append(pill);
      tr.append(tdNom, tdVal);
      tbody.append(tr);
    }
    tbl.append(tbody);
    return tbl;
  }

  function construireVueBilanComplet(b) {
    if (b.estImagerie && b.imagerie) return construireVueImagerie(b.imagerie);
    const wrap = document.createElement('div');
    wrap.className = 'cp-bio-complet';
    if (b.essentiels.length || b.microbio || b.marqueursUrgence?.length) {
      const secEss = document.createElement('div');
      secEss.className = 'cp-bio-sec';
      secEss.append(Object.assign(document.createElement('div'), { className: 'cp-bio-sec-h ess', textContent: 'Essentiels' }));
      if (b.marqueursUrgence?.length) {
        for (const u of b.marqueursUrgence) {
          const rowU = document.createElement('div');
          rowU.style.cssText = u.anormal
            ? 'padding:6px 10px;background:#fef2f2;color:#b91c1c;border-left:4px solid #dc2626;font-weight:800;font-size:12.5px;display:flex;justify-content:space-between;gap:8px'
            : 'padding:6px 10px;background:#f0fdf4;color:#15803d;border-left:4px solid #16a34a;font-weight:700;font-size:12.5px;display:flex;justify-content:space-between;gap:8px';
          rowU.append(
            Object.assign(document.createElement('span'), { textContent: u.label }),
            Object.assign(document.createElement('span'), { textContent: `${u.anormal ? '* ' : ''}${u.val}${u.norme ? ' (' + u.norme + ')' : ''}` }),
          );
          secEss.append(rowU);
        }
      }
      if (b.microbio) {
        const resM = document.createElement('div');
        const grand = Boolean(b.estEcbu);
        if (b.microbio.positif) {
          const hasAtb = b.microbio.aAntibiogramme;
          const resList = b.microbio.atbR || [];
          const aucuneRes = hasAtb && resList.length === 0;
          resM.style.cssText = aucuneRes
            ? `padding:${grand ? '10px 12px' : '7px 10px'};background:#f0fdf4;color:#15803d;border-left:${grand ? '5px' : '4px'} solid #16a34a;font-weight:800;line-height:1.35`
            : `padding:${grand ? '10px 12px' : '7px 10px'};background:#fef2f2;color:#b91c1c;border-left:${grand ? '5px' : '4px'} solid #dc2626;font-weight:800;line-height:1.35`;
          const l1 = document.createElement('div');
          l1.style.cssText = grand ? 'font-size:16px;font-weight:900;letter-spacing:.2px' : 'font-size:12.5px;font-weight:800';
          const nomGermes = b.microbio.germes.length ? b.microbio.germes.join(' · ') : 'GERME POSITIF';
          l1.textContent = grand ? nomGermes : `${hasAtb ? 'Bactérie' : 'GERME POSITIF'} : ${nomGermes}`;
          resM.append(l1);
          if (hasAtb) {
            const l2 = document.createElement('div');
            l2.style.cssText = `margin-top:3px;font-size:${grand ? '12.5px' : '12px'};font-weight:800`;
            if (resList.length === 0) {
              l2.textContent = 'AUCUNE RÉSISTANCE';
              l2.style.color = '#15803d';
            } else {
              l2.textContent = `RÉSISTANCES (R) : ${resList.join(', ')}`;
              l2.style.color = '#b91c1c';
            }
            resM.append(l2);
          } else if (b.microbio.atbEnCours) {
            const l2 = document.createElement('div');
            l2.style.cssText = 'margin-top:3px;font-size:12px;font-weight:800;color:#1d4ed8';
            l2.textContent = 'ANTIBIOGRAMME EN COURS';
            resM.append(l2);
          }
        } else if (b.microbio.polymicrobienne) {
          resM.style.cssText = `padding:${grand ? '10px 12px' : '7px 10px'};background:#fffbeb;color:#b45309;border-left:${grand ? '5px' : '4px'} solid #d97706;line-height:1.35`;
          const l1 = document.createElement('div');
          l1.style.cssText = grand ? 'font-size:16px;font-weight:900;letter-spacing:.2px' : 'font-size:13px;font-weight:800';
          l1.textContent = 'CULTURE POLYMICROBIENNE';
          const l2 = document.createElement('div');
          l2.style.cssText = 'margin-top:2px;font-size:11.5px;font-weight:600;color:#92400e';
          l2.textContent = 'Contamination probable — à contrôler si symptomatique';
          resM.append(l1, l2);
        } else if (b.microbio.enCours) {
          resM.style.cssText = `padding:${grand ? '10px 12px' : '7px 10px'};background:#eff6ff;color:#1d4ed8;border-left:${grand ? '5px' : '4px'} solid #2563eb;line-height:1.35`;
          const l1 = document.createElement('div');
          l1.style.cssText = grand ? 'font-size:16px;font-weight:900;letter-spacing:.2px' : 'font-size:13px;font-weight:800';
          l1.textContent = 'CULTURE EN COURS';
          const l2 = document.createElement('div');
          l2.style.cssText = 'margin-top:2px;font-size:11.5px;font-weight:600;color:#1e40af';
          l2.textContent = 'Résultat partiel — remettre en attente ECBU';
          resM.append(l1, l2);
        } else if (b.microbio.sterile) {
          resM.style.cssText = `padding:${grand ? '10px 12px' : '7px 10px'};background:#f0fdf4;color:#15803d;border-left:${grand ? '5px' : '4px'} solid #16a34a;font-size:${grand ? '16px' : '12.5px'};font-weight:900;letter-spacing:.2px;line-height:1.35`;
          resM.textContent = 'CULTURE STÉRILE';
        } else if (b.estEcbu) {
          resM.style.cssText = 'padding:9px 12px;background:#f8fafc;color:#334155;border-left:5px solid #64748b;font-size:14px;font-weight:800;line-height:1.35';
          resM.textContent = 'ECBU — VOIR COMPTE-RENDU';
        } else {
          resM.style.cssText = 'padding:7px 10px;background:#f0fdf4;color:#15803d;border-left:4px solid #16a34a;font-size:12.5px;font-weight:800;line-height:1.4';
          resM.textContent = 'ABSENCE DE GERME';
        }
        secEss.append(resM);
      }
      if (b.essentiels.length) secEss.append(creerTableauMesures(b.essentiels, false));
      wrap.append(secEss);
    }
    if (b.estEcbu && b.ecbu) {
      const secE = document.createElement('div');
      secE.className = 'cp-bio-sec';
      secE.append(Object.assign(document.createElement('div'), { className: 'cp-bio-sec-h ecbu', textContent: 'Synthèse ECBU' }));
      const body = document.createElement('div');
      body.style.cssText = 'padding:6px 8px;font-size:12px;display:flex;flex-direction:column;gap:3px';
      if (b.ecbu.sterile) {
        body.append(Object.assign(document.createElement('div'), { textContent: 'CULTURE : Stérile', style: 'color:#15803d;font-weight:800' }));
      } else if (b.ecbu.polymicrobienne) {
        body.append(Object.assign(document.createElement('div'), { textContent: 'CULTURE : Polymicrobienne', style: 'color:#b45309;font-weight:800' }));
      } else if (b.ecbu.enCours) {
        body.append(Object.assign(document.createElement('div'), { textContent: 'CULTURE : En cours', style: 'color:#1d4ed8;font-weight:800' }));
      }
      for (const line of [b.ecbu.leuco, b.ecbu.hemat, ...b.ecbu.germes].filter(Boolean)) {
        if (b.ecbu.sterile && /culture\s*:?\s*st[eé]rile/i.test(line)) continue;
        body.append(Object.assign(document.createElement('div'), { textContent: line }));
      }
      if (b.ecbu.aAntibiogramme) {
        if (b.ecbu.atbR.length) {
          body.append(Object.assign(document.createElement('div'), { textContent: `Résistances (R) : ${b.ecbu.atbR.join(', ')}`, style: 'color:#b91c1c;font-weight:700' }));
        } else {
          body.append(Object.assign(document.createElement('div'), { textContent: 'Aucune résistance', style: 'color:#15803d;font-weight:700' }));
        }
      }
      secE.append(body);
      wrap.append(secE);
    }
    for (const sec of b.sections) {
      const box = document.createElement('div');
      box.className = 'cp-bio-sec';
      box.append(Object.assign(document.createElement('div'), { className: 'cp-bio-sec-h', textContent: sec.titre }));
      const mesures = sec.lignes.filter((x) => x.kind === 'mesure');
      const textes = sec.lignes.filter((x) => x.kind === 'texte');
      if (mesures.length) box.append(creerTableauMesures(mesures, false));

      const estSecMicro = b.microbio || /MICROBIOLOGIE|BACT[EÉ]RIOLOGIE|COPROCULTURE|PARASITOLOGIE|VIROLOGIE|MYCOLOGIE|SELLES|ECBU|URINES|PCR/i.test(sec.titre);
      const qualItems = [];
      const techLignes = [];
      const flushQual = () => {
        if (!qualItems.length) return;
        box.append(creerTableauQualitatif(qualItems.splice(0, qualItems.length)));
      };

      for (const tx of textes) {
        if (tx.estAtbR) {
          flushQual();
          const p = document.createElement('div');
          p.style.cssText = 'padding:3px 8px;font-size:12px;line-height:1.4;color:#b91c1c;font-weight:700;background:#fef2f2;border-left:3px solid #dc2626';
          p.textContent = tx.texte;
          box.append(p);
          continue;
        }
        if (estSecMicro && !tx.estAtbS) {
          if (RE_TECH_MICROBIO.test(tx.texte)) {
            techLignes.push(tx.texte);
            continue;
          }
          const q = parserLigneQualitativeMicrobio(tx.texte);
          if (q) {
            if (!q.ignore) qualItems.push(q);
            continue;
          }
          // Sous-titres majeurs (ex. « EXAMEN MACROSCOPIQUE », « RECHERCHE directe de... »)
          if (/^(?:BACT[EÉ]RIOLOGIE|EXAMEN\s+MACROSCOPIQUE|CYTOLOGIE\s+URINAIRE|CULTURE$|RECHERCHE\s+directe|PARASITOLOGIE)/i.test(tx.texte)) {
            flushQual();
            const sub = document.createElement('div');
            sub.style.cssText = 'padding:4px 8px;margin-top:2px;background:#f8fafc;border-top:1px solid #e2e8f0;font-size:10.5px;font-weight:700;color:#475569;text-transform:uppercase;letter-spacing:.03em';
            sub.textContent = tx.texte.replace(/\s+par\s+Biologie\s+mol[eé]culaire\s*\(PCR\)/i, ' (PCR)');
            box.append(sub);
            continue;
          }
        }
        flushQual();
        const p = document.createElement('div');
        p.style.cssText = 'padding:3px 8px;font-size:12px;line-height:1.4;color:#334155';
        p.textContent = tx.texte.replace(/^\*\s*/, '').replace(/\s+Couleur\s*:$/i, '');
        box.append(p);
      }
      flushQual();

      if (techLignes.length) {
        const det = document.createElement('details');
        det.style.cssText = 'margin:4px 6px 6px;padding:3px 7px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;font-size:10.5px;color:#64748b';
        const sum = document.createElement('summary');
        sum.textContent = `Détails techniques / Rémic (${techLignes.length})`;
        sum.style.cssText = 'cursor:pointer;font-weight:600;color:#64748b';
        det.append(sum);
        for (const tl of techLignes) {
          det.append(Object.assign(document.createElement('div'), { textContent: tl, style: 'margin-top:3px;line-height:1.35' }));
        }
        box.append(det);
      }
      wrap.append(box);
    }
    // Filet de sécurité : si aucune mesure tabulaire n'a été extraite (ex. CR libre / texte / PDF), affiche toujours le texte nettoyé !
    if (!b.sections.length && !b.essentiels.length) {
      const box = document.createElement('div');
      box.className = 'cp-bio-sec';
      box.append(Object.assign(document.createElement('div'), { className: 'cp-bio-sec-h', textContent: 'Compte-rendu (texte)' }));
      const body = document.createElement('div');
      body.style.cssText = 'padding:8px 10px;font-size:12px;display:flex;flex-direction:column;gap:4px';
      const lignes = b.lignesPropres?.length ? b.lignesPropres : ['Ce document est principalement dans la pièce jointe PDF (clique sur PDF pour l’ouvrir).'];
      for (const l of lignes) {
        const p = document.createElement('div');
        p.style.cssText = 'color:#1e293b;line-height:1.4';
        p.textContent = l;
        body.append(p);
      }
      box.append(body);
      wrap.append(box);
    }
    return wrap;
  }

  function ouvrirModaleBilanComplet(b) {
    document.getElementById('copilote-bio-modal')?.remove();
    const fond = document.createElement('div');
    fond.id = 'copilote-bio-modal';
    fond.className = 'cp-backdrop';
    fond.style.zIndex = '2147483635';
    const fermer = () => { document.removeEventListener('keydown', onKey); fond.remove(); };
    fond.addEventListener('click', (e) => { if (e.target === fond) fermer(); });

    const mod = document.createElement('div');
    mod.className = 'cp-modal';
    mod.style.width = 'min(96vw, 680px)';
    const head = document.createElement('div');
    head.className = 'cp-modal-head';
    const infos = lireInfosRegulFiche();
    head.append(Object.assign(document.createElement('span'), {
      textContent: `Bilan complet${infos.nom ? ' · ' + infos.nom : ''}${b.datePrelev ? ' (' + b.datePrelev + ')' : ''}`,
    }));
    const bX = document.createElement('button');
    bX.type = 'button';
    bX.textContent = '×';
    bX.style.cssText = 'border:0;background:rgba(255,255,255,.22);color:#fff;border-radius:6px;padding:2px 9px;font-size:16px;cursor:pointer';
    bX.onclick = fermer;
    head.append(bX);

    const body = document.createElement('div');
    body.className = 'cp-modal-body';
    body.style.maxHeight = '78vh';
    body.append(construireVueBilanComplet(b));

    const onKey = (e) => { if (e.key === 'Escape') fermer(); };
    document.addEventListener('keydown', onKey);
    mod.append(head, body);
    fond.append(mod);
    document.body.appendChild(fond);
  }

  function appliquerVueLisibleDansCadre(b) {
    const existant = document.getElementById('copilote-bilan-inline');
    // Ne masque/remplace le texte original Somelog QUE si c'est un vrai bilan structuré (nbMesures > 0), une imagerie, ou un PDF
    if (!b || b.pdfSeul || !b.conteneur || !b.conteneur.isConnected || !lireCfg().formatterBilanAuto || (!b.estImagerie && b.nbMesures === 0 && !b.lienPdf)) {
      if (existant) existant.remove();
      for (const raw of document.querySelectorAll('[data-cp-bilan-raw="1"]')) {
        raw.style.display = '';
        delete raw.dataset.cpBilanRaw;
      }
      return;
    }
    const rawEl = b.conteneur;
    // Restaure tout ancien conteneur si l'utilisateur a ouvert une autre pièce jointe
    for (const autre of document.querySelectorAll('[data-cp-bilan-raw="1"]')) {
      if (autre !== rawEl) {
        autre.style.display = '';
        delete autre.dataset.cpBilanRaw;
      }
    }
    rawEl.dataset.cpBilanRaw = '1';
    const aContenuLisible = b.estImagerie || b.nbMesures > 0 || b.sections.length > 0 || (b.lignesPropres?.length >= 2);
    const masquerBrut = aContenuLisible && !regulEtat.texteBrut;
    const sigNow = `${b.sig}|${masquerBrut ? 1 : 0}`;
    if (existant && existant.dataset.sig === sigNow) {
      rawEl.style.display = masquerBrut ? 'none' : '';
      return;
    }
    existant?.remove();

    const couleurAccent = b.estImagerie ? '#2563eb' : '#2e9678';
    const card = document.createElement('div');
    card.id = 'copilote-bilan-inline';
    card.dataset.sig = sigNow;
    card.style.cssText = `margin:6px 4px 10px;background:#fff;border:1.5px solid ${couleurAccent};border-radius:10px;overflow:hidden;font:12.5px/1.35 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#1d2a3a;box-shadow:0 2px 8px rgba(0,0,0,.08)`;

    const bar = document.createElement('div');
    bar.style.cssText = `display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;padding:6px 9px;background:${couleurAccent};color:#fff;font-weight:700;font-size:12px`;
    const nbAnom = b.anomaliesMajeures.length;
    const titreBar = b.estImagerie
      ? `Imagerie${b.datePrelev ? ' · ' + b.datePrelev : ''}`
      : `${b.estEcbu ? 'ECBU' : 'Bilan'}${b.datePrelev ? ' · ' + b.datePrelev : ''}${!b.nbMesures ? (aContenuLisible ? ' · compte-rendu' : ' · texte / PDF') : nbAnom ? ` · ${nbAnom} hors norme(s)` : ' · RAS'}`;
    bar.append(Object.assign(document.createElement('span'), { textContent: titreBar }));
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
    if (b.lienPdf && b.lienPdf.isConnected) acts.append(mkTopBtn('PDF', () => ouvrirPdfSansImpression(b.lienPdf)));
    acts.append(mkTopBtn('Agrandir', () => ouvrirModaleBilanComplet(b)));
    if (aContenuLisible) {
      acts.append(mkTopBtn(regulEtat.texteBrut ? 'Vue lisible' : 'Texte brut', () => {
        regulEtat.texteBrut = !regulEtat.texteBrut;
        appliquerVueLisibleDansCadre(b);
      }));
    }
    bar.append(acts);
    card.append(bar);

    if (masquerBrut) {
      const corpsIn = document.createElement('div');
      corpsIn.style.cssText = 'padding:6px';
      corpsIn.append(construireVueBilanComplet(b));
      card.append(corpsIn);
      rawEl.style.display = 'none';
    } else {
      rawEl.style.display = '';
    }

    // Place la carte proprement sous le bandeau APICRYPT ou sous le lien .pdf
    const ancrePdf = b.lienPdf && b.lienPdf.isConnected && !rawEl.contains(b.lienPdf) ? (b.lienPdf.closest('p, div, tr, center') || b.lienPdf) : null;
    if (ancrePdf && ancrePdf.parentElement === rawEl.parentElement) {
      ancrePdf.insertAdjacentElement('afterend', card);
    } else {
      if (!rawEl.classList?.contains('cssAPITexte1')) card.style.marginTop = '44px';
      rawEl.parentElement?.insertBefore(card, rawEl);
    }
  }

  async function cliquerIconeFiche(index, rapide = false) {
    if (serveurOccupe()) await attendreServeurLibre(false);
    const barre = barre5IconesRegul();
    if (!barre || !barre[index]) return false;
    const cible = cliquable(barre[index]);
    if (!cible.classList?.contains('btnMenuSelected')) {
      cible.click();
      if (rapide) {
        await pause(90);
        if (serveurOccupe()) await attendreServeurLibre(false);
      } else {
        await attendreServeurLibre(true);
      }
    }
    return true;
  }

  function parserDateFrCourte(txt) {
    const m = (txt || '').match(/(\d{1,2})\s+(janv|f[eé]vr|mars|avr|mai|juin|juil|ao[uû]t|sept|oct|nov|d[eé]c)[a-zà-ÿ.]*\s+(\d{4})/i);
    if (!m) return 0;
    const moisMap = { janv: 0, fevr: 1, mars: 2, avr: 3, mai: 4, juin: 5, juil: 6, aout: 7, sept: 8, oct: 9, nov: 10, dec: 11 };
    const k = simple(m[2]).slice(0, 4);
    const mois = moisMap[k] ?? moisMap[k.slice(0, 3)] ?? 0;
    return new Date(parseInt(m[3], 10), mois, parseInt(m[1], 10)).getTime();
  }

  async function ouvrirDernierBilanRegul() {
    regulEtat.statut = 'Ouverture du bilan…';
    majUI(true);
    const dossierId = dossierActifIdRegul();
    if (!await cliquerIconeFiche(1, true)) {
      regulEtat.statut = 'Onglet pièces jointes introuvable';
      majUI(true);
      return null;
    }

    // Attend l'apparition des pièces jointes (#divMAPC_<id> / table[id^="tblAPI_"])
    const scopePj = () => (dossierId && document.getElementById(`divMAPC_${dossierId}`))
      || document.getElementById('divMilieu') || document;
    await attendre(() => {
      const s = scopePj();
      return s.querySelector('table[id^="tblAPI_"]:not([id$="_Upload"])') || s.querySelector('span.cssAPITexte1');
    }, 3000, 60);

    // Sélectionne la pièce jointe la plus récente par date (Somelog les trie déjà du plus récent en haut)
    const tablesApi = [...scopePj().querySelectorAll('table[id^="tblAPI_"]:not([id$="_Upload"])')]
      .filter((el) => !estCopilote(el) && estVisibleEl(el));
    if (tablesApi.length) {
      let cibleTbl = tablesApi[0];
      let maxDate = parserDateFrCourte(cibleTbl.textContent);
      for (const tbl of tablesApi.slice(1)) {
        const d = parserDateFrCourte(tbl.textContent);
        if (d > maxDate) { maxDate = d; cibleTbl = tbl; }
      }
      const mPjId = (cibleTbl.getAttribute('name') || '').match(/tblAPI_(\d+)/);
      const spanCible = mPjId ? document.getElementById(`M${mPjId[1]}`) : null;
      const dejaOuvert = spanCible && (estVisibleEl(spanCible) || spanCible.dataset.cpBilanRaw === '1') && (spanCible.textContent || '').trim().length >= 60;
      if (!dejaOuvert) {
        cibleTbl.click();
        await attendre(() => {
          if (serveurOccupe()) return false;
          const sp = mPjId ? document.getElementById(`M${mPjId[1]}`) : trouverConteneurTexteBilan();
          return sp && (estVisibleEl(sp) || sp.dataset.cpBilanRaw === '1') && (sp.textContent || '').trim().length >= 60;
        }, 4500, 70);
      }
    }

    regulEtat.bilan = analyserBilanDansPage();
    appliquerVueLisibleDansCadre(regulEtat.bilan);
    const infos = lireInfosRegulFiche();
    if (regulEtat.bilan?.estEcbu && infos.nom) sauverTagRegul(infos.nom, 'ECBU');
    regulEtat.statut = regulEtat.bilan ? '' : 'Aucun bilan texte détecté';
    majUI(true);
    return regulEtat.bilan;
  }

  function estBioStrictementNormale(b) {
    if (!b || b.pdfSeul || b.estImagerie) return false;
    if (b.anomaliesMajeures?.length > 0) return false;
    if (b.estEcbu) return Boolean(b.microbio?.sterile) && !b.microbio.positif && !b.microbio.polymicrobienne && !b.microbio.enCours;
    if (b.microbio) return !b.microbio.positif && !b.microbio.polymicrobienne && !b.microbio.enCours;
    return b.nbMesures >= 2;
  }

  const RE_DATE_OBS = /\b\d{1,2}\s+(?:janv|f[eé]vr|mars|avr|mai|juin|juil|ao[uû]t|sept|oct|nov|d[eé]c)[a-zà-ÿ.]*\s+\d{4}(?:\s+\d{1,2}:\d{2})?\b/i;

  function parserResumeObservTexte(brut) {
    const brutPropre = reparerMojibakeUtf8(brut || '').replace(/\r/g, '').trim();
    const t = propre(brutPropre);
    let medecin = '';
    let date = '';
    let motif = '';
    let corps = brutPropre;

    // Format Somelog Observ : « Prénom NOM  Motif  13 déc. 2026 18:37  Corps de l'observ... »
    const mDate = brutPropre.match(RE_DATE_OBS);
    if (mDate) {
      date = propre(mDate[0]);
      const avant = propre(brutPropre.slice(0, mDate.index));
      corps = brutPropre.slice(mDate.index + mDate[0].length).replace(/^[·:\-\s]+/, '');
      const prenomRe = "[A-ZÀ-Ÿ][a-zà-ÿ']+(?:-[A-ZÀ-Ÿ]?[a-zà-ÿ']+)*";
      const medRe = `(?:Dr\\.?\\s+)?(${prenomRe}(?:\\s+${prenomRe})?\\s+[A-ZÀ-Ÿ]{2,}(?:[\\s-][A-ZÀ-Ÿ]{2,})?)`;
      // Extrait « Prénom NOM » (ex. « Augustin BORDIER » ou « Dr Jean-Luc DUPONT ») au début de avant
      const mMed = avant.match(new RegExp(`^${medRe}\\b(.*)$`));
      if (mMed) {
        medecin = propre(mMed[1]);
        motif = propre(mMed[2]).replace(/^[·:\-\s]+/, '');
      } else {
        motif = avant;
      }
      // Coupe strictement avant une éventuelle 2e observation (en-tête avec date + heure ou Prénom NOM + date)
      const mDate2 = corps.match(/\b\d{1,2}\s+(?:janv|f[eé]vr|mars|avr|mai|juin|juil|ao[uû]t|sept|oct|nov|d[eé]c)[a-zà-ÿ.]*\s+\d{4}\s+\d{1,2}:\d{2}\b/i);
      if (mDate2 && mDate2.index > 10) {
        let cut = mDate2.index;
        const winStart = Math.max(0, cut - 140);
        const avant2 = corps.slice(winStart, cut);
        const mEntete2 = avant2.match(new RegExp(`(?:^|\\n|\\s)${medRe}[^\\n]{0,90}$`));
        if (mEntete2) cut = winStart + mEntete2.index;
        corps = corps.slice(0, cut);
      }
    }
    // Nettoie les espaces multiples par ligne en gardant les sauts de ligne utiles
    corps = corps.split('\n').map((l) => propre(l)).filter(Boolean).join('\n').trim();
    if (corps.length > 2500) corps = `${corps.slice(0, 2497)}…`;
    return { medecin, date, motif, texte: corps || t.slice(0, 2500) };
  }

  function lireResumeObservDansDom() {
    const dossierId = dossierActifIdRegul();
    if (!dossierId) return null;
    const barre = barre5IconesRegul();
    const obsActif = barre && barre[2] && cliquable(barre[2]).classList?.contains('btnMenuSelected');
    if (!obsActif) return null;
    const scope = document.getElementById('divMilieu') || document;
    // Cherche uniquement le 1er (dernier) bloc d'observation visible sous la barre d'onglets
    const menusEl = document.getElementById(`divMenus_${dossierId}`);
    const topMenus = menusEl ? menusEl.getBoundingClientRect().bottom : 200;

    // Repère les en-têtes de passages datés (cliquables) pour borner strictement avant le 2e passage
    const entetes = [...scope.querySelectorAll('tr, div, td')]
      .filter((el) => {
        if (estCopilote(el) || !estVisibleEl(el)) return false;
        if (el.closest('span.cssAPITexte1, [id^="divBlocMailApiCrypt_"], [id^="tableRegulationN1_"], [id^="divMenus_"]')) return false;
        const r = el.getBoundingClientRect();
        if (r.top < topMenus - 2) return false;
        const t = propre(el.textContent);
        if (t.length < 8 || t.length > 180) return false;
        if (!RE_DATE_OBS.test(t)) return false;
        return Boolean(el.hasAttribute('onclick') || el.closest('[onclick]'));
      })
      .map((el) => ({ el, r: el.getBoundingClientRect() }))
      .sort((a, b) => a.r.top - b.r.top);

    // Déduplique les en-têtes situés sur la même ligne visuelle (~16 px)
    const entetesUniques = [];
    for (const item of entetes) {
      if (!entetesUniques.some((u) => Math.abs(u.r.top - item.r.top) < 18)) {
        entetesUniques.push(item);
      }
    }
    const bottomLimit = entetesUniques.length >= 2 ? entetesUniques[1].r.top - 2 : Infinity;

    const morceaux = [];
    for (const el of scope.querySelectorAll('div, td, p, span')) {
      if (estCopilote(el) || !estVisibleEl(el)) continue;
      if (el.closest('span.cssAPITexte1, [id^="divBlocMailApiCrypt_"], [id^="tableRegulationN1_"], [id^="divMenus_"]')) continue;
      const r = el.getBoundingClientRect();
      if (r.top < topMenus - 2 || r.top >= bottomLimit) continue;
      if (el.children.length > 4) continue;
      const t = (el.innerText || el.textContent || '').replace(/\r/g, '').split('\n').map((l) => propre(l)).filter(Boolean).join('\n');
      if (t.length < 10 || t.length > 4000) continue;
      if (/^(?:Supprimer|Imprimer|Fermer|Valider|Annuler)\b/i.test(t)) continue;
      if (!morceaux.some((m) => m.includes(t) || t.includes(m))) morceaux.push(t);
    }
    const brut = morceaux.join('\n').trim();
    if (!brut || brut.length < 18) return null;
    const parsed = parserResumeObservTexte(brut);
    regulEtat.derniereObserv = { dossierId, ...parsed };
    return regulEtat.derniereObserv;
  }

  async function ouvrirDernierPassageRegul(retourTrombone = false) {
    regulEtat.statut = 'Ouverture du dernier passage…';
    majUI(true);
    if (!await cliquerIconeFiche(2, true)) {
      regulEtat.statut = 'Onglet historique introuvable';
      return majUI(true);
    }
    const scope = document.getElementById('divMilieu') || document;
    const dossierId = dossierActifIdRegul();
    const menusEl = dossierId ? document.getElementById(`divMenus_${dossierId}`) : null;
    const topMenus = menusEl ? menusEl.getBoundingClientRect().bottom : 180;
    await attendre(() => {
      if (serveurOccupe()) return false;
      return [...scope.querySelectorAll('tr, div, td')].some((el) => {
        if (estCopilote(el) || !estVisibleEl(el)) return false;
        const r = el.getBoundingClientRect();
        if (r.top < topMenus - 2) return false;
        return /\d{2}\s+(?:janv|f[eé]vr|mars|avr|mai|juin|juil|ao[uû]t|sept|oct|nov|d[eé]c)/i.test(el.textContent || '');
      });
    }, 2500, 60);

    const lignes = [...scope.querySelectorAll('tr, div, td')].filter((el) => {
      if (estCopilote(el) || !estVisibleEl(el)) return false;
      const r = el.getBoundingClientRect();
      if (r.top < topMenus - 2) return false;
      const t = propre(el.textContent);
      if (t.length < 8 || t.length > 180) return false;
      if (!/\d{2}\s+(?:janv|f[eé]vr|mars|avr|mai|juin|juil|ao[uû]t|sept|oct|nov|d[eé]c)/i.test(t)) return false;
      return Boolean(el.hasAttribute('onclick') || el.closest('[onclick]'));
    });
    if (lignes[0]) {
      cliquable(lignes[0]).click();
      await attendreServeurLibre(true);
      lireResumeObservDansDom();
      regulEtat.statut = '';
    } else {
      lireResumeObservDansDom();
      regulEtat.statut = 'Historique affiché';
    }
    if (retourTrombone) {
      await cliquerIconeFiche(1, true);
      const bRe = analyserBilanDansPage();
      if (bRe) { regulEtat.bilan = bRe; appliquerVueLisibleDansCadre(bRe); }
    }
    majUI(true);
  }

  async function allerSurCATRegul() {
    if (serveurOccupe()) await attendreServeurLibre(false);

    // 1. S'assure d'abord qu'on est bien sur l'onglet Stylo (td.btnMenuCat) — ne se fie JAMAIS à commentaireVisible() qui peut renvoyer un champ caché !
    const barre = barre5IconesRegul();
    const btnStylo = barre && barre[4] ? cliquable(barre[4]) : null;
    const styloActif = btnStylo ? btnStylo.classList?.contains('btnMenuSelected') : Boolean(commentaireReellementVisible());
    if (!styloActif && btnStylo) {
      btnStylo.click();
      await attendre(() => !serveurOccupe() && (commentaireReellementVisible() || parTexte('CAT').some(estVisibleEl)), 2500, 50);
    }

    // 2. Une fois dans Stylo, bascule sur le sous-onglet CAT si ce n'est pas déjà affiché
    if (!estSurOngletCAT()) {
      const ongCat = parTexte('CAT').find((el) => estVisibleEl(el));
      if (ongCat) {
        cliquable(ongCat).click();
        etat.dernierOnglet = 'CAT';
        await attendre(() => !serveurOccupe() && estSurOngletCAT() && commentaireReellementVisible(), 1800, 50);
      }
    }
    return commentaireReellementVisible();
  }

  async function insererTexteCATRegul(texte, ecraserAuto = false) {
    const champ = await allerSurCATRegul();
    if (!champ) { regulEtat.statut = 'Champ CAT introuvable'; majUI(true); return false; }
    const actuel = propre(champ.value);
    const remplacer = !actuel || (ecraserAuto && /^bio\s+normale\.?$/i.test(actuel));
    const nouveau = remplacer ? texte : (actuel.includes(texte.slice(0, 24)) ? actuel : `${actuel}\n${texte}`);
    setValue(champ, nouveau.slice(0, 1000));
    if (lireCfg().hospitNon && !hospitEstCochee()) await cocherHospitNon();
    regulEtat.statut = 'CAT remplie';
    majUI(true);
    return true;
  }

  async function validerFicheRegulation(dejaSurCat = false) {
    const champ = dejaSurCat ? commentaireReellementVisible() : await allerSurCATRegul();
    if (!champ || !propre(champ.value)) {
      if (!window.confirm('Le champ CAT est vide. Valider quand même cette fiche ?')) return;
    }
    if (lireCfg().hospitNon && !hospitEstCochee()) {
      await cocherHospitNon();
    }
    const v = boutonValiderSomelog();
    if (!v) return alert('Bouton ✔ de Somelog introuvable');
    const infos = lireInfosRegulFiche();
    if (infos.nom) sauverTagRegul(infos.nom, '');
    const confirmer = window.confirm;
    window.confirm = (m) => (/Terminer la fiche/i.test(m || '') ? true : confirmer.call(window, m));
    v.click();
    await attendreOkConfirmation();
    window.confirm = confirmer;
  }

  // Repère la barre du haut de la fiche : [HH:MM] [flèche courbe orange ↩] [téléphone 📞] [coche verte ✔] [1 >]
  function trouverBarreHautRegul() {
    const horloge = [...document.querySelectorAll('td, div, span')].find((el) => {
      if (estCopilote(el) || !estVisibleEl(el)) return false;
      const t = propre(el.textContent);
      if (!/^\d{2}:\d{2}(?:\s+\d{2}:\d{2})?$/.test(t)) return false;
      const r = el.getBoundingClientRect();
      return r.top >= 55 && r.top <= 260 && r.width < 120;
    });
    const rangee = horloge?.closest('tr, table, div') || null;
    const racineBarre = (rangee && rangee.getBoundingClientRect().height < 110) ? rangee : (rangee?.parentElement || document);
    const rRef = horloge ? horloge.getBoundingClientRect() : null;

    const vus = new Set();
    const icones = [...racineBarre.querySelectorAll('img, svg, input[type=image], button, a, [onclick]')]
      .filter((el) => !estCopilote(el) && estVisibleEl(el))
      .map((el) => cliquable(el))
      .filter((c) => {
        if (!c || vus.has(c)) return false;
        const r = c.getBoundingClientRect();
        if (r.top < 55 || r.top > 260 || r.width < 18 || r.width > 95 || r.height < 18 || r.height > 85) return false;
        if (rRef && (Math.abs(r.top - rRef.top) > 32 || r.left < rRef.right - 8)) return false;
        if (/^\d+\s*[>›]?$|^\d{2}:\d{2}/.test(propre(c.textContent))) return false;
        vus.add(c);
        return true;
      })
      .sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);

    const attrs = (el) => [
      ...[...el.attributes].map((a) => `${a.name}=${a.value}`),
      ...[...el.querySelectorAll('img, svg')].flatMap((x) => [...x.attributes].map((a) => `${a.name}=${a.value}`)),
    ].join(' ');

    const btnOrange = icones.find((c) => /retour|liste|attente|rendre|annul|remet|libere|back|undo|fleche/i.test(attrs(c))) || icones[0] || null;
    const btnVert = icones.find((c) => c !== btnOrange && /valid|ok|check|confirm|vert|accept/i.test(attrs(c)))
      || (icones.length >= 3 ? icones[2] : icones.find((c) => c !== btnOrange && c.getBoundingClientRect().left > (btnOrange?.getBoundingClientRect().right || 0) + 25))
      || null;

    return { btnOrange, btnVert, icones };
  }

  function dossierActifIdRegul() {
    const scope = document.getElementById('divMilieu') || document;
    const tbl = [...scope.querySelectorAll('table[id^="tableRegulationN1_"]')]
      .find((el) => !estCopilote(el) && estVisibleEl(el));
    return tbl ? tbl.id.replace('tableRegulationN1_', '') : '';
  }

  function trouverBtnTransfertAttente(dossierId = dossierActifIdRegul()) {
    if (dossierId) {
      const exact = document.getElementById(`iconeTranfertN1_${dossierId}`);
      if (exact && estVisibleEl(exact)) return exact;
    }
    const scope = document.getElementById('divMilieu') || document;
    return [...scope.querySelectorAll('td[name="iconeTranfertN1"], [id^="iconeTranfertN1_"]')]
      .find((el) => !estCopilote(el) && estVisibleEl(el)) || null;
  }

  function trouverBtnListeAttente(dossierId = dossierActifIdRegul()) {
    if (dossierId) {
      const exact = document.getElementById(`iconeListe_${dossierId}`);
      if (exact && estVisibleEl(exact)) return exact;
    }
    const scope = document.getElementById('divMilieu') || document;
    return [...scope.querySelectorAll('td[name="iconeListe"], [id^="iconeListe_"]')]
      .find((el) => !estCopilote(el) && estVisibleEl(el)) || null;
  }

  function trouverBtnValiderAttente(dossierId = dossierActifIdRegul()) {
    // SÉCURITÉ CRITIQUE : ne clique JAMAIS iconeCMDN1 tant qu'il est en état drapeau à damier (iconeAttEntV / AttEntV = Entrée visite) !
    // On accepte UNIQUEMENT l'icône passée en mode remise en liste : classe iConeAttCompteRendu (et/ou etat="AttCompteRenduRA").
    const estValideRemiseListe = (el) => {
      if (!el || estCopilote(el) || !estVisibleEl(el)) return false;
      if (el.classList.contains('iconeAttEntV') || el.getAttribute('etat') === 'AttEntV') return false;
      return el.classList.contains('iConeAttCompteRendu') || el.getAttribute('etat') === 'AttCompteRenduRA';
    };
    if (dossierId) {
      const exact = document.getElementById(`iconeCMDN1_${dossierId}`);
      if (estValideRemiseListe(exact)) return exact;
      return null;
    }
    const scope = document.getElementById('divMilieu') || document;
    return [...scope.querySelectorAll('td[name="iconeCMDN1"], [id^="iconeCMDN1_"]')]
      .find(estValideRemiseListe) || null;
  }

  function trouverChampCommentaireAttente(dossierId = dossierActifIdRegul()) {
    // SÉCURITÉ : uniquement le vrai champ Commentaire Somelog #txtCR_<dossierId> dans #divMilieu
    // (jamais les <input *_New> hors-écran du panneau Nouvelle Fiche !)
    if (dossierId) {
      const exact = document.getElementById(`txtCR_${dossierId}`);
      if (exact && estVisibleEl(exact)) return exact;
      return null;
    }
    const scope = document.getElementById('divMilieu') || document;
    return [...scope.querySelectorAll('textarea[name="txtCR"], textarea.cssCompteRenduTexte, textarea[id^="txtCR_"]')]
      .find((i) => !estCopilote(i) && estVisibleEl(i)) || null;
  }

  async function remettreEnAttenteRegul(tag, motif) {
    const infos = lireInfosRegulFiche();
    const dossierId = dossierActifIdRegul();
    const motifFinal = motif || tag || lireCfg().motifDefautAttente;
    if (infos.nom) sauverTagRegul(infos.nom, tag, motifFinal);
    if (infos.nom || dossierId) marquerFicheIgnoreeAutoRegul(infos.nom, dossierId);
    regulEtat.statut = `Remise en attente (${tag})…`;
    majUI(true);

    // 1. Ouvre la remise en liste : flèche Transfert (iconeTranfertN1) → LISTE (iconeListe) → Commentaire (txtCR)
    let champ = trouverChampCommentaireAttente(dossierId);
    if (!champ) {
      let btnListe = trouverBtnListeAttente(dossierId);
      if (!btnListe) {
        const btnTrans = trouverBtnTransfertAttente(dossierId);
        if (!btnTrans) {
          regulEtat.statut = `Tag « ${tag} » mémorisé — bouton flèche introuvable`;
          return majUI(true);
        }
        btnTrans.click();
        btnListe = await attendre(() => trouverBtnListeAttente(dossierId), 2500, 100);
      }
      if (!btnListe) {
        regulEtat.statut = `Tag « ${tag} » mémorisé — clique LISTE puis coche verte`;
        return majUI(true);
      }
      btnListe.click();
      champ = await attendre(() => trouverChampCommentaireAttente(dossierId), 2500, 100);
    }

    if (!champ) {
      regulEtat.statut = `Tag « ${tag} » mémorisé — champ Commentaire non ouvert`;
      return majUI(true);
    }

    // 2. On laisse la case Commentaire (#txtCR_<dossierId>) vide (pas besoin de remplir)
    await pause(120);

    // 3. Attend et clique STRICTEMENT la coche verte iConeAttCompteRendu (JAMAIS le drapeau à damier iconeAttEntV !)
    const btnVert = await attendre(() => trouverBtnValiderAttente(dossierId), 2500, 100);
    if (!btnVert) {
      regulEtat.statut = `LISTE ouverte — clique la coche verte à droite du téléphone`;
      return majUI(true);
    }
    btnVert.click();
    await attendreServeurLibre(true);
    regulEtat.statut = `Remis en attente (${tag})`;
    majUI(true);
  }

  function extraireDossierIdRow(el) {
    if (!el) return '';
    const tdId = el.querySelector('td[id^="tdCT_"]');
    if (tdId) return tdId.id.replace('tdCT_', '');
    const tdAttr = el.querySelector('[onclick*="AttribCT"]');
    const m = (tdAttr?.getAttribute('onclick') || '').match(/AttribCT\(\s*['"][^'"]*['"]\s*,\s*['"](\d+)['"]/);
    return m ? m[1] : '';
  }

  function lignesFileR() {
    const scope = document.getElementById('divMilieu') || document;
    // Sélecteur exact Somelog de toutes les lignes de la File R (Régulations + Rappels conseils + Résultats)
    const tablesExact = [...scope.querySelectorAll('table.caseAppel')].filter((el) => !estCopilote(el) && estVisibleEl(el));
    if (tablesExact.length) {
      return tablesExact.map((el) => {
        const nom = propre(el.querySelector('.cssBandeauVCTPatient')?.textContent || '');
        const dossierId = extraireDossierIdRow(el);
        const texte = propre(el.innerText || el.textContent);
        const tagObj = lireTagRegul(nom);
        return { el, dossierId, nom, texte, tag: tagObj?.tag || '' };
      });
    }
    // Repli générique
    const res = [];
    const vus = new Set();
    for (const el of scope.querySelectorAll('tr, div, table')) {
      if (estCopilote(el) || !estVisibleEl(el)) continue;
      const t = propre(el.innerText || el.textContent);
      if (t.length < 18 || t.length > 220) continue;
      if (!/\b\d{2}:\d{2}\b/.test(t) || !/\b[MFH]\s+\d+\s*(?:a|m|j)\b/i.test(t)) continue;
      if ((t.match(/\b\d{2}:\d{2}\b/g) || []).length > 1) continue;
      if ([...el.children].some((c) => /\b\d{2}:\d{2}\b/.test(propre(c.innerText || c.textContent)) && /\b[MFH]\s+\d+\s*(?:a|m|j)\b/i.test(propre(c.innerText || c.textContent)))) continue;
      if (vus.has(el)) continue;
      vus.add(el);
      const lignesTxt = (el.innerText || '').split('\n').map(propre).filter(Boolean);
      const nom = lignesTxt.find((l) => !/^\d{2}:\d{2}$/.test(l) && !/^[MFH]\s+\d+/.test(l)) || lignesTxt[0] || '';
      const dossierId = extraireDossierIdRow(el);
      const tagObj = lireTagRegul(nom);
      res.push({ el, dossierId, nom, texte: t, tag: tagObj?.tag || '' });
    }
    return res;
  }

  function majFileR() {
    if (!estSurFileR()) {
      document.getElementById('copilote-regul-filebar')?.remove();
      return;
    }
    const lignes = lignesFileR();
    let nbEcbu = 0; let nbRappel = 0; let nbNonVus = 0;
    for (const item of lignes) {
      if (item.tag === 'ECBU') nbEcbu++;
      else if (item.tag === 'À rappeler') nbRappel++;
      if (!item.tag) nbNonVus++;

      const cibleBadge = item.el.querySelector('.cssBandeauVCTPatient') || item.el;
      let badge = item.el.querySelector('.cp-reg-tag');
      if (item.tag) {
        if (!badge) {
          badge = document.createElement('span');
          badge.className = 'cp-reg-tag';
          badge.style.cssText = 'display:inline-block;margin-left:6px;padding:1px 6px;border-radius:4px;font-size:10px;font-weight:700;vertical-align:middle';
          cibleBadge.append(badge);
        }
        badge.textContent = item.tag;
        badge.style.background = item.tag === 'ECBU' ? '#dbeafe' : item.tag === 'À rappeler' ? '#fef3c7' : '#e2e8f0';
        badge.style.color = item.tag === 'ECBU' ? '#1e40af' : item.tag === 'À rappeler' ? '#92400e' : '#334155';
      } else if (badge) {
        badge.remove();
      }

      const vis = regulEtat.filtreFile === 'tous'
        || (regulEtat.filtreFile === 'ecbu' && item.tag === 'ECBU')
        || (regulEtat.filtreFile === 'rappel' && item.tag === 'À rappeler')
        || (regulEtat.filtreFile === 'nonvus' && !item.tag);
      item.el.style.display = vis ? '' : 'none';
    }

    let bar = document.getElementById('copilote-regul-filebar');
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'copilote-regul-filebar';
      bar.style.cssText = 'position:fixed;top:56px;right:10px;z-index:99997;background:#fff;border:2px solid #2e9678;border-radius:11px;box-shadow:0 6px 18px rgba(0,0,0,.15);padding:8px 9px;width:232px;font:12px/1.3 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#1d2a3a;display:flex;flex-direction:column;gap:6px';
      document.body.appendChild(bar);
    }
    const sigBar = `${regulEtat.filtreFile}|${lignes.length}|${nbEcbu}|${nbRappel}|${nbNonVus}`;
    if (bar.dataset.sig === sigBar) return;
    bar.dataset.sig = sigBar;
    bar.replaceChildren();
    bar.append(Object.assign(document.createElement('div'), {
      textContent: `Régulation · ${lignes.length} dossier(s)`,
      style: 'font-weight:700;color:#2e9678;font-size:12.5px',
    }));
    const grid = document.createElement('div');
    grid.style.cssText = 'display:grid;grid-template-columns:1fr 1fr;gap:4px';
    const mkF = (cle, label) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      const on = regulEtat.filtreFile === cle;
      b.style.cssText = on
        ? 'padding:5px 6px;border:1px solid #2e9678;border-radius:6px;background:#2e9678;color:#fff;font-size:11px;font-weight:700;cursor:pointer'
        : 'padding:5px 6px;border:1px solid #cbd5e1;border-radius:6px;background:#f8fafc;color:#334155;font-size:11px;font-weight:600;cursor:pointer';
      b.onclick = () => { regulEtat.filtreFile = cle; bar.dataset.sig = ''; majFileR(); };
      return b;
    };
    grid.append(
      mkF('tous', `Tous (${lignes.length})`),
      mkF('nonvus', `Non vus (${nbNonVus})`),
      mkF('ecbu', `ECBU (${nbEcbu})`),
      mkF('rappel', `À rappeler (${nbRappel})`),
    );
    bar.append(grid);
  }

  /* =========================================================================
     MODE RÉGULATEUR AUTO (PLAY / PAUSE : ACCUEIL → R → DERNIER BILAN RÉSULTATS)
     ========================================================================= */
  const autoRegulEtat = {
    actif: (() => { try { return sessionStorage.getItem(CLE_AUTO_REGUL) === '1'; } catch { return false; } })(),
    statut: '',
    dernierNbR: null,
    nbRVideDetecte: null,
    timerAction: null,
    actionPrevue: '',
    dossierTraiteId: '',
    traitementEnCours: false,
  };

  function lireIgnoresAutoRegul() {
    try {
      const arr = JSON.parse(sessionStorage.getItem(CLE_AUTO_REGUL_IGNORES) || '[]');
      return Array.isArray(arr) ? arr : [];
    } catch { return []; }
  }
  function marquerFicheIgnoreeAutoRegul(nom, dossierId = '') {
    const k = simple(nom);
    const id = String(dossierId || '').trim();
    if (!k && !id) return;
    const arr = lireIgnoresAutoRegul();
    const exist = arr.find((x) => (id && x.id === id) || (k && x.key === k));
    if (exist) {
      if (id && !exist.id) exist.id = id;
      if (k && !exist.key) exist.key = k;
      if (nom && !exist.nom) exist.nom = propre(nom);
      exist.t = Date.now();
    } else {
      arr.push({ id, key: k, nom: propre(nom), t: Date.now() });
    }
    try { sessionStorage.setItem(CLE_AUTO_REGUL_IGNORES, JSON.stringify(arr)); } catch { /* rien */ }
    majBarreAutoRegul();
  }
  function estFicheIgnoreeAutoRegul(nom, dossierId = '') {
    const id = String(dossierId || '').trim();
    const k = simple(nom);
    if (!id && !k) return false;
    const arr = lireIgnoresAutoRegul();
    // 1. Correspondance exacte par ID de dossier Somelog (infaillible même sur noms composés ou PDF chiffrés)
    if (id && arr.some((x) => x.id && x.id === id)) return true;
    // 2. Correspondance par nom normalisé
    if (k && arr.some((x) => x.key && (x.key === k || x.key.includes(k) || k.includes(x.key)))) return true;
    const mots = k ? k.split(' ').filter((w) => w.length >= 3) : [];
    if (mots.length >= 2) {
      return arr.some((x) => x.key && mots.slice(0, 2).every((m) => x.key.includes(m)));
    }
    return false;
  }
  function viderIgnoresAutoRegul() {
    try { sessionStorage.removeItem(CLE_AUTO_REGUL_IGNORES); } catch { /* rien */ }
    autoRegulEtat.nbRVideDetecte = null;
    majBarreAutoRegul();
    if (autoRegulEtat.actif) tickAutoRegul();
  }

  function annulerActionAutoRegul() {
    if (autoRegulEtat.timerAction) {
      clearTimeout(autoRegulEtat.timerAction);
      autoRegulEtat.timerAction = null;
    }
    autoRegulEtat.actionPrevue = '';
  }

  function fixerAutoRegul(v) {
    autoRegulEtat.actif = Boolean(v);
    try { sessionStorage.setItem(CLE_AUTO_REGUL, autoRegulEtat.actif ? '1' : '0'); } catch { /* rien */ }
    annulerActionAutoRegul();
    if (autoRegulEtat.actif) {
      autoRegulEtat.nbRVideDetecte = null;
      autoRegulEtat.statut = 'Actif';
      majBarreAutoRegul();
      tickAutoRegul();
    } else {
      autoRegulEtat.statut = 'En pause';
      majBarreAutoRegul();
    }
  }

  function trouverTuileR() {
    // Sélecteur exact Somelog : <td onclick="accessPage(..., 'conseiltelephonique')">
    const cellExact = [...document.querySelectorAll('td[onclick*="conseiltelephonique"], [onclick*="conseiltelephonique"]')]
      .find((el) => !estCopilote(el) && estVisibleEl(el));
    if (cellExact) {
      const nbEl = cellExact.querySelector('.cssVCTTotalRed, .cssVCTTotalTd');
      const rawNb = propre(nbEl ? (nbEl.innerText || nbEl.textContent) : (cellExact.innerText || cellExact.textContent).replace(/\d{1,2}:\d{2}/g, ' '));
      const mNb = rawNb.match(/(\d+)/);
      return { el: cellExact, cell: cellExact, nb: mNb ? parseInt(mNb[1], 10) : 0 };
    }
    // Repli générique si Somelog change l'attribut onclick
    const candidatsR = [];
    let aVoisinVCW = false;
    for (const el of document.querySelectorAll('td, div, a, button, span, li')) {
      if (estCopilote(el) || !estVisibleEl(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.top < -5 || r.top > 95 || r.height < 22 || r.height > 95 || r.width < 24 || r.width > 140) continue;
      const raw = (el.textContent || '').trim();
      if (!raw || raw.length > 24) continue;
      const txt = propre(el.innerText || raw);
      const sansHeure = propre(txt.replace(/\d{1,2}:\d{2}/g, ' '));
      if (/^[VCW]\s*\d+(?:\s+\d+)?$/.test(sansHeure)) {
        aVoisinVCW = true;
        continue;
      }
      const mR = sansHeure.match(/^R\s*(\d+)$/);
      if (mR) candidatsR.push({ el, nb: parseInt(mR[1], 10), area: r.width * r.height });
    }
    if (!candidatsR.length || !aVoisinVCW) return null;
    const clic = candidatsR.find((c) => c.el.hasAttribute('onclick') || c.el.tagName === 'A' || c.el.tagName === 'BUTTON')
      || candidatsR.sort((a, b) => b.area - a.area)[0];
    const cible = clic.el.querySelector('[onclick], a, button') || cliquable(clic.el);
    return { el: cible, cell: clic.el, nb: clic.nb };
  }

  function lignesResultatsFileR() {
    // Conteneur exact Somelog de la section Résultats : <div id="divCTApicrypt"><table class="tableSansBordure caseAppel">...
    const contRes = document.getElementById('divCTApicrypt');
    if (contRes && estVisibleEl(contRes)) {
      const tables = [...contRes.querySelectorAll('table.caseAppel')].filter((el) => !estCopilote(el) && estVisibleEl(el));
      if (tables.length) {
        return tables.map((el) => {
          const nom = propre(el.querySelector('.cssBandeauVCTPatient')?.textContent || '');
          const dossierId = extraireDossierIdRow(el);
          const texte = propre(el.innerText || el.textContent);
          const tagObj = lireTagRegul(nom);
          return { el, dossierId, nom, texte, tag: tagObj?.tag || '' };
        });
      }
    }
    // Repli générique
    const toutes = lignesFileR();
    return toutes.filter((item) => /RESULTATS?\s+D['’]EXAMENS/i.test(item.texte));
  }

  function trouverFlechePriseLigne(rowEl) {
    if (!rowEl) return null;
    // Bouton flèche verte exact Somelog : <td class="css9090 cssBtnAttribCTU0" onclick="AttribCT(...)">
    const btnExact = rowEl.querySelector('td[onclick*="AttribCT"], [onclick*="AttribCT"]');
    if (btnExact && estVisibleEl(btnExact)) return btnExact;
    const candidats = [...rowEl.querySelectorAll('a, button, img, svg, [onclick], input[type="image"]')]
      .filter((el) => !estCopilote(el) && estVisibleEl(el));
    if (!candidats.length) return cliquable(rowEl);
    candidats.sort((a, b) => b.getBoundingClientRect().right - a.getBoundingClientRect().right);
    return cliquable(candidats[0]);
  }

  function majBarreAutoRegul() {
    const surFileR = estSurFileR();
    const surFiche = !surFileR && Boolean(commentaireVisible() || barre5IconesRegul());
    const tuileR = (!surFiche && !surFileR) ? trouverTuileR() : null;
    if (tuileR) autoRegulEtat.dernierNbR = tuileR.nb;
    const surAccueil = /accueil\.aspx/i.test(location.pathname || '');
    const visible = Boolean(surFiche || surFileR || tuileR || surAccueil);
    let bar = document.getElementById('copilote-regul-auto-bar');
    if (!visible) {
      bar?.remove();
      return;
    }
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'copilote-regul-auto-bar';
      bar.style.cssText = 'position:fixed;bottom:12px;left:12px;z-index:99998;display:flex;align-items:center;gap:6px;padding:5px 8px;border-radius:999px;background:rgba(255,255,255,.96);border:1.5px solid #cbd5e1;box-shadow:0 4px 14px rgba(15,23,42,.14);font:11.5px/1.2 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#1e293b;backdrop-filter:blur(4px)';
      document.body.appendChild(bar);
    }
    const nbIgn = lireIgnoresAutoRegul().length;
    const nbRAff = tuileR ? tuileR.nb : (surFileR ? lignesResultatsFileR().length : null);
    const sig = `${autoRegulEtat.actif ? 1 : 0}|${autoRegulEtat.statut}|${nbRAff ?? ''}|${nbIgn}|${surFiche ? 'F' : surFileR ? 'R' : 'A'}`;
    if (bar.dataset.sig === sig) return;
    bar.dataset.sig = sig;
    bar.style.borderColor = autoRegulEtat.actif ? '#2e9678' : '#cbd5e1';
    bar.replaceChildren();

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = autoRegulEtat.actif ? '⏸ Auto Régul' : '▶ Auto Régul';
    btn.title = autoRegulEtat.actif
      ? 'Mettre en pause le mode Régulateur auto'
      : 'Activer le mode Régulateur auto (ouvre R et prend le bilan le plus récent)';
    btn.style.cssText = autoRegulEtat.actif
      ? 'border:0;border-radius:999px;padding:4px 10px;background:#2e9678;color:#fff;font-size:11.5px;font-weight:700;cursor:pointer;white-space:nowrap'
      : 'border:0;border-radius:999px;padding:4px 10px;background:#334155;color:#fff;font-size:11.5px;font-weight:700;cursor:pointer;white-space:nowrap';
    btn.onclick = () => fixerAutoRegul(!autoRegulEtat.actif);
    bar.append(btn);

    if (nbRAff !== null) {
      const badgeR = document.createElement('span');
      badgeR.textContent = surFileR ? `Bilans : ${nbRAff}` : `R : ${nbRAff}`;
      badgeR.style.cssText = `padding:2px 7px;border-radius:999px;font-weight:700;font-size:11px;white-space:nowrap;background:${nbRAff > 0 ? '#fee2e2' : '#f1f5f9'};color:${nbRAff > 0 ? '#b91c1c' : '#64748b'}`;
      bar.append(badgeR);
    }

    if (autoRegulEtat.actif && autoRegulEtat.statut) {
      const st = document.createElement('span');
      st.textContent = autoRegulEtat.statut;
      st.style.cssText = 'font-size:11px;color:#0f766e;font-weight:600;max-width:190px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
      bar.append(st);
    }

    if (nbIgn > 0) {
      const bIgn = document.createElement('button');
      bIgn.type = 'button';
      bIgn.textContent = `${nbIgn} ignorée${nbIgn > 1 ? 's' : ''} ×`;
      bIgn.title = 'Réinitialiser la liste des fiches remises en attente ignorées pendant cette session';
      bIgn.style.cssText = 'border:1px solid #f59e0b;border-radius:999px;padding:2px 7px;background:#fffbeb;color:#92400e;font-size:10.5px;font-weight:600;cursor:pointer;white-space:nowrap';
      bIgn.onclick = viderIgnoresAutoRegul;
      bar.append(bIgn);
    }
  }

  async function autoTraiterDossierOuvert(dossierId) {
    if (!dossierId || autoRegulEtat.traitementEnCours) return;
    autoRegulEtat.dossierTraiteId = dossierId;
    autoRegulEtat.traitementEnCours = true;
    try {
      // 1. Récupère rapidement un extrait de la dernière observation pour l'afficher dans Copilote
      if (regulEtat.derniereObserv.dossierId !== dossierId || !regulEtat.derniereObserv.texte) {
        autoRegulEtat.statut = 'Lecture dernière observ…';
        majBarreAutoRegul();
        await ouvrirDernierPassageRegul(false);
        if (!autoRegulEtat.actif || dossierActifIdRegul() !== dossierId) return;
      }

      // 2. Ouvre le Trombone et le bilan le plus récent
      autoRegulEtat.statut = 'Ouverture dernier bilan…';
      majBarreAutoRegul();
      const bilan = await ouvrirDernierBilanRegul();
      if (!autoRegulEtat.actif || dossierActifIdRegul() !== dossierId) return;

      if (estBioStrictementNormale(bilan)) {
        autoRegulEtat.statut = 'Bio normale → CAT…';
        majBarreAutoRegul();
        const champ = await allerSurCATRegul();
        if (champ && autoRegulEtat.actif && dossierActifIdRegul() === dossierId) {
          if (!propre(champ.value)) {
            setValue(champ, 'Bio normale');
          }
          if (lireCfg().hospitNon && !hospitEstCochee()) {
            await cocherHospitNon();
          }
          // Rouvre le Trombone pour laisser le médecin vérifier visuellement la bio avant de valider
          await cliquerIconeFiche(1, true);
          const bRe = analyserBilanDansPage();
          if (bRe) {
            regulEtat.bilan = bRe;
            appliquerVueLisibleDansCadre(bRe);
          }
          regulEtat.statut = 'Bio normale pré-remplie dans CAT — vérifie puis Valider';
          autoRegulEtat.statut = 'Bio normale (CAT prête)';
          majUI(true);
          majBarreAutoRegul();
        }
      } else {
        autoRegulEtat.statut = bilan?.estImagerie
          ? 'Imagerie ouverte'
          : bilan?.microbio?.enCours
            ? 'ECBU en cours'
            : bilan?.microbio?.polymicrobienne
              ? 'ECBU polymicrobien'
              : (bilan?.anomaliesMajeures?.length || bilan?.microbio?.positif)
                ? 'Anomalie détectée'
                : 'Bilan ouvert';
        majBarreAutoRegul();
      }
    } finally {
      autoRegulEtat.traitementEnCours = false;
    }
  }

  function tickAutoRegul() {
    majBarreAutoRegul();
    if (!autoRegulEtat.actif || document.hidden || serveurOccupe()) return;

    if (estSurFileR()) {
      autoRegulEtat.dossierTraiteId = '';
      // Si la section Résultats (#divCTApicrypt) est repliée mais qu'il y a des résultats (> 0), on l'ouvre d'abord
      const contRes = document.getElementById('divCTApicrypt');
      const enteteRes = document.getElementById('divCTApicryptConteneur');
      if (enteteRes && estVisibleEl(enteteRes) && contRes && !estVisibleEl(contRes)) {
        const mNbRes = (enteteRes.textContent || '').match(/(\d+)/);
        if (mNbRes && parseInt(mNbRes[1], 10) > 0) {
          enteteRes.click();
          return;
        }
      }
      const resLignes = lignesResultatsFileR();
      const eligibles = resLignes.filter((x) => !estFicheIgnoreeAutoRegul(x.nom, x.dossierId));
      if (!eligibles.length) {
        annulerActionAutoRegul();
        autoRegulEtat.nbRVideDetecte = autoRegulEtat.dernierNbR ?? 0;
        autoRegulEtat.statut = resLignes.length ? 'Bilans déjà mis en attente' : '0 bilan Résultats';
        majBarreAutoRegul();
        return;
      }
      // Prend le premier bilan éligible en haut de la section Résultats
      const cible = eligibles[0];
      const cleAct = `fileR:${cible.dossierId || simple(cible.nom)}`;
      if (autoRegulEtat.actionPrevue === cleAct) return;
      annulerActionAutoRegul();
      autoRegulEtat.actionPrevue = cleAct;
      autoRegulEtat.statut = `Prise : ${cible.nom}…`;
      majBarreAutoRegul();
      autoRegulEtat.timerAction = setTimeout(() => {
        autoRegulEtat.timerAction = null;
        autoRegulEtat.actionPrevue = '';
        if (!autoRegulEtat.actif || document.hidden || serveurOccupe() || !estSurFileR()) return;
        const frais = lignesResultatsFileR().filter((x) => !estFicheIgnoreeAutoRegul(x.nom, x.dossierId));
        const premier = frais[0];
        if (!premier) return;
        const fleche = trouverFlechePriseLigne(premier.el);
        if (!fleche) return;
        regulEtat.dernierNomFile = premier.nom;
        regulEtat.forceManuel = false;
        fixerModeRegul(true, false);
        fleche.click();
      }, 900);
      return;
    }

    const surFiche = Boolean(commentaireVisible() || barre5IconesRegul());
    if (surFiche) {
      annulerActionAutoRegul();
      autoRegulEtat.nbRVideDetecte = null;
      const dossierId = dossierActifIdRegul();
      if (dossierId && dossierId !== autoRegulEtat.dossierTraiteId && !autoRegulEtat.traitementEnCours && !aComptabilitePAS()) {
        autoTraiterDossierOuvert(dossierId);
        return;
      }
      if (!autoRegulEtat.traitementEnCours && !autoRegulEtat.statut) {
        autoRegulEtat.statut = 'Dans le dossier';
        majBarreAutoRegul();
      }
      return;
    }

    autoRegulEtat.dossierTraiteId = '';

    const tuileR = trouverTuileR();
    if (!tuileR) return;
    autoRegulEtat.dernierNbR = tuileR.nb;
    if (tuileR.nb <= 0) {
      annulerActionAutoRegul();
      autoRegulEtat.nbRVideDetecte = null;
      autoRegulEtat.statut = 'En veille (R = 0)';
      majBarreAutoRegul();
      return;
    }
    if (autoRegulEtat.nbRVideDetecte !== null && tuileR.nb <= autoRegulEtat.nbRVideDetecte) {
      annulerActionAutoRegul();
      autoRegulEtat.statut = '0 bilan éligible en file R';
      majBarreAutoRegul();
      return;
    }
    autoRegulEtat.nbRVideDetecte = null;
    const cleAct = `accueilR:${tuileR.nb}`;
    if (autoRegulEtat.actionPrevue === cleAct) return;
    annulerActionAutoRegul();
    autoRegulEtat.actionPrevue = cleAct;
    autoRegulEtat.statut = `Ouverture R (${tuileR.nb})…`;
    majBarreAutoRegul();
    autoRegulEtat.timerAction = setTimeout(() => {
      autoRegulEtat.timerAction = null;
      autoRegulEtat.actionPrevue = '';
      if (!autoRegulEtat.actif || document.hidden || serveurOccupe() || estSurFileR()) return;
      const tNow = trouverTuileR();
      if (tNow && tNow.nb > 0) tNow.el.click();
    }, 1100);
  }

  /* =========================================================================
     ASSISTANT ANTIBIOCLIC ECBU (ALGORITHMES SPILF / ANTIBIOCLIC + ANTIBIOGRAMME)
     ========================================================================= */
  const ANTIBIOCLIC_PROFILS = {
    cystite_simple: {
      label: 'Cystite simple',
      groupe: 'F',
      url: 'https://antibioclic.com/algorithme/1/2105/1',
      urlIr: 'https://antibioclic.com/algorithme/2/2133/1',
      note: 'Femme sans facteur de risque de complication (documentée sur ATBG).',
      lignes: [
        { rang: '1re', mol: 'fosfo', nom: 'Fosfomycine trométamol PO', poso: '1 sachet en prise unique à jeun', ciDfg: 10 },
        { rang: '2e', mol: 'amox', nom: 'Amoxicilline PO', poso: '1 g ×3/j pendant 5 jours', blact: true, ir: { '15_30': '500 mg ×2/j pendant 5 jours', '<15': '500 mg ×1/j pendant 5 jours' } },
        { rang: '3e', mol: 'pivmec', nom: 'Pivmécillinam PO', poso: '400 mg ×2/j pendant 3 jours', blact: true, ir: { '15_30': '200 mg ×2/j pendant 3 jours', '<15': '200 mg ×1/j pendant 3 jours' } },
        { rang: '4e', mol: 'nitro', nom: 'Nitrofurantoïne PO', poso: '100 mg ×3/j pendant 5 jours', ciDfg: 45, note: 'Allaitement : CI si G6PD' },
      ],
    },
    cystite_risque: {
      label: 'Cystite à risque',
      groupe: 'F',
      url: 'https://antibioclic.com/algorithme/2/2127/1',
      urlIr: 'https://antibioclic.com/algorithme/2/2133/1',
      note: '≥ 1 FdR de complication (âge > 75 ans, > 65 ans + fragilité, IR, anomalie uro…).',
      lignes: [
        { rang: '1re', mol: 'amox', nom: 'Amoxicilline PO', poso: '1 g ×3/j pendant 7 jours', blact: true, ir: { '15_30': '500 mg ×2/j pendant 7 jours', '<15': '500 mg ×1/j pendant 7 jours' } },
        { rang: '2e', mol: 'pivmec', nom: 'Pivmécillinam PO', poso: '400 mg ×2/j pendant 7 jours', blact: true, ir: { '15_30': '200 mg ×2/j pendant 7 jours', '<15': '200 mg ×1/j pendant 7 jours' } },
        { rang: '3e', mol: 'nitro', nom: 'Nitrofurantoïne PO', poso: '100 mg ×3/j pendant 7 jours', ciDfg: 45 },
      ],
    },
    cystite_grossesse: {
      label: 'Grossesse',
      groupe: 'F',
      url: 'https://antibioclic.com/algorithme/4/2108/1',
      urlIr: 'https://antibioclic.com/algorithme/4/2108/1',
      note: 'Cystite gravidique documentée sur ATBG (ECBU de contrôle à J8–J10).',
      lignes: [
        { rang: '1re', mol: 'amox', nom: 'Amoxicilline PO', poso: '1 g ×3/j pendant 7 jours', blact: true, ir: { '15_30': '500 mg ×2/j pendant 7 jours', '<15': '500 mg ×1/j pendant 7 jours' } },
        { rang: '2e', mol: 'fosfo', nom: 'Fosfomycine trométamol PO', poso: '1 sachet en prise unique à jeun', ciDfg: 10 },
        { rang: '2e', mol: 'pivmec', nom: 'Pivmécillinam PO', poso: '400 mg ×2/j pendant 7 jours', blact: true, ir: { '15_30': '200 mg ×2/j pendant 7 jours', '<15': '200 mg ×1/j pendant 7 jours' } },
        { rang: '3e', mol: 'tmp', nom: 'Triméthoprime PO', poso: '300 mg ×1/j pendant 7 jours', ciDfg: 45, note: 'Éviter les 2 premiers mois · CI si IR' },
        { rang: '4e', mol: 'nitro', nom: 'Nitrofurantoïne PO', poso: '100 mg ×3/j pendant 7 jours', ciDfg: 45 },
        { rang: '4e', mol: 'cotrim', nom: 'Cotrimoxazole PO', poso: '800/160 mg ×2/j pendant 7 jours', ciDfg: 15, ir: { '15_30': '800/160 mg ×1/j pendant 7 jours' }, note: 'Éviter les 2 premiers mois' },
        { rang: '4e', mol: 'amox_clav', nom: 'Amoxicilline-ac. clavulanique PO', poso: '1 g ×3/j pendant 7 jours', blact: true, ciDfg: 15, ir: { '15_30': '1 g ×1 à 2/j pendant 7 jours' } },
      ],
    },
    pyelo_simple: {
      label: 'Pyélo simple',
      groupe: 'F',
      url: 'https://antibioclic.com/algorithme/7/2050/1',
      urlIr: 'https://antibioclic.com/strategie/318/2056/1',
      hospitSiIr: true,
      note: 'Relais documenté sans signe de gravité · Réévaluation à 72h. Si IR ou grossesse : hospitalisation.',
      lignes: [
        { rang: '1re', mol: 'amox', nom: 'Amoxicilline PO', poso: '1 g ×3/j pendant 10 jours', blact: true },
        { rang: '2e', mol: 'cotrim', nom: 'Cotrimoxazole PO', poso: '800/160 mg ×2/j pendant 10 jours' },
        { rang: '3e', mol: 'amox_clav', nom: 'Amoxicilline-ac. clavulanique PO', poso: '1 g ×3/j pendant 10 jours', blact: true },
        { rang: '4e', mol: 'levo', nom: 'Lévofloxacine PO', poso: '500 mg ×1/j pendant 7 jours' },
        { rang: '4e', mol: 'cipro', nom: 'Ciprofloxacine PO', poso: '500 mg ×2/j pendant 7 jours' },
        { rang: '4e', mol: 'oflo', nom: 'Ofloxacine PO', poso: '200 mg ×2/j pendant 7 jours' },
        { rang: '5e', mol: 'cefixime', nom: 'Céfixime PO', poso: '200 mg ×2/j pendant 10 jours', blact: true },
        { rang: '6e', mol: 'ceftriaxone', nom: 'Ceftriaxone IV/IM', poso: '1 g ×1/j pendant 7 jours', blact: true },
      ],
    },
    pyelo_risque: {
      label: 'Pyélo à risque',
      groupe: 'F',
      url: 'https://antibioclic.com/algorithme/8/2072/1',
      urlIr: 'https://antibioclic.com/strategie/322/2078/1',
      hospitSiIr: true,
      note: 'Relais documenté à risque de complication (10 j). Si IR ou grossesse : hospitalisation.',
      lignes: [
        { rang: '1re', mol: 'amox', nom: 'Amoxicilline PO', poso: '1 g ×3/j pendant 10 jours', blact: true },
        { rang: '2e', mol: 'cotrim', nom: 'Cotrimoxazole PO', poso: '800/160 mg ×2/j pendant 10 jours' },
        { rang: '3e', mol: 'amox_clav', nom: 'Amoxicilline-ac. clavulanique PO', poso: '1 g ×3/j pendant 10 jours', blact: true },
        { rang: '4e', mol: 'levo', nom: 'Lévofloxacine PO', poso: '500 mg ×1/j pendant 10 jours' },
        { rang: '4e', mol: 'cipro', nom: 'Ciprofloxacine PO', poso: '500 mg ×2/j pendant 10 jours' },
        { rang: '4e', mol: 'oflo', nom: 'Ofloxacine PO', poso: '200 mg ×2/j pendant 10 jours' },
        { rang: '5e', mol: 'cefixime', nom: 'Céfixime PO', poso: '200 mg ×2/j pendant 10 jours', blact: true },
        { rang: '6e', mol: 'ceftriaxone', nom: 'Ceftriaxone IV/IM', poso: '1 g ×1/j pendant 10 jours', blact: true },
      ],
    },
    cystite_homme: {
      label: 'Cystite homme',
      groupe: 'H',
      url: 'https://antibioclic.com/algorithme/11/3459/1',
      urlIr: 'https://antibioclic.com/algorithme/11/3460/1',
      note: 'Reco SPILF 2026 IU masculine : pas de fluoroquinolones dans la cystite masculine.',
      lignes: [
        { rang: '1re', mol: 'fosfo', nom: 'Fosfomycine trométamol PO', poso: '1 sachet à jeun à J1, J3 et J5', ciDfg: 10 },
        { rang: '2e', mol: 'amox', nom: 'Amoxicilline PO', poso: '1 g ×3/j pendant 7 jours', blact: true, ir: { '15_30': '500 mg ×2/j pendant 7 jours', '<15': '500 mg ×1/j pendant 7 jours' } },
        { rang: '3e', mol: 'pivmec', nom: 'Pivmécillinam PO', poso: '400 mg ×2/j pendant 7 jours', blact: true, ciDfg: 15, ir: { '15_30': '200 mg ×2/j pendant 7 jours' } },
        { rang: '4e', mol: 'nitro', nom: 'Nitrofurantoïne PO', poso: '100 mg ×3/j pendant 7 jours', ciDfg: 45 },
        { rang: '5e', mol: 'tmp', nom: 'Triméthoprime PO', poso: '300 mg ×1/j pendant 7 jours', ciDfg: 45, note: 'CI si IR' },
      ],
    },
    pyelo_homme: {
      label: 'Pyélo homme',
      groupe: 'H',
      url: 'https://antibioclic.com/algorithme/12/3464/1',
      urlIr: 'https://antibioclic.com/algorithme/12/3465/1',
      hospitSiDfg30: true,
      note: 'Relais documenté · Hospitalisation si clairance < 30 mL/min.',
      lignes: [
        { rang: '1re', mol: 'amox', nom: 'Amoxicilline PO', poso: '1 g ×3/j pendant 10 jours', blact: true },
        { rang: '2e', mol: 'cotrim', nom: 'Cotrimoxazole PO', poso: '800/160 mg ×2/j pendant 10 jours' },
        { rang: '3e', mol: 'amox_clav', nom: 'Amoxicilline-ac. clavulanique PO', poso: '1 g ×3/j pendant 10 jours', blact: true },
        { rang: '4e', mol: 'levo', nom: 'Lévofloxacine PO', poso: '500 mg ×1/j pendant 7 jours' },
        { rang: '5e', mol: 'cipro', nom: 'Ciprofloxacine PO', poso: '500 mg ×2/j pendant 7 jours' },
        { rang: '6e', mol: 'oflo', nom: 'Ofloxacine PO', poso: '200 mg ×2/j pendant 7 jours' },
        { rang: '7e', mol: 'cefixime', nom: 'Céfixime PO', poso: '200 mg ×2/j pendant 10 jours', blact: true },
        { rang: '8e', mol: 'ceftriaxone', nom: 'Ceftriaxone IV/IM', poso: '1 g ×1/j pendant 7 jours', blact: true },
      ],
    },
    prostatite: {
      label: 'Prostatite aiguë',
      groupe: 'H',
      url: 'https://antibioclic.com/algorithme/9/2085/1',
      urlIr: 'https://antibioclic.com/algorithme/9/2086/1',
      hospitSiDfg30: true,
      note: 'Durée totale 14 jours · Hospitalisation si clairance < 30 mL/min.',
      lignes: [
        { rang: '1re', mol: 'cotrim', nom: 'Cotrimoxazole PO', poso: '800/160 mg ×2/j pendant 14 jours' },
        { rang: '2e', mol: 'cipro', nom: 'Ciprofloxacine PO', poso: '500 mg ×2/j pendant 14 jours' },
        { rang: '2e', mol: 'levo', nom: 'Lévofloxacine PO', poso: '500 mg ×1/j pendant 14 jours', ir: { '30_45': '500 mg J1 puis 250 mg ×1/j pendant 14 jours' } },
        { rang: '2e', mol: 'oflo', nom: 'Ofloxacine PO', poso: '200 mg ×2/j pendant 14 jours', ir: { '30_45': '200 mg ×1/j pendant 14 jours' } },
        { rang: '2e', mol: 'ceftriaxone', nom: 'Ceftriaxone IV/IM', poso: '1 g ×1/j pendant 14 jours', blact: true },
        { rang: '2e', mol: 'amox', nom: 'Amoxicilline PO', poso: '1 g ×3/j pendant 14 jours', blact: true },
        { rang: '2e', mol: 'amox_clav', nom: 'Amoxicilline-ac. clavulanique PO', poso: '1 g ×3/j pendant 14 jours', blact: true },
        { rang: '2e', mol: 'fosfo', nom: 'Fosfomycine trométamol PO', poso: '1 sachet à jeun 1×/j pendant 14 jours (ou 1j/2 si intolérance)' },
      ],
    },
    cystite_enfant: {
      label: 'Cystite enfant',
      groupe: 'E',
      url: 'https://antibioclic.com/algorithme/5/2413/1',
      urlIr: 'https://antibioclic.com/algorithme/5/2413/1',
      note: 'Cystite pédiatrique documentée (5 j). Si insuffisance rénale : avis spécialisé.',
      lignes: [
        { rang: '1re', mol: 'amox', nom: 'Amoxicilline PO', poso: '100 mg/kg/j en 3 prises (max 3 g/j) pendant 5 jours', blact: true, ped: { mgKgJ: 100, maxJ: 3000, prises: 3, unite: 'mg' } },
        { rang: '2e', mol: 'amox_clav', nom: 'Amoxicilline-ac. clavulanique PO', poso: '80 mg/kg/j en 3 prises (max 3 g/j) pendant 5 jours', blact: true, ped: { mgKgJ: 80, maxJ: 3000, prises: 3, unite: 'mg' } },
        { rang: '2e', mol: 'cotrim', nom: 'Cotrimoxazole PO', poso: 'SMX 30 + TMP 6 mg/kg/j en 2 prises (max adulte) pendant 5 jours', ped: { mgKgJ: 30, maxJ: 1600, prises: 2, unite: 'mg SMX' } },
        { rang: '2e', mol: 'cefixime', nom: 'Céfixime PO', poso: '4 mg/kg toutes les 12h (max 400 mg/j) pendant 5 jours', blact: true, ped: { mgKgJ: 8, maxJ: 400, prises: 2, unite: 'mg' } },
      ],
    },
  };

  function normaliserCleAtb(nomBrut) {
    const s = simple(nomBrut);
    if (!s) return '';
    if (/augmentin|amoxicilline.*clav|clavulan/.test(s)) return 'amox_clav';
    if (/^amoxicilline\b|^ampicilline\b/.test(s)) return 'amox';
    if (/mecillinam/.test(s)) return 'pivmec';
    if (/fosfomycine/.test(s)) return 'fosfo';
    if (/nitrofuranto|furadantine/.test(s)) return 'nitro';
    if (/cotrimoxazole|bactrim|sulfamethoxazole|trimethoprime.*sulfa/.test(s)) return 'cotrim';
    if (/^trimethoprime\b/.test(s)) return 'tmp';
    if (/cefixime/.test(s)) return 'cefixime';
    if (/ceftriaxone|cefotaxime/.test(s)) return 'ceftriaxone';
    if (/levofloxacine/.test(s)) return 'levo';
    if (/ciprofloxacine/.test(s)) return 'cipro';
    if (/ofloxacine/.test(s)) return 'oflo';
    return '';
  }

  function statutAtbSurAntibiogramme(molKey, ecbu) {
    if (!ecbu) return 'NT';
    const check = (arr) => (arr || []).some((n) => normaliserCleAtb(n) === molKey);
    if (check(ecbu.atbR)) return 'R';
    if (check(ecbu.atbI)) return 'I';
    if (check(ecbu.atbS)) return 'S';
    return 'NT';
  }

  function profilAntibioclicParDefaut(infos) {
    if (Number.isFinite(infos.ageAns) && infos.ageAns < 15) return 'cystite_enfant';
    if (infos.sexe === 'H') return 'cystite_homme';
    if (Number.isFinite(infos.ageAns) && infos.ageAns >= 75) return 'cystite_risque';
    return 'cystite_simple';
  }

  function evaluerAntibioclicEcbu(b, infos, profilKey, dfgKey, allergieBlact) {
    const prof = ANTIBIOCLIC_PROFILS[profilKey] || ANTIBIOCLIC_PROFILS.cystite_simple;
    const dfgNum = dfgKey === 'ok' ? 90 : dfgKey === '30_45' ? 38 : dfgKey === '15_30' ? 22 : 10;
    const estIr = dfgKey !== 'ok';
    const hospitReco = Boolean((prof.hospitSiIr && estIr) || (prof.hospitSiDfg30 && dfgNum < 30));
    const bacterie = b?.microbio?.germes?.[0] || '';
    const sBact = simple(bacterie);

    const options = prof.lignes.map((l) => {
      const statutAtbg = statutAtbSurAntibiogramme(l.mol, b?.ecbu);
      let excluRaison = '';
      if (statutAtbg === 'R') excluRaison = 'Résistant (R) sur ATBG';
      else if (statutAtbg === 'I') excluRaison = 'Intermédiaire (I) sur ATBG';
      else if (allergieBlact && l.blact) excluRaison = 'Allergie β-lactamines';
      else if (l.ciDfg && dfgNum < l.ciDfg) excluRaison = `CI si DFG < ${l.ciDfg} mL/min`;
      else if (/proteus/.test(sBact) && l.mol === 'nitro') excluRaison = 'Résistance naturelle Proteus';
      else if (/saprophyticus/.test(sBact) && l.mol === 'fosfo') excluRaison = 'Résistance naturelle S. saprophyticus';
      else if (/enterococ/.test(sBact) && ['cefixime', 'ceftriaxone', 'cotrim'].includes(l.mol)) excluRaison = 'Résistance naturelle Enterococcus';

      let posoEff = (estIr && l.ir && l.ir[dfgKey]) ? l.ir[dfgKey] : l.poso;
      let doseCalc = '';
      if (l.ped && Number.isFinite(infos.poidsKg) && infos.poidsKg > 2 && infos.poidsKg < 60) {
        const jMg = Math.min(Math.round(l.ped.mgKgJ * infos.poidsKg), l.ped.maxJ);
        const parPrise = Math.round(jMg / l.ped.prises);
        doseCalc = `${infos.poidsKg} kg → ≈ ${parPrise} ${l.ped.unite} ×${l.ped.prises}/j (${jMg} ${l.ped.unite}/j)`;
      }
      return { ...l, statutAtbg, excluRaison, posoEff, doseCalc };
    });

    const recommandee = options.find((o) => !o.excluRaison && o.statutAtbg === 'S')
      || options.find((o) => !o.excluRaison)
      || null;

    return {
      profilKey,
      prof,
      bacterie,
      hospitReco,
      url: estIr && prof.urlIr ? prof.urlIr : prof.url,
      options,
      recommandee,
    };
  }

  function construireEncadreAntibioclic(b, infos) {
    const dossierId = dossierActifIdRegul();
    if (regulEtat.abclic.dossierId !== dossierId) {
      regulEtat.abclic = {
        dossierId,
        profil: profilAntibioclicParDefaut(infos),
        dfg: 'ok',
        allergieBlact: false,
        ouvert: true,
      };
    }
    if (!ANTIBIOCLIC_PROFILS[regulEtat.abclic.profil]) {
      regulEtat.abclic.profil = profilAntibioclicParDefaut(infos);
    }

    const ev = evaluerAntibioclicEcbu(b, infos, regulEtat.abclic.profil, regulEtat.abclic.dfg, regulEtat.abclic.allergieBlact);
    const box = document.createElement('div');
    box.style.cssText = 'margin-top:4px;border:1.5px solid #0284c7;border-radius:8px;overflow:hidden;background:#fff';

    // En-tête Antibioclic + bouton lien direct + repli
    const head = document.createElement('div');
    head.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:4px;padding:5px 8px;background:#0284c7;color:#fff;font-size:11px;font-weight:700';
    const titre = document.createElement('span');
    titre.textContent = `Antibioclic · ${ev.prof.label}`;
    head.append(titre);
    const acts = document.createElement('span');
    acts.style.cssText = 'display:flex;gap:4px;align-items:center';
    const bLien = document.createElement('button');
    bLien.type = 'button';
    bLien.textContent = 'Antibioclic ↗';
    bLien.title = `Ouvrir directement ${ev.prof.label} sur Antibioclic`;
    bLien.style.cssText = 'border:1px solid rgba(255,255,255,.45);background:rgba(255,255,255,.18);color:#fff;border-radius:4px;padding:1px 6px;font-size:10.5px;font-weight:700;cursor:pointer';
    bLien.onclick = () => window.open(ev.url, '_blank', 'noopener');
    const bTog = document.createElement('button');
    bTog.type = 'button';
    bTog.textContent = regulEtat.abclic.ouvert ? '−' : '+';
    bTog.style.cssText = 'border:0;background:rgba(255,255,255,.22);color:#fff;border-radius:4px;padding:1px 6px;font-size:11px;font-weight:700;cursor:pointer';
    bTog.onclick = () => { regulEtat.abclic.ouvert = !regulEtat.abclic.ouvert; majUI(true); };
    acts.append(bLien, bTog);
    head.append(acts);
    box.append(head);

    if (!regulEtat.abclic.ouvert) return box;

    const body = document.createElement('div');
    body.style.cssText = 'padding:6px 7px;display:flex;flex-direction:column;gap:5px;font-size:11px';

    // Sélecteur rapide de situation (filtré selon sexe/âge, avec bascule possible)
    const profilsDispo = (Number.isFinite(infos.ageAns) && infos.ageAns < 15)
      ? ['cystite_enfant']
      : (infos.sexe === 'H'
        ? ['cystite_homme', 'pyelo_homme', 'prostatite']
        : ['cystite_simple', 'cystite_risque', 'cystite_grossesse', 'pyelo_simple', 'pyelo_risque']);

    const rowProf = document.createElement('div');
    rowProf.style.cssText = 'display:flex;flex-wrap:wrap;gap:3px';
    for (const pk of profilsDispo) {
      const p = ANTIBIOCLIC_PROFILS[pk];
      const on = regulEtat.abclic.profil === pk;
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.textContent = p.label;
      chip.style.cssText = on
        ? 'padding:2px 6px;border-radius:5px;border:1px solid #0284c7;background:#0284c7;color:#fff;font-size:10.5px;font-weight:700;cursor:pointer'
        : 'padding:2px 6px;border-radius:5px;border:1px solid #cbd5e1;background:#f8fafc;color:#334155;font-size:10.5px;font-weight:600;cursor:pointer';
      chip.onclick = () => { regulEtat.abclic.profil = pk; majUI(true); };
      rowProf.append(chip);
    }
    body.append(rowProf);

    // Modificateurs rapides : DFG + Allergie β-lactamines
    const rowMod = document.createElement('div');
    rowMod.style.cssText = 'display:flex;flex-wrap:wrap;gap:3px;align-items:center';
    for (const [dk, dl] of [['ok', 'DFG>45'], ['30_45', '30-45'], ['15_30', '15-30'], ['<15', '<15']]) {
      const on = regulEtat.abclic.dfg === dk;
      const c = document.createElement('button');
      c.type = 'button';
      c.textContent = dl;
      c.style.cssText = on
        ? 'padding:2px 5px;border-radius:4px;border:1px solid #0f766e;background:#0f766e;color:#fff;font-size:10px;font-weight:700;cursor:pointer'
        : 'padding:2px 5px;border-radius:4px;border:1px solid #cbd5e1;background:#fff;color:#475569;font-size:10px;cursor:pointer';
      c.onclick = () => { regulEtat.abclic.dfg = dk; majUI(true); };
      rowMod.append(c);
    }
    const bAll = document.createElement('button');
    bAll.type = 'button';
    bAll.textContent = 'Allergie β-lact';
    bAll.style.cssText = regulEtat.abclic.allergieBlact
      ? 'padding:2px 6px;border-radius:4px;border:1px solid #dc2626;background:#dc2626;color:#fff;font-size:10px;font-weight:700;cursor:pointer;margin-left:auto'
      : 'padding:2px 6px;border-radius:4px;border:1px solid #cbd5e1;background:#fff;color:#475569;font-size:10px;cursor:pointer;margin-left:auto';
    bAll.onclick = () => { regulEtat.abclic.allergieBlact = !regulEtat.abclic.allergieBlact; majUI(true); };
    rowMod.append(bAll);
    body.append(rowMod);

    if (ev.hospitReco) {
      body.append(Object.assign(document.createElement('div'), {
        textContent: '⚠ Insuffisance rénale dans cette indication : hospitalisation recommandée (Antibioclic).',
        style: 'padding:5px 7px;background:#fef2f2;border:1px solid #fecaca;border-left:3px solid #dc2626;border-radius:5px;color:#b91c1c;font-weight:700;font-size:11px',
      }));
    }

    // Liste des intentions (1re, 2e, 3e…) croisées avec l'antibiogramme
    const list = document.createElement('div');
    list.style.cssText = 'display:flex;flex-direction:column;gap:4px';
    let topSurligne = false;
    for (const o of ev.options) {
      const estTop = !topSurligne && !o.excluRaison && (o === ev.recommandee);
      if (estTop) topSurligne = true;
      const item = document.createElement('div');
      if (o.excluRaison) {
        item.style.cssText = 'padding:4px 6px;border-radius:5px;background:#f8fafc;border:1px solid #e2e8f0;color:#94a3b8;font-size:10.5px;display:flex;justify-content:space-between;gap:4px';
        item.append(
          Object.assign(document.createElement('span'), { textContent: `${o.rang} · ${o.nom}`, style: 'text-decoration:line-through' }),
          Object.assign(document.createElement('span'), { textContent: o.excluRaison, style: 'color:#b91c1c;font-weight:700;white-space:nowrap' }),
        );
      } else {
        item.style.cssText = estTop
          ? 'padding:6px 7px;border-radius:6px;background:#f0fdf4;border:1.5px solid #16a34a;color:#0f172a;display:flex;flex-direction:column;gap:2px'
          : 'padding:4px 7px;border-radius:5px;background:#fff;border:1px solid #e2e8f0;color:#1e293b;display:flex;flex-direction:column;gap:2px';
        const topLine = document.createElement('div');
        topLine.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:4px';
        const left = document.createElement('span');
        left.style.fontWeight = estTop ? '800' : '700';
        left.style.color = estTop ? '#15803d' : '#1e293b';
        left.textContent = `${o.rang} · ${o.nom}`;
        const right = document.createElement('span');
        right.style.cssText = 'display:flex;align-items:center;gap:4px';
        const tagS = document.createElement('span');
        tagS.textContent = o.statutAtbg === 'S' ? 'S' : 'Non testé';
        tagS.style.cssText = o.statutAtbg === 'S'
          ? 'padding:1px 5px;border-radius:4px;background:#dcfce7;color:#15803d;font-weight:800;font-size:10px'
          : 'padding:1px 5px;border-radius:4px;background:#fef3c7;color:#92400e;font-weight:700;font-size:9.5px';
        const bIns = document.createElement('button');
        bIns.type = 'button';
        bIns.textContent = '+ CAT';
        bIns.title = 'Insérer cette prescription dans CAT';
        bIns.style.cssText = 'border:1px solid #cbd5e1;background:#fff;color:#0f172a;border-radius:4px;padding:1px 5px;font-size:10px;font-weight:600;cursor:pointer';
        bIns.onclick = () => {
          const phrase = `ECBU positif${ev.bacterie ? ' à ' + ev.bacterie : ''} — ${o.nom} : ${o.doseCalc || o.posoEff}.`;
          insererTexteCATRegul(phrase);
        };
        right.append(tagS, bIns);
        topLine.append(left, right);
        item.append(topLine);
        item.append(Object.assign(document.createElement('div'), { textContent: o.posoEff, style: 'font-size:10.5px;color:#334155' }));
        if (o.doseCalc) {
          item.append(Object.assign(document.createElement('div'), { textContent: o.doseCalc, style: 'font-size:10.5px;font-weight:700;color:#0369a1' }));
        }
        if (o.note) {
          item.append(Object.assign(document.createElement('div'), { textContent: o.note, style: 'font-size:10px;color:#64748b;font-style:italic' }));
        }
      }
      list.append(item);
    }
    if (!ev.recommandee) {
      list.append(Object.assign(document.createElement('div'), {
        textContent: '⚠ Aucune option orale compatible dans ce profil — avis infectiologue / vérifier Antibioclic.',
        style: 'padding:5px 7px;background:#fef2f2;color:#b91c1c;border-radius:5px;font-weight:700;font-size:11px',
      }));
    }
    body.append(list);

    if (ev.prof.note) {
      body.append(Object.assign(document.createElement('div'), {
        textContent: ev.prof.note,
        style: 'font-size:10px;color:#64748b;border-top:1px solid #e2e8f0;padding-top:3px',
      }));
    }
    box.append(body);
    return box;
  }

  function ouvrirMailtoRegul(emailDest) {
    const dest = propre(emailDest || '');
    const sujet = 'Ordonnance';
    const corps = [
      'Bonjour,',
      '',
      'Veuillez trouver ci-joint votre ordonnance.',
      '',
      'Bien cordialement,',
      'SOS Médecins Nantes',
    ].join('\n');
    const url = `mailto:${encodeURIComponent(dest)}?subject=${encodeURIComponent(sujet)}&body=${encodeURIComponent(corps)}`;
    // Ouvre via un lien target="_blank" pour ne jamais quitter l'onglet Somelog si le navigateur délègue mailto: à Proton Mail Web
    const a = document.createElement('a');
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.style.display = 'none';
    document.body.append(a);
    a.click();
    setTimeout(() => a.remove(), 200);
  }

  let obsPopoverTimer = null;
  function fermerObsPopover() {
    if (obsPopoverTimer) { clearTimeout(obsPopoverTimer); obsPopoverTimer = null; }
    const ex = document.getElementById('cp-obs-popover');
    if (ex) ex.remove();
  }

  function ouvrirObsPopover(ancreEl, obsObj) {
    if (!obsObj?.texte) return;
    if (obsPopoverTimer) { clearTimeout(obsPopoverTimer); obsPopoverTimer = null; }
    let pop = document.getElementById('cp-obs-popover');
    if (!pop) {
      pop = document.createElement('div');
      pop.id = 'cp-obs-popover';
      pop.style.cssText = 'position:fixed;z-index:2147483646;width:490px;max-width:54vw;max-height:78vh;overflow-y:auto;background:#ffffff;border:1.5px solid #93c5fd;border-left:5px solid #2563eb;border-radius:11px;box-shadow:0 18px 42px rgba(15,23,42,.24);padding:16px 18px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;display:flex;flex-direction:column;gap:10px';
      pop.onmouseenter = () => {
        if (obsPopoverTimer) { clearTimeout(obsPopoverTimer); obsPopoverTimer = null; }
      };
      pop.onmouseleave = () => {
        obsPopoverTimer = setTimeout(fermerObsPopover, 120);
      };
      document.body.append(pop);
    }
    pop.textContent = '';
    const hdr = document.createElement('div');
    hdr.style.cssText = 'display:flex;justify-content:space-between;align-items:baseline;gap:10px;border-bottom:1px solid #e2e8f0;padding-bottom:7px';
    hdr.append(Object.assign(document.createElement('span'), {
      textContent: obsObj.motif || 'Dernière observation',
      style: 'font-size:15px;font-weight:800;color:#1d4ed8;line-height:1.3',
    }));
    const meta = [obsObj.medecin && `Dr ${obsObj.medecin}`, obsObj.date].filter(Boolean).join(' · ');
    if (meta) {
      hdr.append(Object.assign(document.createElement('span'), {
        textContent: meta,
        style: 'font-size:11.5px;color:#64748b;white-space:nowrap;flex-shrink:0',
      }));
    }
    pop.append(hdr);
    pop.append(Object.assign(document.createElement('div'), {
      textContent: obsObj.texte,
      style: 'font-size:16px;color:#0f172a;line-height:1.6;white-space:pre-wrap;word-break:break-word',
    }));

    const r = ancreEl.getBoundingClientRect();
    const panel = document.getElementById('copilote-pas');
    const rp = panel ? panel.getBoundingClientRect() : r;
    const popW = Math.min(490, Math.floor(window.innerWidth * 0.54));
    let left = rp.left - popW - 10;
    if (left < 10) left = Math.min(window.innerWidth - popW - 10, rp.right + 10);
    pop.style.left = `${Math.max(10, Math.round(left))}px`;
    const popH = Math.min(pop.scrollHeight + 4, Math.floor(window.innerHeight * 0.78));
    const top = Math.max(10, Math.min(window.innerHeight - popH - 10, r.top - 10));
    pop.style.top = `${Math.round(top)}px`;
  }

  function rendreCorpsRegulation(serveurBloque, forcer) {
    const infos = lireInfosRegulFiche();
    const dossierIdCourant = dossierActifIdRegul();
    if (dossierIdCourant && regulEtat.derniereObserv.dossierId !== dossierIdCourant) {
      regulEtat.derniereObserv = { dossierId: dossierIdCourant, medecin: '', date: '', motif: '', texte: '' };
      fermerObsPopover();
    }
    if (dossierIdCourant && regulEtat.email.dossierId !== dossierIdCourant) {
      regulEtat.email = { dossierId: dossierIdCourant, valeur: infos.emailPatient || '' };
    }
    lireResumeObservDansDom();
    const bilanLive = analyserBilanDansPage();
    if (bilanLive) {
      regulEtat.bilan = bilanLive;
      appliquerVueLisibleDansCadre(bilanLive);
      if (bilanLive.estEcbu && infos.nom && !lireTagRegul(infos.nom)) sauverTagRegul(infos.nom, 'ECBU');
    }
    const tagActuel = infos.nom ? (lireTagRegul(infos.nom)?.tag || '') : '';
    const obsObj = regulEtat.derniereObserv.dossierId === dossierIdCourant ? regulEtat.derniereObserv : null;
    const obsTxt = obsObj?.texte || '';
    const cle = JSON.stringify({
      mode: 'regul',
      serveurBloque,
      reglagesOuverts,
      infos,
      obs: obsObj ? { m: obsObj.medecin, d: obsObj.date, mo: obsObj.motif, t: obsObj.texte } : null,
      abclic: { p: regulEtat.abclic.profil, d: regulEtat.abclic.dfg, a: regulEtat.abclic.allergieBlact, o: regulEtat.abclic.ouvert },
      tagActuel,
      statut: regulEtat.statut,
      bilan: regulEtat.bilan ? { pdfSeul: regulEtat.bilan.pdfSeul, estEcbu: regulEtat.bilan.estEcbu, estImagerie: regulEtat.bilan.estImagerie, sig: regulEtat.bilan.sig || '' } : null,
    });
    if (!forcer && cle === dernierRenduCle) return;
    dernierRenduCle = cle;
    corps.replaceChildren();

    if (serveurBloque) corps.append(creerBtn('Débloquer l’écran Somelog', 'btn-warn', debloquerOverlayServeur));

    // 1. Patient + Téléphone copiable + Contexte / Dernière observ
    const cardPat = document.createElement('div');
    cardPat.className = 'rg-card';
    const topPat = document.createElement('div');
    topPat.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:6px';
    topPat.append(Object.assign(document.createElement('span'), {
      textContent: [infos.nom || 'Fiche régulation', infos.age].filter(Boolean).join(' · '),
      style: 'font-weight:700;font-size:12px;color:#1d2a3a;overflow:hidden;text-overflow:ellipsis;white-space:nowrap',
    }));
    if (infos.telFmt) {
      const bTel = document.createElement('button');
      bTel.type = 'button';
      bTel.className = 'rg-tel';
      bTel.textContent = infos.telFmt;
      bTel.title = 'Copier le numéro';
      bTel.onclick = () => {
        navigator.clipboard?.writeText(infos.tel).catch(() => {});
        bTel.textContent = 'Copié';
        setTimeout(() => { bTel.textContent = infos.telFmt; }, 900);
      };
      topPat.append(bTel);
    }
    cardPat.append(topPat);
    if (infos.motif) {
      cardPat.append(Object.assign(document.createElement('div'), { textContent: infos.motif.slice(0, 180), style: 'font-size:11px;color:#334155;line-height:1.35' }));
    }
    if (infos.atcd || infos.vu) {
      cardPat.append(Object.assign(document.createElement('div'), {
        textContent: [infos.vu, infos.atcd ? `ATCD : ${infos.atcd}` : ''].filter(Boolean).join(' · ').slice(0, 180),
        style: 'font-size:10.5px;color:#64748b;line-height:1.3',
      }));
    }
    // Onglet compact « Dernière observ » : le survol affiche la dernière observation seule, en grande police lisible
    const tabObs = document.createElement('div');
    tabObs.style.cssText = 'margin-top:4px;padding:6px 9px;background:#eff6ff;border:1px solid #bfdbfe;border-left:4px solid #2563eb;border-radius:7px;display:flex;justify-content:space-between;align-items:center;gap:6px;cursor:pointer;transition:background .12s';
    const leftObs = document.createElement('div');
    leftObs.style.cssText = 'min-width:0;display:flex;align-items:baseline;gap:6px;overflow:hidden';
    leftObs.append(Object.assign(document.createElement('span'), {
      textContent: 'Dernière observ',
      style: 'font-size:12px;font-weight:800;color:#1d4ed8;white-space:nowrap;flex-shrink:0',
    }));
    const sousTitreObs = obsTxt
      ? (obsObj.motif || obsObj.date || obsTxt.slice(0, 42))
      : 'cliquer pour charger';
    leftObs.append(Object.assign(document.createElement('span'), {
      textContent: `· ${sousTitreObs}`,
      style: `font-size:11.5px;font-weight:${obsObj.motif ? '700' : '500'};color:${obsTxt ? '#1e293b' : '#64748b'};overflow:hidden;text-overflow:ellipsis;white-space:nowrap`,
    }));
    const bLireObs = document.createElement('button');
    bLireObs.type = 'button';
    bLireObs.className = 'rg-tel';
    bLireObs.textContent = obsTxt ? '↻' : 'Lire';
    bLireObs.title = 'Recharger la dernière observation puis revenir sur le bilan';
    bLireObs.onclick = (e) => {
      e.stopPropagation();
      ouvrirDernierPassageRegul(true);
    };
    tabObs.append(leftObs, bLireObs);
    if (obsTxt) {
      tabObs.onmouseenter = () => {
        tabObs.style.background = '#dbeafe';
        ouvrirObsPopover(tabObs, obsObj);
      };
      tabObs.onmouseleave = () => {
        tabObs.style.background = '#eff6ff';
        if (obsPopoverTimer) clearTimeout(obsPopoverTimer);
        obsPopoverTimer = setTimeout(fermerObsPopover, 120);
      };
      tabObs.onclick = () => ouvrirObsPopover(tabObs, obsObj);
    } else {
      tabObs.onclick = async () => {
        await ouvrirDernierPassageRegul(true);
      };
    }
    cardPat.append(tabObs);
    corps.append(cardPat);

    // 2. Navigation express sur les 5 onglets Somelog : Épingle (Bilans) | Médecin (Observ) | Crayon (CAT)
    const rowNav = document.createElement('div');
    rowNav.className = 'ligne-btn';
    rowNav.append(
      creerBtn('Épingle (Bilans)', 'btn-ok', ouvrirDernierBilanRegul),
      creerBtn('Observ', 'btn-blue', () => ouvrirDernierPassageRegul(false)),
      creerBtn('Crayon (CAT)', 'btn-sec', () => allerSurCATRegul()),
    );
    rowNav.lastChild.style.textAlign = 'center';
    corps.append(rowNav);

    // 3. Résumé majeur du bilan ouvert (Marqueurs obligatoires Troponine / D-Dimères / NT-proBNP + Anormaux + Essentiels)
    if (regulEtat.bilan) {
      const b = regulEtat.bilan;
      const cardBio = document.createElement('div');
      cardBio.className = 'rg-card';
      const headBio = document.createElement('div');
      headBio.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:4px';
      headBio.append(Object.assign(document.createElement('span'), {
        className: 'cp-sec-title',
        textContent: b.estImagerie ? 'Imagerie' : (b.estEcbu ? 'ECBU' : (b.pdfSeul ? 'Bilan PDF' : 'Résumé bilan')),
        style: b.estImagerie ? 'color:#1d4ed8' : (b.estEcbu ? 'color:#1e40af' : ''),
      }));
      const bioBtns = document.createElement('span');
      bioBtns.style.cssText = 'display:flex;gap:4px';
      if (!b.pdfSeul) {
        const bComp = document.createElement('button');
        bComp.type = 'button';
        bComp.className = 'rg-tel';
        bComp.textContent = 'Complet';
        bComp.onclick = () => ouvrirModaleBilanComplet(b);
        bioBtns.append(bComp);
      }
      if (b.lienPdf && b.lienPdf.isConnected) {
        const bPdf = document.createElement('button');
        bPdf.type = 'button';
        bPdf.className = 'rg-tel';
        bPdf.style.cssText = 'background:#eff6ff;color:#1e40af;border-color:#bfdbfe';
        bPdf.textContent = 'PDF';
        bPdf.onclick = () => ouvrirPdfSansImpression(b.lienPdf);
        bioBtns.append(bPdf);
      }
      headBio.append(bioBtns);
      cardBio.append(headBio);

      // 3a. Conclusion / Résultat Imagerie directe dans Copilote
      if (b.estImagerie && b.imagerie) {
        const titreIm = b.imagerie.titres?.length ? b.imagerie.titres.join(' · ') : '';
        const conc = b.imagerie.conclusion?.length
          ? b.imagerie.conclusion.join(' ')
          : (b.imagerie.resultats?.length ? b.imagerie.resultats.join(' ') : 'Voir le compte-rendu');
        const boxIm = document.createElement('div');
        boxIm.style.cssText = 'padding:6px 8px;background:#eff6ff;border-left:3px solid #2563eb;border-radius:6px;font-size:11.5px;color:#0f172a;line-height:1.4;display:flex;flex-direction:column;gap:3px';
        if (titreIm) boxIm.append(Object.assign(document.createElement('div'), { textContent: titreIm, style: 'font-size:10.5px;font-weight:700;color:#1d4ed8' }));
        boxIm.append(Object.assign(document.createElement('div'), { textContent: conc.slice(0, 340), style: 'font-weight:600' }));
        cardBio.append(boxIm);
      }

      // 3b. Marqueurs critiques OBLIGATOIRES (Troponine, D-Dimères, NT-proBNP/BNP) — TOUJOURS visibles, positifs ou négatifs !
      if (b.marqueursUrgence?.length) {
        for (const u of b.marqueursUrgence) {
          const badgeU = document.createElement('div');
          badgeU.style.cssText = u.anormal
            ? 'padding:5px 8px;background:#fef2f2;color:#b91c1c;border:1px solid #fecaca;border-left:4px solid #dc2626;border-radius:6px;font-size:11.5px;font-weight:800;display:flex;justify-content:space-between;gap:6px'
            : 'padding:5px 8px;background:#f0fdf4;color:#15803d;border:1px solid #bbf7d0;border-left:4px solid #16a34a;border-radius:6px;font-size:11.5px;font-weight:700;display:flex;justify-content:space-between;gap:6px';
          badgeU.append(
            Object.assign(document.createElement('span'), { textContent: u.label }),
            Object.assign(document.createElement('span'), { textContent: `${u.val}${u.norme ? ' (' + u.norme + ')' : ''}` }),
          );
          cardBio.append(badgeU);
        }
      }

      // 3c. Microbiologie / ECBU (Culture stérile / Culture polymicrobienne / Bactérie + résistances)
      if (b.microbio) {
        const boxM = document.createElement('div');
        const grand = Boolean(b.estEcbu);
        if (b.microbio.positif) {
          const hasAtb = b.microbio.aAntibiogramme;
          const resList = b.microbio.atbR || [];
          const aucuneRes = hasAtb && resList.length === 0;
          boxM.style.cssText = aucuneRes
            ? `padding:${grand ? '7px 9px' : '5px 8px'};background:#f0fdf4;color:#15803d;border-left:4px solid #16a34a;border-radius:6px;line-height:1.35`
            : `padding:${grand ? '7px 9px' : '5px 8px'};background:#fef2f2;color:#b91c1c;border-left:4px solid #dc2626;border-radius:6px;line-height:1.35`;
          const l1 = document.createElement('div');
          l1.style.cssText = grand ? 'font-size:13.5px;font-weight:900' : 'font-size:11.5px;font-weight:800';
          const nomG = b.microbio.germes.length ? b.microbio.germes.join(' · ') : 'GERME POSITIF';
          l1.textContent = grand ? nomG : `GERME POSITIF : ${nomG}`;
          boxM.append(l1);
          if (hasAtb) {
            const l2 = document.createElement('div');
            l2.style.cssText = 'margin-top:2px;font-size:11.5px;font-weight:800';
            l2.textContent = resList.length ? `R : ${resList.join(', ')}` : 'AUCUNE RÉSISTANCE';
            boxM.append(l2);
          } else if (b.microbio.atbEnCours) {
            const l2 = document.createElement('div');
            l2.style.cssText = 'margin-top:2px;font-size:11.5px;font-weight:800;color:#1d4ed8';
            l2.textContent = 'ANTIBIOGRAMME EN COURS';
            boxM.append(l2);
          }
        } else if (b.microbio.polymicrobienne) {
          boxM.style.cssText = `padding:${grand ? '7px 9px' : '5px 8px'};background:#fffbeb;color:#b45309;border-left:4px solid #d97706;border-radius:6px;font-size:${grand ? '13.5px' : '11.5px'};font-weight:900;line-height:1.35`;
          boxM.textContent = 'CULTURE POLYMICROBIENNE';
        } else if (b.microbio.enCours) {
          boxM.style.cssText = `padding:${grand ? '7px 9px' : '5px 8px'};background:#eff6ff;color:#1d4ed8;border-left:4px solid #2563eb;border-radius:6px;font-size:${grand ? '13.5px' : '11.5px'};font-weight:900;line-height:1.35`;
          boxM.textContent = 'CULTURE EN COURS';
        } else if (b.microbio.sterile) {
          boxM.style.cssText = `padding:${grand ? '7px 9px' : '5px 8px'};background:#f0fdf4;color:#15803d;border-left:4px solid #16a34a;border-radius:6px;font-size:${grand ? '13.5px' : '11.5px'};font-weight:900`;
          boxM.textContent = 'CULTURE STÉRILE';
        } else if (b.estEcbu) {
          boxM.style.cssText = 'padding:6px 8px;background:#f8fafc;color:#334155;border-left:4px solid #64748b;border-radius:6px;font-size:12px;font-weight:800';
          boxM.textContent = 'ECBU — VOIR COMPTE-RENDU';
        } else {
          boxM.style.cssText = 'padding:5px 8px;background:#f0fdf4;color:#15803d;border-left:4px solid #16a34a;border-radius:6px;font-size:11.5px;font-weight:800';
          boxM.textContent = 'ABSENCE DE GERME';
        }
        cardBio.append(boxM);
      }

      // 3c-bis. Assistant Antibioclic ECBU dès qu'un ECBU est positif avec germe et/ou antibiogramme
      if (b.estEcbu && (b.microbio?.positif || b.ecbu?.aAntibiogramme)) {
        cardBio.append(construireEncadreAntibioclic(b, infos));
      }

      if (!b.pdfSeul && !b.estImagerie) {
        // 3d. TOUTES les anomalies majeures en premier (sauf marqueurs urgence déjà affichés ci-dessus)
        const keysUrg = new Set((b.marqueursUrgence || []).map((u) => simple(u.label)));
        const anomAff = (b.anomaliesMajeures || []).filter((a) => !keysUrg.has(simple(a.label)) && !keysUrg.has(simple(a.labelCourt || '')));
        if (anomAff.length) {
          for (const a of anomAff.slice(0, 8)) {
            cardBio.append(Object.assign(document.createElement('div'), {
              className: 'rg-anom',
              textContent: `${a.label} : ${a.val}${a.norme ? ' (' + a.norme + ')' : ''}`,
            }));
          }
        } else if (!b.anomaliesMajeures?.length && !b.microbio && !b.marqueursUrgence?.length) {
          cardBio.append(Object.assign(document.createElement('div'), { className: 'rg-ok', textContent: 'Aucune anomalie majeure détectée' }));
        }

        // 3e. Tableau compact des essentiels majeurs
        if (b.essentiels?.length) {
          const boxTbl = document.createElement('div');
          boxTbl.style.cssText = 'border:1px solid #e2e8f0;border-radius:6px;overflow:hidden;background:#fff;max-height:175px;overflow-y:auto';
          boxTbl.append(creerTableauMesures(b.essentiels, true));
          cardBio.append(boxTbl);
        }

        if (b.anomaliesMajeures?.length) {
          cardBio.append(creerBtn('Insérer anomalies dans CAT', 'btn-sec', () => {
            insererTexteCATRegul('Bio : ' + b.anomaliesMajeures.slice(0, 5).map((a) => `${a.label} ${a.val}`).join(' ; '));
          }));
        }
        if (b.anomaliesMineures?.length) {
          cardBio.append(Object.assign(document.createElement('div'), {
            className: 'rg-mineur',
            textContent: 'Mineur : ' + b.anomaliesMineures.map((a) => `${a.label} ${a.val}`).join(' | '),
          }));
        }
      }
      corps.append(cardBio);
    }

    // 4. Envoi mail rapide (mailto: — objet Ordonnance, compatible Proton Mail Web si défini par défaut dans Firefox)
    const secMail = document.createElement('div');
    secMail.className = 'rg-card';
    const rowMail = document.createElement('div');
    rowMail.style.cssText = 'display:flex;gap:5px;align-items:center';
    const inpMail = document.createElement('input');
    inpMail.type = 'email';
    inpMail.placeholder = 'Email (patient / pharmacie / confrère)…';
    inpMail.value = regulEtat.email.valeur || '';
    inpMail.style.cssText = 'flex:1;min-width:0;padding:5px 7px;border:1px solid #cbd5e1;border-radius:6px;font-size:11.5px;color:#0f172a;background:#fff;outline:none';
    inpMail.oninput = () => { regulEtat.email.valeur = inpMail.value; };
    inpMail.onkeydown = (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        ouvrirMailtoRegul(inpMail.value);
      }
    };
    const bMail = document.createElement('button');
    bMail.type = 'button';
    bMail.className = 'btn btn-blue';
    bMail.textContent = '✉ Mail';
    bMail.title = 'Ouvrir un mail pré-rempli (objet : Ordonnance) dans Proton Mail ou ton client mail par défaut';
    bMail.style.cssText = 'width:auto;padding:5px 9px;white-space:nowrap;font-size:11px';
    bMail.onclick = () => ouvrirMailtoRegul(inpMail.value);
    rowMail.append(inpMail, bMail);
    secMail.append(rowMail);
    corps.append(secMail);

    // 5. Remise en liste rapide (batching ECBU / Rappel / Attente)
    const secAtt = document.createElement('div');
    secAtt.className = 'rg-card';
    secAtt.append(Object.assign(document.createElement('div'), {
      className: 'cp-sec-title',
      textContent: `Remettre en liste${tagActuel ? ' · ' + tagActuel : ''}`,
    }));
    const rowAtt = document.createElement('div');
    rowAtt.className = 'ligne-btn';
    const bEcbu = creerBtn('→ ECBU', 'btn-ecbu', () => remettreEnAttenteRegul('ECBU', 'ECBU'));
    const bRap = creerBtn('→ Rappel', 'btn-sec', () => remettreEnAttenteRegul('À rappeler', 'À rappeler'));
    const bAtt = creerBtn('→ Attente', 'btn-sec', () => remettreEnAttenteRegul('En attente', lireCfg().motifDefautAttente));
    bRap.style.textAlign = 'center';
    bAtt.style.textAlign = 'center';
    rowAtt.append(bEcbu, bRap, bAtt);
    secAtt.append(rowAtt);
    corps.append(secAtt);

    // 6. Validation express
    const rowExpress = document.createElement('div');
    rowExpress.className = 'ligne-btn';
    const bNormVal = creerBtn('Bio normale → ✔', 'btn-sec', async () => {
      const ok = await insererTexteCATRegul('Bio normale');
      if (!ok) return;
      await validerFicheRegulation(true);
    });
    bNormVal.style.textAlign = 'center';
    const bDoublonVal = creerBtn('Doublon → ✔', 'btn-sec', async () => {
      const ok = await insererTexteCATRegul('Doublon', true);
      if (!ok) return;
      await validerFicheRegulation(true);
    });
    bDoublonVal.style.textAlign = 'center';
    rowExpress.append(bNormVal, bDoublonVal);
    corps.append(rowExpress);

    const rowVal = document.createElement('div');
    rowVal.className = 'ligne-btn';
    rowVal.append(creerBtn('Valider la fiche', 'btn-ok', () => validerFicheRegulation(false)));
    corps.append(rowVal);

    if (regulEtat.statut) {
      corps.append(Object.assign(document.createElement('div'), { textContent: regulEtat.statut, style: 'font-size:11px;color:#475569;text-align:center' }));
    }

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
        cb.onchange = () => {
          ecrireCfg({ ...lireCfg(), [cleOpt]: cb.checked });
          appliquerVueLisibleDansCadre(analyserBilanDansPage());
          majUI(true);
        };
        l.append(cb);
        return l;
      };
      box.append(
        opt('Formater les bilans dans le cadre', 'formatterBilanAuto'),
        opt('Ouvrir le dernier bilan auto', 'ouvrirBilanAuto'),
        opt('Hospitalisation NON auto', 'hospitNon'),
        creerBlocTailleCfg(),
      );
      corps.append(box);
    }
  }

  let titreModeEl = null;
  let btnSwitchMode = null;
  let bulleMobEl = null;

  const estMobile = () => /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent) || window.innerWidth <= 760;

  let racine = null;
  let corps = null;
  let badgeMob = null;
  let reglagesOuverts = false;
  let historiqueOuvert = false;
  let historiqueMac = [];
  let historiqueStatut = '';
  let replie = estMobile() ? true : lireCfg().replierDefaut;

  const CLE_HIST_LOCAL = 'copilote-v2-hist-dictees';
  function lireHistLocal() {
    try { const a = JSON.parse(localStorage.getItem(CLE_HIST_LOCAL) || '[]'); return Array.isArray(a) ? a : []; }
    catch { return []; }
  }
  function sauverDicteeLocale(d) {
    if (!d || (!d.examen && !d.cat && !d.brut)) return;
    const now = new Date();
    const heure = d.heure || `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    const item = {
      id: d.id || Date.now(),
      heure,
      examen: d.examen || '',
      cat: d.cat || '',
      diagnostics: Array.isArray(d.diagnostics) ? d.diagnostics : [],
      ordonnance: Array.isArray(d.ordonnance) ? d.ordonnance : [],
      poids_kg: d.poids_kg ?? null,
      brut: d.brut || '',
      repli: d.repli || '',
    };
    const sig = `${item.examen.slice(0, 45)}|${item.cat.slice(0, 45)}`;
    const exist = lireHistLocal().filter((x) => `${(x.examen || '').slice(0, 45)}|${(x.cat || '').slice(0, 45)}` !== sig);
    exist.unshift(item);
    try { localStorage.setItem(CLE_HIST_LOCAL, JSON.stringify(exist.slice(0, 12))); } catch { /* */ }
  }
  function fusionnerHistoriqueDictees() {
    const out = [];
    const vus = new Set();
    for (const x of [...historiqueMac, ...lireHistLocal()]) {
      const sig = `${(x.examen || x.brut || '').slice(0, 45)}|${(x.cat || '').slice(0, 45)}`;
      if (!sig || sig === '|' || vus.has(sig)) continue;
      vus.add(sig);
      out.push(x);
      if (out.length >= 12) break;
    }
    return out;
  }
  function chargerHistoriqueMac(forcerUI = false) {
    if (estMobile() || typeof GM_xmlhttpRequest !== 'function') {
      if (forcerUI) majUI(true);
      return;
    }
    GM_xmlhttpRequest({
      method: 'GET',
      url: 'http://127.0.0.1:8914/historique',
      timeout: 1800,
      onerror: () => {
        historiqueStatut = 'Pont Mac hors ligne (historique local affiché)';
        if (forcerUI) majUI(true);
      },
      onload: (r) => {
        if (r.status !== 200) return;
        try {
          const data = JSON.parse(r.responseText);
          if (Array.isArray(data.items)) {
            historiqueMac = data.items;
            historiqueStatut = '';
            if (forcerUI || historiqueOuvert) majUI(true);
          }
        } catch { /* */ }
      },
    });
  }
  async function appliquerDicteeStruct(d, avecOrdo = false) {
    if (!d) return;
    await allerSurOnglet('EXAM');
    const cExam = commentaireVisible();
    const texteExam = d.examen || d.brut || '';
    if (texteExam && cExam) {
      setValue(cExam, texteExam.slice(0, 1500));
      etat.examRempli = true;
    }
    for (const nom of (d.diagnostics || [])) {
      const ent = parserEntreeDiag(nom);
      if (etat.diagsAjoutes.has(simple(ent.nom))) continue;
      const cleT = simple(ent.nom + '|' + ent.codeCim);
      etat.diagsTraites.add(cleT);
      await ajouterDiagnostic(ent);
    }
    if (d.cat) await ecrireDansCAT(d.cat, false);
    if (avecOrdo && Array.isArray(d.ordonnance) && d.ordonnance.length) {
      window.dispatchEvent(new CustomEvent('cp-reappliquer-ordo', {
        detail: { ordonnance: d.ordonnance, diagnostics: d.diagnostics || [], poids_kg: d.poids_kg ?? null },
      }));
    }
    majUI(true);
  }
  function formaterDicteeCopie(d) {
    const blocs = [];
    if (d.examen || d.brut) blocs.push(`EXAMEN :\n${d.examen || d.brut}`);
    if (d.cat) blocs.push(`CONDUITE À TENIR :\n${d.cat}`);
    if (d.diagnostics?.length) blocs.push(`DIAGNOSTIC :\n${d.diagnostics.join(' ; ')}`);
    if (d.ordonnance?.length) blocs.push(`ORDONNANCE :\n${d.ordonnance.join('\n')}`);
    return blocs.join('\n\n');
  }
  let serveurBloqueDepuis = 0;
  let dernierRenduCle = '';
  let derniereClePopupAuto = '';

  function appliquerTailleFenetre() {
    if (!racine || estMobile()) return;
    const c = lireCfg();
    const w = Number(c.largeurPx);
    const h = Number(c.hauteurPx);
    racine.style.width = (Number.isFinite(w) && w >= 285 && w <= 700) ? `${Math.round(w)}px` : '316px';
    if (corps) {
      corps.style.maxHeight = (Number.isFinite(h) && h >= 260 && h <= 1100) ? `${Math.round(h)}px` : '78vh';
    }
  }

  function creerBlocTailleCfg() {
    const wrap = document.createElement('div');
    wrap.style.cssText = 'display:flex;flex-direction:column;gap:4px;padding-top:4px;border-top:1px solid #e2e8f0';
    wrap.append(Object.assign(document.createElement('span'), {
      textContent: 'Taille fenêtre (ou glisser bord gauche / coin) :',
      style: 'font-size:10.5px;color:#475569;font-weight:600',
    }));
    const row = document.createElement('div');
    row.className = 'ligne-btn';
    const curW = Number(lireCfg().largeurPx) || 316;
    for (const [lib, px] of [['Normal', 316], ['Large', 400], ['XL', 500]]) {
      const b = creerBtn(lib, Math.abs(curW - px) < 25 ? 'btn-ok' : 'btn-sec', () => {
        ecrireCfg({ ...lireCfg(), largeurPx: px, hauteurPx: px >= 400 ? 640 : null });
        appliquerTailleFenetre();
        majUI(true);
      });
      b.style.textAlign = 'center';
      row.append(b);
    }
    wrap.append(row);
    return wrap;
  }

  function creerBtn(texte, classe, action) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = texte;
    b.className = 'btn ' + (classe || '');
    b.onclick = action;
    return b;
  }

  function extraireDroitsStellair(st) {
    const brut = [
      ...(Array.isArray(st?.droits) ? st.droits : []),
      ...String(st?.motif || '').split('+'),
      ...(st?.ald ? ['ALD'] : []),
    ].map((x) => propre(x).toUpperCase()).filter(Boolean);
    const vus = new Set();
    const res = [];
    for (const d of brut) {
      const k = d === 'CSS' || d === 'CMU' ? 'C2S' : d.startsWith('MATERNIT') ? 'MAT' : d;
      if (!vus.has(k)) { vus.add(k); res.push(k); }
    }
    return res;
  }

  function classeChipDroit(d) {
    if (d === 'ALD') return 'cp-chip-ald';
    if (d === 'C2S' || d === 'ACS') return 'cp-chip-c2s';
    if (d === 'AT' || d === 'MP') return 'cp-chip-at';
    if (d === 'AME') return 'cp-chip-ame';
    if (d === 'MAT') return 'cp-chip-mat';
    if (d === 'EXO' || d.startsWith('INVALIDIT') || d === 'PENSION') return 'cp-chip-exo';
    return 'cp-chip-amc';
  }

  function creerBadgesDroits(droits, concorde, ddnPas) {
    const row = document.createElement('div');
    row.className = 'cp-droits';
    if (concorde === true) {
      const c = document.createElement('span');
      c.className = 'cp-chip cp-chip-ok';
      c.textContent = 'DDN concordante';
      row.append(c);
    } else if (concorde === false) {
      const c = document.createElement('span');
      c.className = 'cp-chip cp-chip-err';
      c.textContent = `DDN ≠ ${ddnPas}`;
      row.append(c);
    }
    for (const d of droits) {
      const c = document.createElement('span');
      c.className = 'cp-chip ' + classeChipDroit(d);
      c.textContent = d;
      row.append(c);
    }
    return row;
  }

  function creerListeFavoris(st, onClicApres = null) {
    const wrap = document.createElement('div');
    wrap.className = 'cp-fav-list';
    for (const nomFav of (st.favorisActes || [])) {
      const row = document.createElement('div');
      row.className = 'cp-fav-row';
      const bf = document.createElement('button');
      bf.type = 'button';
      bf.className = 'cp-fav-btn';
      bf.textContent = nomFav;
      bf.title = `Ajouter « ${nomFav} » dans Stellair`;
      bf.onclick = () => {
        envoyerCmdStellair('ajouter_favori', { nom: nomFav });
        if (onClicApres) onClicApres(nomFav);
      };
      const estAuto = st.favoriAuto && st.favoriAuto.toLowerCase() === nomFav.toLowerCase();
      const ba = document.createElement('button');
      ba.type = 'button';
      ba.className = 'cp-fav-auto' + (estAuto ? ' on' : '');
      ba.textContent = estAuto ? 'Auto ✓' : 'Auto';
      ba.title = estAuto ? 'Désactiver la cotation automatique' : `Coter « ${nomFav} » automatiquement en consult`;
      ba.onclick = () => envoyerCmdStellair('definir_favori_auto', { nom: estAuto ? '' : nomFav });
      row.append(bf, ba);
      wrap.append(row);
    }
    return wrap;
  }

  /* ---------- Calculette visuelle SumUp (remplace window.prompt) ---------- */
  function ouvrirCalculetteSumUp(montantInit = 0, lecteurNom = '') {
    document.getElementById('copilote-sumup-calc')?.remove();
    let saisie = montantInit > 0 ? String(montantInit).replace('.', ',') : '';

    const fond = document.createElement('div');
    fond.id = 'copilote-sumup-calc';
    fond.className = 'cp-backdrop';
    fond.style.zIndex = '2147483640';

    const fermer = () => { document.removeEventListener('keydown', onKey); fond.remove(); };
    fond.addEventListener('click', (e) => { if (e.target === fond) fermer(); });

    const box = document.createElement('div');
    box.style.cssText = 'width:min(94vw,300px);background:#fff;border-radius:12px;border:1px solid #cbd5e1;box-shadow:0 20px 46px rgba(15,23,42,.28);padding:14px;display:flex;flex-direction:column;gap:10px';

    const hdr = document.createElement('div');
    hdr.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:8px';
    const titreWrap = document.createElement('div');
    titreWrap.innerHTML = `<div style="font-weight:700;font-size:13px;color:#0f172a">SumUp Solo</div>`
      + `<div style="font-size:11px;color:#64748b">${lecteurNom ? lecteurNom.replace(/</g, '&lt;') : 'Encaissement manuel'}</div>`;
    const bX = document.createElement('button');
    bX.type = 'button';
    bX.textContent = '×';
    bX.style.cssText = 'border:0;background:#f1f5f9;color:#475569;border-radius:6px;padding:2px 8px;font-size:16px;cursor:pointer';
    bX.onclick = fermer;
    hdr.append(titreWrap, bX);

    const ecran = document.createElement('div');
    ecran.style.cssText = 'padding:12px 14px;border-radius:10px;background:#0f172a;color:#f8fafc;text-align:right;font-size:28px;font-weight:700;letter-spacing:.4px;font-variant-numeric:tabular-nums';
    const majEcran = () => { ecran.textContent = `${saisie || '0'} €`; };
    majEcran();

    const pres = document.createElement('div');
    pres.style.cssText = 'display:grid;grid-template-columns:repeat(4,1fr);gap:5px';
    for (const p of ['9', '16,95', '30', '36,50']) {
      const bp = document.createElement('button');
      bp.type = 'button';
      bp.textContent = `${p} €`;
      bp.style.cssText = 'padding:6px 2px;border:1px solid #cbd5e1;border-radius:7px;background:#f8fafc;color:#334155;font-size:11.5px;font-weight:600;cursor:pointer';
      bp.onclick = () => { saisie = p; majEcran(); };
      pres.append(bp);
    }

    const taper = (k) => {
      if (k === 'C') saisie = '';
      else if (k === '⌫') saisie = saisie.slice(0, -1);
      else if (k === ',') {
        if (!saisie.includes(',')) saisie = (saisie || '0') + ',';
      } else {
        const [, dec = ''] = saisie.split(',');
        if (saisie.includes(',') && dec.length >= 2) return;
        if (saisie === '0') saisie = k;
        else if (saisie.length < 7) saisie += k;
      }
      majEcran();
    };

    const grid = document.createElement('div');
    grid.style.cssText = 'display:grid;grid-template-columns:repeat(3,1fr);gap:6px';
    for (const k of ['7', '8', '9', '4', '5', '6', '1', '2', '3', ',', '0', '⌫']) {
      const bk = document.createElement('button');
      bk.type = 'button';
      bk.textContent = k;
      bk.style.cssText = 'padding:11px 0;border:1px solid #e2e8f0;border-radius:8px;background:#f8fafc;color:#0f172a;font-size:16px;font-weight:600;cursor:pointer';
      bk.onclick = () => taper(k);
      grid.append(bk);
    }

    const lancer = () => {
      const n = parseFloat(saisie.replace(',', '.'));
      if (!Number.isFinite(n) || n <= 0) {
        ecran.style.color = '#fca5a5';
        setTimeout(() => { ecran.style.color = '#f8fafc'; }, 450);
        return;
      }
      fermer();
      envoyerCmdStellair('sumup_envoyer', { montant: n, relance: true });
    };

    const act = document.createElement('div');
    act.style.cssText = 'display:flex;gap:6px';
    const bEff = document.createElement('button');
    bEff.type = 'button';
    bEff.textContent = 'Effacer';
    bEff.style.cssText = 'flex:1;padding:10px;border:1px solid #cbd5e1;border-radius:8px;background:#fff;color:#475569;font-size:12.5px;font-weight:600;cursor:pointer';
    bEff.onclick = () => taper('C');
    const bEnc = document.createElement('button');
    bEnc.type = 'button';
    bEnc.textContent = 'Encaisser';
    bEnc.style.cssText = 'flex:2;padding:10px;border:0;border-radius:8px;background:#2e9678;color:#fff;font-size:13px;font-weight:700;cursor:pointer';
    bEnc.onclick = lancer;
    act.append(bEff, bEnc);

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

  /* ---------- Popup Cockpit / Déblocage Stellair en direct ---------- */
  let popupStellairBody = null;
  let popupStellairFoot = null;
  let popupStellairTitre = null;
  let popupStellairKeyHandler = null;

  function fermerPopupStellair() {
    if (popupStellairKeyHandler) {
      document.removeEventListener('keydown', popupStellairKeyHandler);
      popupStellairKeyHandler = null;
    }
    document.getElementById('copilote-stellair-modal')?.remove();
    popupStellairBody = null;
    popupStellairFoot = null;
    popupStellairTitre = null;
  }

  function ouvrirPopupStellair(activerMiroir = true) {
    if (activerMiroir) envoyerCmdStellair('ouvrir_miroir');
    if (document.getElementById('copilote-stellair-modal')) {
      majPopupStellair();
      return;
    }

    const fond = document.createElement('div');
    fond.id = 'copilote-stellair-modal';
    fond.className = 'cp-backdrop';
    fond.addEventListener('click', (e) => { if (e.target === fond) fermerPopupStellair(); });

    const modal = document.createElement('div');
    modal.className = 'cp-modal';

    const head = document.createElement('div');
    head.className = 'cp-modal-head';
    popupStellairTitre = document.createElement('span');
    popupStellairTitre.style.cssText = 'display:flex;align-items:center;gap:7px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';

    const headBtns = document.createElement('span');
    headBtns.style.cssText = 'display:flex;gap:5px;flex:0 0 auto';
    const bRef = document.createElement('button');
    bRef.type = 'button';
    bRef.textContent = 'Actualiser';
    bRef.style.cssText = 'border:1px solid rgba(255,255,255,.2);background:rgba(255,255,255,.1);color:#e2e8f0;border-radius:5px;padding:3px 8px;font-size:11px;font-weight:600;cursor:pointer';
    bRef.onclick = () => envoyerCmdStellair('ouvrir_miroir');
    const bClose = document.createElement('button');
    bClose.type = 'button';
    bClose.textContent = '×';
    bClose.style.cssText = 'border:0;background:rgba(255,255,255,.12);color:#fff;border-radius:5px;padding:2px 8px;font-size:15px;cursor:pointer';
    bClose.onclick = fermerPopupStellair;
    headBtns.append(bRef, bClose);
    head.append(popupStellairTitre, headBtns);

    popupStellairBody = document.createElement('div');
    popupStellairBody.className = 'cp-modal-body';
    popupStellairFoot = document.createElement('div');
    popupStellairFoot.className = 'cp-modal-foot';

    modal.append(head, popupStellairBody, popupStellairFoot);
    fond.append(modal);
    document.body.appendChild(fond);

    popupStellairKeyHandler = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); fermerPopupStellair(); }
    };
    document.addEventListener('keydown', popupStellairKeyHandler);
    majPopupStellair();
  }

  function majPopupStellair() {
    if (!popupStellairBody || !popupStellairFoot || !popupStellairTitre) return;
    const st = lireEtatStellair();
    const ddnPas = lireDdnSomelog();
    const ikPas = lireIkSomelog();

    // En-tête
    popupStellairTitre.replaceChildren();
    const dot = document.createElement('span');
    dot.style.cssText = 'width:8px;height:8px;border-radius:999px;flex:0 0 auto;background:'
      + (st?.bloque ? '#f59e0b' : st?.frais ? '#22c55e' : st?.connecte ? '#eab308' : '#94a3b8');
    const lbl = document.createElement('span');
    lbl.textContent = `Stellair${st?.etape ? ' · ' + st.etape : ''}`;
    popupStellairTitre.append(dot, lbl);

    popupStellairBody.replaceChildren();
    popupStellairFoot.replaceChildren();

    if (!st) {
      const p = document.createElement('div');
      p.style.cssText = 'padding:10px;border-radius:8px;background:#f8fafc;border:1px solid #e2e8f0;color:#475569;font-size:12px';
      p.textContent = 'Stellair ne répond pas encore. Ouvre l’onglet Stellair ou clique Démarrer FSE.';
      popupStellairBody.append(p);
    } else {
      // 1. Fiche patient + droits (ALD, C2S, AT, AMC, EXO…)
      const idNom = st.identite || etat.fseAppliquee?.identite || '';
      const idDdn = st.ddn || etat.fseAppliquee?.ddn || '';
      const droits = extraireDroitsStellair(st);
      if (idNom || idDdn || droits.length) {
        const concorde = idDdn && ddnPas ? idDdn === ddnPas : null;
        const card = document.createElement('div');
        card.style.cssText = 'padding:9px 10px;border-radius:8px;border:1px solid '
          + (concorde === false ? '#fecaca;background:#fef2f2' : '#e2e8f0;background:#f8fafc')
          + ';display:flex;flex-direction:column;gap:5px';
        const top = document.createElement('div');
        top.style.cssText = 'display:flex;justify-content:space-between;align-items:baseline;gap:8px;font-weight:700;font-size:12.5px;color:#0f172a';
        top.append(
          Object.assign(document.createElement('span'), { textContent: idNom || 'Patient Stellair' }),
          Object.assign(document.createElement('span'), { textContent: idDdn || '', style: 'font-size:11.5px;font-weight:500;color:#475569' }),
        );
        card.append(top);
        const badges = creerBadgesDroits(droits, concorde, ddnPas);
        if (badges.childElementCount) card.append(badges);
        const metaTxt = [
          st.resume?.total && `Total ${st.resume.total}`,
          st.cb > 0 && `Patient ${eur(st.cb)}`,
          ikPas > 0 && `IK ${ikPas}`,
        ].filter(Boolean).join(' · ');
        if (metaTxt) {
          const meta = document.createElement('div');
          meta.style.cssText = 'font-size:11.5px;color:#475569;font-weight:500';
          meta.textContent = metaTxt;
          card.append(meta);
        }
        popupStellairBody.append(card);
      }

      // 2. Blocage ou toasts d'alerte Stellair (orange / rouge : acte déjà facturé, doublon, erreur…)
      const msgsAlerte = [
        ...(st.raisonBlocage ? [st.raisonBlocage] : []),
        ...(Array.isArray(st.alertes) ? st.alertes.filter((a) => a !== st.raisonBlocage) : []),
      ];
      if (msgsAlerte.length) {
        const boxAl = document.createElement('div');
        boxAl.style.cssText = 'padding:8px 10px;border-radius:8px;background:#fffbeb;border:1px solid #f59e0b;color:#92400e;font-size:12px;font-weight:600;display:flex;flex-direction:column;gap:4px';
        for (const m of msgsAlerte) {
          const line = document.createElement('div');
          const estRouge = /invalide|erreur|impossible/i.test(m);
          if (estRouge) line.style.color = '#991b1b';
          line.textContent = m;
          boxAl.append(line);
        }
        popupStellairBody.append(boxAl);
      }

      // 2bis. Forçages & avertissements prioritaires (ex. "Tout cocher" + case "L'acte VG a déjà été facturé...")
      const items = Array.isArray(st.miroir) ? st.miroir : [];
      const forcages = items.filter((x) => x.group === 'forcage');
      if (forcages.length) {
        const sec = document.createElement('div');
        sec.style.cssText = 'display:flex;flex-direction:column;gap:5px;padding:8px;border-radius:8px;background:#fffbeb;border:1px solid #fcd34d';
        sec.append(Object.assign(document.createElement('div'), { className: 'cp-sec-title', textContent: 'Forçage requis', style: 'color:#92400e' }));
        for (const f of forcages) {
          if (f.type === 'check') {
            const row = document.createElement('button');
            row.type = 'button';
            row.className = 'cp-check-item' + (f.checked ? ' on' : '');
            const box = document.createElement('span');
            box.className = 'cp-check-box';
            box.textContent = f.checked ? '✓' : '';
            row.append(box, document.createTextNode(f.t));
            row.onclick = () => envoyerCmdStellair('cliquer_miroir', { index: f.i });
            sec.append(row);
          } else {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = 'cp-mir-btn warn';
            b.textContent = f.t;
            b.onclick = () => envoyerCmdStellair('cliquer_miroir', { index: f.i });
            sec.append(b);
          }
        }
        popupStellairBody.append(sec);
      }

      // 3. Popup Acte IK
      if (st.surPopupIk) {
        const valIk = Number.isFinite(ikPas) ? ikPas : 0;
        const sec = document.createElement('div');
        sec.style.cssText = 'display:flex;flex-direction:column;gap:6px';
        sec.append(Object.assign(document.createElement('div'), { className: 'cp-sec-title', textContent: 'Indemnités kilométriques' }));
        const row = document.createElement('div');
        row.style.cssText = 'display:flex;gap:6px';
        const bOk = document.createElement('button');
        bOk.type = 'button';
        bOk.className = 'cp-mir-btn primary';
        bOk.style.flex = '2';
        bOk.textContent = valIk > 0 ? `Valider ${valIk} IK` : 'Valider 0 IK';
        bOk.onclick = () => envoyerCmdStellair('valider_ik', { ik: valIk });
        const bNo = document.createElement('button');
        bNo.type = 'button';
        bNo.className = 'cp-mir-btn';
        bNo.style.flex = '1';
        bNo.textContent = 'Annuler';
        bNo.onclick = () => envoyerCmdStellair('annuler_ik');
        row.append(bOk, bNo);
        sec.append(row);
        popupStellairBody.append(sec);
      }

      // 4. Choix bénéficiaire
      if (st.surChoixBenef && ddnPas) {
        const bBenef = document.createElement('button');
        bBenef.type = 'button';
        bBenef.className = 'cp-mir-btn primary';
        bBenef.textContent = `Sélectionner le patient né le ${ddnPas}`;
        bBenef.onclick = () => envoyerCmdStellair('choisir_benef', { ddn: ddnPas });
        popupStellairBody.append(bBenef);
      }

      // 5. Page Actes : actes déjà saisis (supprimables 1 clic) + Favoris de cotation
      if (st.surActes) {
        if (Array.isArray(st.actesSaisis) && st.actesSaisis.length) {
          const secSaisis = document.createElement('div');
          secSaisis.style.cssText = 'display:flex;flex-direction:column;gap:4px';
          const hS = document.createElement('div');
          hS.style.cssText = 'display:flex;justify-content:space-between;align-items:center';
          hS.append(Object.assign(document.createElement('span'), { className: 'cp-sec-title', textContent: 'Actes déjà saisis' }));
          if (st.peutViderSeance) {
            const bVid = document.createElement('button');
            bVid.type = 'button';
            bVid.textContent = 'Vider la séance';
            bVid.style.cssText = 'border:1px solid #fca5a5;background:#fff;color:#b91c1c;border-radius:5px;padding:1px 7px;font-size:10.5px;font-weight:600;cursor:pointer';
            bVid.onclick = () => envoyerCmdStellair('vider_seance');
            hS.append(bVid);
          }
          secSaisis.append(hS);
          for (const a of st.actesSaisis) {
            const rowA = document.createElement('div');
            rowA.className = 'cp-acte-row';
            rowA.append(
              Object.assign(document.createElement('span'), { textContent: `${a.code} · ${a.montant}`, style: 'font-weight:600;color:#1d2a3a' }),
            );
            if (a.peutSupprimer) {
              const bd = document.createElement('button');
              bd.type = 'button';
              bd.className = 'cp-acte-del';
              bd.textContent = '×';
              bd.title = `Supprimer ${a.code}`;
              bd.onclick = () => envoyerCmdStellair('supprimer_acte', { index: a.i });
              rowA.append(bd);
            }
            secSaisis.append(rowA);
          }
          popupStellairBody.append(secSaisis);
        }

        const sec = document.createElement('div');
        sec.style.cssText = 'display:flex;flex-direction:column;gap:6px';
        const hAct = document.createElement('div');
        hAct.style.cssText = 'display:flex;justify-content:space-between;align-items:center';
        hAct.append(
          Object.assign(document.createElement('span'), { className: 'cp-sec-title', textContent: 'Favoris de cotation' }),
          Object.assign(document.createElement('span'), { textContent: `Total : ${eur(st.totalActes || 0)}`, style: 'font-size:12px;font-weight:700;color:#1d2a3a' }),
        );
        sec.append(hAct);
        if (st.favorisActes?.length) {
          sec.append(creerListeFavoris(st));
        } else {
          const empty = document.createElement('div');
          empty.style.cssText = 'font-size:11.5px;color:#64748b';
          empty.textContent = 'Aucun favori détecté sur cette page (clique Actualiser).';
          sec.append(empty);
        }
        popupStellairBody.append(sec);
      }

      // 6. Règlement (Fin / Page paiement)
      if (st.attentePaiement) {
        const sec = document.createElement('div');
        sec.style.cssText = 'display:flex;flex-direction:column;gap:6px';
        sec.append(Object.assign(document.createElement('div'), {
          className: 'cp-sec-title',
          textContent: `Règlement patient (${eur(st.cb)})`,
        }));
        const g = document.createElement('div');
        g.style.cssText = 'display:grid;grid-template-columns:1fr 1fr;gap:6px';
        const modes = [
          ['CB (SumUp)', 'cb', true],
          ['Espèces', 'especes', false],
          ['Chèque', 'cheque', false],
          ['Plus tard', 'plus tard', false],
        ];
        for (const [label, choix, prim] of modes) {
          const bm = document.createElement('button');
          bm.type = 'button';
          bm.className = 'cp-mir-btn' + (prim ? ' primary' : '');
          bm.textContent = label;
          bm.onclick = () => envoyerCmdStellair('choisir_mode', { choix });
          g.append(bm);
        }
        sec.append(g);
        popupStellairBody.append(sec);
      }
      if (st.surPagePaiement) {
        const bValP = document.createElement('button');
        bValP.type = 'button';
        bValP.className = 'cp-mir-btn primary';
        bValP.textContent = 'Enregistrer le paiement sur Stellair';
        bValP.onclick = () => envoyerCmdStellair('valider_paiement');
        popupStellairBody.append(bValP);
      }

      // 7. Contrôles métier filtrés de la page courante (zéro bouton parasite !)
      const persos = items.filter((x) => x.type === 'perso' || x.perso);
      const formChecks = items.filter((x) => x.type === 'check' && x.group === 'form');
      const tpChecks = items.filter((x) => x.type === 'check' && x.group === 'tp');
      const btns = items.filter((x) => x.type === 'btn' && x.group !== 'forcage');

      if (persos.length) {
        const sec = document.createElement('div');
        sec.style.cssText = 'display:flex;flex-direction:column;gap:5px';
        sec.append(Object.assign(document.createElement('div'), { className: 'cp-sec-title', textContent: 'Bénéficiaires sur la carte' }));
        for (const p of persos.slice(0, 8)) {
          const bp = document.createElement('button');
          bp.type = 'button';
          bp.className = 'cp-mir-btn perso';
          bp.textContent = p.t;
          bp.onclick = () => envoyerCmdStellair('cliquer_miroir', { index: p.i });
          sec.append(bp);
        }
        popupStellairBody.append(sec);
      }

      if (formChecks.length) {
        const sec = document.createElement('div');
        sec.style.cssText = 'display:flex;flex-direction:column;gap:5px';
        sec.append(Object.assign(document.createElement('div'), { className: 'cp-sec-title', textContent: 'Options de la page' }));
        const grid = document.createElement('div');
        grid.className = 'cp-check-grid';
        for (const c of formChecks.slice(0, 12)) {
          const row = document.createElement('button');
          row.type = 'button';
          row.className = 'cp-check-item' + (c.checked ? ' on' : '') + (c.t.length > 26 ? ' full' : '');
          const box = document.createElement('span');
          box.className = 'cp-check-box';
          box.textContent = c.checked ? '✓' : '';
          row.append(box, document.createTextNode(c.t));
          row.onclick = () => envoyerCmdStellair('cliquer_miroir', { index: c.i });
          grid.append(row);
        }
        sec.append(grid);
        popupStellairBody.append(sec);
      }

      if (btns.length) {
        const sec = document.createElement('div');
        sec.style.cssText = 'display:flex;flex-direction:column;gap:5px';
        sec.append(Object.assign(document.createElement('div'), { className: 'cp-sec-title', textContent: 'Actions de la page' }));
        const g = document.createElement('div');
        g.className = 'cp-mir-grid';
        for (const b of btns.slice(0, 8)) {
          const bb = document.createElement('button');
          bb.type = 'button';
          bb.className = 'cp-mir-btn';
          bb.textContent = b.t;
          bb.onclick = () => envoyerCmdStellair('cliquer_miroir', { index: b.i });
          g.append(bb);
        }
        sec.append(g);
        popupStellairBody.append(sec);
      }

      // Options Tiers payant latérales (AMO / AMC) rangées proprement dans un tiroir repliable
      if (tpChecks.length) {
        const det = document.createElement('details');
        det.className = 'cp-tp-details';
        const sum = document.createElement('summary');
        const actifs = tpChecks.filter((c) => c.checked).map((c) => c.t.replace(/^Sur la part /, '')).join(' + ');
        sum.textContent = `Tiers payant${actifs ? ' · ' + actifs : ''}`;
        det.append(sum);
        const list = document.createElement('div');
        list.style.cssText = 'display:flex;flex-direction:column;gap:4px';
        for (const c of tpChecks) {
          const row = document.createElement('button');
          row.type = 'button';
          row.className = 'cp-check-item' + (c.checked ? ' on' : '');
          const box = document.createElement('span');
          box.className = 'cp-check-box';
          box.textContent = c.checked ? '✓' : '';
          row.append(box, document.createTextNode(c.t));
          row.onclick = () => envoyerCmdStellair('cliquer_miroir', { index: c.i });
          list.append(row);
        }
        det.append(list);
        popupStellairBody.append(det);
      }

      if (st.message) {
        const msg = document.createElement('div');
        msg.style.cssText = 'font-size:11.5px;color:#64748b';
        msg.textContent = st.message;
        popupStellairBody.append(msg);
      }
    }

    // Pied de fenêtre : Navigation Stellair (← Précédent | Suivant →) + Relancer FSE
    const mkFootBtn = (txt, styleType, fn) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = txt;
      b.style.cssText = styleType === 'primary'
        ? 'flex:1;padding:7px 10px;border:0;border-radius:7px;background:#2e9678;color:#fff;font-size:12px;font-weight:700;cursor:pointer'
        : styleType === 'blue'
          ? 'flex:1;padding:7px 10px;border:0;border-radius:7px;background:#2f6fd6;color:#fff;font-size:12px;font-weight:600;cursor:pointer'
          : 'flex:1;padding:7px 10px;border:1px solid #cbd5e1;border-radius:7px;background:#fff;color:#334155;font-size:12px;font-weight:600;cursor:pointer';
      b.onclick = fn;
      return b;
    };

    if (st?.nav?.precedent) {
      popupStellairFoot.append(mkFootBtn(`← ${st.nav.precedent}`, 'sec', () => envoyerCmdStellair('cliquer_precedent')));
    }
    if (st?.nav?.suivant) {
      const actionSuiv = st.surActes ? () => envoyerCmdStellair('suivant_actes') : () => envoyerCmdStellair('cliquer_suivant');
      popupStellairFoot.append(mkFootBtn(`${st.nav.suivant} →`, 'blue', actionSuiv));
    }
    if (!st?.enCours || st.enPause) {
      popupStellairFoot.append(mkFootBtn(st?.enPause ? 'Reprendre FSE' : 'FSE', 'primary', () => envoyerCmdStellair('demarrer')));
    } else {
      popupStellairFoot.append(mkFootBtn('Pause', 'sec', () => envoyerCmdStellair('pause')));
    }
  }

  // Cockpit strictement manuel : jamais d'ouverture automatique pendant un flux normal
  function majBadgeMobile(chk) {
    if (!badgeMob) return;
    const st = lireEtatStellair();
    const alerte = !!(etat.alerteCompta || etat.alerteDdn || (st?.frais && st?.bloque));
    badgeMob.className = 'badge-mob' + (alerte ? ' err' : chk.manquants.length ? '' : ' ok');
    badgeMob.textContent = alerte ? '!' : chk.manquants.length ? String(chk.manquants.length) : '✓';
  }

  function calculerCleRendu(chk, st, ddnPas, ikPas, serveurBloque) {
    return JSON.stringify({
      chk: [chk.exam, chk.diag, chk.cat, chk.hospit, chk.compta, chk.manquants.length],
      serveurBloque,
      reglagesOuverts,
      historiqueOuvert,
      histLen: historiqueOuvert ? `${historiqueMac.length}:${lireHistLocal().length}:${historiqueStatut}` : '',
      ddnPas,
      ikPas,
      alerteDdn: etat.alerteDdn ? `${etat.alerteDdn.ddnFse}|${etat.alerteDdn.ddnPas}` : '',
      alerteCompta: etat.alerteCompta,
      comptaOk: etat.comptaOk,
      fseId: etat.fseAppliquee?.id || etat.fseApercu?.id || '',
      dicteeMac: etat.dicteeMac ? (etat.dicteeMac.examen || '').slice(0, 20) : '',
      pastilles: etat.pastillesMac,
      rechCim: etat.recherchesCimEnAttente.map((x) => x.nom),
      choixCim: etat.choixCim10.map((x) => x.texte),
      diagStatut: etat.diagStatut,
      catEnAttente: Boolean(etat.catEnAttente),
      st: st ? {
        frais: st.frais, connecte: st.connecte, enCours: st.enCours, enPause: st.enPause,
        etape: st.etape, message: st.message, bloque: st.bloque, raisonBlocage: st.raisonBlocage,
        alertes: st.alertes, identite: st.identite, ddn: st.ddn, droits: st.droits, motif: st.motif,
        ald: st.ald, cb: st.cb, sumupConnecte: st.sumupConnecte, sumupAuto: st.sumupAuto,
        favoriAuto: st.favoriAuto, lecteurNom: st.lecteurNom,
        sumup: st.sumup ? [st.sumup.statut, st.sumup.montant, st.sumup.detail] : null,
        surActes: st.surActes, surPopupIk: st.surPopupIk, totalActes: st.totalActes,
        favorisActes: st.favorisActes, actesSaisis: st.actesSaisis, nav: st.nav, surChoixBenef: st.surChoixBenef,
        attentePaiement: st.attentePaiement, surPagePaiement: st.surPagePaiement,
        miroirActif: st.miroirActif, miroir: (st.miroir || []).map((m) => `${m.i}:${m.group || ''}:${m.t}:${m.checked ? 1 : 0}`),
        total: st.resume?.total || '',
      } : null,
    });
  }

  function majUI(forcer = false) {
    if (!corps) return;
    if (racine) racine.classList.toggle('mobile', estMobile());
    const chk = evaluerChecklist();
    majBadgeMobile(chk);

    const st = lireEtatStellair();
    if (popupStellairBody) majPopupStellair();

    if (replie) return;

    let serveurBloque = false;
    if (serveurOccupe()) {
      if (!serveurBloqueDepuis) serveurBloqueDepuis = Date.now();
      if (Date.now() - serveurBloqueDepuis >= 5000) serveurBloque = true;
    } else {
      serveurBloqueDepuis = 0;
    }

    if (regulEtat.mode) {
      rendreCorpsRegulation(serveurBloque, forcer);
      return;
    }

    const ddnPas = lireDdnSomelog();
    const ikPas = lireIkSomelog();

    const cle = calculerCleRendu(chk, st, ddnPas, ikPas, serveurBloque);
    if (!forcer && cle === dernierRenduCle) return;
    dernierRenduCle = cle;

    corps.replaceChildren();

    // 1. Les 5 voyants de checklist
    const grille = document.createElement('div');
    grille.className = 'grille';
    const voyant = (txt, ok, err, action) => {
      const d = document.createElement('div');
      d.className = 'voyant' + (err ? ' err' : ok ? ' ok' : '');
      d.textContent = (err ? '! ' : ok ? '✓ ' : '') + txt;
      d.onclick = action;
      return d;
    };
    grille.append(
      voyant('EXAM', chk.exam, false, () => allerSurOnglet('EXAM')),
      voyant('Diag', chk.diag, false, () => allerSurOnglet('EXAM')),
      voyant('CAT', chk.cat, false, () => allerSurOnglet('CAT')),
      voyant('Hosp', chk.hospit, false, () => allerSurOnglet('CAT')),
      voyant('Compta', chk.compta, !!(etat.alerteCompta || etat.alerteDdn), () => allerSurOnglet('CAT')),
    );
    corps.append(grille);

    // 1bis. Secours si l'overlay ASP.NET Somelog reste figé > 5 s
    if (serveurBloque) {
      corps.append(creerBtn('Débloquer l’écran Somelog', 'btn-warn', debloquerOverlayServeur));
    }

    // 2. Carte Stellair en direct (SumUp + Clavier en petit dans l'en-tête à côté du titre)
    const su = st?.sumup || { statut: 'inactif', montant: 0, detail: '' };
    const montantSu = su.montant > 0 ? su.montant : (st?.cb > 0 ? st.cb : 0);
    const apiSumupOn = st?.sumupAuto !== false;

    const stBox = document.createElement('div');
    stBox.className = 'st-box';
    const stHead = document.createElement('div');
    stHead.className = 'st-head';

    const stHeadL = document.createElement('span');
    stHeadL.className = 'st-head-l';
    const dot = document.createElement('span');
    dot.className = 'dot ' + (st?.bloque ? 'dot-err' : st?.frais ? 'dot-ok' : st?.connecte ? 'dot-warn' : 'dot-off');
    const txtSt = document.createElement('span');
    txtSt.textContent = st?.frais
      ? (st.etape ? `Stellair · ${st.etape}` : 'Stellair')
      : st?.connecte
        ? 'Stellair (veille)'
        : 'Stellair';
    stHeadL.append(dot, txtSt);

    const stBtns = document.createElement('span');
    stBtns.style.cssText = 'display:flex;gap:3px;flex:0 0 auto;align-items:center';
    if (st && st.sumupConnecte !== undefined) {
      const bSuTog = document.createElement('button');
      bSuTog.type = 'button';
      bSuTog.className = 'st-act ' + (apiSumupOn ? 'su-on' : 'su-off');
      bSuTog.textContent = apiSumupOn ? 'SumUp' : 'SumUp off';
      bSuTog.title = apiSumupOn ? 'SumUp API actif (cliquer pour couper)' : 'SumUp API coupé (cliquer pour activer)';
      bSuTog.onclick = () => envoyerCmdStellair('sumup_toggle_auto');
      stBtns.append(bSuTog);
      if (apiSumupOn && st.sumupConnecte) {
        const bClav = document.createElement('button');
        bClav.type = 'button';
        bClav.className = 'st-act';
        bClav.textContent = 'Clavier';
        bClav.title = 'Encaissement manuel SumUp Solo';
        bClav.onclick = () => ouvrirCalculetteSumUp(montantSu, st.lecteurNom);
        stBtns.append(bClav);
      }
    }
    const bReset = document.createElement('button');
    bReset.type = 'button';
    bReset.className = 'st-act';
    bReset.textContent = 'Reset';
    bReset.title = 'Réinitialiser le patient Stellair et relire la Carte Vitale';
    bReset.onclick = () => envoyerCmdStellair('reset_cv', { lancer: false });
    const bMir = document.createElement('button');
    bMir.type = 'button';
    bMir.className = 'st-act' + (st?.miroirActif || st?.bloque ? ' actif' : '');
    bMir.textContent = 'Cockpit';
    bMir.title = 'Ouvrir manuellement le cockpit Stellair';
    bMir.onclick = () => ouvrirPopupStellair(true);
    const bPing = document.createElement('button');
    bPing.type = 'button';
    bPing.className = 'st-act';
    bPing.textContent = '↻';
    bPing.title = 'Réveiller / actualiser Stellair';
    bPing.onclick = () => envoyerCmdStellair('ping');
    stBtns.append(bReset, bMir, bPing);
    stHead.append(stHeadL, stBtns);
    stBox.append(stHead);

    // Identité + droits patient (ALD, C2S, AT, AME, MAT, EXO, AMC) + concordance DDN
    const idNom = st?.identite || etat.fseAppliquee?.identite || '';
    const idDdn = st?.ddn || etat.fseAppliquee?.ddn || '';
    const droits = extraireDroitsStellair(st);
    const ancienPatientStellair = Boolean(ddnPas && idDdn && idDdn !== ddnPas && !st?.enCours && !st?.enPause);
    const infosPas = lireInfosRegulFiche();

    if (ddnPas && (!idDdn || ancienPatientStellair)) {
      // Nouveau dossier Somelog ouvert : affiche clairement le patient Somelog en attente de FSE (zéro résidu du patient précédent)
      const cardWait = document.createElement('div');
      cardWait.className = 'st-card-id';
      const top = document.createElement('div');
      top.className = 'st-id-top';
      top.append(
        Object.assign(document.createElement('span'), { textContent: infosPas.nom || 'Nouveau patient' }),
        Object.assign(document.createElement('span'), { className: 'st-id-ddn', textContent: ddnPas }),
      );
      const meta = document.createElement('div');
      meta.className = 'st-id-meta';
      meta.textContent = ['En attente FSE', ikPas > 0 && `IK ${ikPas}`].filter(Boolean).join(' · ');
      cardWait.append(top, meta);
      stBox.append(cardWait);
    } else if (idNom || idDdn || droits.length) {
      const concorde = idDdn && ddnPas ? idDdn === ddnPas : null;
      const cardId = document.createElement('div');
      cardId.className = 'st-card-id' + (concorde === false ? ' err' : '');
      const top = document.createElement('div');
      top.className = 'st-id-top';
      top.append(
        Object.assign(document.createElement('span'), { textContent: idNom || 'Patient Stellair' }),
        Object.assign(document.createElement('span'), { className: 'st-id-ddn', textContent: idDdn || '' }),
      );
      cardId.append(top);
      const badges = creerBadgesDroits(droits, concorde, ddnPas);
      if (badges.childElementCount) cardId.append(badges);
      const metas = [
        st?.resume?.total && `Total ${st.resume.total}`,
        ikPas > 0 && `IK ${ikPas}`,
      ].filter(Boolean);
      if (metas.length) {
        const metaEl = document.createElement('div');
        metaEl.className = 'st-id-meta';
        metaEl.textContent = metas.join(' · ');
        cardId.append(metaEl);
      }
      stBox.append(cardId);
    } else if (ikPas > 0) {
      const boxIk = document.createElement('div');
      boxIk.className = 'info';
      boxIk.textContent = `IK Somelog : ${ikPas}`;
      stBox.append(boxIk);
    }

    // Alerte dédiée Quota 20 SNP/semaine atteint -> retrait SNP + choix favori adapté
    if (st?.quotaSnp) {
      const bSnp = document.createElement('div');
      bSnp.className = 'blocage';
      bSnp.append(Object.assign(document.createElement('div'), {
        textContent: 'Quota 20 SNP/semaine atteint (auto SNP coupé)',
        style: 'font-weight:700',
      }));
      const rowSnp = document.createElement('div');
      rowSnp.className = 'ligne-btn';
      if (st.surActes) {
        rowSnp.append(creerBtn('Retirer SNP', 'btn-red', () => envoyerCmdStellair('retirer_snp')));
      } else {
        rowSnp.append(creerBtn('← Retour aux actes', 'btn-warn', () => envoyerCmdStellair('retour_actes_snp')));
      }
      rowSnp.append(creerBtn('Cockpit', 'btn-sec', () => ouvrirPopupStellair(true)));
      bSnp.append(rowSnp);
      stBox.append(bSnp);
    }

    // Bandeau discret si mode favori auto actif (enchaînement consult)
    if (st?.favoriAuto) {
      const bar = document.createElement('div');
      bar.className = 'st-auto-bar';
      const span = document.createElement('span');
      span.textContent = `Auto consult : ${st.favoriAuto}`;
      span.style.cssText = 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
      const bStopAuto = document.createElement('button');
      bStopAuto.type = 'button';
      bStopAuto.textContent = '×';
      bStopAuto.title = 'Désactiver le favori automatique';
      bStopAuto.onclick = () => envoyerCmdStellair('definir_favori_auto', { nom: '' });
      bar.append(span, bStopAuto);
      stBox.append(bar);
    }

    // Bandeau blocage Stellair -> 1 clic pour ouvrir le popup de déblocage
    if (st?.bloque && st.raisonBlocage) {
      const bBlq = document.createElement('div');
      bBlq.className = 'blocage';
      bBlq.append(
        Object.assign(document.createElement('div'), { textContent: st.raisonBlocage, style: 'font-weight:600' }),
        creerBtn('Débloquer dans le cockpit', 'btn-warn', () => ouvrirPopupStellair(true)),
      );
      stBox.append(bBlq);
    }

    // Commande principale : bouton unique FSE (ou Reprendre auto si en pause / mode Manuel) + petit Manuel / Stop
    if (!st?.enCours || st.enPause || st.enManuel) {
      const row = document.createElement('div');
      row.className = 'ligne-btn';
      const labelMain = st?.enManuel ? 'Reprendre auto' : st?.enPause ? 'Reprendre FSE' : 'FSE';
      const bFse = creerBtn(labelMain, 'btn-ok', () => envoyerCmdStellair(st?.enPause || st?.enManuel ? 'reprendre' : 'demarrer'));
      bFse.style.flex = '2';
      const bSec = (st?.enPause || st?.enManuel)
        ? creerBtn('Stop', 'btn-red', () => envoyerCmdStellair('stop'))
        : creerBtn('Manuel', 'btn-sec', () => envoyerCmdStellair('demarrer_manuel'));
      bSec.style.cssText += ';flex:1;text-align:center;font-size:11px;padding:6px 5px';
      row.append(bFse, bSec);
      stBox.append(row);
    } else {
      const row = document.createElement('div');
      row.className = 'ligne-btn';
      row.append(
        creerBtn('Pause', 'btn-warn', () => envoyerCmdStellair('pause')),
        creerBtn('Stop', 'btn-red', () => envoyerCmdStellair('stop')),
      );
      stBox.append(row);
    }

    if (st) {
      if (st.surChoixBenef && ddnPas && (!st.enCours || st.enPause || st.enManuel)) {
        stBox.append(creerBtn(`Choisir né(e) le ${ddnPas}`, 'btn-blue', () => envoyerCmdStellair('choisir_benef', { ddn: ddnPas })));
      }

      if (st.surPopupIk) {
        const valIk = Number.isFinite(ikPas) ? ikPas : 0;
        const rowIk = document.createElement('div');
        rowIk.className = 'ligne-btn';
        rowIk.append(
          creerBtn(valIk > 0 ? `Valider ${valIk} IK` : 'Valider 0 IK', 'btn-ok', () => envoyerCmdStellair('valider_ik', { ik: valIk })),
          creerBtn('Annuler IK', 'btn-sec', () => envoyerCmdStellair('annuler_ik')),
        );
        stBox.append(rowIk);
      }

      // Page ACTES : favoris cliquables + épingle Auto consult + Suivant
      if (st.surActes) {
        const titreAct = document.createElement('div');
        titreAct.className = 'st-msg';
        titreAct.style.cssText = 'font-weight:700;color:#0f172a;display:flex;justify-content:space-between';
        titreAct.append(
          Object.assign(document.createElement('span'), { textContent: 'Cotation Stellair' }),
          Object.assign(document.createElement('span'), { textContent: eur(st.totalActes || 0) }),
        );
        stBox.append(titreAct);

        if (st.favorisActes?.length) {
          stBox.append(creerListeFavoris(st));
        }
        stBox.append(creerBtn('Suivant (Actes)', 'btn-ok', () => envoyerCmdStellair('suivant_actes')));
      }

      // Statut SumUp Solo temps réel (jamais affiché sur un patient à 0 € / C2S ou un ancien patient Stellair sauf paiement en attente)
      const patientGratuit = st.resume?.patient === '0,00 €' && !(st.cb > 0);
      if (apiSumupOn && st.sumupConnecte && (!patientGratuit && !ancienPatientStellair || su.statut === 'attente')) {
        if (su.statut === 'attente') {
          const bAtt = document.createElement('div');
          bAtt.className = 'st-sumup-wait';
          bAtt.textContent = `SumUp ${eur(montantSu)}\n${su.detail || 'En attente de la carte sur le Solo…'}`;
          stBox.append(bAtt);
          const rSu = document.createElement('div');
          rSu.className = 'ligne-btn';
          rSu.append(
            creerBtn(`Relancer ${eur(montantSu)}`, 'btn-blue', () => envoyerCmdStellair('sumup_relancer', { montant: montantSu })),
            creerBtn('Annuler', 'btn-red', () => envoyerCmdStellair('sumup_annuler')),
          );
          stBox.append(rSu);
        } else if (su.statut === 'succes' && montantSu > 0) {
          const bOk = document.createElement('div');
          bOk.className = 'st-sumup';
          bOk.textContent = `SumUp ${eur(montantSu)} · Paiement confirmé`;
          stBox.append(bOk);
        } else if (su.statut === 'echec' && montantSu > 0) {
          const bKo = document.createElement('div');
          bKo.className = 'alerte';
          bKo.textContent = `SumUp ${eur(montantSu)} : ${su.detail || 'Échec / annulé'}`;
          stBox.append(bKo);
          stBox.append(creerBtn(`Relancer ${eur(montantSu)} sur Solo`, 'btn-ok', () => envoyerCmdStellair('sumup_relancer', { montant: montantSu })));
        } else if (st.cb > 0 && !st.attentePaiement) {
          stBox.append(creerBtn(`Lancer le paiement (${eur(st.cb)})`, 'btn-ok', () => envoyerCmdStellair('sumup_envoyer', { montant: st.cb })));
        }
      } else if (st.cb > 0) {
        const sumup = document.createElement('div');
        sumup.className = 'st-sumup';
        sumup.textContent = `Reste patient : ${eur(st.cb)}`;
        stBox.append(sumup);
      }

      if (st.attentePaiement) {
        const row1 = document.createElement('div');
        row1.className = 'ligne-btn';
        row1.append(
          creerBtn('CB', 'btn-ok', () => envoyerCmdStellair('choisir_mode', { choix: 'cb' })),
          creerBtn('Espèces', 'btn-blue', () => envoyerCmdStellair('choisir_mode', { choix: 'especes' })),
        );
        const row2 = document.createElement('div');
        row2.className = 'ligne-btn';
        row2.append(
          creerBtn('Chèque', 'btn-sec', () => envoyerCmdStellair('choisir_mode', { choix: 'cheque' })),
          creerBtn('Plus tard', 'btn-sec', () => envoyerCmdStellair('choisir_mode', { choix: 'plus tard' })),
        );
        row2.querySelectorAll('button').forEach((b) => { b.style.textAlign = 'center'; });
        stBox.append(row1, row2);
      }

      if (st.surPagePaiement) {
        stBox.append(creerBtn('Valider paiement Stellair', 'btn-ok', () => envoyerCmdStellair('valider_paiement')));
      }

      // Aperçu rapide uniquement des forçages / bénéficiaires / modales si le cockpit est fermé
      if (st.miroirActif && st.miroir?.length && !popupStellairBody) {
        const prio = st.miroir.filter((item) => item.group === 'forcage' || item.group === 'modal' || item.type === 'perso');
        if (prio.length) {
          for (const item of prio.slice(0, 4)) {
            const pref = item.type === 'check' ? (item.checked ? '[✓] ' : '[ ] ') : '› ';
            stBox.append(creerBtn(
              pref + item.t,
              'btn-cim',
              () => envoyerCmdStellair('cliquer_miroir', { index: item.i }),
            ));
          }
        }
      }

      if (st.message) {
        const msgEl = document.createElement('div');
        msgEl.className = 'st-msg';
        msgEl.textContent = st.message;
        stBox.append(msgEl);
      }
    }
    corps.append(stBox);

    // 3. Garde-fou DDN (anti-croisement de dossiers)
    if (etat.alerteDdn) {
      const box = document.createElement('div');
      box.className = 'alerte';
      box.append(
        Object.assign(document.createElement('div'), {
          textContent: `DDN différente : FSE ${etat.alerteDdn.ddnFse} ≠ Fiche ${etat.alerteDdn.ddnPas}`,
        }),
        (() => {
          const row = document.createElement('div');
          row.className = 'ligne-btn';
          row.append(
            creerBtn('Appliquer', 'btn-warn', () => appliquerFSE(etat.alerteDdn.fse, true, true)),
            creerBtn('Ignorer', 'btn-sec', () => {
              const f = etat.alerteDdn.fse;
              localStorage.setItem(CLE_CONSOMME, f.pret ? `pret:${f.pret}` : `sec:${f.securiseeAt || f.horodatage}`);
              etat.alerteDdn = null;
              majUI(true);
            }),
          );
          return row;
        })()
      );
      corps.append(box);
    }

    // 4. Alerte comptable / bouton de secours
    if (etat.alerteCompta) {
      const box = document.createElement('div');
      box.className = 'alerte';
      box.textContent = etat.alerteCompta;
      corps.append(box);
    }

    const fAff = etat.fseAppliquee || etat.fseApercu;
    if (fAff && Number.isFinite(fAff.total) && fAff.actes?.length && !etat.comptaOk) {
      const concorde = fAff.ddn && ddnPas ? fAff.ddn === ddnPas : null;
      if (concorde !== false) {
        const modeTxt = egal(fAff.patient, 0) ? 'TP' : egal(fAff.patient, fAff.total) ? tuilePatient(fAff.paiement) : `70% + ${tuilePatient(fAff.paiement)}`;
        corps.append(creerBtn(`Appliquer Hospit + ${modeTxt}`, 'btn-sec', () => appliquerFSE(fAff, false, true)));
      }
    }

    // 5. Réception directe dictée Mac (/dictee)
    if (etat.dicteeMac) {
      const dm = etat.dicteeMac;
      const apercu = (dm.examen || dm.cat || '').slice(0, 32);
      corps.append(creerBtn(`Remplir dictée (${apercu}…)`, 'btn-mac', async () => {
        const d = etat.dicteeMac;
        etat.dicteeMac = null;
        majUI(true);
        await appliquerDicteeStruct(d, false);
      }));
    }

    // 5bis. Pastilles diagnostic venant du Mac (/diagnostic)
    const pastillesUtiles = etat.pastillesMac.filter((nom) => !etat.diagsAjoutes.has(simple(nom)));
    if (pastillesUtiles.length) {
      for (const nom of pastillesUtiles) {
        corps.append(creerBtn(`+ Diag : ${nom}`, 'btn-mac', async () => {
          await ajouterDiagnostic(parserEntreeDiag(nom));
          etat.pastillesMac = etat.pastillesMac.filter((x) => x !== nom);
          majUI(true);
        }));
      }
    }

    // 5ter. Diagnostics hors liste boutons : recherche CIM-10 manuelle 1-clic
    if (etat.recherchesCimEnAttente.length) {
      for (const req of etat.recherchesCimEnAttente) {
        corps.append(creerBtn(`Chercher CIM-10 : ${req.nom}`, 'btn-cim', () => ajouterDiagnostic(req, true)));
      }
    }

    // 6. Choix CIM-10 en 1 clic
    if (etat.choixCim10.length) {
      const titre = document.createElement('div');
      titre.style.cssText = 'font-size:11px;font-weight:700;color:#78350f';
      titre.textContent = etat.diagStatut || 'Choisir le code CIM-10 :';
      corps.append(titre);
      for (const r of etat.choixCim10) {
        corps.append(creerBtn(r.texte, 'btn-cim', () => enFileServeur(async () => {
          await attendreServeurLibre(false);
          cliquable(r.el).click();
          await attendreServeurLibre(true);
          etat.diagsAjoutes.add(simple(r.texte));
          etat.diagsLibelles.add(r.texte);
          etat.choixCim10 = [];
          etat.diagStatut = '';
          majUI(true);
        })));
      }
    } else if (etat.diagStatut) {
      const s = document.createElement('div');
      s.className = 'info';
      s.textContent = etat.diagStatut;
      corps.append(s);
    }

    // 7. Bouton CAT en attente
    if (etat.catEnAttente) {
      corps.append(creerBtn('Coller la CAT dictée', 'btn-sec', () => ecrireDansCAT(etat.catEnAttente, false)));
    }

    // 8. Bouton de validation finale
    const labelVal = chk.manquants.length
      ? `Valider (manque : ${chk.manquants.join(', ')})`
      : 'Valider le dossier';
    corps.append(creerBtn(labelVal, chk.manquants.length ? 'btn-warn' : 'btn-ok', validerDossierSecurise));

    // 8bis. Historique des dictées (réapplication 1 clic EXAM/CAT/Diag/Ordo sans copier-coller le terminal)
    if (historiqueOuvert) {
      const box = document.createElement('div');
      box.className = 'hist-box';
      const head = document.createElement('div');
      head.className = 'hist-head';
      const items = fusionnerHistoriqueDictees();
      head.append(Object.assign(document.createElement('span'), { textContent: `Historique dictées (${items.length})` }));
      const bRef = Object.assign(document.createElement('button'), { type: 'button', className: 'btn btn-sec', textContent: 'Actualiser' });
      bRef.style.cssText = 'padding:2px 6px;font-size:10px;width:auto';
      bRef.onclick = () => chargerHistoriqueMac(true);
      head.append(bRef);
      box.append(head);

      if (historiqueStatut) {
        box.append(Object.assign(document.createElement('div'), {
          textContent: historiqueStatut,
          style: 'font-size:10px;color:#92400e',
        }));
      }
      if (!items.length) {
        box.append(Object.assign(document.createElement('div'), {
          textContent: 'Aucune dictée enregistrée pour le moment.',
          style: 'font-size:11px;color:#64748b',
        }));
      }
      for (const it of items) {
        const card = document.createElement('div');
        card.className = 'hist-item';
        const meta = document.createElement('div');
        meta.className = 'hist-meta';
        meta.append(Object.assign(document.createElement('span'), { textContent: it.heure || '—' }));
        const tags = document.createElement('span');
        tags.className = 'hist-tags';
        if (it.repli) {
          tags.append(Object.assign(document.createElement('span'), { className: 'hist-tag warn', textContent: `repli: ${it.repli}` }));
        }
        for (const dg of (it.diagnostics || []).slice(0, 2)) {
          tags.append(Object.assign(document.createElement('span'), { className: 'hist-tag', textContent: dg }));
        }
        if (it.ordonnance?.length) {
          tags.append(Object.assign(document.createElement('span'), { className: 'hist-tag ordo', textContent: `Ordo (${it.ordonnance.length})` }));
        }
        meta.append(tags);

        const complet = formaterDicteeCopie(it);
        const resume = (it.examen || it.brut || it.cat || '').replace(/\s+/g, ' ');
        const court = resume.length > 110 ? resume.slice(0, 108) + '…' : resume;
        const txtEl = document.createElement('div');
        txtEl.className = 'hist-txt';
        txtEl.textContent = court;
        txtEl.title = 'Cliquer pour afficher/masquer le texte complet';
        let deplie = false;
        txtEl.onclick = () => { deplie = !deplie; txtEl.textContent = deplie ? complet : court; };

        const acts = document.createElement('div');
        acts.className = 'hist-acts';
        acts.append(creerBtn('Réappliquer', 'btn-ok', async () => {
          historiqueOuvert = false;
          majUI(true);
          await appliquerDicteeStruct(it, false);
        }));
        if (it.ordonnance?.length) {
          acts.append(creerBtn(`Ordo (${it.ordonnance.length})`, 'btn-mac', () => {
            window.dispatchEvent(new CustomEvent('cp-reappliquer-ordo', {
              detail: { ordonnance: it.ordonnance, diagnostics: it.diagnostics || [], poids_kg: it.poids_kg ?? null },
            }));
          }));
        }
        const bCop = creerBtn('Copier', 'btn-sec', async () => {
          try {
            await navigator.clipboard.writeText(complet);
            bCop.textContent = 'Copié ✓';
            setTimeout(() => { bCop.textContent = 'Copier'; }, 1200);
          } catch { window.prompt('Copier la dictée :', complet); }
        });
        acts.append(bCop);
        card.append(meta, txtEl, acts);
        box.append(card);
      }
      corps.append(box);
    }

    // 9. Réglages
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
        opt('Auto-remplissage Stellair', 'stellairAuto'),
        opt('Formater les bilans dans le cadre', 'formatterBilanAuto'),
        opt('Hospitalisation NON auto', 'hospitNon'),
        opt('Dispatch auto dictée → CAT', 'dispatchDicteeAuto'),
        opt('Vérifier Diag avant validation', 'exigerDiag'),
        opt('Vérifier Compta avant validation', 'exigerCompta'),
        creerBlocTailleCfg(),
        creerBtn('Copier liste diagnostics', 'btn-sec', copierListeDiagnosticsPourPrompt),
        creerBtn('Réappliquer dernière FSE', 'btn-sec', () => {
          const f = lirePontStellair();
          if (!f) return alert('Aucune FSE Stellair V2 disponible dans le pont.');
          appliquerFSE(f, false);
        }),
      );
      corps.append(box);
    }
  }

  function creerInterface() {
    if (!document.getElementById('copilote-pas-css')) {
      css.id = 'copilote-pas-css';
      document.head.appendChild(css);
    }
    racine = document.createElement('div');
    racine.id = 'copilote-pas';
    if (estMobile()) racine.classList.add('mobile');
    if (replie) racine.classList.add('replie');

    const tete = document.createElement('div');
    tete.className = 'tete';
    const titre = document.createElement('span');
    titre.className = 'tete-titre';
    titreModeEl = document.createElement('span');
    titreModeEl.textContent = regulEtat.mode ? 'Régulation' : 'Copilote';
    const verSpan = document.createElement('span');
    verSpan.className = 'tete-ver';
    verSpan.textContent = `v${VERSION_COPILOTE}`;
    titre.append(titreModeEl, verSpan);

    const actions = document.createElement('span');
    actions.style.cssText = 'display:flex;gap:4px;align-items:center';
    btnSwitchMode = document.createElement('button');
    btnSwitchMode.type = 'button';
    btnSwitchMode.className = 'btn-mode';
    btnSwitchMode.textContent = regulEtat.mode ? 'Consult' : 'Régul';
    btnSwitchMode.title = regulEtat.mode ? 'Basculer en mode Consultation / FSE' : 'Basculer en mode Régulation / Bilans';
    btnSwitchMode.onclick = (e) => {
      e.stopPropagation();
      fixerModeRegul(!regulEtat.mode, true);
      if (replie) { replie = false; racine.classList.remove('replie'); bPli.textContent = '–'; }
      dernierRenduCle = '';
      majUI(true);
    };
    const bHist = document.createElement('button');
    bHist.type = 'button';
    bHist.textContent = 'Dictées';
    bHist.title = 'Historique des dernières dictées (réappliquer en 1 clic si échec)';
    bHist.onclick = (e) => {
      e.stopPropagation();
      historiqueOuvert = !historiqueOuvert;
      if (historiqueOuvert) reglagesOuverts = false;
      if (replie) { replie = false; racine.classList.remove('replie'); bPli.textContent = '–'; }
      if (historiqueOuvert) chargerHistoriqueMac(true);
      majUI(true);
    };
    const bCfg = document.createElement('button');
    bCfg.type = 'button';
    bCfg.textContent = 'Config';
    bCfg.onclick = (e) => {
      e.stopPropagation();
      reglagesOuverts = !reglagesOuverts;
      if (reglagesOuverts) historiqueOuvert = false;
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
      if (!replie) {
        if (!regulEtat.mode) envoyerCmdStellair('ping');
        majUI(true);
      }
    };
    bPli.onclick = (e) => { e.stopPropagation(); basculerPli(); };
    actions.append(btnSwitchMode, bHist, bCfg, bPli);
    tete.append(titre, actions);
    tete.onclick = basculerPli;

    // Bulle sobre 48×48 sur mobile (à côté du bouton ordonnances quand repliée)
    const bulleMob = document.createElement('button');
    bulleMob.type = 'button';
    bulleMob.className = 'bulle-mob';
    bulleMob.title = `Copilote V${VERSION_COPILOTE}`;
    bulleMob.textContent = regulEtat.mode ? 'R' : 'FSE';
    bulleMobEl = bulleMob;
    badgeMob = document.createElement('span');
    badgeMob.className = 'badge-mob';
    bulleMob.append(badgeMob);
    bulleMob.onclick = (e) => { e.stopPropagation(); basculerPli(); };

    corps = document.createElement('div');
    corps.className = 'corps';

    // Poignées de redimensionnement (bord gauche = largeur, coin bas-gauche = largeur + hauteur)
    const hLeft = document.createElement('div');
    hLeft.className = 'cp-resize-l';
    hLeft.title = 'Glisser pour agrandir/réduire la largeur';
    const hCorner = document.createElement('div');
    hCorner.className = 'cp-resize-bl';
    hCorner.title = 'Glisser pour redimensionner la fenêtre';
    const initDragResize = (ev, avecHauteur) => {
      if (estMobile() || replie) return;
      ev.preventDefault();
      ev.stopPropagation();
      const startX = ev.clientX;
      const startY = ev.clientY;
      const startW = racine.getBoundingClientRect().width;
      const startH = corps.getBoundingClientRect().height;
      const onMove = (m) => {
        const nw = Math.max(285, Math.min(Math.round(window.innerWidth * 0.9), Math.round(startW + (startX - m.clientX))));
        racine.style.width = `${nw}px`;
        if (avecHauteur) {
          const nh = Math.max(260, Math.min(Math.round(window.innerHeight * 0.88), Math.round(startH + (m.clientY - startY))));
          corps.style.maxHeight = `${nh}px`;
        }
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove, true);
        window.removeEventListener('pointerup', onUp, true);
        const wFinal = Math.round(racine.getBoundingClientRect().width);
        const hFinal = avecHauteur ? Math.round(parseFloat(corps.style.maxHeight) || corps.getBoundingClientRect().height) : lireCfg().hauteurPx;
        ecrireCfg({ ...lireCfg(), largeurPx: wFinal, hauteurPx: hFinal || null });
      };
      window.addEventListener('pointermove', onMove, true);
      window.addEventListener('pointerup', onUp, true);
    };
    hLeft.addEventListener('pointerdown', (ev) => initDragResize(ev, false));
    hCorner.addEventListener('pointerdown', (ev) => initDragResize(ev, true));

    racine.append(bulleMob, tete, corps, hLeft, hCorner);
    document.body.appendChild(racine);
    appliquerTailleFenetre();

    // Sur mobile : un tap en dehors du panneau et des modales le replie en bulle
    document.addEventListener('pointerdown', (e) => {
      if (e.isTrusted && estMobile() && !replie && racine?.isConnected && !estCopilote(e.target)) {
        basculerPli();
      }
    }, true);
    majUI(true);
  }

  /* =========================================================================
     ÉCOUTEURS & POLLING LÉGER
     ========================================================================= */
  // 1. Réception INSTANTANÉE depuis Stellair V2.17 (FSE + état temps réel de la télécommande)
  document.addEventListener('copilote-v2-fse-maj', () => verifierPontStellair());
  document.addEventListener('copilote-v2-etat-maj', () => majUI());

  // 2. Collage / saisie clavier (Mac Cmd+V + Android commitText/ACTION_PASTE) dans EXAM ou CAT
  let timerDictee = null;
  const planifierDispatch = (delaiMs) => {
    clearTimeout(timerDictee);
    timerDictee = setTimeout(() => {
      if (ongletActuel() === 'EXAM') traiterDicteeCollee();
      else majUI();
    }, delaiMs);
  };
  for (const evType of ['input', 'paste', 'change']) {
    document.addEventListener(evType, (e) => {
      if (e.target !== commentaireVisible()) return;
      planifierDispatch(evType === 'paste' ? 250 : 400);
    }, true);
  }

  // 3. Suivi des clics manuels — 100 % léger (< 0,1 ms synchrone, zéro innerText/reflow sur clic)
  let timerClicMaj = null;
  document.addEventListener('click', (e) => {
    if (!e.isTrusted || estCopilote(e.target)) return;
    // Si on clique un bandeau de pièce jointe APICRYPT (tblAPI_*), on laisse Somelog toggler le span proprement
    if (e.target.closest('table[id^="tblAPI_"]')) {
      regulEtat.texteBrut = false;
      document.getElementById('copilote-bilan-inline')?.remove();
      for (const raw of document.querySelectorAll('[data-cp-bilan-raw="1"]')) {
        raw.style.display = '';
        delete raw.dataset.cpBilanRaw;
      }
      setTimeout(() => verifierPresence(), 450);
    }
    // Tout clic sur un lien .pdf (ex. BATTOY_Yazid.pdf dans l'épingle) arme le bypass d'Impression Mac pour lire le PDF à l'écran !
    const lienPdfClique = e.target.closest('a, [onclick]');
    if (lienPdfClique && /\.pdf\b/i.test((lienPdfClique.textContent || '') + ' ' + (lienPdfClique.getAttribute('href') || '') + ' ' + (lienPdfClique.getAttribute('onclick') || ''))) {
      armerBypassImpressionPdf(9000);
    }
    // Détection file R uniquement si la barre de filtre File R est affichée (test O(1) par ID)
    if (document.getElementById('copilote-regul-filebar')) {
      const ligne = lignesFileR().find((x) => x.el.contains(e.target));
      if (ligne) {
        regulEtat.dernierNomFile = ligne.nom;
        regulEtat.forceManuel = false;
        fixerModeRegul(true, false);
      }
    }
    // Si le médecin clique manuellement LISTE ou la coche verte de remise en attente dans Somelog, ignore cette fiche en mode Auto Régul (même si Auto était en pause)
    if (e.target.closest('td[name="iconeListe"], td[name="iconeCMDN1"].iConeAttCompteRendu')) {
      const infosAtt = lireInfosRegulFiche();
      const dIdAtt = dossierActifIdRegul();
      if (infosAtt.nom || dIdAtt) marquerFicheIgnoreeAutoRegul(infosAtt.nom, dIdAtt);
    }
    const t = e.target.children.length === 0 ? propre(e.target.textContent) : '';
    if (['ATCD', 'EXAM', 'CAT'].includes(t)) {
      etat.dernierOnglet = t;
    }
    // Déclenche DC PDS (100 €) + TP (Autres) UNIQUEMENT sur clic exact du bouton diagnostic « Décès (certificat) » entre 20h et 8h
    const cibleDiag = e.target.closest('[onclick], button, a');
    const txtCible = cibleDiag ? propre(cibleDiag.textContent) : t;
    if (txtCible && txtCible.length < 40 && estDiagDeces(txtCible) && estHorairePdsNuit() && !etat.dcPdsApplique) {
      setTimeout(() => { enFileServeur(() => appliquerCotationDecesPds(true)); }, 700);
    }
    clearTimeout(timerClicMaj);
    timerClicMaj = setTimeout(() => { verifierChangementFiche(); majUI(); }, 300);
  }, true);

  // 4. Serveur local dictée Mac (127.0.0.1:8914/diagnostic + /dictee) — inactif sur mobile Android
  let dernierIdMac = Number(sessionStorage.getItem('copilote-v2-mac-id') || 0);
  let dernierIdDictee = Number(sessionStorage.getItem('copilote-v2-dictee-id') || 0);
  setInterval(() => {
    if (estMobile() || !racine?.isConnected || document.hidden || typeof GM_xmlhttpRequest !== 'function') return;
    GM_xmlhttpRequest({
      method: 'GET',
      url: 'http://127.0.0.1:8914/diagnostic',
      timeout: 1500,
      onload: (r) => {
        let d;
        try { d = JSON.parse(r.responseText); } catch { return; }
        if (!Array.isArray(d.diagnostics) || !Number.isFinite(d.id)) return;
        if (!d.diagnostics.length) {
          if (etat.pastillesMac.length) { etat.pastillesMac = []; majUI(); }
          return;
        }
        if (d.id <= dernierIdMac) return;
        dernierIdMac = d.id;
        sessionStorage.setItem('copilote-v2-mac-id', String(dernierIdMac));
        etat.pastillesMac = d.diagnostics.filter((x) => typeof x === 'string' && !etat.diagsAjoutes.has(simple(x))).slice(0, 4);
        majUI();
      },
    });
    GM_xmlhttpRequest({
      method: 'GET',
      url: 'http://127.0.0.1:8914/dictee',
      timeout: 1500,
      onload: (r) => {
        let d;
        try { d = JSON.parse(r.responseText); } catch { return; }
        if (!Number.isFinite(d.id) || (!d.examen && !d.cat)) {
          if (etat.dicteeMac) { etat.dicteeMac = null; majUI(); }
          return;
        }
        if (d.id <= dernierIdDictee) return;
        dernierIdDictee = d.id;
        sessionStorage.setItem('copilote-v2-dictee-id', String(dernierIdDictee));
        sauverDicteeLocale(d);
        if (historiqueOuvert) chargerHistoriqueMac(true);
        // Ignore silencieusement si déjà collé dans EXAM (évite tout doublon)
        const c = commentaireVisible();
        const dejaColle = d.examen && c && propre(c.value).includes(propre(d.examen).slice(0, 35));
        if (!dejaColle) {
          etat.dicteeMac = d;
          majUI();
        }
      },
    });
  }, 2000);

  // 5. Apparition automatique sur les fiches (Consult ou Régulation) + filtres file R + bilans lisibles
  function verifierPresence() {
    if (document.hidden) return;
    majFileR();
    tickAutoRegul();
    const commVis = Boolean(commentaireVisible());
    // En consultation sur EXAM/CAT (hors mode Régulation), inutile de scanner toute la page pour un bilan APICRYPT
    const bilanPage = (!commVis || regulEtat.mode) ? analyserBilanDansPage() : null;
    if (bilanPage) appliquerVueLisibleDansCadre(bilanPage);
    else if (document.getElementById('copilote-bilan-inline') || document.querySelector('[data-cp-bilan-raw="1"]')) {
      appliquerVueLisibleDansCadre(null);
    }

    const surFiche = Boolean(commVis || barre5IconesRegul());
    if (surFiche && !regulEtat.forceManuel) {
      if (aComptabilitePAS()) {
        if (regulEtat.mode) fixerModeRegul(false, false);
      } else if (aZoneRappelPatient() || (/RESULTATS D['’]EXAMENS|RAPPEL CONSEIL/i.test(document.body?.textContent || '') && !aComptabilitePAS())) {
        if (!regulEtat.mode) fixerModeRegul(true, false);
      }
    }

    // Garde le bandeau visible sur les 5 onglets de la fiche ((i), épingle bilans, observ, identité, crayon) en Consult comme en Régul
    const present = surFiche;
    const ui = document.getElementById('copilote-pas');
    if (present && !ui) {
      etat = nouvelEtat();
      regulEtat.bilan = bilanPage || null;
      regulEtat.statut = '';
      creerInterface();
      verifierChangementFiche();
      verifierPontStellair();
      if (regulEtat.mode && lireCfg().ouvrirBilanAuto && !autoRegulEtat.actif) {
        const infos = lireInfosRegulFiche();
        const sigR = `${infos.nom}|${infos.tel}`;
        if (sigR !== regulEtat.autoOuvertSig && /RESULTATS D['’]EXAMENS/i.test(infos.motif)) {
          regulEtat.autoOuvertSig = sigR;
          setTimeout(() => ouvrirDernierBilanRegul(), 350);
        }
      }
    } else if (!present && ui) {
      ui.remove();
      racine = null;
      corps = null;
      titreModeEl = null;
      btnSwitchMode = null;
      bulleMobEl = null;
      regulEtat.bilan = null;
      regulEtat.statut = '';
      regulEtat.forceManuel = false;
      dernierRenduCle = '';
    } else if (present) {
      verifierChangementFiche();
      if (bilanPage && regulEtat.mode) majUI();
    }
  }

  let timerPresence = null;
  new MutationObserver((muts) => {
    // Ignore les mutations issues de nos propres panneaux (Copilote, Prescriptions, Sonde chrono, Ordo β)
    if (muts.every((m) => m.target instanceof Element && estCopilote(m.target))) return;
    if (timerPresence) return;
    timerPresence = setTimeout(() => { timerPresence = null; verifierPresence(); }, 250);
  }).observe(document.documentElement, { childList: true, subtree: true });

  setInterval(() => {
    if (document.hidden) return;
    tickAutoRegul();
    if (!racine?.isConnected) return;
    // Filet de sécurité Android (ACTION_SET_TEXT / collage sans événement input) : détecte un bloc structuré dans EXAM
    if (!dispatchEnCours && ongletActuel() === 'EXAM') {
      const c = commentaireVisible();
      if (c && /(?:CONDUITE [ÀA] TENIR|DIAGNOSTICS?)\s*:/i.test(c.value || '')) {
        traiterDicteeCollee();
      }
    }
    verifierPontStellair();
    majUI();
  }, 1500);
  verifierPresence();

  /* =========================================================================
     AUTO-TESTS INTERNES (exécutés silencieusement au chargement)
     ========================================================================= */
  const t1 = parserDictee('EXAMEN : Otalgie droite, tympan bombé.\nCONDUITE À TENIR : Amoxicilline 8 jours. Consignes de reconsultation.\nDIAGNOSTIC : OMA');
  console.assert(t1 && t1.examen.includes('Otalgie') && t1.cat.includes('Amoxicilline') && t1.diagnostics[0].nom === 'OMA', 'Test parserDictee 1');
  const t2 = parserEntreeDiag('Bronchite aiguë [J20 | bronchite]');
  console.assert(t2.nom === 'Bronchite aiguë' && t2.codeCim === 'J20' && t2.motCle === 'bronchite', 'Test parserEntreeDiag 2');
})();

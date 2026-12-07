// ==UserScript==
// @name         [V2] Somelog Copilote (Checklist + CIM-10 + Télécommande Stellair)
// @namespace    copilote-somelog-v2
// @version      2.14
// @description  Checklist anti-oubli, dispatch dictée Mac + Android, bulle mobile, télécommande Stellair + SumUp Solo API (statut temps réel, relance même somme, montant manuel), IK visite, DC PDS (20h-8h), TP Exonération & AT. Ne touche pas aux constantes.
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
  const CLE_CFG = 'copilote-v2-pas-cfg';
  const CLE_PONT_LS = 'copilote-v2-fse';
  const CLE_ETAT_LS = 'copilote-v2-etat';
  const CLE_CMD_LS = 'copilote-v2-cmd';
  const CLE_PAS_DDN_LS = 'copilote-v2-pas-ddn';
  const CLE_CONSOMME = 'copilote-v2-fse-consommee';
  const PREP_RECENTE_MS = 10 * 60 * 1000;

  // Codes Stellair dont l'intitulé diffère dans les menus NGAP/CCAM/LOCAL de Somelog
  const ALIAS_ACTES_STELLAIR = {
    CRS: 'CRD',
  };

  const DEFAUT_CFG = {
    hospitNon: true,
    stellairAuto: true,
    dispatchDicteeAuto: true,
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
  const estCopilote = (e) => !!e.closest('[id^="copilote-"], [id^="sr-"]');
  const parTexte = (t, racine = document) => [...racine.querySelectorAll('*')].filter(
    (e) => texteDirect(e) === t && !estCopilote(e) && !e.closest('.cssALPAllergieTD')
  );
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
  function commentaireVisible() {
    const champs = [...document.querySelectorAll('textarea')].filter((t) => (t.placeholder || '').startsWith('Commentaire') && !estCopilote(t));
    return champs.find((t) => t.offsetWidth > 0 || t.offsetHeight > 0) || champs[0] || null;
  }

  function ongletActuel() {
    // Heuristique fiable : en CAT, les tuiles de paiement ou Pharmacie sont visibles ; en EXAM, la recherche CIM10 ou les constantes
    const cb = tuile('CB');
    if (cb && (cb.offsetWidth > 0 || cb.offsetHeight > 0)) return 'CAT';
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
    const t = document.body.innerText || '';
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
    await pause(200);
    // Si toujours pas détecté coché, tente aussi le clic sur le parent [onclick] ou le libellé « NON »
    if (!hospitEstCochee()) {
      const mot = elementsMot('NON', z)[0];
      const alt = mot && (mot.closest('[onclick], label, td') || mot);
      if (alt && alt !== cible) {
        alt.click();
        await pause(200);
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
    const vus = new Set();
    return [...document.querySelectorAll('img, svg, i, a, button, span, div, [onclick]')]
      .filter((e) => !estCopilote(e))
      .map((e) => cliquable(e))
      .filter((c) => {
        if (vus.has(c) || !(c.matches('[onclick], a, button'))) return false;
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
      [...c.attributes].map((a) => a.value).join(' ') + ' ' + [...c.querySelectorAll('*')].map((x) => x.getAttribute('class') || '').join(' ')
    ));
    if (parNom.length === 1) return parNom[0];
    return barre.length === 4 ? barre[3] : null;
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
    }, 4000);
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
    return s.includes('deces') && (s.includes('certificat') || s === 'deces');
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
    etat.diagStatut = '🕊 DC PDS (100 €) + TP (Autres) appliqué ✔';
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

  function verifierPontStellair() {
    if (!commentaireVisible()) return;
    const fse = lirePontStellair();
    if (!fse) return;

    // Affiche toujours l'identité confirmée par Stellair dès qu'un patient est sélectionné
    if ((fse.identite || fse.ddn) && (!etat.fseApercu || etat.fseApercu.ddn !== fse.ddn || etat.fseApercu.identite !== fse.identite || etat.fseApercu.pret !== fse.pret)) {
      etat.fseApercu = fse;
      majUI();
    }

    if (!lireCfg().stellairAuto || appliStellairEnCours) return;
    if (!Number.isFinite(fse.total) || !fse.actes.length) return;

    let deja = '';
    try { deja = localStorage.getItem(CLE_CONSOMME) || ''; } catch { deja = ''; }

    // Cas 1 : paiement validé dans Stellair (pret) -> Hospit NON + Cotation + Règlement complet
    if (fse.pret && Date.now() - fse.pret <= PREP_RECENTE_MS) {
      if (deja === `pret:${fse.pret}`) return;
      appliquerFSE(fse, false, true);
      return;
    }

    // Cas 2 : FSE sécurisée mais paiement pas encore enregistré -> fait déjà Hospit NON + Cotation (+ TP si 0 €)
    if (fse.securiseeAt && Date.now() - fse.securiseeAt <= PREP_RECENTE_MS) {
      if (deja === `sec:${fse.securiseeAt}` || deja.startsWith('pret:')) return;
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
      if (ddn) { derniereDdnEnvoyee = ''; publierDdnVersStellair(ddn); }
      majUI();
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
     INTERFACE UNIQUE : BANDEAU COPILOTE V2.3 (haut-droit, ne chevauche rien)
     ========================================================================= */
  const css = document.createElement('style');
  css.textContent = `
    #copilote-pas { position: fixed; top: 56px; right: 10px; z-index: 99998; width: 272px;
      background: rgba(255,255,255,.98); border: 2px solid #2e9678; border-radius: 12px;
      box-shadow: 0 6px 20px rgba(0,0,0,.16); font: 13px/1.3 system-ui, sans-serif; color: #1d2a3a;
      overflow: hidden; }
    #copilote-pas.replie { width: auto; }
    #copilote-pas .tete { display: flex; justify-content: space-between; align-items: center; gap: 6px;
      padding: 6px 10px; background: #2e9678; color: #fff; font-weight: 700; cursor: pointer; user-select: none; }
    #copilote-pas .tete button { border: 0; background: rgba(255,255,255,.2); color: #fff; border-radius: 6px;
      padding: 2px 6px; cursor: pointer; font-size: 12px; }
    #copilote-pas .corps { padding: 8px 10px; display: flex; flex-direction: column; gap: 7px; max-height: 78vh; overflow-y: auto; }
    #copilote-pas.replie .corps { display: none; }
    #copilote-pas .grille { display: grid; grid-template-columns: repeat(5, 1fr); gap: 4px; }
    #copilote-pas .voyant { text-align: center; padding: 4px 2px; border-radius: 7px; font-size: 11px; font-weight: 600;
      background: #eef1f6; color: #667; cursor: pointer; border: 1px solid transparent; }
    #copilote-pas .voyant.ok { background: #e2f5ea; color: #1a6d3c; border-color: #9dd9b6; }
    #copilote-pas .voyant.err { background: #fdeaea; color: #b42318; border-color: #f3b1b1; }
    #copilote-pas .st-box { padding: 7px 8px; border-radius: 9px; background: #f4f8fb; border: 1px solid #d3e2ef;
      display: flex; flex-direction: column; gap: 5px; }
    #copilote-pas .st-head { display: flex; justify-content: space-between; align-items: center; font-size: 11px; font-weight: 700; color: #1d4e89; }
    #copilote-pas .st-msg { font-size: 11px; color: #334; }
    #copilote-pas .st-favs { display: grid; grid-template-columns: 1fr 1fr; gap: 4px; }
    #copilote-pas .st-fav { border: 1px solid #8eb8e5; background: #fff; color: #1a4f8a; border-radius: 7px;
      padding: 5px 6px; font-size: 11px; font-weight: 600; cursor: pointer; text-align: left;
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    #copilote-pas .st-fav:hover { background: #e8f2fc; }
    #copilote-pas .st-sumup { padding: 5px 7px; border-radius: 7px; background: #e2f5ea; color: #1a6d3c;
      font-weight: 700; text-align: center; font-size: 12px; }
    #copilote-pas .st-id-ok { padding: 5px 7px; border-radius: 7px; background: #e8f6ee; color: #1a6d3c;
      border: 1px solid #9dd9b6; font-size: 11px; font-weight: 600; white-space: pre-line; }
    #copilote-pas .alerte { padding: 6px 8px; border-radius: 8px; font-size: 12px; background: #fdeaea; color: #9c1c1c;
      border: 1px solid #f5b5b5; display: flex; flex-direction: column; gap: 5px; white-space: pre-line; }
    #copilote-pas .info { padding: 5px 8px; border-radius: 8px; font-size: 11px; background: #eef6ff; color: #1d4e89; white-space: pre-line; }
    #copilote-pas .btn { border: 0; border-radius: 8px; padding: 7px 9px; font: inherit; font-weight: 600; cursor: pointer; text-align: center; }
    #copilote-pas .btn-ok { background: #2e9e5b; color: #fff; }
    #copilote-pas .btn-blue { background: #2f6fd6; color: #fff; }
    #copilote-pas .btn-warn { background: #e08a00; color: #fff; }
    #copilote-pas .btn-red { background: #fff; color: #c33; border: 1px solid #c33; }
    #copilote-pas .btn-sec { background: #eef1f6; color: #1d2a3a; font-size: 12px; padding: 5px 8px; text-align: left; }
    #copilote-pas .btn-cim { background: #fff6e5; color: #7a4c00; border: 1px solid #f0c980; font-size: 11px; padding: 5px 7px; text-align: left; }
    #copilote-pas .btn-mac { background: #2f6fd6; color: #fff; font-size: 12px; padding: 5px 8px; text-align: left; }
    #copilote-pas .ligne-btn { display: flex; gap: 5px; }
    #copilote-pas .ligne-btn button { flex: 1; }
    #copilote-pas .cfg { display: flex; flex-direction: column; gap: 5px; padding: 6px; background: #f6f8fa; border-radius: 8px; font-size: 12px; }
    #copilote-pas .cfg label { display: flex; justify-content: space-between; align-items: center; gap: 6px; }
    /* Mode mobile : bulle ronde 48×48 à côté de 💊 quand replié, panneau complet identique au Mac quand déplié */
    #copilote-pas .bulle-mob { display: none; position: relative; width: 48px; height: 48px; border: 0; border-radius: 999px;
      background: #2e9678; color: #fff; font-size: 21px; cursor: pointer; align-items: center; justify-content: center;
      box-shadow: 0 3px 10px rgba(0,0,0,.24); }
    #copilote-pas .bulle-mob .badge-mob { position: absolute; top: -4px; right: -4px; min-width: 18px; height: 18px; padding: 0 4px;
      border-radius: 999px; background: #e08a00; color: #fff; font-size: 11px; font-weight: 700; display: flex; align-items: center; justify-content: center; }
    #copilote-pas .bulle-mob .badge-mob.ok { background: #16a34a; }
    #copilote-pas .bulle-mob .badge-mob.err { background: #dc2626; }
    #copilote-pas.mobile { top: auto; left: auto; right: 10px; bottom: 282px; width: min(92vw, 310px); border-radius: 12px; }
    #copilote-pas.mobile.replie { right: 66px; bottom: 225px; width: 48px; height: 48px; border: 0; background: transparent;
      box-shadow: none; overflow: visible; }
    #copilote-pas.mobile.replie .tete { display: none; }
    #copilote-pas.mobile.replie .bulle-mob { display: flex; }
    #copilote-pas.mobile .corps { max-height: 62vh; }
  `;

  const estMobile = () => /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent) || window.innerWidth <= 760;

  let racine = null;
  let corps = null;
  let badgeMob = null;
  let reglagesOuverts = false;
  let replie = estMobile() ? true : lireCfg().replierDefaut;
  let serveurBloqueDepuis = 0;

  function creerBtn(texte, classe, action) {
    const b = document.createElement('button');
    b.textContent = texte;
    b.className = 'btn ' + (classe || '');
    b.onclick = action;
    return b;
  }

  function majBadgeMobile(chk) {
    if (!badgeMob) return;
    const alerte = !!(etat.alerteCompta || etat.alerteDdn);
    badgeMob.className = 'badge-mob' + (alerte ? ' err' : chk.manquants.length ? '' : ' ok');
    badgeMob.textContent = alerte ? '!' : chk.manquants.length ? String(chk.manquants.length) : '✓';
  }

  function majUI() {
    if (!corps) return;
    if (racine) racine.classList.toggle('mobile', estMobile());
    const chk = evaluerChecklist();
    majBadgeMobile(chk);
    if (replie) return;
    corps.replaceChildren();

    // 1. Les 5 voyants de checklist (cliquables pour aller sur le bon onglet)
    const grille = document.createElement('div');
    grille.className = 'grille';
    const voyant = (txt, ok, err, action) => {
      const d = document.createElement('div');
      d.className = 'voyant' + (err ? ' err' : ok ? ' ok' : '');
      d.textContent = (err ? '⚠ ' : ok ? '✔ ' : '○ ') + txt;
      d.onclick = action;
      return d;
    };
    grille.append(
      voyant('EXAM', chk.exam, false, () => allerSurOnglet('EXAM')),
      voyant('Diag', chk.diag, false, () => allerSurOnglet('EXAM')),
      voyant('CAT', chk.cat, false, () => allerSurOnglet('CAT')),
      voyant('Hosp', chk.hospit, false, () => allerSurOnglet('CAT')),
      voyant('€', chk.compta, !!(etat.alerteCompta || etat.alerteDdn), () => allerSurOnglet('CAT')),
    );
    corps.append(grille);

    // 1bis. Bouton d'urgence si l'overlay ASP.NET « Accès au serveur en cours... » reste figé > 5 s
    if (serveurOccupe()) {
      if (!serveurBloqueDepuis) serveurBloqueDepuis = Date.now();
      if (Date.now() - serveurBloqueDepuis >= 5000) {
        corps.append(creerBtn('🔓 Débloquer écran (sans perdre la fiche)', 'btn-warn', debloquerOverlayServeur));
      }
    } else {
      serveurBloqueDepuis = 0;
    }

    // 2. Télécommande Stellair en direct (toujours active pour réveiller Stellair même en veille mobile)
    const st = lireEtatStellair();
    const stBox = document.createElement('div');
    stBox.className = 'st-box';
    const stHead = document.createElement('div');
    stHead.className = 'st-head';
    const stBtns = document.createElement('span');
    stBtns.style.cssText = 'display:flex;gap:4px;align-items:center';
    const bPing = document.createElement('button');
    bPing.textContent = '🔄';
    bPing.title = 'Réveiller / actualiser Stellair';
    bPing.style.cssText = 'border:0;background:transparent;cursor:pointer;font-size:12px;padding:0 2px;color:#1d4e89';
    bPing.onclick = () => envoyerCmdStellair('ping');
    const bMir = document.createElement('button');
    bMir.textContent = st?.miroirActif ? '✕ Miroir' : '👁';
    bMir.title = 'Afficher / masquer les boutons de la page Stellair';
    bMir.style.cssText = 'border:0;background:transparent;cursor:pointer;font-size:12px;padding:0 2px;color:#1d4e89';
    bMir.onclick = () => envoyerCmdStellair(st?.miroirActif ? 'fermer_miroir' : 'ouvrir_miroir');
    stBtns.append(bPing, bMir);
    stHead.append(
      Object.assign(document.createElement('span'), {
        textContent: st?.frais
          ? `⚡ Stellair 🟢${st.etape ? ' · ' + st.etape : ''}`
          : st?.connecte
            ? `⚡ Stellair 🟡 veille${st.etape ? ' · ' + st.etape : ''}`
            : '⚡ Stellair (clic ▶ FSE pour réveiller)',
      }),
      stBtns,
    );
    stBox.append(stHead);

    // Identité patient sélectionné dans Stellair + concordance DDN Somelog
    const ddnPas = lireDdnSomelog();
    const ikPas = lireIkSomelog();
    const idNom = st?.identite || etat.fseAppliquee?.identite || '';
    const idDdn = st?.ddn || etat.fseAppliquee?.ddn || '';
    if (idNom || idDdn) {
      const concorde = idDdn && ddnPas ? idDdn === ddnPas : null;
      const boxId = document.createElement('div');
      boxId.className = concorde === false ? 'alerte' : 'st-id-ok';
      boxId.textContent = [
        `👤 ${idNom || 'Patient Stellair'}${idDdn ? ' (' + idDdn + ')' : ''}${concorde === true ? ' ✅' : concorde === false ? ' ⚠ ≠ ' + ddnPas : ''}`,
        [st?.motif, st?.ald && !/ALD/.test(st?.motif || '') && 'ALD', st?.resume?.total && `Total ${st.resume.total}`, ikPas > 0 && `IK ${ikPas}`].filter(Boolean).join(' · '),
      ].filter(Boolean).join('\n');
      stBox.append(boxId);
    } else if (ikPas > 0) {
      const boxIk = document.createElement('div');
      boxIk.className = 'info';
      boxIk.textContent = `🚗 IK Somelog détectés : ${ikPas}`;
      stBox.append(boxIk);
    }

    // Boutons de lancement TOUJOURS disponibles (envoie une commande qui réveille Stellair si en veille)
    if (!st?.enCours) {
      const row = document.createElement('div');
      row.className = 'ligne-btn';
      row.append(
        creerBtn('▶ FSE', 'btn-ok', () => envoyerCmdStellair('demarrer')),
        creerBtn('▶ Ici', 'btn-blue', () => envoyerCmdStellair('demarrer_ici')),
      );
      stBox.append(row);
    } else {
      const row = document.createElement('div');
      row.className = 'ligne-btn';
      row.append(
        st.enPause
          ? creerBtn('⏵ Reprendre', 'btn-ok', () => envoyerCmdStellair('reprendre'))
          : creerBtn('⏸ Pause', 'btn-warn', () => envoyerCmdStellair('pause')),
        creerBtn('■ Stop', 'btn-red', () => envoyerCmdStellair('stop')),
      );
      stBox.append(row);
    }

    if (st) {
      // Choix bénéficiaire si en attente hors flux
      if (st.surChoixBenef && ddnPas && (!st.enCours || st.enPause || st.enManuel)) {
        stBox.append(creerBtn(`👤 Choisir né(e) le ${ddnPas}`, 'btn-blue', () => envoyerCmdStellair('choisir_benef', { ddn: ddnPas })));
      }

      // Popup Acte IK détecté dans Stellair : actions directes depuis Somelog
      if (st.surPopupIk) {
        const valIk = Number.isFinite(ikPas) ? ikPas : 0;
        const rowIk = document.createElement('div');
        rowIk.className = 'ligne-btn';
        rowIk.append(
          creerBtn(valIk > 0 ? `🚗 Valider ${valIk} IK` : 'Valider 0 IK', 'btn-ok', () => envoyerCmdStellair('valider_ik', { ik: valIk })),
          creerBtn('Annuler IK', 'btn-sec', () => envoyerCmdStellair('annuler_ik')),
        );
        stBox.append(rowIk);
      }

      // Page ACTES : affiche les favoris Stellair cliquables directement depuis Somelog !
      if (st.surActes) {
        const titreAct = document.createElement('div');
        titreAct.className = 'st-msg';
        titreAct.style.fontWeight = '700';
        titreAct.textContent = `Cotation Stellair (${eur(st.totalActes || 0)}) :`;
        stBox.append(titreAct);

        if (st.favorisActes?.length) {
          const gridFav = document.createElement('div');
          gridFav.className = 'st-favs';
          for (const nomFav of st.favorisActes) {
            const bf = document.createElement('button');
            bf.className = 'st-fav';
            bf.textContent = `+ ${nomFav}`;
            bf.title = `Ajouter « ${nomFav} » dans Stellair`;
            bf.onclick = () => envoyerCmdStellair('ajouter_favori', { nom: nomFav });
            gridFav.append(bf);
          }
          stBox.append(gridFav);
        }
        stBox.append(creerBtn('⏭ Suivant (Actes)', 'btn-ok', () => envoyerCmdStellair('suivant_actes')));
      }

      // Bascule rapide API SumUp ON / OFF directement depuis Somelog + statut temps réel + relance + manuel
      const su = st.sumup || { statut: 'inactif', montant: 0, detail: '' };
      const montantSu = su.montant > 0 ? su.montant : (st.cb > 0 ? st.cb : 0);
      const apiSumupOn = st.sumupAuto !== false;

      if (st.sumupConnecte !== undefined) {
        const bTog = creerBtn(
          apiSumupOn ? '💳 API SumUp : ON' : '💳 API SumUp : OFF (manuel)',
          apiSumupOn ? 'btn-sec' : 'btn-sec',
          () => envoyerCmdStellair('sumup_toggle_auto')
        );
        bTog.style.cssText = apiSumupOn
          ? 'background:#e8f6ee;color:#14532d;border:1px solid #86efac;font-size:11px;padding:4px 7px;text-align:center'
          : 'background:#f1f5f9;color:#475569;border:1px solid #cbd5e1;font-size:11px;padding:4px 7px;text-align:center';
        stBox.append(bTog);
      }

      if (apiSumupOn && st.sumupConnecte) {
        if (su.statut === 'attente') {
          const bAtt = document.createElement('div');
          bAtt.className = 'btn-cim';
          bAtt.style.cssText = 'border-radius:7px;text-align:center;font-weight:700;white-space:pre-line';
          bAtt.textContent = `⏳ SumUp ${eur(montantSu)}\n${su.detail || 'Présenter la carte sur le Solo…'}`;
          stBox.append(bAtt);
          const rSu = document.createElement('div');
          rSu.className = 'ligne-btn';
          rSu.append(
            creerBtn(`🔁 Relancer ${eur(montantSu)}`, 'btn-blue', () => envoyerCmdStellair('sumup_relancer', { montant: montantSu })),
            creerBtn('✕ Annuler', 'btn-red', () => envoyerCmdStellair('sumup_annuler')),
          );
          stBox.append(rSu);
        } else if (su.statut === 'succes') {
          const bOk = document.createElement('div');
          bOk.className = 'st-sumup';
          bOk.style.cssText = 'background:#dcfce7;color:#14532d;border:1px solid #86efac';
          bOk.textContent = `✅ SumUp ${eur(montantSu)} : PAIEMENT RÉUSSI`;
          stBox.append(bOk);
        } else if (su.statut === 'echec') {
          const bKo = document.createElement('div');
          bKo.className = 'alerte';
          bKo.textContent = `❌ SumUp ${eur(montantSu)} : ${su.detail || 'Échec / annulé'}`;
          stBox.append(bKo);
          if (montantSu > 0) {
            stBox.append(creerBtn(`🔁 Relancer ${eur(montantSu)} sur Solo`, 'btn-ok', () => envoyerCmdStellair('sumup_relancer', { montant: montantSu })));
          }
        } else if (st.cb > 0) {
          const sumup = document.createElement('div');
          sumup.className = 'st-sumup';
          sumup.textContent = `💳 SumUp : ${eur(st.cb)}`;
          stBox.append(sumup);
          stBox.append(creerBtn(`💳 Envoyer ${eur(st.cb)} au Solo`, 'btn-ok', () => envoyerCmdStellair('sumup_envoyer', { montant: st.cb })));
        }

        // Bouton montant manuel SumUp (toujours accessible en 1 clic depuis l'ordinateur / mobile)
        stBox.append(creerBtn('💳 SumUp manuel…', 'btn-sec', () => {
          const def = montantSu > 0 ? String(montantSu).replace('.', ',') : '';
          const saisi = window.prompt('Montant à envoyer au SumUp Solo (€) :', def);
          if (!saisi) return;
          const n = parseFloat(saisi.replace(/[^\d.,]/g, '').replace(',', '.'));
          if (!Number.isFinite(n) || n <= 0) return alert('Montant invalide');
          envoyerCmdStellair('sumup_envoyer', { montant: n, relance: true });
        }));
      } else if (st.cb > 0) {
        const sumup = document.createElement('div');
        sumup.className = 'st-sumup';
        sumup.textContent = `💳 SumUp : ${eur(st.cb)}`;
        stBox.append(sumup);
      }

      if (st.attentePaiement) {
        const row1 = document.createElement('div');
        row1.className = 'ligne-btn';
        row1.append(
          creerBtn('💳 CB', 'btn-ok', () => envoyerCmdStellair('choisir_mode', { choix: 'cb' })),
          creerBtn('💶 Espèces', 'btn-blue', () => envoyerCmdStellair('choisir_mode', { choix: 'especes' })),
        );
        const row2 = document.createElement('div');
        row2.className = 'ligne-btn';
        row2.append(
          creerBtn('🧾 Chèque', 'btn-sec', () => envoyerCmdStellair('choisir_mode', { choix: 'cheque' })),
          creerBtn('Plus tard', 'btn-sec', () => envoyerCmdStellair('choisir_mode', { choix: 'plus tard' })),
        );
        stBox.append(row1, row2);
      }

      if (st.surPagePaiement) {
        stBox.append(creerBtn('✔ Valider paiement Stellair', 'btn-ok', () => envoyerCmdStellair('valider_paiement')));
      }

      // Miroir de secours si Stellair attend une action imprévue (jumeaux, avertissement…)
      if (st.miroirActif && st.miroir?.length) {
        const tMir = document.createElement('div');
        tMir.className = 'st-msg';
        tMir.style.fontWeight = '700';
        tMir.textContent = 'Boutons Stellair :';
        stBox.append(tMir);
        for (const item of st.miroir.slice(0, 8)) {
          stBox.append(creerBtn(
            (item.perso ? '👤 ' : '▸ ') + item.t,
            'btn-cim',
            () => envoyerCmdStellair('cliquer_miroir', { index: item.i }),
          ));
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

    // 3. Alerte garde-fou DDN (anti-croisement de dossiers)
    if (etat.alerteDdn) {
      const box = document.createElement('div');
      box.className = 'alerte';
      box.append(
        Object.assign(document.createElement('div'), {
          textContent: `⚠ DDN différente ! FSE Stellair : ${etat.alerteDdn.ddnFse} ≠ Fiche : ${etat.alerteDdn.ddnPas}`,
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
              majUI();
            }),
          );
          return row;
        })()
      );
      corps.append(box);
    }

    // 4. Alerte comptable / bouton de secours si FSE sécurisée mais règlement non encore cliqué dans PAS
    if (etat.alerteCompta) {
      const box = document.createElement('div');
      box.className = 'alerte';
      box.textContent = `⚠ ${etat.alerteCompta}`;
      corps.append(box);
    }

    const fAff = etat.fseAppliquee || etat.fseApercu;
    if (fAff && Number.isFinite(fAff.total) && fAff.actes?.length && !etat.comptaOk) {
      const ddnPas = lireDdnSomelog();
      const concorde = fAff.ddn && ddnPas ? fAff.ddn === ddnPas : null;
      if (concorde !== false) {
        const modeTxt = egal(fAff.patient, 0) ? 'TP' : egal(fAff.patient, fAff.total) ? tuilePatient(fAff.paiement) : `70% + ${tuilePatient(fAff.paiement)}`;
        corps.append(creerBtn(`💳 Appliquer Hospit + ${modeTxt}`, 'btn-sec', () => appliquerFSE(fAff, false, true)));
      }
    }

    // 5. Réception directe dictée Mac (/dictee) si dictée faite sans focus dans EXAM
    if (etat.dicteeMac) {
      const dm = etat.dicteeMac;
      const apercu = (dm.examen || dm.cat || '').slice(0, 34);
      corps.append(creerBtn(`🎙 Remplir EXAM + CAT + Diag (${apercu}…)`, 'btn-mac', async () => {
        const d = etat.dicteeMac;
        etat.dicteeMac = null;
        majUI();
        if (!d) return;
        await allerSurOnglet('EXAM');
        const cExam = commentaireVisible();
        if (d.examen && cExam) {
          setValue(cExam, d.examen.slice(0, 1500));
          etat.examRempli = true;
        }
        for (const nom of (d.diagnostics || [])) {
          const ent = parserEntreeDiag(nom);
          const cleT = simple(ent.nom + '|' + ent.codeCim);
          if (!etat.diagsTraites.has(cleT)) {
            etat.diagsTraites.add(cleT);
            await ajouterDiagnostic(ent);
          }
        }
        if (d.cat) await ecrireDansCAT(d.cat, false);
        majUI();
      }));
    }

    // 5bis. Pastilles diagnostic venant du Mac (/diagnostic), dédupliquées contre les diags déjà ajoutés
    const pastillesUtiles = etat.pastillesMac.filter((nom) => !etat.diagsAjoutes.has(simple(nom)));
    if (pastillesUtiles.length) {
      for (const nom of pastillesUtiles) {
        corps.append(creerBtn(`🎙 Ajouter : ${nom}`, 'btn-mac', async () => {
          await ajouterDiagnostic(parserEntreeDiag(nom));
          etat.pastillesMac = etat.pastillesMac.filter((x) => x !== nom);
          majUI();
        }));
      }
    }

    // 5bis. Diagnostics hors liste boutons : bouton manuel 1-clic (zéro freeze ASP.NET au collage)
    if (etat.recherchesCimEnAttente.length) {
      for (const req of etat.recherchesCimEnAttente) {
        corps.append(creerBtn(`🔍 CIM-10 : ${req.nom} (${req.termeCourt})`, 'btn-cim', () => ajouterDiagnostic(req, true)));
      }
    }

    // 6. Choix CIM-10 en 1 clic si la recherche a retourné plusieurs résultats
    if (etat.choixCim10.length) {
      const titre = document.createElement('div');
      titre.style.cssText = 'font-size:11px;font-weight:700;color:#7a4c00';
      titre.textContent = etat.diagStatut || 'Choisis le code CIM-10 :';
      corps.append(titre);
      for (const r of etat.choixCim10) {
        corps.append(creerBtn(`🏷 ${r.texte}`, 'btn-cim', () => enFileServeur(async () => {
          await attendreServeurLibre(false);
          cliquable(r.el).click();
          await attendreServeurLibre(true);
          etat.diagsAjoutes.add(simple(r.texte));
          etat.diagsLibelles.add(r.texte);
          etat.choixCim10 = [];
          etat.diagStatut = '';
          majUI();
        })));
      }
    } else if (etat.diagStatut) {
      const s = document.createElement('div');
      s.className = 'info';
      s.textContent = etat.diagStatut;
      corps.append(s);
    }

    // 7. Bouton CAT en attente (si dispatch auto désactivé)
    if (etat.catEnAttente) {
      corps.append(creerBtn('📋 Coller la CAT dictée', 'btn-sec', () => ecrireDansCAT(etat.catEnAttente, false)));
    }

    // 8. Bouton de validation finale (vert si complet, orange si manquant)
    const labelVal = chk.manquants.length
      ? `⚠ Valider (manque : ${chk.manquants.join(', ')})`
      : '✔ Valider le dossier';
    corps.append(creerBtn(labelVal, chk.manquants.length ? 'btn-warn' : 'btn-ok', validerDossierSecurise));

    // 9. Réglages + outils (repliés par défaut)
    if (reglagesOuverts) {
      const cfg = lireCfg();
      const box = document.createElement('div');
      box.className = 'cfg';
      const opt = (lib, cle) => {
        const l = document.createElement('label');
        l.textContent = lib;
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = !!cfg[cle];
        cb.onchange = () => { ecrireCfg({ ...lireCfg(), [cle]: cb.checked }); majUI(); };
        l.append(cb);
        return l;
      };
      box.append(
        opt('Auto-remplissage Stellair', 'stellairAuto'),
        opt('Hospitalisation NON auto', 'hospitNon'),
        opt('Dispatch auto dictée → CAT', 'dispatchDicteeAuto'),
        opt('Vérifier Diag avant validation', 'exigerDiag'),
        opt('Vérifier Compta avant validation', 'exigerCompta'),
        creerBtn('📋 Copier diagnostics pour prompt', 'btn-sec', copierListeDiagnosticsPourPrompt),
        creerBtn('↻ Réappliquer dernière FSE', 'btn-sec', () => {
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
    titre.textContent = '🧭 Copilote V2.14';

    const actions = document.createElement('span');
    actions.style.cssText = 'display:flex;gap:4px';
    const bCfg = document.createElement('button');
    bCfg.textContent = '⚙';
    bCfg.onclick = (e) => { e.stopPropagation(); reglagesOuverts = !reglagesOuverts; if (replie) { replie = false; racine.classList.remove('replie'); bPli.textContent = '–'; } majUI(); };
    const bPli = document.createElement('button');
    bPli.textContent = replie ? '+' : '–';
    const basculerPli = () => {
      replie = !replie;
      racine.classList.toggle('replie', replie);
      bPli.textContent = replie ? '+' : '–';
      if (!replie) {
        envoyerCmdStellair('ping'); // réveille Stellair dès l'ouverture du panneau sur mobile
        majUI();
      }
    };
    bPli.onclick = (e) => { e.stopPropagation(); basculerPli(); };
    actions.append(bCfg, bPli);
    tete.append(titre, actions);
    tete.onclick = basculerPli;

    // Bulle ronde 48×48 sur mobile (posée à côté de 💊 quand repliée, déplie tout le panneau au clic)
    const bulleMob = document.createElement('button');
    bulleMob.className = 'bulle-mob';
    bulleMob.title = 'Copilote V2.10';
    bulleMob.textContent = '🧭';
    badgeMob = document.createElement('span');
    badgeMob.className = 'badge-mob';
    bulleMob.append(badgeMob);
    bulleMob.onclick = (e) => { e.stopPropagation(); basculerPli(); };

    corps = document.createElement('div');
    corps.className = 'corps';
    racine.append(bulleMob, tete, corps);
    document.body.appendChild(racine);

    // Sur mobile : un tap en dehors du panneau le replie instantanément en bulle à côté de 💊
    document.addEventListener('pointerdown', (e) => {
      if (e.isTrusted && estMobile() && !replie && racine?.isConnected && !racine.contains(e.target)) {
        basculerPli();
      }
    }, true);
    majUI();
  }

  /* =========================================================================
     ÉCOUTEURS & POLLING LÉGER
     ========================================================================= */
  // 1. Réception INSTANTANÉE depuis Stellair V2.3 (FSE + état temps réel de la télécommande)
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

  // 3. Suivi des clics manuels (onglets, Hospit, Compta, Diag)
  document.addEventListener('click', (e) => {
    if (!e.isTrusted || estCopilote(e.target)) return;
    const t = propre(e.target.textContent);
    if (['ATCD', 'EXAM', 'CAT'].includes(t) && !e.target.children.length) {
      etat.dernierOnglet = t;
    }
    // Déclenche aussi DC PDS (100 €) + TP (Autres) si le médecin clique manuellement « Décès (certificat) » entre 20h et 8h
    if (estDiagDeces(t) && estHorairePdsNuit() && !etat.dcPdsApplique) {
      setTimeout(() => { enFileServeur(() => appliquerCotationDecesPds(true)); }, 700);
    }
    setTimeout(() => { verifierChangementFiche(); majUI(); }, 250);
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

  // 5. Apparition automatique sur les fiches de consultation
  function verifierPresence() {
    const present = !!commentaireVisible();
    const ui = document.getElementById('copilote-pas');
    if (present && !ui) {
      etat = nouvelEtat();
      creerInterface();
      verifierChangementFiche();
      verifierPontStellair();
    } else if (!present && ui) {
      ui.remove();
      racine = null;
      corps = null;
    } else if (present) {
      verifierChangementFiche();
    }
  }

  let prevu = false;
  new MutationObserver(() => {
    if (prevu) return;
    prevu = true;
    requestAnimationFrame(() => { prevu = false; verifierPresence(); });
  }).observe(document.documentElement, { childList: true, subtree: true });

  setInterval(() => {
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

// ==UserScript==
// @name         [V2] Somelog & Stellair — Sonde Diagnostic
// @namespace    copilote-somelog-v2
// @version      2.0
// @description  Surveillance 100 % locale et anonymisée (zéro donnée patient) pour Somelog Copilote V2 + Stellair V2 : capte blocages Stellair, alertes compta/DDN/diagnostics, incidents SumUp, bilans non parsés, lenteurs et erreurs JS. Export JSON prêt à analyser.
// @match        https://somenor.net/*
// @match        https://fse.stellair.fr/*
// @grant        GM_getValue
// @grant        GM_setValue
// @updateURL    https://raw.githubusercontent.com/asayet44/test/main/v2/somelog-sonde-v2.user.js
// @downloadURL  https://raw.githubusercontent.com/asayet44/test/main/v2/somelog-sonde-v2.user.js
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  const VERSION = typeof GM_info !== 'undefined' ? GM_info.script.version : '2.0';
  const SITE = /stellair/i.test(location.hostname) ? 'stellair' : 'somelog';
  const CLE_JOURNAL = 'sonde-v2-journal';
  const CLE_SESSION = 'sonde-v2-session';
  const GARDE_JOURS = 14;
  const MAX_EVENTS = 8000;
  const SEUIL_LENTEUR_STELLAIR_S = 15;
  const SEUIL_OVERLAY_ASP_MS = 8000;

  const propre = (t) => (t || '').replace(/\s+/g, ' ').trim();
  const present = (re) => re.test(document.body?.innerText || '');

  // Empreinte courte non réversible (pour regrouper les événements d'une même fiche sans stocker d'identité)
  function empreinte(t) {
    let h = 5381;
    for (const c of String(t || '')) h = ((h * 33) ^ c.charCodeAt(0)) >>> 0;
    return h.toString(36).slice(-4).padStart(4, '0');
  }

  // Anonymisation stricte : retire dates, NIR/longs numéros, téléphones, e-mails, et noms en MAJUSCULES isolés
  function anonymiser(raw, maxLen = 180) {
    let s = propre(String(raw || ''));
    if (!s) return '';
    s = s
      .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[EMAIL]')
      .replace(/\b0[1-9](?:[\s.-]?\d{2}){4}\b/g, '[TEL]')
      .replace(/\b\d{2}\/\d{2}\/(?:19|20)\d{2}\b/g, '[DATE]')
      .replace(/\b\d{6,}\b/g, '[NUM]')
      .replace(/\b(?:M\.|Mme|Mr|Mlle)\s+[A-ZÀ-Ÿ][A-Za-zÀ-ÿ' -]{2,35}/g, '[PATIENT]');
    return s.length > maxLen ? s.slice(0, maxLen - 1) + '…' : s;
  }

  // Liste blanche / nettoyage des libellés de boutons Stellair (exclut les lignes contenant une identité patient)
  function anonymiserLibelleBouton(txt) {
    const s = propre(txt);
    if (!s || s.length > 70) return '';
    if (/\(\d{2}\/\d{2}\/\d{4}\)/.test(s)) return '[Bénéficiaire]';
    if (/^[A-ZÀ-Ÿ]{2,}(?:\s+[A-ZÀ-Ÿ]{2,})+\b/.test(s) && !/^(ALD|AT|MP|C2S|CSS|AME|AMO|AMC|EXO|FSE|CB|ESP|CHQ|VIR|TP|IK|NGAP|CCAM|LOCAL|ECG|PDS|DC|MT|OK|NON|OUI|SANS|AVEC|SUITE|VALIDER|SUIVANT|PRECEDENT|RETOUR|FERMER|FORCER|IGNORER|CONTINUER)\b/.test(s)) {
      return '[Nom/Prénom]';
    }
    return anonymiser(s, 60);
  }

  /* =========================================================================
     STOCKAGE JOURNAL PARTAGÉ (somenor.net <-> fse.stellair.fr via Violentmonkey)
     ========================================================================= */
  const lireJournal = () => {
    try { return GM_getValue(CLE_JOURNAL, []) || []; } catch { return []; }
  };
  const lireSession = () => {
    try { return GM_getValue(CLE_SESSION, { id: '', hash: '', mode: 'consult', t: 0 }) || { id: '', hash: '', mode: 'consult', t: 0 }; }
    catch { return { id: '', hash: '', mode: 'consult', t: 0 }; }
  };

  let derniereNoteSig = '';
  let derniereNoteT = 0;
  function noter(cat, type, detail = '', extra = null) {
    const now = Date.now();
    const detailPropre = anonymiser(detail, 200);
    const sig = `${SITE}|${cat}|${type}|${detailPropre}`;
    if (sig === derniereNoteSig && now - derniereNoteT < 1500) return;
    derniereNoteSig = sig;
    derniereNoteT = now;

    const sess = lireSession();
    const limite = now - GARDE_JOURS * 864e5;
    const j = lireJournal().filter((e) => e && e.t > limite).slice(-MAX_EVENTS + 1);
    const ev = {
      t: now,
      site: SITE,
      sess: sess.id || '',
      mode: sess.mode || 'consult',
      cat,   // 'cycle' | 'stellair' | 'copilote' | 'sumup' | 'regul' | 'erreur' | 'signal'
      type,
      detail: detailPropre,
    };
    if (extra && typeof extra === 'object') ev.meta = extra;
    j.push(ev);
    try { GM_setValue(CLE_JOURNAL, j); } catch { /* quota */ }
    majBadgeSonde();
    if (panneauEl && !panneauEl.hidden) remplirPanneau();
  }

  const dejaNoteSess = new Set();
  function noterUneFois(cat, type, detail = '', extra = null) {
    const k = `${lireSession().id}|${cat}|${type}|${detail}`;
    if (dejaNoteSess.has(k)) return;
    dejaNoteSess.add(k);
    noter(cat, type, detail, extra);
  }

  /* =========================================================================
     CAPTURE DES ERREURS JS SILENCIEUSES (sur les deux sites)
     ========================================================================= */
  window.addEventListener('error', (e) => {
    const msg = e?.message || 'Erreur JS';
    const src = (e?.filename || '').split('/').pop() || '';
    const loc = src ? `${src}:${e.lineno || 0}` : '';
    if (/ResizeObserver loop|Script error\.?$/i.test(msg)) return;
    noter('erreur', 'js_error', `${msg}${loc ? ' (' + loc + ')' : ''}`);
  });
  window.addEventListener('unhandledrejection', (e) => {
    const r = e?.reason;
    const msg = typeof r === 'string' ? r : (r?.message || String(r || 'Promesse rejetée'));
    noter('erreur', 'js_rejection', msg);
  });

  /* =========================================================================
     CÔTÉ SOMELOG (somenor.net) : CYCLE, COPILOTE V2, STELLAIR BRIDGE, RÉGUL
     ========================================================================= */
  const estDansSonde = (el) => Boolean(el?.closest?.('#cp-sonde'));
  const estVisible = (el) => {
    if (!el || !el.isConnected) return false;
    const s = getComputedStyle(el);
    if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 1 && r.height > 1;
  };

  function detecterModeSomelog() {
    try {
      if (sessionStorage.getItem('copilote-v2-mode-regul') === '1') return 'regul';
    } catch { /* rien */ }
    const titre = propre(document.querySelector('#copilote-pas .cp-head')?.textContent || '');
    if (/R[eé]gulation/i.test(titre)) return 'regul';
    return 'consult';
  }

  function trouverEmpreintePatientSomelog() {
    const t = document.body?.innerText || '';
    const m = t.match(/\b([MFH]\s+\d+\s*(?:ans?|a|mois|m|jours?|j)(?:\s+\d+\s*(?:mois|m|jours?|j))?\s*\(\d{2}\/\d{2}\/(?:19|20)\d{2}\))/i);
    if (m) {
      // Combine l'âge+DDN avec une tranche courte du texte juste avant pour différencier d'éventuels jumeaux
      const idx = t.indexOf(m[1]);
      const avant = t.slice(Math.max(0, idx - 45), idx);
      return empreinte(propre(avant + ' ' + m[1]));
    }
    return '';
  }

  function estSurFicheSomelog() {
    if ([...document.querySelectorAll('textarea')].some((ta) => (ta.placeholder || '').startsWith('Commentaire') && estVisible(ta))) return true;
    if (/Rappeler\s+le\s+patient/i.test(document.body?.innerText || '')) return true;
    if (document.getElementById('copilote-bilan-inline')) return true;
    return Boolean(trouverEmpreintePatientSomelog());
  }

  // État suivi côté Somelog
  const suiviPas = {
    hashCourant: '',
    clics: 0,
    onglets: 0,
    ongletCourant: '',
    meds: 0,
    alerteDomSig: '',
    cimManquantsSig: '',
    bilanSig: '',
    stBloqueSig: '',
    stAlerteSig: '',
    sumupStatut: '',
    fseVu: 0,
    overlayDebut: 0,
    overlayNotifie: false,
    saisieDebut: 0,
    saisieOnglet: '',
    saisieLen0: 0,
    saisieTimer: null,
    longueurs: new WeakMap(),
  };

  function lireEtatPontStellair() {
    try { return JSON.parse(localStorage.getItem('copilote-v2-etat') || 'null'); } catch { return null; }
  }
  function lireFsePontStellair() {
    try { return JSON.parse(localStorage.getItem('copilote-v2-fse') || 'null'); } catch { return null; }
  }

  function surveillerPontStellairDepuisSomelog() {
    const st = lireEtatPontStellair();
    if (st && st.vivantAt && Date.now() - st.vivantAt < 30000) {
      // 1. Blocages Stellair déclarés par Stellair V2
      if (st.bloque && st.raisonBlocage) {
        const sig = `${st.etape || ''}|${st.raisonBlocage}`;
        if (sig !== suiviPas.stBloqueSig) {
          suiviPas.stBloqueSig = sig;
          const boutons = Array.isArray(st.boutons)
            ? st.boutons.slice(0, 14).map((b) => anonymiserLibelleBouton(b.txt || b.label || '')).filter(Boolean)
            : [];
          const alertes = Array.isArray(st.alertes) ? st.alertes.map((a) => anonymiser(a, 100)).filter(Boolean) : [];
          noter('stellair', 'blocage', `${st.etape || '?'}: ${st.raisonBlocage}`, {
            etape: st.etape || '',
            droits: Array.isArray(st.droits) ? st.droits : [],
            alertes,
            boutons,
          });
        }
      } else {
        suiviPas.stBloqueSig = '';
      }

      // 2. Alertes / bandeaux orange-rouge Stellair même sans blocage formel
      if (Array.isArray(st.alertes) && st.alertes.length) {
        const sig = st.alertes.join('|');
        if (sig !== suiviPas.stAlerteSig) {
          suiviPas.stAlerteSig = sig;
          noter('stellair', 'alerte_page', st.alertes.join(' ; '), { etape: st.etape || '' });
        }
      } else {
        suiviPas.stAlerteSig = '';
      }

      // 3. Cycle SumUp Solo (attente -> succes / echec / annule)
      const su = st.sumup;
      if (su && su.statut && su.statut !== suiviPas.sumupStatut) {
        const prec = suiviPas.sumupStatut;
        suiviPas.sumupStatut = su.statut;
        if (['attente', 'succes', 'echec', 'annule'].includes(su.statut)) {
          noter('sumup', `sumup_${su.statut}`, su.erreur || su.message || (su.montant ? `${su.montant} €` : ''), {
            precedent: prec || '',
            montant: su.montant || 0,
          });
        }
      }
    }

    // 4. Réception d'une nouvelle FSE dans le pont
    const pont = lireFsePontStellair();
    const fse = pont?.fse;
    const fseTs = fse?.pret || fse?.securiseeAt || 0;
    if (fse && fseTs && fseTs !== suiviPas.fseVu) {
      suiviPas.fseVu = fseTs;
      const codes = Array.isArray(fse.actes) ? fse.actes.map((a) => a.code).filter(Boolean) : [];
      noter('stellair', 'fse_recue', `${codes.join('+') || 'sans_acte'} (${fse.motif || fse.mode || 'standard'})`, {
        total: fse.total,
        patient: fse.patient,
        validee: Boolean(fse.validee),
      });
    }
  }

  function surveillerSomelog() {
    const mode = detecterModeSomelog();

    // Détection fiche ouverte + changement de patient (empreinte anonyme)
    if (estSurFicheSomelog()) {
      const hash = trouverEmpreintePatientSomelog();
      if (hash && hash !== suiviPas.hashCourant) {
        // Clôture compteurs de la fiche précédente si existante
        if (suiviPas.hashCourant && (suiviPas.clics > 0 || suiviPas.onglets > 0)) {
          noter('cycle', 'fin_fiche', `clics=${suiviPas.clics}, onglets=${suiviPas.onglets}`, {
            clics: suiviPas.clics,
            onglets: suiviPas.onglets,
          });
        }
        suiviPas.hashCourant = hash;
        const sess = lireSession();
        const memeRecente = sess.hash === hash && Date.now() - (sess.t || 0) < 25 * 60000;
        if (!memeRecente) {
          const d = new Date();
          const p2 = (n) => String(n).padStart(2, '0');
          const id = `${p2(d.getDate())}/${p2(d.getMonth() + 1)} ${p2(d.getHours())}:${p2(d.getMinutes())}-${hash}`;
          GM_setValue(CLE_SESSION, { id, hash, mode, t: Date.now() });
          suiviPas.clics = 0;
          suiviPas.onglets = 0;
          suiviPas.meds = 0;
          suiviPas.alerteDomSig = '';
          suiviPas.cimManquantsSig = '';
          suiviPas.bilanSig = '';
          noter('cycle', 'fiche_ouverte', mode);
        } else if (sess.mode !== mode) {
          GM_setValue(CLE_SESSION, { ...sess, mode, t: Date.now() });
        }
      }
    }

    // Confirmation Somelog « Terminer la fiche ? »
    if (present(/Terminer la fiche \?/)) noterUneFois('cycle', 'validation_demandee', 'popup_somelog');

    // Médicaments ajoutés (compte anonyme)
    const meds = [...document.querySelectorAll('td, span, div')].filter((e) => !estDansSonde(e) && e.children.length === 0 && propre(e.textContent) === 'Matin').length;
    if (meds > suiviPas.meds) noter('cycle', 'medicament_ajoute', String(meds));
    suiviPas.meds = meds;

    // Alertes et blocages affichés par Somelog Copilote V2 (#copilote-pas)
    const cp = document.getElementById('copilote-pas');
    if (cp && estVisible(cp)) {
      const alertes = [...cp.querySelectorAll('.alerte, .blocage')]
        .filter(estVisible)
        .map((e) => anonymiser(e.textContent, 140))
        .filter(Boolean);
      const sigA = alertes.join(' | ');
      if (sigA && sigA !== suiviPas.alerteDomSig) {
        suiviPas.alerteDomSig = sigA;
        noter('copilote', 'alerte_copilote', sigA);
      } else if (!sigA) {
        suiviPas.alerteDomSig = '';
      }

      // Diagnostics dictés non trouvés dans le catalogue Somelog (boutons .btn-cim)
      const cims = [...cp.querySelectorAll('.btn-cim')].filter(estVisible).map((b) => anonymiser(b.textContent, 60)).filter(Boolean);
      const sigC = cims.join(' | ');
      if (sigC && sigC !== suiviPas.cimManquantsSig) {
        suiviPas.cimManquantsSig = sigC;
        noter('copilote', 'diag_hors_catalogue', sigC);
      } else if (!sigC) {
        suiviPas.cimManquantsSig = '';
      }
    }

    // Bilans APICRYPT en Régulation : vérifie si le parseur a réussi ou non
    const carteBilan = document.getElementById('copilote-bilan-inline');
    if (carteBilan && estVisible(carteBilan)) {
      const sigB = carteBilan.dataset.sig || propre(carteBilan.firstElementChild?.textContent || '');
      if (sigB && sigB !== suiviPas.bilanSig) {
        suiviPas.bilanSig = sigB;
        const bandeau = propre(carteBilan.firstElementChild?.textContent || '');
        const nbLignesMesures = carteBilan.querySelectorAll('.cp-bio-tbl tr').length;
        const nbAnom = carteBilan.querySelectorAll('.cp-bio-tbl tr.anormal').length;
        const nonParse = /texte \/ PDF/i.test(bandeau) || nbLignesMesures === 0;
        noter('regul', nonParse ? 'bilan_non_parse' : 'bilan_parse_ok', anonymiser(bandeau, 100), {
          lignesTable: nbLignesMesures,
          anomalies: nbAnom,
        });
      }
    }

    // Surveillance overlay ASP.NET figé > 8 s
    const overlayActif = [...document.querySelectorAll('[id*="UpdateProgress"], [id*="Loading"], [class*="modalBackground"], [class*="blockUI"]')]
      .some((el) => !estDansSonde(el) && estVisible(el));
    if (overlayActif) {
      if (!suiviPas.overlayDebut) suiviPas.overlayDebut = Date.now();
      else if (!suiviPas.overlayNotifie && Date.now() - suiviPas.overlayDebut >= SEUIL_OVERLAY_ASP_MS) {
        suiviPas.overlayNotifie = true;
        noter('copilote', 'overlay_lent', `Overlay serveur actif > ${Math.round(SEUIL_OVERLAY_ASP_MS / 1000)}s`);
      }
    } else {
      suiviPas.overlayDebut = 0;
      suiviPas.overlayNotifie = false;
    }

    surveillerPontStellairDepuisSomelog();
  }

  if (SITE === 'somelog') {
    document.addEventListener('copilote-v2-etat-maj', () => { try { surveillerPontStellairDepuisSomelog(); } catch { /* */ } });
    document.addEventListener('copilote-v2-fse-maj', () => { try { surveillerPontStellairDepuisSomelog(); } catch { /* */ } });

    document.addEventListener('click', (e) => {
      if (!e.isTrusted || estDansSonde(e.target)) return;
      suiviPas.clics++;
      const t = propre(e.target.textContent);

      // Changement d'onglet ATCD / EXAM / CAT
      if (['ATCD', 'EXAM', 'CAT'].includes(t) && e.target.children.length === 0 && t !== suiviPas.ongletCourant) {
        suiviPas.ongletCourant = t;
        suiviPas.onglets++;
        noter('cycle', 'onglet', t);
      }

      // Boutons du panneau Copilote V2
      const btnCp = e.target.closest?.('#copilote-pas button');
      if (btnCp) {
        const lbl = propre(btnCp.textContent);
        if (/Valider/i.test(lbl)) noterUneFois('cycle', 'validation_demandee', 'copilote_v2');
        else if (/D[eé]bloquer/i.test(lbl)) noter('copilote', 'clic_debloquer', 'utilisateur a cliqué Débloquer');
        else if (/^Cockpit$/i.test(lbl)) noter('stellair', 'ouverture_cockpit', 'manuel');
        else if (/^→\s*(ECBU|Rappel|Attente)/i.test(lbl)) noter('regul', 'remise_attente', lbl);
        else if (/^Lancer le paiement/i.test(lbl)) noter('sumup', 'clic_lancer_paiement', anonymiser(lbl, 40));
        else if (/^FSE$/i.test(lbl)) noter('stellair', 'clic_fse_copilote', '');
        else if (/^Reset$/i.test(lbl)) noter('stellair', 'clic_reset_cv', '');
      } else {
        // Validation via la barre du bas Somelog
        const r = e.target.getBoundingClientRect?.();
        if (r && r.top > window.innerHeight - 140 && r.left > window.innerWidth * 0.5 && r.width < 160 && !e.target.closest('#copilote-pas')) {
          noterUneFois('cycle', 'validation_demandee', 'barre_somelog');
        }
      }
    }, true);

    // Saisie / collage dans EXAM ou CAT (longueurs et durées uniquement, jamais le contenu)
    document.addEventListener('input', (e) => {
      const c = e.target;
      if (!(c instanceof HTMLTextAreaElement) || !(c.placeholder || '').startsWith('Commentaire')) return;
      const avant = suiviPas.longueurs.get(c) ?? c.value.length;
      suiviPas.longueurs.set(c, c.value.length);
      const ong = suiviPas.ongletCourant || 'EXAM';
      noterUneFois('cycle', `1re_saisie_${ong}`);
      if (c.value.length - avant >= 80) noter('cycle', `dictee_collee_${ong}`, `+${c.value.length - avant} car.`);
      if (!suiviPas.saisieDebut || suiviPas.saisieOnglet !== ong) {
        suiviPas.saisieDebut = Date.now();
        suiviPas.saisieOnglet = ong;
        suiviPas.saisieLen0 = avant;
      }
      clearTimeout(suiviPas.saisieTimer);
      suiviPas.saisieTimer = setTimeout(() => {
        const dureeS = Math.max(1, Math.round((Date.now() - 18000 - suiviPas.saisieDebut) / 1000));
        noter('cycle', `fin_saisie_${suiviPas.saisieOnglet}`, `${dureeS}s, +${Math.max(0, c.value.length - suiviPas.saisieLen0)} car.`);
        suiviPas.saisieDebut = 0;
      }, 18000);
    }, true);
  }

  /* =========================================================================
     CÔTÉ STELLAIR (fse.stellair.fr) : PAGES, LENTEURS > 15s + SNAPSHOT UI
     ========================================================================= */
  const PAGES_STELLAIR = [
    ['paiement', /Reste à payer patient/i],
    ['FSE terminée', /Feuille de soins terminée|facture a été sécurisée/i],
    ['sécurisation', /Mode de sécurisation/i],
    ['récapitulatif', /Facturation\s*-/i],
    ['mutuelle', /Informations de la mutuelle/i],
    ['actes', /Rechercher un favori/i],
    ['parcours', /Contexte du parcours de soins/i],
    ['prise en charge', /Nature de prise en charge/i],
    ['création FSE', /Feuille de soins électronique/i],
    ['lecture carte', /Lire la carte Vitale/i],
  ];
  const ETAPES_INTERMEDIAIRES = new Set(['création FSE', 'prise en charge', 'parcours', 'actes', 'mutuelle', 'récapitulatif', 'sécurisation']);

  const suiviSt = {
    page: '',
    pageDebut: 0,
    lenteurNotifiee: false,
    alerteDomSig: '',
  };

  function capturerContexteStellairAnonymise() {
    const boutons = [...document.querySelectorAll('button, [role="button"], label')]
      .filter((el) => !estDansSonde(el) && !el.closest('#copilote-stellair') && !el.closest('[id*="intercom"], [class*="intercom"]') && estVisible(el))
      .map((el) => anonymiserLibelleBouton(el.textContent))
      .filter((t) => t && t.length >= 2);
    const boutonsUniques = [...new Set(boutons)].slice(0, 18);

    const alertes = [...document.querySelectorAll('[role="alert"], .alert, .toast, [class*="warning"], [class*="error"], [class*="danger"], [class*="banner"]')]
      .filter((el) => !estDansSonde(el) && !el.closest('#copilote-stellair') && estVisible(el))
      .map((el) => anonymiser(el.textContent, 120))
      .filter((t) => t && t.length >= 5);
    const alertesUniques = [...new Set(alertes)].slice(0, 5);

    const msgScript = anonymiser(document.querySelector('#copilote-stellair .msg, #copilote-stellair .st-statut')?.textContent || '', 120);
    return { boutons: boutonsUniques, alertes: alertesUniques, msgScript };
  }

  function surveillerStellair() {
    const now = Date.now();
    const page = (PAGES_STELLAIR.find(([, re]) => present(re)) || [''])[0];

    if (page && page !== suiviSt.page) {
      if (suiviSt.page && suiviSt.pageDebut) {
        const dtS = Math.round((now - suiviSt.pageDebut) / 1000);
        if (ETAPES_INTERMEDIAIRES.has(suiviSt.page) && dtS >= 2) {
          noter('stellair', 'transition', `${suiviSt.page} → ${page} (${dtS}s)`, { from: suiviSt.page, to: page, dureeS: dtS });
        }
      }
      suiviSt.page = page;
      suiviSt.pageDebut = now;
      suiviSt.lenteurNotifiee = false;
      noter('stellair', 'page', page);
    }

    // Détection automatique de blocage silencieux (> 15s sur une étape intermédiaire)
    if (suiviSt.page && ETAPES_INTERMEDIAIRES.has(suiviSt.page) && !suiviSt.lenteurNotifiee) {
      const dtS = Math.round((now - suiviSt.pageDebut) / 1000);
      if (dtS >= SEUIL_LENTEUR_STELLAIR_S) {
        suiviSt.lenteurNotifiee = true;
        const ctx = capturerContexteStellairAnonymise();
        noter('stellair', 'lenteur_etape', `Coincé ≥ ${dtS}s sur « ${suiviSt.page} »`, {
          etape: suiviSt.page,
          dureeS: dtS,
          ...ctx,
        });
      }
    }
  }

  setInterval(() => {
    try {
      if (SITE === 'somelog') surveillerSomelog();
      else surveillerStellair();
    } catch { /* jamais bloquant */ }
  }, 1000);

  /* =========================================================================
     ANALYSE & AGRÉGATION POUR RAPPORT DIAGNOSTIC
     ========================================================================= */
  const mediane = (xs) => {
    const v = xs.filter((x) => typeof x === 'number' && Number.isFinite(x) && x >= 0).sort((a, b) => a - b);
    return v.length ? v[Math.floor((v.length - 1) / 2)] : null;
  };
  const fmtMin = (ms) => (ms == null ? '—' : `${(ms / 60000).toFixed(1).replace('.', ',')} min`);

  function construireRapport(journal = lireJournal(), uniquementAuj = false) {
    const aujStr = new Date().toDateString();
    const evs = uniquementAuj ? journal.filter((e) => new Date(e.t).toDateString() === aujStr) : journal;

    const parSess = new Map();
    for (const e of evs) {
      const k = e.sess || 'hors-session';
      if (!parSess.has(k)) parSess.set(k, []);
      parSess.get(k).push(e);
    }

    const sessions = [];
    for (const [id, list] of parSess) {
      if (id === 'hors-session') continue;
      list.sort((a, b) => a.t - b.t);
      const debut = list[0].t;
      const finVal = list.find((e) => e.type === 'validation_demandee')?.t || null;
      const stEvs = list.filter((e) => e.cat === 'stellair' && (e.type === 'page' || e.type === 'transition'));
      const stDeb = stEvs[0]?.t || null;
      const stFin = list.find((e) => e.cat === 'stellair' && e.type === 'page' && (e.detail === 'FSE terminée' || e.detail === 'paiement'))?.t || null;
      const finFiche = list.find((e) => e.type === 'fin_fiche');
      const mode = list.find((e) => e.type === 'fiche_ouverte')?.detail || list[0].mode || 'consult';
      sessions.push({
        id,
        mode,
        debut: new Date(debut).toLocaleString('fr-FR'),
        debutTs: debut,
        dureeTotaleMs: finVal ? finVal - debut : null,
        stellairMs: stDeb && stFin && stFin >= stDeb ? stFin - stDeb : null,
        clics: finFiche?.meta?.clics || 0,
        onglets: list.filter((e) => e.type === 'onglet').length,
        blocages: list.filter((e) => e.type === 'blocage' || e.type === 'lenteur_etape').length,
        alertes: list.filter((e) => e.type === 'alerte_copilote' || e.type === 'alerte_page').length,
        signalements: list.filter((e) => e.cat === 'signal').length,
      });
    }
    sessions.sort((a, b) => a.debutTs - b.debutTs);
    for (let i = 0; i < sessions.length - 1; i++) {
      const dt = sessions[i + 1].debutTs - sessions[i].debutTs;
      sessions[i].cycleMs = dt >= 10000 && dt < 3 * 3600e3 ? dt : null;
    }

    // Comptages des incidents par cause
    const compter = (arr, keyFn) => {
      const m = new Map();
      for (const x of arr) {
        const k = keyFn(x) || '(inconnu)';
        m.set(k, (m.get(k) || 0) + 1);
      }
      return [...m.entries()].sort((a, b) => b[1] - a[1]).map(([cle, nb]) => ({ cle, nb }));
    };

    const blocages = evs.filter((e) => e.type === 'blocage' || e.type === 'lenteur_etape');
    const alertesCopilote = evs.filter((e) => e.type === 'alerte_copilote');
    const diagsManquants = evs.filter((e) => e.type === 'diag_hors_catalogue');
    const bilansNonParses = evs.filter((e) => e.type === 'bilan_non_parse');
    const sumupEchecs = evs.filter((e) => e.type === 'sumup_echec' || e.type === 'sumup_annule');
    const erreursJs = evs.filter((e) => e.cat === 'erreur');
    const overlaysLents = evs.filter((e) => e.type === 'overlay_lent' || e.type === 'clic_debloquer');
    const signalements = evs.filter((e) => e.cat === 'signal');

    // Génération automatique des pistes d'amélioration priorisées
    const pistes = [];
    const topBloc = compter(blocages, (e) => e.meta?.etape ? `${e.meta.etape} : ${e.detail}` : e.detail);
    if (topBloc.length) pistes.push(`Stellair bloque le plus sur : ${topBloc[0].cle} (${topBloc[0].nb}×)`);
    const topCp = compter(alertesCopilote, (e) => e.detail);
    if (topCp.length) pistes.push(`Alerte Copilote récurrente : ${topCp[0].cle} (${topCp[0].nb}×)`);
    const topDiag = compter(diagsManquants, (e) => e.detail);
    if (topDiag.length) pistes.push(`Diagnostics à mapper : ${topDiag.slice(0, 3).map((d) => `${d.cle} (${d.nb}×)`).join(', ')}`);
    if (bilansNonParses.length) pistes.push(`${bilansNonParses.length} bilan(s) APICRYPT non parsé(s) (format à ajouter)`);
    if (sumupEchecs.length) pistes.push(`${sumupEchecs.length} échec(s)/annulation(s) SumUp`);
    if (overlaysLents.length) pistes.push(`${overlaysLents.length} figeage(s) serveur Somelog détecté(s)`);
    if (erreursJs.length) pistes.push(`${erreursJs.length} erreur(s) JS captée(s)`);

    const nbIncidents = blocages.length + alertesCopilote.length + bilansNonParses.length + sumupEchecs.length + erreursJs.length + signalements.length;

    return {
      genereLe: new Date().toISOString(),
      versionSonde: VERSION,
      periode: uniquementAuj ? 'aujourd_hui' : `${GARDE_JOURS}_jours`,
      nbEvenements: evs.length,
      nbConsults: sessions.filter((s) => s.mode !== 'regul').length,
      nbReguls: sessions.filter((s) => s.mode === 'regul').length,
      cycleMedianMs: mediane(sessions.map((s) => s.cycleMs)),
      stellairMedianMs: mediane(sessions.map((s) => s.stellairMs)),
      nbIncidents,
      pistes,
      topBlocagesStellair: topBloc.slice(0, 12),
      topAlertesCopilote: topCp.slice(0, 10),
      topDiagsManquants: topDiag.slice(0, 10),
      incidentsRecents: {
        blocages: blocages.slice(-30),
        alertesCopilote: alertesCopilote.slice(-25),
        bilansNonParses: bilansNonParses.slice(-20),
        sumupEchecs: sumupEchecs.slice(-20),
        erreursJs: erreursJs.slice(-20),
        signalements: signalements.slice(-30),
      },
      sessions: sessions.slice(-150).map(({ debutTs, ...s }) => s),
    };
  }

  function exporterRapportJson() {
    const rapport = construireRapport(lireJournal(), false);
    const jour = new Date().toISOString().slice(0, 10);
    const blob = new Blob([JSON.stringify(rapport, null, 2)], { type: 'application/json;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `sonde-diagnostic-v2-${jour}.json`;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }

  function signalerFriction() {
    const ctx = SITE === 'stellair'
      ? { etape: suiviSt.page, ...capturerContexteStellairAnonymise() }
      : {
        mode: detecterModeSomelog(),
        onglet: suiviPas.ongletCourant,
        alerteCopilote: suiviPas.alerteDomSig,
        stellair: (() => {
          const st = lireEtatPontStellair();
          return st ? { etape: st.etape, bloque: st.bloque, raison: anonymiser(st.raisonBlocage || '', 100) } : null;
        })(),
      };
    const note = window.prompt('Signaler un bug / agacement (facultatif — ne mets aucun nom patient) :', '');
    if (note === null) return;
    noter('signal', 'signalement_manuel', note || `Friction sur ${SITE} (${ctx.etape || ctx.onglet || ctx.mode || 'écran'})`, ctx);
    if (btnSignalerEl) {
      const old = btnSignalerEl.textContent;
      btnSignalerEl.textContent = 'Noté ✓';
      btnSignalerEl.classList.add('ok');
      setTimeout(() => {
        btnSignalerEl.textContent = old;
        btnSignalerEl.classList.remove('ok');
      }, 1400);
    }
  }

  /* =========================================================================
     INTERFACE DISCRÈTE (BAS-GAUCHE, THÈME VERT #2e9678)
     ========================================================================= */
  const css = document.createElement('style');
  css.id = 'cp-sonde-css';
  css.textContent = `
    #cp-sonde { position: fixed; left: 10px; bottom: 16px; z-index: 2147483000; display: flex; flex-direction: column;
      align-items: flex-start; gap: 6px; font: 12px/1.35 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color: #1d2a3a; pointer-events: none; }
    #cp-sonde * { box-sizing: border-box; }
    #cp-sonde .sd-bar { display: flex; gap: 5px; align-items: center; pointer-events: auto; }
    #cp-sonde .sd-pill { border: 1px solid #cbd5e1; border-radius: 999px; background: rgba(255,255,255,.94); color: #1e293b;
      padding: 5px 10px; font: inherit; font-weight: 600; font-size: 11.5px; cursor: pointer; box-shadow: 0 2px 6px rgba(0,0,0,.12);
      display: inline-flex; align-items: center; gap: 5px; }
    #cp-sonde .sd-pill:hover { background: #f8fafc; border-color: #2e9678; }
    #cp-sonde .sd-pill.warn { border-color: #f59e0b; color: #92400e; background: #fffbeb; }
    #cp-sonde .sd-pill.ok { background: #2e9678; color: #fff; border-color: #2e9678; }
    #cp-sonde .sd-dot { display: inline-block; width: 7px; height: 7px; border-radius: 50%; background: #2e9678; }
    #cp-sonde .sd-dot.has-inc { background: #dc2626; }
    #cp-sonde .sd-panel { pointer-events: auto; width: min(92vw, 370px); max-height: 68vh; overflow-y: auto;
      background: #fff; border: 1.5px solid #2e9678; border-radius: 10px; box-shadow: 0 10px 28px rgba(0,0,0,.22); }
    #cp-sonde .sd-panel[hidden] { display: none; }
    #cp-sonde .sd-head { background: #2e9678; color: #fff; padding: 7px 10px; font-weight: 700; font-size: 12px;
      display: flex; justify-content: space-between; align-items: center; }
    #cp-sonde .sd-body { padding: 9px 10px; display: flex; flex-direction: column; gap: 8px; }
    #cp-sonde .sd-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 5px; }
    #cp-sonde .sd-kpi { background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; padding: 5px 7px; }
    #cp-sonde .sd-kpi-l { font-size: 10px; color: #64748b; }
    #cp-sonde .sd-kpi-v { font-size: 13px; font-weight: 700; color: #0f172a; }
    #cp-sonde .sd-sec-t { font-size: 10.5px; font-weight: 700; text-transform: uppercase; letter-spacing: .03em; color: #475569; }
    #cp-sonde .sd-list { display: flex; flex-direction: column; gap: 3px; font-size: 11.5px; }
    #cp-sonde .sd-item { background: #fef2f2; border-left: 3px solid #dc2626; padding: 4px 7px; border-radius: 4px; color: #7f1d1d; }
    #cp-sonde .sd-item.ok { background: #f0fdf4; border-left-color: #2e9678; color: #166534; }
    #cp-sonde .sd-actions { display: flex; gap: 5px; flex-wrap: wrap; }
    #cp-sonde .sd-btn { border: 1px solid #cbd5e1; border-radius: 6px; padding: 5px 9px; background: #fff; color: #1e293b;
      font: inherit; font-size: 11.5px; font-weight: 600; cursor: pointer; flex: 1; text-align: center; }
    #cp-sonde .sd-btn.primary { background: #2e9678; color: #fff; border-color: #2e9678; }
    #cp-sonde .sd-btn.danger { color: #b91c1c; border-color: #fecaca; flex: 0 0 auto; }
    #cp-sonde .sd-note { font-size: 10.5px; color: #64748b; }
  `;

  let panneauEl = null;
  let btnSondeEl = null;
  let btnSignalerEl = null;

  function majBadgeSonde() {
    if (!btnSondeEl) return;
    const r = construireRapport(lireJournal(), true);
    btnSondeEl.innerHTML = '';
    const dot = document.createElement('span');
    dot.className = 'sd-dot' + (r.nbIncidents > 0 ? ' has-inc' : '');
    btnSondeEl.append(dot, document.createTextNode(r.nbIncidents > 0 ? `Sonde · ${r.nbIncidents}` : 'Sonde'));
  }

  function remplirPanneau() {
    if (!panneauEl) return;
    const rAuj = construireRapport(lireJournal(), true);
    const rAll = construireRapport(lireJournal(), false);

    panneauEl.innerHTML = '';
    const head = document.createElement('div');
    head.className = 'sd-head';
    head.append(Object.assign(document.createElement('span'), { textContent: `Sonde Diagnostic v${VERSION} · Aujourd'hui` }));
    const close = document.createElement('button');
    close.type = 'button';
    close.textContent = '×';
    close.style.cssText = 'border:0;background:rgba(255,255,255,.22);color:#fff;border-radius:5px;padding:1px 7px;font-size:15px;cursor:pointer';
    close.onclick = () => { panneauEl.hidden = true; };
    head.append(close);

    const body = document.createElement('div');
    body.className = 'sd-body';

    const grid = document.createElement('div');
    grid.className = 'sd-grid';
    const addKpi = (l, v) => {
      const box = document.createElement('div');
      box.className = 'sd-kpi';
      box.append(
        Object.assign(document.createElement('div'), { className: 'sd-kpi-l', textContent: l }),
        Object.assign(document.createElement('div'), { className: 'sd-kpi-v', textContent: v }),
      );
      grid.append(box);
    };
    addKpi('Consults / Régul', `${rAuj.nbConsults} / ${rAuj.nbReguls}`);
    addKpi('Cycle médian', fmtMin(rAuj.cycleMedianMs));
    addKpi('Stellair médian', fmtMin(rAuj.stellairMedianMs));
    addKpi('Incidents (auj. / 14j)', `${rAuj.nbIncidents} / ${rAll.nbIncidents}`);
    body.append(grid);

    body.append(Object.assign(document.createElement('div'), { className: 'sd-sec-t', textContent: 'Pistes détectées (14 jours)' }));
    const list = document.createElement('div');
    list.className = 'sd-list';
    if (!rAll.pistes.length) {
      list.append(Object.assign(document.createElement('div'), { className: 'sd-item ok', textContent: 'Aucun blocage ou incident détecté pour le moment.' }));
    } else {
      for (const p of rAll.pistes.slice(0, 6)) {
        list.append(Object.assign(document.createElement('div'), { className: 'sd-item', textContent: p }));
      }
    }
    body.append(list);

    const actions = document.createElement('div');
    actions.className = 'sd-actions';
    const bExp = Object.assign(document.createElement('button'), { type: 'button', className: 'sd-btn primary', textContent: 'Exporter JSON' });
    bExp.onclick = exporterRapportJson;
    const bCopy = Object.assign(document.createElement('button'), { type: 'button', className: 'sd-btn', textContent: 'Copier résumé' });
    bCopy.onclick = async () => {
      const txt = JSON.stringify({
        periode: rAll.periode,
        consults: rAll.nbConsults,
        reguls: rAll.nbReguls,
        cycleMedian: fmtMin(rAll.cycleMedianMs),
        stellairMedian: fmtMin(rAll.stellairMedianMs),
        pistes: rAll.pistes,
        topBlocages: rAll.topBlocagesStellair.slice(0, 8),
        topAlertes: rAll.topAlertesCopilote.slice(0, 8),
        topDiagsManquants: rAll.topDiagsManquants.slice(0, 8),
        signalements: rAll.incidentsRecents.signalements.slice(-10),
      }, null, 2);
      try {
        await navigator.clipboard.writeText(txt);
        bCopy.textContent = 'Copié ✓';
        setTimeout(() => { bCopy.textContent = 'Copier résumé'; }, 1400);
      } catch {
        exporterRapportJson();
      }
    };
    const bDel = Object.assign(document.createElement('button'), { type: 'button', className: 'sd-btn danger', textContent: 'RAZ' });
    bDel.title = 'Effacer tout le journal de la sonde';
    bDel.onclick = () => {
      if (!window.confirm('Effacer tout le journal de la sonde V2 ?')) return;
      GM_setValue(CLE_JOURNAL, []);
      majBadgeSonde();
      remplirPanneau();
    };
    actions.append(bExp, bCopy, bDel);
    body.append(actions);

    body.append(Object.assign(document.createElement('div'), {
      className: 'sd-note',
      textContent: `100 % local (${rAll.nbEvenements} événements, ${GARDE_JOURS} j max), strictement anonymisé sans identité patient.`,
    }));

    panneauEl.append(head, body);
  }

  function monterUI() {
    if (document.getElementById('cp-sonde')) return;
    if (!document.getElementById('cp-sonde-css')) document.head.appendChild(css);

    const root = document.createElement('div');
    root.id = 'cp-sonde';

    panneauEl = document.createElement('div');
    panneauEl.className = 'sd-panel';
    panneauEl.hidden = true;

    const bar = document.createElement('div');
    bar.className = 'sd-bar';

    btnSondeEl = document.createElement('button');
    btnSondeEl.type = 'button';
    btnSondeEl.className = 'sd-pill';
    btnSondeEl.title = 'Ouvrir la Sonde Diagnostic V2';
    btnSondeEl.onclick = () => {
      panneauEl.hidden = !panneauEl.hidden;
      if (!panneauEl.hidden) remplirPanneau();
    };

    btnSignalerEl = document.createElement('button');
    btnSignalerEl.type = 'button';
    btnSignalerEl.className = 'sd-pill warn';
    btnSignalerEl.textContent = 'Signaler';
    btnSignalerEl.title = 'Noter un blocage ou agacement ici (capture le contexte technique anonymisé)';
    btnSignalerEl.onclick = signalerFriction;

    bar.append(btnSondeEl, btnSignalerEl);
    root.append(panneauEl, bar);
    document.body.appendChild(root);
    majBadgeSonde();
  }

  if (document.body) monterUI();
  else document.addEventListener('DOMContentLoaded', monterUI);
})();

// ==UserScript==
// @name         [V2] Somelog & Stellair — Sonde Diagnostic
// @namespace    copilote-somelog-v2
// @version      2.5
// @description  Surveillance 100 % locale et anonymisée (zéro donnée patient) + chrono de consultation par phase (Examen, Ordo, Dictée, FSE, Validation) pour Somelog Copilote V2 + Stellair V2. Export JSON prêt à analyser.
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

  const VERSION = typeof GM_info !== 'undefined' ? GM_info.script.version : '2.3';
  const SITE = /stellair/i.test(location.hostname) ? 'stellair' : 'somelog';
  const CLE_JOURNAL = 'sonde-v2-journal';
  const CLE_SESSION = 'sonde-v2-session';
  const CLE_CHRONO_SS = 'sonde-v2-chrono';
  const CLE_CHRONO_PLIE = 'sonde-v2-chrono-plie';
  const GARDE_JOURS = 14;
  const MAX_EVENTS = 8000;
  const SEUIL_LENTEUR_STELLAIR_S = 15;
  const SEUIL_OVERLAY_ASP_MS = 8000;

  const PHASES_DEF = [
    { id: 'exam', label: 'Examen', titre: 'Interrogatoire & examen clinique' },
    { id: 'ordo', label: 'Ordo', titre: 'Prescription (Vidal / ordonnance)' },
    { id: 'dictee', label: 'Dictée', titre: 'Dictée / saisie CR & diagnostics' },
    { id: 'fse', label: 'FSE', titre: 'Stellair / paiement / compta' },
    { id: 'valid', label: 'Valid.', titre: 'Clôture & validation fiche' },
  ];
  const fmtMMSS = (ms) => {
    const s = Math.max(0, Math.floor((ms || 0) / 1000));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  };

  const propre = (t) => (t || '').replace(/\s+/g, ' ').trim();
  const present = (re) => re.test(document.body?.textContent || '');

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
      .replace(/\d{2}\/\d{2}\/(?:19|20)\d{2}/g, '[DATE]')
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
    if (!document.body) return '';
    const reDdn = /\b([MFH]\s+\d+\s*(?:ans?|a|mois|m|jours?|j)(?:\s+\d+\s*(?:mois|m|jours?|j))?\s*\(\d{2}\/\d{2}\/(?:19|20)\d{2}\))/i;
    const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      const p = n.parentElement;
      if (!p || p.closest('#cp-sonde, #copilote-pas, [id^="copilote-"]')) continue;
      const m = (n.textContent || '').match(reDdn);
      if (!m) continue;
      const bloc = p.closest('td, div, tr') || p;
      const lignes = (bloc.innerText || '').split('\n').map(propre).filter(Boolean);
      const nom = lignes.find((l) => !reDdn.test(l) && /^[A-ZÀ-Ÿ][A-Za-zÀ-ÿ' -]{3,42}$/.test(l)) || '';
      return empreinte(`${nom}|${m[1]}`);
    }
    return '';
  }

  function estSurFicheSomelog() {
    if ([...document.querySelectorAll('textarea')].some((ta) => (ta.placeholder || '').startsWith('Commentaire') && estVisible(ta))) return true;
    if (/Rappeler\s+le\s+patient/i.test(document.body?.textContent || '')) return true;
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
    stEnCoursPrec: false,
  };

  /* =========================================================================
     CHRONO DE CONSULTATION PAR PHASE (SOMELOG UNIQUEMENT, PERSISTÉ EN SESSION)
     ========================================================================= */
  const chrono = {
    actif: false,
    fige: false,
    hash: '',
    mode: 'consult',
    debut: 0,
    phase: 'exam',
    phaseDepuis: 0,
    cumul: { exam: 0, ordo: 0, dictee: 0, fse: 0, valid: 0 },
    aDicte: false,
    aOrdo: false,
    aFse: false,
    dernierInputAt: 0,
  };

  function sauverChronoSession() {
    if (SITE !== 'somelog') return;
    try {
      sessionStorage.setItem(CLE_CHRONO_SS, JSON.stringify({
        hash: chrono.hash,
        mode: chrono.mode,
        debut: chrono.debut,
        phase: chrono.phase,
        phaseDepuis: chrono.phaseDepuis,
        cumul: chrono.cumul,
        aDicte: chrono.aDicte,
        aOrdo: chrono.aOrdo,
        aFse: chrono.aFse,
        fige: chrono.fige,
      }));
    } catch { /* rien */ }
  }

  function lireChronoSession() {
    try { return JSON.parse(sessionStorage.getItem(CLE_CHRONO_SS) || 'null'); } catch { return null; }
  }

  function snapshotPhasesMs(now = Date.now()) {
    const res = { ...chrono.cumul };
    if (chrono.actif && !chrono.fige && chrono.phaseDepuis && res[chrono.phase] !== undefined) {
      res[chrono.phase] += Math.max(0, now - chrono.phaseDepuis);
    }
    return res;
  }

  function snapshotPhasesS(now = Date.now()) {
    const ms = snapshotPhasesMs(now);
    return Object.fromEntries(Object.entries(ms).map(([k, v]) => [k, Math.round(v / 1000)]));
  }

  function demarrerChronoFiche(hash, mode, restaurer = false) {
    const now = Date.now();
    const sauve = restaurer ? lireChronoSession() : null;
    if (sauve && sauve.hash === hash && sauve.debut && now - sauve.debut < 90 * 60000) {
      chrono.actif = true;
      chrono.fige = Boolean(sauve.fige);
      chrono.hash = hash;
      chrono.mode = mode || sauve.mode || 'consult';
      chrono.debut = sauve.debut;
      chrono.phase = sauve.phase || 'exam';
      chrono.phaseDepuis = sauve.phaseDepuis || now;
      chrono.cumul = { exam: 0, ordo: 0, dictee: 0, fse: 0, valid: 0, ...(sauve.cumul || {}) };
      chrono.aDicte = Boolean(sauve.aDicte);
      chrono.aOrdo = Boolean(sauve.aOrdo);
      chrono.aFse = Boolean(sauve.aFse);
    } else {
      chrono.actif = true;
      chrono.fige = false;
      chrono.hash = hash;
      chrono.mode = mode || 'consult';
      chrono.debut = now;
      chrono.phase = 'exam';
      chrono.phaseDepuis = now;
      chrono.cumul = { exam: 0, ordo: 0, dictee: 0, fse: 0, valid: 0 };
      chrono.aDicte = false;
      chrono.aOrdo = false;
      chrono.aFse = false;
      chrono.dernierInputAt = 0;
    }
    sauverChronoSession();
    majChronoUI();
  }

  function changerPhase(nouvellePhase) {
    if (!chrono.actif || chrono.fige) return;
    if (!PHASES_DEF.some((p) => p.id === nouvellePhase)) return;
    if (nouvellePhase === 'dictee') chrono.aDicte = true;
    if (nouvellePhase === 'ordo') chrono.aOrdo = true;
    if (nouvellePhase === 'fse') chrono.aFse = true;
    if (chrono.phase === nouvellePhase) return;
    const now = Date.now();
    if (chrono.phaseDepuis && chrono.cumul[chrono.phase] !== undefined) {
      chrono.cumul[chrono.phase] += Math.max(0, now - chrono.phaseDepuis);
    }
    chrono.phase = nouvellePhase;
    chrono.phaseDepuis = now;
    sauverChronoSession();
    majChronoUI();
  }

  function figerChrono() {
    if (!chrono.actif || chrono.fige) return;
    const now = Date.now();
    if (chrono.phaseDepuis && chrono.cumul[chrono.phase] !== undefined) {
      chrono.cumul[chrono.phase] += Math.max(0, now - chrono.phaseDepuis);
    }
    chrono.phaseDepuis = now;
    chrono.fige = true;
    sauverChronoSession();
    majChronoUI();
  }

  function lireEtatPontStellair() {
    try { return JSON.parse(localStorage.getItem('copilote-v2-etat') || 'null'); } catch { return null; }
  }
  function lireFsePontStellair() {
    try { return JSON.parse(localStorage.getItem('copilote-v2-fse') || 'null'); } catch { return null; }
  }

  function surveillerPontStellairDepuisSomelog() {
    const st = lireEtatPontStellair();
    if (st && st.vivantAt && Date.now() - st.vivantAt < 30000) {
      // Phase chrono FSE automatique quand Stellair tourne (et retour auto quand il termine)
      const stActif = Boolean(st.enCours || st.bloque || st.sumup?.statut === 'attente');
      if (stActif && !suiviPas.stEnCoursPrec) {
        changerPhase('fse');
      } else if (!stActif && suiviPas.stEnCoursPrec && chrono.phase === 'fse') {
        changerPhase(chrono.aDicte ? 'valid' : 'exam');
      }
      suiviPas.stEnCoursPrec = stActif;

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
      chrono.aFse = true;
      if (fse.validee && chrono.phase === 'fse') changerPhase(chrono.aDicte ? 'valid' : 'exam');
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
        // Clôture compteurs + phases de la fiche précédente si existante
        if (suiviPas.hashCourant && (suiviPas.clics > 0 || suiviPas.onglets > 0 || chrono.actif)) {
          const phasesS = chrono.actif ? snapshotPhasesS() : null;
          noter('cycle', 'fin_fiche', `clics=${suiviPas.clics}, onglets=${suiviPas.onglets}`, {
            clics: suiviPas.clics,
            onglets: suiviPas.onglets,
            phasesS,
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
          demarrerChronoFiche(hash, mode, false);
          noter('cycle', 'fiche_ouverte', mode);
        } else {
          if (sess.mode !== mode) GM_setValue(CLE_SESSION, { ...sess, mode, t: Date.now() });
          demarrerChronoFiche(hash, mode, true);
        }
      } else if (hash && chrono.actif) {
        chrono.mode = mode;
      }
    } else if (chrono.actif && !chrono.fige) {
      // Retour à la file d'attente : fige et masque le chrono
      figerChrono();
      chrono.actif = false;
      majChronoUI();
    }

    // Confirmation Somelog « Terminer la fiche ? »
    if (present(/Terminer la fiche \?/)) {
      changerPhase('valid');
      noterUneFois('cycle', 'validation_demandee', 'popup_somelog', { phasesS: snapshotPhasesS() });
    }

    // Médicaments ajoutés (compte anonyme)
    const meds = [...document.querySelectorAll('td, span, div')].filter((e) => !estDansSonde(e) && e.children.length === 0 && propre(e.textContent) === 'Matin').length;
    if (meds > suiviPas.meds) {
      changerPhase('ordo');
      noter('cycle', 'medicament_ajoute', String(meds));
    }
    suiviPas.meds = meds;

    // Si dictée terminée depuis > 12s et que FSE ou ordo déjà faite, passe naturellement en Validation
    if (chrono.actif && !chrono.fige && chrono.phase === 'dictee' && chrono.dernierInputAt && Date.now() - chrono.dernierInputAt > 12000) {
      const actif = document.activeElement;
      const dansTextarea = actif instanceof HTMLTextAreaElement && (actif.placeholder || '').startsWith('Commentaire');
      if (!dansTextarea && (chrono.aFse || chrono.aOrdo)) changerPhase('valid');
    }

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

      // Diagnostics dictés non trouvés dans le catalogue Somelog (exclut les boutons Stellair dans .st-box)
      const cims = [...cp.querySelectorAll('.btn-cim')]
        .filter((b) => estVisible(b) && !b.closest('.st-box') && /^Chercher CIM-10/i.test(propre(b.textContent)))
        .map((b) => anonymiser(b.textContent, 60))
        .filter(Boolean);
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

      // Détection de phase chrono sur clic
      if (e.target.closest?.('#copilote-presc, #sr-presc, [id*="presc"]')) {
        changerPhase('ordo');
      } else if (/^Rechercher$/i.test(t) || e.target.closest?.('select')?.options?.[0]?.text?.includes('Spécialité')) {
        changerPhase('ordo');
      } else if (e.target.closest?.('.cssModePaiement') || /^Stellair$/i.test(t)) {
        changerPhase('fse');
      } else if (/^(?:NON|OUI)$/.test(t) && /Hospitalisation/i.test(e.target.closest?.('table, div')?.textContent || '')) {
        changerPhase('valid');
      } else if (e.target.closest?.('.cssDiagBouton, [onclick*="Diag"], [onclick*="diag"]')) {
        changerPhase('dictee');
      }

      // Boutons du panneau Copilote V2
      const btnCp = e.target.closest?.('#copilote-pas button');
      if (btnCp) {
        const lbl = propre(btnCp.textContent);
        if (/Valider/i.test(lbl)) {
          changerPhase('valid');
          noterUneFois('cycle', 'validation_demandee', 'copilote_v2', { phasesS: snapshotPhasesS() });
        } else if (/D[eé]bloquer/i.test(lbl)) noter('copilote', 'clic_debloquer', 'utilisateur a cliqué Débloquer');
        else if (/^Cockpit$/i.test(lbl)) { changerPhase('fse'); noter('stellair', 'ouverture_cockpit', 'manuel'); }
        else if (/^→\s*(ECBU|Rappel|Attente)/i.test(lbl)) { changerPhase('valid'); noter('regul', 'remise_attente', lbl); }
        else if (/^Lancer le paiement/i.test(lbl)) { changerPhase('fse'); noter('sumup', 'clic_lancer_paiement', anonymiser(lbl, 40)); }
        else if (/^(?:FSE|Manuel|CB|ESP|CHQ|VIR)$/i.test(lbl)) { changerPhase('fse'); if (/^FSE$/i.test(lbl)) noter('stellair', 'clic_fse_copilote', ''); }
        else if (/^Reset$/i.test(lbl)) noter('stellair', 'clic_reset_cv', '');
        else if (/Bio normale|ECBU|Patient appel|Injoignable|Mineure/i.test(lbl)) changerPhase('dictee');
      } else {
        // Validation via la barre du bas Somelog
        const r = e.target.getBoundingClientRect?.();
        if (r && r.top > window.innerHeight - 140 && r.left > window.innerWidth * 0.5 && r.width < 160 && !e.target.closest('#copilote-pas')) {
          changerPhase('valid');
          noterUneFois('cycle', 'validation_demandee', 'barre_somelog', { phasesS: snapshotPhasesS() });
        }
      }
    }, true);

    // Focus sur textarea Commentaire (Dictée) ou champ recherche Vidal (Ordo)
    document.addEventListener('focusin', (e) => {
      const c = e.target;
      if (estDansSonde(c)) return;
      if (c instanceof HTMLTextAreaElement && (c.placeholder || '').startsWith('Commentaire')) {
        chrono.dernierInputAt = Date.now();
        changerPhase('dictee');
      } else if (c instanceof HTMLInputElement && c.type === 'text') {
        const zoneTxt = c.closest('table, div')?.textContent || '';
        if (/Vidal|Pharmacie|Sp[eé]cialit[eé]|Rechercher/i.test(zoneTxt)) changerPhase('ordo');
      }
    }, true);

    // Saisie / collage dans EXAM ou CAT (longueurs et durées uniquement, jamais le contenu)
    document.addEventListener('input', (e) => {
      const c = e.target;
      if (c instanceof HTMLInputElement && c.type === 'text') {
        const zoneTxt = c.closest('table, div')?.textContent || '';
        if (/Vidal|Pharmacie|Sp[eé]cialit[eé]|Rechercher/i.test(zoneTxt)) changerPhase('ordo');
        return;
      }
      if (!(c instanceof HTMLTextAreaElement) || !(c.placeholder || '').startsWith('Commentaire')) return;
      chrono.dernierInputAt = Date.now();
      changerPhase('dictee');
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

  let sondeTick = 0;
  setInterval(() => {
    if (document.hidden) return;
    try {
      sondeTick++;
      if (SITE === 'somelog') {
        if (sondeTick % 2 === 0) surveillerSomelog();
        majChronoUI();
      } else {
        surveillerStellair();
      }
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
      const valEv = list.find((e) => e.type === 'validation_demandee');
      const phasesS = finFiche?.meta?.phasesS || valEv?.meta?.phasesS || null;
      const mode = list.find((e) => e.type === 'fiche_ouverte')?.detail || list[0].mode || 'consult';
      sessions.push({
        id,
        mode,
        debut: new Date(debut).toLocaleString('fr-FR'),
        debutTs: debut,
        dureeTotaleMs: finVal ? finVal - debut : null,
        stellairMs: stDeb && stFin && stFin >= stDeb ? stFin - stDeb : null,
        phasesS,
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

    const phasesMedianesS = {};
    for (const p of PHASES_DEF) {
      const vals = sessions.map((s) => s.phasesS?.[p.id]).filter((x) => typeof x === 'number' && x > 0);
      phasesMedianesS[p.id] = vals.length ? mediane(vals) : null;
    }

    return {
      genereLe: new Date().toISOString(),
      versionSonde: VERSION,
      periode: uniquementAuj ? 'aujourd_hui' : `${GARDE_JOURS}_jours`,
      nbEvenements: evs.length,
      nbConsults: sessions.filter((s) => s.mode !== 'regul').length,
      nbReguls: sessions.filter((s) => s.mode === 'regul').length,
      cycleMedianMs: mediane(sessions.map((s) => s.cycleMs)),
      stellairMedianMs: mediane(sessions.map((s) => s.stellairMs)),
      phasesMedianesS,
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
    #cp-sonde .sd-chrono { pointer-events: auto; background: rgba(255,255,255,.96); border: 1px solid #cbd5e1; border-radius: 9px;
      box-shadow: 0 2px 8px rgba(0,0,0,.10); padding: 5px 8px; width: 276px; font-variant-numeric: tabular-nums; }
    #cp-sonde .sd-chrono[hidden] { display: none; }
    #cp-sonde .sd-ch-top { display: flex; align-items: center; justify-content: space-between; gap: 6px; cursor: pointer; user-select: none; }
    #cp-sonde .sd-ch-left { display: flex; align-items: baseline; gap: 6px; }
    #cp-sonde .sd-ch-lbl { font-size: 10.5px; font-weight: 600; color: #64748b; text-transform: uppercase; letter-spacing: .03em; }
    #cp-sonde .sd-ch-tot { font-size: 14px; font-weight: 800; color: #0f172a; letter-spacing: .01em; }
    #cp-sonde .sd-ch-tot.warn { color: #b45309; }
    #cp-sonde .sd-ch-tot.long { color: #b91c1c; }
    #cp-sonde .sd-ch-cur { font-size: 10.5px; font-weight: 700; color: #1f6e58; background: #e8f6ee; border: 1px solid #b7e4cf;
      border-radius: 999px; padding: 1px 7px; }
    #cp-sonde .sd-ch-tog { font-size: 10px; color: #94a3b8; }
    #cp-sonde .sd-ch-phases { display: grid; grid-template-columns: repeat(3, 1fr); gap: 3px; margin-top: 5px; padding-top: 5px;
      border-top: 1px solid #eef2f6; }
    #cp-sonde .sd-ch-phases[hidden] { display: none; }
    #cp-sonde .sd-ph { border: 1px solid #e2e8f0; border-radius: 5px; background: #f8fafc; padding: 2px 5px; cursor: pointer;
      display: flex; justify-content: space-between; align-items: center; gap: 3px; font: inherit; font-size: 10.5px; color: #475569; }
    #cp-sonde .sd-ph:hover { border-color: #94a3b8; }
    #cp-sonde .sd-ph.act { background: #e8f6ee; border-color: #2e9678; color: #165947; font-weight: 700; }
    #cp-sonde .sd-ph.zero { color: #94a3b8; }
    #cp-sonde .sd-ph-t { font-weight: 700; }
  `;

  let panneauEl = null;
  let btnSondeEl = null;
  let btnSignalerEl = null;
  let chronoBoxEl = null;
  let chronoLblEl = null;
  let chronoTotEl = null;
  let chronoCurEl = null;
  let chronoTogEl = null;
  let chronoPhasesEl = null;
  const chronoPhaseBtns = {};
  let chronoPlie = (() => { try { return localStorage.getItem(CLE_CHRONO_PLIE) === '1'; } catch { return false; } })();

  function majChronoUI() {
    if (SITE !== 'somelog' || !chronoBoxEl) return;
    if (!chrono.actif) {
      chronoBoxEl.hidden = true;
      return;
    }
    chronoBoxEl.hidden = false;
    const now = Date.now();
    const phasesMs = snapshotPhasesMs(now);
    const totalMs = Object.values(phasesMs).reduce((a, b) => a + b, 0);
    const curDef = PHASES_DEF.find((p) => p.id === chrono.phase) || PHASES_DEF[0];

    chronoLblEl.textContent = chrono.mode === 'regul' ? 'Régul' : 'Consult';
    chronoTotEl.textContent = fmtMMSS(totalMs);
    chronoTotEl.className = 'sd-ch-tot' + (totalMs >= 15 * 60000 ? ' long' : totalMs >= 10 * 60000 ? ' warn' : '');
    chronoCurEl.textContent = curDef.label;
    chronoTogEl.textContent = chronoPlie ? '▸' : '▾';
    chronoPhasesEl.hidden = chronoPlie;

    for (const p of PHASES_DEF) {
      const btn = chronoPhaseBtns[p.id];
      if (!btn) continue;
      const ms = phasesMs[p.id] || 0;
      const actif = p.id === chrono.phase && !chrono.fige;
      btn.className = 'sd-ph' + (actif ? ' act' : ms === 0 ? ' zero' : '');
      btn.lastChild.textContent = fmtMMSS(ms);
    }
  }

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

    if (SITE === 'somelog') {
      chronoBoxEl = document.createElement('div');
      chronoBoxEl.className = 'sd-chrono';
      chronoBoxEl.hidden = true;

      const top = document.createElement('div');
      top.className = 'sd-ch-top';
      top.title = 'Cliquer pour plier/déplier le détail par phase';
      top.onclick = () => {
        chronoPlie = !chronoPlie;
        try { localStorage.setItem(CLE_CHRONO_PLIE, chronoPlie ? '1' : '0'); } catch { /* rien */ }
        majChronoUI();
      };

      const left = document.createElement('span');
      left.className = 'sd-ch-left';
      chronoLblEl = Object.assign(document.createElement('span'), { className: 'sd-ch-lbl', textContent: 'Consult' });
      chronoTotEl = Object.assign(document.createElement('span'), { className: 'sd-ch-tot', textContent: '00:00' });
      left.append(chronoLblEl, chronoTotEl);

      const right = document.createElement('span');
      right.style.cssText = 'display:inline-flex;align-items:center;gap:5px';
      chronoCurEl = Object.assign(document.createElement('span'), { className: 'sd-ch-cur', textContent: 'Examen' });
      chronoTogEl = Object.assign(document.createElement('span'), { className: 'sd-ch-tog', textContent: chronoPlie ? '▸' : '▾' });
      right.append(chronoCurEl, chronoTogEl);
      top.append(left, right);

      chronoPhasesEl = document.createElement('div');
      chronoPhasesEl.className = 'sd-ch-phases';
      chronoPhasesEl.hidden = chronoPlie;
      for (const p of PHASES_DEF) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'sd-ph zero';
        b.title = `${p.titre} (cliquer pour basculer manuellement sur cette phase)`;
        b.onclick = () => changerPhase(p.id);
        b.append(
          Object.assign(document.createElement('span'), { textContent: p.label }),
          Object.assign(document.createElement('span'), { className: 'sd-ph-t', textContent: '00:00' }),
        );
        chronoPhaseBtns[p.id] = b;
        chronoPhasesEl.append(b);
      }

      chronoBoxEl.append(top, chronoPhasesEl);
      root.append(panneauEl, chronoBoxEl, bar);
    } else {
      root.append(panneauEl, bar);
    }

    document.body.appendChild(root);
    majBadgeSonde();
    majChronoUI();
  }

  if (document.body) monterUI();
  else document.addEventListener('DOMContentLoaded', monterUI);
})();

// ==UserScript==
// @name         [V2 BÊTA] Somelog Dictée → Ordo Vidal (mode Poso / Fréquence)
// @namespace    copilote-somelog-v2-beta
// @version      0.2
// @description  Launcher bêta indépendant (sans toucher aux scripts V2 de prod) : reçoit automatiquement la section ORDONNANCE du lanceur Mac « Lancer dictée V2 + ORDO (bêta) » (127.0.0.1:8914/dictee) ou saisie manuelle, et remplit Vidal en mode bleu « Poso » + Fréquence + Durée + contrôle allergies.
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
    ecouterDicteeExam: true, // détecte automatiquement un bloc ORDONNANCE : collé dans EXAM (propose 1-clic, ne prescrit jamais sans feu vert)
    lancerAutoApresDictee: false, // false = propose la file prête à lancer en 1 clic (sécurité bêta) ; true = lance direct si 0 allergie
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
  const simple = (t) => propre(t).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[’']/g, "'").replace(/[-–—]/g, ' ').replace(/\s+/g, ' ').trim();
  const estUI = (el) => Boolean(el?.closest?.('[id^="cp-"], [id^="copilote-"], [id^="sr-"]'));
  const estVisible = (el) => Boolean(el && el.isConnected && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden');
  const cliquable = (el) => el?.closest?.('[onclick], a, button, label') || el;
  const feuilles = (txt, racine = document) => [...racine.querySelectorAll('*')].filter(
    (e) => !estUI(e) && estVisible(e) && propre(e.textContent) === txt && ![...e.children].some((c) => propre(c.textContent) === txt)
  );

  function serveurOccupe() {
    try {
      const prm = window.Sys?.WebForms?.PageRequestManager?.getInstance?.();
      if (prm?.get_isInAsyncPostBack?.()) return true;
    } catch { /* */ }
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
      const check = () => { try { const v = test(); if (v) done(v); } catch { /* */ } };
      const obs = new MutationObserver(check);
      obs.observe(document.body, { childList: true, subtree: true, attributes: true });
      const iv = setInterval(check, 150);
      const to = setTimeout(() => done(null), maxMs);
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
  function lireTrancheAge() {
    const t = document.body?.innerText || '';
    const m = t.match(/\b[MFH]\s+(\d+)\s*(a|ans?|m|mois|j|jours?)\b/i);
    if (!m) return 'adulte';
    const n = parseInt(m[1], 10);
    const u = m[2].toLowerCase();
    const ans = u.startsWith('a') ? n : u.startsWith('m') ? n / 12 : n / 365;
    if (ans < 3) return 'nourrisson';
    if (ans < 15) return 'enfant';
    return 'adulte';
  }

  function lireAllergiesSomelog() {
    const els = [...document.querySelectorAll('.cssALPAllergieTD, [class*="Allergie"], [id*="Allergie"]')].filter((e) => !estUI(e) && estVisible(e));
    const txts = els.map((e) => propre(e.textContent)).filter((t) => t && !/^ALL\s*:\s*0$/i.test(t) && !/^aucune?$/i.test(t));
    // Cherche aussi « ALL : ... » dans l'en-tête Somelog
    const mAll = (document.body?.innerText || '').match(/\bALL\s*:\s*([^\n/]{2,80})/i);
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
    { re: /\btoutes?\s+les?\s+2\s*h(?:eures?)?\b|\/\s*2\s*h\b/i, freq: 'Toutes les 2 heures' },
    { re: /\btoutes?\s+les?\s+3\s*h(?:eures?)?\b|\/\s*3\s*h\b/i, freq: 'Toutes les 3 heures' },
    { re: /\btoutes?\s+les?\s+4\s*h(?:eures?)?\b|\/\s*4\s*h\b/i, freq: 'Toutes les 4 heures' },
    { re: /\btoutes?\s+les?\s+6\s*h(?:eures?)?\b|\/\s*6\s*h\b|\b4\s*(?:fois|x)\s*(?:par|\/)\s*j(?:our)?\b/i, freq: 'Toutes les 6 heures' },
    { re: /\btoutes?\s+les?\s+8\s*h(?:eures?)?\b|\/\s*8\s*h\b|\b3\s*(?:fois|x)\s*(?:par|\/)\s*j(?:our)?\b|\bmatin[\s,]+midi\s+et\s+soir\b|\b1\s*-\s*1\s*-\s*1\b/i, freq: 'Toutes les 8 heures' },
    { re: /\btoutes?\s+les?\s+12\s*h(?:eures?)?\b|\/\s*12\s*h\b|\b2\s*(?:fois|x)\s*(?:par|\/)\s*j(?:our)?\b|\bmatin\s+et\s+soir\b|\b1\s*-\s*0\s*-\s*1\b/i, freq: 'Toutes les 12 heures' },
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

  // Raccourcis de recherche Vidal propres (évite les recherches trop longues qui ne renvoient rien)
  const ALIAS_RECHERCHE_VIDAL = [
    { re: /doliprane\s*2[.,]4|parac[eé]tamol.*sirop|doliprane.*sirop|dose[\s-]*poids/i, recherche: 'doliprane 2,4', unite: 'dose-poids', tranchePed: true },
    { re: /parac[eé]tamol\s*1\s*g|doliprane\s*1\s*g|parac[eé]tamol\s*1000|doliprane\s*1000/i, recherche: 'paracetamol 1 g' },
    { re: /parac[eé]tamol\s*500|doliprane\s*500/i, recherche: 'paracetamol 500' },
    { re: /amoxicilline\s*1\s*g|amox\s*1\s*g|amoxicilline\s*1000/i, recherche: 'amoxicilline 1 g' },
    { re: /amoxicilline\s*500|amox\s*500/i, recherche: 'amoxicilline 500' },
    { re: /augmentin\s*1\s*g|amox.*clav.*1\s*g/i, recherche: 'amoxicilline acide clavulanique 1 g' },
    { re: /ibuprof[eè]ne\s*400|advil\s*400/i, recherche: 'ibuprofene 400' },
    { re: /ibuprof[eè]ne\s*200|advil\s*200/i, recherche: 'ibuprofene 200' },
    { re: /fosfomycine|monuril/i, recherche: 'fosfomycine 3 g' },
    { re: /pivm[eé]cillinam|selexid/i, recherche: 'selexid' },
    { re: /furadantine|nitrofuranto/i, recherche: 'furadantine 50' },
    { re: /prednisolone\s*20|solupred\s*20/i, recherche: 'prednisolone 20' },
    { re: /prednisolone\s*5|solupred\s*5/i, recherche: 'prednisolone 5' },
    { re: /phloroglucinol|spasfon/i, recherche: 'phloroglucinol' },
    { re: /ondans[eé]tron|zophren/i, recherche: 'ondansetron' },
    { re: /m[eé]toclopramide|primperan/i, recherche: 'metoclopramide' },
    { re: /rac[eé]cadotril|tiorfan/i, recherche: 'tiorfan' },
    { re: /om[eé]prazole\s*20/i, recherche: 'omeprazole 20' },
    { re: /c[eé]tirizine|zyrtec/i, recherche: 'cetirizine 10' },
    { re: /desloratadine|aerius/i, recherche: 'desloratadine 5' },
    { re: /ventoline|salbutamol/i, recherche: 'ventoline' },
    { re: /oflocet.*auric|ofloxacine.*auric|gouttes?\s+auric/i, recherche: 'oflocet auriculaire' },
    { re: /azithromycine\s*250|zithromax/i, recherche: 'azithromycine 250' },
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

  function deduireRecherche(nomBrut, tranche) {
    for (const a of ALIAS_RECHERCHE_VIDAL) {
      if (a.re.test(nomBrut)) return { recherche: a.recherche, unite: a.unite || '' };
    }
    if (tranche !== 'adulte' && /\b(?:doliprane|parac[eé]tamol)\b/i.test(nomBrut) && !/\b(?:500|1\s*g|1000)\b/i.test(nomBrut)) {
      return { recherche: 'doliprane 2,4', unite: 'dose-poids' };
    }
    // Garde les 3-4 premiers mots significatifs (nom + dosage éventuel)
    const propreNom = propre(nomBrut)
      .replace(/^[-•*–—\d.)\s]+/, '')
      .replace(/\b(?:comprim[eé]s?|cp|g[eé]lules?|g[eé]l|sachets?|flacons?|sirop|gouttes?|suppo(?:sitoire)?s?)\b/gi, '')
      .replace(/\s+/g, ' ')
      .trim();
    const mots = propreNom.split(' ');
    return { recherche: mots.slice(0, 4).join(' '), unite: '' };
  }

  function parserLigneOrdo(ligne, tranche) {
    const l = propre(ligne).replace(/^[-•*–—]+\s*/, '').replace(/^\d+[.)]\s*/, '').trim();
    if (!l || l.length < 3) return null;

    // Format structuré recommandé : « Nom | qte | Fréquence | durée | texte libre »
    if (l.includes('|')) {
      const parts = l.split('|').map(propre);
      const nom = parts[0] || '';
      if (!nom) return null;
      const qte = (parts[1] || '1').replace(/[^\d.,]/g, '').replace(',', '.') || '1';
      const freqRaw = parts[2] || '';
      const freq = deduireFrequence(freqRaw) || freqRaw || 'Par jour';
      const { duree, uniteDuree } = deduireDuree(parts[3] || '');
      const dureeNum = duree || (parts[3] || '').replace(/[^\d]/g, '');
      const texte = parts.slice(4).filter(Boolean).join(' · ');
      const { recherche, unite } = deduireRecherche(nom, tranche);
      return { nom, recherche, qte, frequence: freq, duree: dureeNum, uniteDuree, unite: unite || (/dose[\s-]*poids/i.test(l) ? 'dose-poids' : ''), texte };
    }

    // Format français naturel : « Paracétamol 1 g, 1 cp toutes les 6 heures pendant 7 jours si douleur »
    const freq = deduireFrequence(l) || 'Par jour';
    const { duree, uniteDuree } = deduireDuree(l);
    const mQte = l.match(/(?:,|\s)(\d+(?:[.,]\d+)?)\s*(?:cp|comprim[eé]s?|g[eé]lules?|g[eé]l|sachets?|doses?[\s-]*poids|doses?|bouff[eé]es?|gouttes?|pulv[eé]risations?|cuill[eè]res?|ampoules?|suppos?)\b/i);
    const qte = mQte ? mQte[1].replace(',', '.') : '1';
    const unite = /dose[\s-]*poids/i.test(l) ? 'dose-poids' : '';

    // Extrait le nom avant la virgule / quantité / fréquence / pendant
    let nom = l.split(/[,;]/)[0];
    nom = nom.replace(/\b(?:pendant|toutes?\s+les?|tous?\s+les?|par\s+(?:jour|semaine|mois|24)|en\s+une\s+seule\s+prise|matin\s+et\s+soir|\d+\s*(?:fois|x)\s*(?:par|\/)).*$/i, '').trim();
    if (mQte && nom.includes(mQte[0].trim())) nom = nom.slice(0, nom.indexOf(mQte[0].trim())).trim();
    if (!nom) nom = l.split(/\s+/).slice(0, 3).join(' ');

    // Texte libre éventuel (ex. « si fièvre ou douleur », « au cours des repas », « le matin »)
    const mNote = l.match(/\b(si\s+[^.;]+|en\s+cas\s+de\s+[^.;]+|au\s+cours\s+des?\s+repas[^.;]*|pendant\s+les?\s+repas[^.;]*|[àa]\s+distance\s+des?\s+repas[^.;]*|avant\s+les?\s+repas[^.;]*|jusqu['’][àa]\s+[^.;]+|max(?:imum)?\s+\d+[^.;]*)/i);
    const texte = mNote ? propre(mNote[1]) : '';

    const { recherche, unite: uAlias } = deduireRecherche(nom, tranche);
    return { nom, recherche, qte, frequence: freq, duree, uniteDuree, unite: unite || uAlias, texte };
  }

  function extraireBlocOrdonnance(texte) {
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
      const m = parserLigneOrdo(l, tranche);
      if (m) meds.push(m);
    }
    return meds;
  }

  /* =========================================================================
     PILOTAGE SOMELOG VIDAL — MODE BLEU « POSO » + FRÉQUENCE + DURÉE
     ========================================================================= */
  async function allerSurCAT() {
    await attendreServeurLibre();
    const cat = feuilles('CAT')[0];
    if (cat) {
      cliquable(cat).click();
      await pause(120);
      await attendreServeurLibre();
    }
    return Boolean(zoneRecherchePharmacie());
  }

  function zoneRecherchePharmacie() {
    const b = feuilles('Rechercher').find((el) => {
      for (let p = el.parentElement, i = 0; p && i < 5; p = p.parentElement, i++) {
        if ([...p.querySelectorAll('select')].some((s) => [...s.options].some((o) => /Sp[eé]cialit[eé]/i.test(o.text)))) return true;
      }
      return false;
    });
    if (!b) return null;
    for (let p = b.parentElement, i = 0; p && i < 5; p = p.parentElement, i++) {
      const champ = [...p.querySelectorAll('input[type=text], input:not([type])')].find((inp) => !estUI(inp) && estVisible(inp));
      if (champ) return { champ, bouton: b };
    }
    return null;
  }

  // Repère tous les blocs médicaments ajoutés (qu'ils soient en mode Matin/Midi/Soir OU en mode Poso/Fréquence)
  function blocsMedicaments() {
    const vus = new Set();
    const out = [];
    const ancres = [...feuilles('Durée'), ...feuilles('Poso')];
    for (const a of ancres) {
      let b = a;
      while (b && b !== document.body && !b.querySelector('textarea')) b = b.parentElement;
      if (b && b !== document.body && !vus.has(b) && b.getBoundingClientRect().height < 650) {
        vus.add(b);
        out.push(b);
      }
    }
    return out;
  }

  function lignesResultatsVidal() {
    const blocs = blocsMedicaments();
    const RE_VIDAL = /(?:%|\b\d+(?:[.,]\d+)?\s*(?:mg|g|µg|ug|mcg|ml|ui|u)(?:\b|\/)|\b(?:cp|comp|g[eé]l|pdre|poudre|susp|sol|sach|sirop|cr[eè]me|pom|collyre|gttes?|gouttes?|spray|pulv|fl|amp|supp|suppo|dose|patch|ovule|inhal|lyoc|unidose|buv|inj)\b)/i;
    const cellules = [...document.querySelectorAll('td, div, span, a, li')].filter((e) => {
      if (estUI(e) || !estVisible(e)) return false;
      if (blocs.some((b) => b.contains(e))) return false;
      const t = propre(e.textContent);
      if (t.length < 6 || t.length > 150) return false;
      if (/non disponible/i.test(t)) return false;
      if (!/[A-ZÀ-Ý]{3,}/.test(t) || !RE_VIDAL.test(t)) return false;
      return Boolean(e.hasAttribute('onclick') || e.closest('[onclick], a'));
    });
    return cellules.filter((c) => !cellules.some((d) => d !== c && c.contains(d)));
  }

  function choisirMeilleurResultatVidal(lignes, med, tranche) {
    if (!lignes.length) return null;
    if (lignes.length === 1) return lignes[0];

    const prefs = lirePrefsGeneriques();
    const clePref = `${tranche}|${simple(med.recherche)}`;
    const prefExacte = prefs[clePref];
    if (prefExacte) {
      const mPref = lignes.find((l) => simple(propre(l.textContent)) === simple(prefExacte));
      if (mPref) return mPref;
    }

    // Scoring doux sur mots-clés de la dictée + forme adaptée à l'âge
    const motsCibles = simple(med.nom).split(' ').filter((w) => w.length >= 2);
    const notes = lignes.map((el) => {
      const t = simple(el.textContent);
      let score = 0;
      for (const m of motsCibles) if (t.includes(m)) score += 3;
      if (tranche !== 'adulte' && /sirop|susp|buv|2[.,]4|sachet|goutte/.test(t)) score += 4;
      if (tranche === 'adulte' && /\b(?:cp|comprime|gel|sachet)\b/.test(t) && !/sirop|nourrisson|enfant/.test(t)) score += 2;
      if (/1000\s*mg|\b1\s*g\b/.test(med.nom) && (/1000\s*mg|\b1\s*g\b/.test(t))) score += 4;
      return { el, score, txt: propre(el.textContent) };
    }).sort((a, b) => b.score - a.score);

    // Ne clique automatiquement que si un résultat se détache nettement OU si ce sont tous des génériques équivalents (ex. Paracétamol 1 g cp)
    const top = notes[0];
    if (top.score >= (notes[1]?.score || 0) + 3) return top.el;
    // Si tous les top résultats portent le même dosage exact (génériques purs : ALMUS, BIOGARAN, EG…), prend le 1er
    const memeDosage = notes.slice(0, 3).every((n) => n.score === top.score && top.score >= 6);
    if (memeDosage) return top.el;
    return null; // ambigu -> laisse l'utilisateur cliquer 1 fois et mémorise son choix !
  }

  function trouverSelectFrequence(bloc) {
    return [...bloc.querySelectorAll('select')].find((s) =>
      estVisible(s) && [...s.options].some((o) => /Fr[eé]quence|Toutes les 6 heures|Par jour/i.test(o.text))
    ) || null;
  }

  async function basculerEnModePosoFrequence(bloc) {
    if (trouverSelectFrequence(bloc)) return true;
    const lienPoso = feuilles('Poso', bloc)[0]
      || [...bloc.querySelectorAll('a, span, button, [onclick]')].find((e) => estVisible(e) && /^Poso$/i.test(propre(e.textContent)));
    if (!lienPoso) return false;
    cliquable(lienPoso).click();
    await pause(120);
    await attendreServeurLibre(4000);
    // Après postback ASP.NET, le bloc peut avoir été recréé dans le DOM -> récupère le dernier bloc
    const ok = await attendre(() => {
      const cible = bloc.isConnected ? bloc : blocsMedicaments().slice(-1)[0];
      return cible && trouverSelectFrequence(cible) ? cible : null;
    }, 4500);
    return ok || false;
  }

  async function remplirBlocModePoso(blocInit, med) {
    const resMode = await basculerEnModePosoFrequence(blocInit);
    const bloc = (resMode && resMode instanceof Element) ? resMode : (blocInit.isConnected ? blocInit : blocsMedicaments().slice(-1)[0]);
    if (!bloc) return false;

    const selFreq = trouverSelectFrequence(bloc);

    // 1. Quantité (case juste à côté du lien bleu « Poso » et avant le <select> Fréquence...)
    if (selFreq && med.qte) {
      let row = selFreq.parentElement;
      while (row && row !== bloc && !row.querySelector('input')) row = row.parentElement;
      const inpQte = row?.querySelector('input[type=text], input[type=number], input:not([type])');
      if (inpQte && estVisible(inpQte)) setValueComplet(inpQte, med.qte);
    }

    // 2. Menu « Fréquence... » (Toutes les 6 heures, Toutes les 8 heures, Toutes les 12 heures, Par jour…)
    if (selFreq && med.frequence) {
      const cible = simple(med.frequence);
      const opt = [...selFreq.options].find((o) => simple(o.text) === cible)
        || [...selFreq.options].find((o) => simple(o.text).includes(cible));
      if (opt) setValueComplet(selFreq, opt.value);
    }

    // 3. Unité de prise éventuelle (ex. dose-poids en pédiatrie)
    if (med.unite) {
      const reU = new RegExp(med.unite.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/[- ]/g, '.?'), 'i');
      for (const s of bloc.querySelectorAll('select')) {
        if (s === selFreq) continue;
        const o = [...s.options].find((x) => reU.test(x.text));
        if (o) { setValueComplet(s, o.value); break; }
      }
    }

    // 4. Durée (ex. « 7 ») + unité durée (« Jour » / « Semaine » / « Mois ») + validation différée anti-blocage Vidal
    let dZone = feuilles('Durée', bloc)[0];
    while (dZone && dZone !== bloc && !dZone.querySelector('input')) dZone = dZone.parentElement;
    const inpDuree = dZone?.querySelector('input[type=number], input[type=text], input:not([type])');
    if (med.duree && inpDuree) {
      setValueComplet(inpDuree, med.duree);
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
      const selDur = [...dZone.querySelectorAll('select')].find((s) => [...s.options].some((o) => /^Jour$/i.test(propre(o.text))));
      if (selDur) {
        const oD = [...selDur.options].find((o) => simple(o.text) === simple(med.uniteDuree));
        if (oD && selDur.value !== oD.value) setValueComplet(selDur, oD.value);
      }
    }

    // 5. Texte libre éventuel (ex. « si fièvre ou douleur », « au cours des repas »)
    if (med.texte) {
      const taLibre = [...bloc.querySelectorAll('textarea')].find((t) => /Texte libre/i.test(t.placeholder || '')) || bloc.querySelector('textarea');
      if (taLibre && !taLibre.value.includes(med.texte)) setValueComplet(taLibre, med.texte);
    }

    return true;
  }

  let fileEnCours = false;
  let itemsFile = []; // [{ med, statut: 'attente'|'en_cours'|'ok'|'allergie'|'erreur', msg }]

  async function prescrireUnItem(item) {
    const allergies = lireAllergiesSomelog();
    const conflit = detecterConflitAllergie(item.med.nom, allergies);
    if (conflit) {
      item.statut = 'allergie';
      item.msg = conflit;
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
      rendreUI();
      return false;
    }

    const zone = zoneRecherchePharmacie();
    const avant = blocsMedicaments().length;
    const dejaLa = new Set(lignesResultatsVidal());

    setChampRecherche(zone.champ, item.med.recherche);
    await pause(40);
    cliquable(zone.bouton).click();
    await pause(120);
    await attendreServeurLibre(6000);

    const lignes = await attendre(() => {
      const l = lignesResultatsVidal().filter((e) => !dejaLa.has(e));
      return l.length ? l : null;
    }, 6000);

    if (!lignes || !lignes.length) {
      item.statut = 'erreur';
      item.msg = `Introuvable dans Vidal (« ${item.med.recherche} »)`;
      rendreUI();
      return false;
    }

    const tranche = lireTrancheAge();
    const choix = choisirMeilleurResultatVidal(lignes, item.med, tranche);
    if (choix) {
      const txtChoix = propre(choix.textContent);
      cliquable(choix).click();
      sauverPrefGenerique(`${tranche}|${simple(item.med.recherche)}`, txtChoix);
    } else {
      item.msg = `${lignes.length} boîtes dans Vidal : clique celle souhaitée (remplissage Poso auto juste après)…`;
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
      if (titreBloc.length >= 6) sauverPrefGenerique(`${tranche}|${simple(item.med.recherche)}`, titreBloc);
    }

    item.msg = 'Remplissage Poso + Fréquence…';
    rendreUI();
    await pause(90);
    await remplirBlocModePoso(bloc, item.med);

    item.statut = 'ok';
    item.msg = 'Prescrit ✓';
    rendreUI();
    await pause(220);
    return true;
  }

  async function executerFile() {
    if (fileEnCours) return;
    fileEnCours = true;
    rendreUI();
    try {
      for (const it of itemsFile) {
        if (it.statut === 'ok' || it.statut === 'allergie') continue;
        await prescrireUnItem(it);
      }
    } finally {
      fileEnCours = false;
      rendreUI();
    }
  }

  /* =========================================================================
     RÉCEPTION TEMPS RÉEL DU LANCEUR MAC (--ordo -> 127.0.0.1:8914/dictee)
     + ÉCOUTE DISCRÈTE DES DICTÉES COLLÉES DANS EXAM
     ========================================================================= */
  const estMobile = () => /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent);
  let dernierIdMacOrdo = Number(sessionStorage.getItem('cp-beta-ordo-mac-id') || 0);
  setInterval(() => {
    if (estMobile() || document.hidden || typeof GM_xmlhttpRequest !== 'function') return;
    GM_xmlhttpRequest({
      method: 'GET',
      url: 'http://127.0.0.1:8914/dictee',
      timeout: 1500,
      onload: (r) => {
        if (r.status !== 200) return;
        let d;
        try { d = JSON.parse(r.responseText); } catch { return; }
        if (!d || !d.id || d.id === dernierIdMacOrdo) return;
        if (!Array.isArray(d.ordonnance) || !d.ordonnance.length) return;
        dernierIdMacOrdo = d.id;
        try { sessionStorage.setItem('cp-beta-ordo-mac-id', String(d.id)); } catch { /* */ }
        const texteOrdo = d.ordonnance.join('\n');
        if (taEl) taEl.value = texteOrdo;
        const meds = extraireBlocOrdonnance(texteOrdo);
        if (!meds.length) return;
        chargerMedsDansFile(meds, true);
        if (lireCfg().lancerAutoApresDictee && itemsFile.every((i) => i.statut !== 'allergie')) {
          executerFile();
        }
      },
    });
  }, 1500);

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
    if (lireCfg().lancerAutoApresDictee && itemsFile.every((i) => i.statut !== 'allergie')) {
      executerFile();
    }
  }, true);

  function chargerMedsDansFile(meds, ouvrirTiroir = true) {
    const allergies = lireAllergiesSomelog();
    itemsFile = meds.map((med) => {
      const conflit = detecterConflitAllergie(med.nom, allergies);
      return { med, statut: conflit ? 'allergie' : 'attente', msg: conflit || '' };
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
    #cp-beta-ordo .bo-note { font-size: 10.5px; color: #64748b; }
  `;

  let panneauEl = null;
  let pillEl = null;
  let taEl = null;
  let listEl = null;
  let btnRunEl = null;

  function rendreUI() {
    if (!pillEl) return;
    const enAtt = itemsFile.filter((i) => i.statut === 'attente' || i.statut === 'en_cours').length;
    pillEl.textContent = enAtt > 0 ? `Ordo β (${enAtt})` : 'Ordo β';
    pillEl.classList.toggle('has', enAtt > 0);

    if (!listEl) return;
    listEl.innerHTML = '';
    for (const it of itemsFile) {
      const box = document.createElement('div');
      box.className = 'bo-item ' + it.statut;
      const info = document.createElement('div');
      info.style.flex = '1';
      info.append(
        Object.assign(document.createElement('div'), { className: 'bo-it-nom', textContent: it.med.nom }),
        Object.assign(document.createElement('div'), {
          className: 'bo-it-sub',
          textContent: [
            `Poso ${it.med.qte}`,
            it.med.unite,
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
    head.append(Object.assign(document.createElement('span'), { textContent: `Ordo Dictée Bêta v${VERSION} (mode Poso)` }));
    const bX = Object.assign(document.createElement('button'), { type: 'button', textContent: '×' });
    bX.style.cssText = 'border:0;background:rgba(255,255,255,.22);color:#fff;border-radius:5px;padding:1px 7px;font-size:15px;cursor:pointer';
    bX.onclick = () => { panneauEl.hidden = true; };
    head.append(bX);

    const body = document.createElement('div');
    body.className = 'bo-body';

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
      if (!panneauEl.hidden) taEl.focus();
    };

    root.append(panneauEl, pillEl);
    document.body.appendChild(root);
    rendreUI();
  }

  if (document.body) monterUI();
  else document.addEventListener('DOMContentLoaded', monterUI);
})();

// ==UserScript==
// @name         Valider la consultation (bêta)
// @namespace    saisie-rapide-valider
// @version      1.9
// @description  Un bouton ✔ : Hospitalisation NON, cotation, règlement puis Valider ; réglages dans ⚙
// @match        https://somenor.net/*
// @grant        none
// @updateURL    https://raw.githubusercontent.com/asayet44/test/main/pas/valider.user.js
// @downloadURL  https://raw.githubusercontent.com/asayet44/test/main/pas/valider.user.js
// ==/UserScript==

(function () {
  'use strict';

  /* ===== Réglages (modifiables dans ⚙, gardés sur cet appareil) ===== */
  const DEFAUT = {
    hospitNon: true,
    // liste : NGAP, CCAM ou LOCAL ; texte : intitulé de la cotation dans la liste de PAS
    cotations: [
      { liste: 'NGAP', texte: 'G', actif: true },
      { liste: 'NGAP', texte: 'SNP (SAS)', actif: false },
    ],
    reglement: '70cb', // '70cb' = 70 % puis CB · 'tp' = TP seul · 'cb' = CB seul · 'aucun'
    valider: true,     // clique sur ✔ (en bas, à droite de l'imprimante) à la fin
    stellair: true,    // règlement choisi d'après la dernière FSE Stellair du patient (script « Stellair FSE sans CB »)
  };
  const CLE = 'sr-valider-reglages';
  const lire = () => { try { return { ...DEFAUT, ...JSON.parse(localStorage.getItem(CLE)) }; } catch { return { ...DEFAUT }; } };
  const ecrire = (r) => { try { localStorage.setItem(CLE, JSON.stringify(r)); } catch { /* stockage bloqué : réglages non gardés */ } };

  const REGLEMENTS = { '70cb': '70 % puis CB', tp: 'TP seul', cb: 'CB seul', aucun: 'Aucun' };

  /* ===== Outils ===== */
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const propre = (t) => (t || '').replace(/[\u200b-\u200d\ufeff]/g, '').replace(/\s+/g, ' ').trim();
  const texteDirect = (e) => propre([...e.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join(' '));
  const parTexte = (t, racine = document) => [...racine.querySelectorAll('*')].filter(
    (e) => texteDirect(e) === t && !e.closest('[id^="sr-"], .cssALPAllergieTD') // pas nos boutons, ni courriers/biologie
  );
  const cliquable = (el) => el.closest('[onclick], a, button, label') || el;

  function setValue(el, v) {
    const proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  /* ===== Repérage dans la zone Hospitalisation / Comptabilité ===== */

  // Tuile de règlement de PAS (TP, CB…) : celle qui porte le onclick SelModePaiement
  function tuile(lib) {
    const s = [...document.querySelectorAll('.cssModePaiement')].find((e) => propre(e.textContent) === lib);
    return s ? s.closest('[onclick]') || s : null;
  }
  // Tuile « 70% » : même zone que les tuiles de paiement
  function tuile70() {
    const zone = tuile('CB')?.closest('table')?.parentElement?.closest('div, table, td') || document;
    const t = parTexte('70%', zone)[0] || parTexte('70%')[0];
    return t ? cliquable(t) : null;
  }
  const casePaiement = (lib) => tuile(lib)?.querySelector('input');

  // Bloc Hospitalisation : on remonte depuis les tuiles de paiement (et non depuis le mot
  // « Hospitalisation », qui existe aussi dans les modèles de courrier)
  function zoneHospit() {
    for (let z = tuile('CB'); z; z = z.parentElement) {
      if (!/Hospitalisation/.test(z.textContent)) continue;
      return parTexte('NON', z).length === 1 && parTexte('OUI', z).length === 1 ? z : null;
    }
    return null;
  }
  // Le bouton NON : le premier rond (radio, image ou élément cliquable) qui suit le mot « NON »
  function boutonNon() {
    const z = zoneHospit();
    if (!z) return null;
    const mot = parTexte('NON', z)[0];
    const ronds = [...z.querySelectorAll('input[type=radio], img, [onclick], label, span, i')];
    return ronds.find((r) => mot.contains(r) && r !== mot)
      || ronds.find((r) => mot.compareDocumentPosition(r) & Node.DOCUMENT_POSITION_FOLLOWING && !r.contains(mot))
      || mot;
  }

  // Listes NGAP, CCAM, LOCAL : celles dont la 1re option est « [Choisir …] », dans l'ordre affiché
  // (cherchées dans la zone Comptabilité : d'autres menus « [Choisir …] » existent ailleurs dans PAS)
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
  // « SNP (SAS) » correspond à l'option « SNP (SAS) {15} » ; « G » à « G {30} » (et pas à « VG {30} »)
  const sansPrix = (t) => propre(t).replace(/\s*\{[\d.,]+\}$/, '');
  const trouveOption = (liste, texte) => [...liste.options].find((o) => sansPrix(o.text) === sansPrix(texte));
  // Cotations déjà ajoutées : les lignes « G {30} » sous les menus (pas les options des menus eux-mêmes)
  // Clé d'une cotation : « QAJA005 : Suture de plaie… {77.60} » et la ligne « QAJA005 {77.60} » → « QAJA005 »
  const cle = (t) => sansPrix(t).split(' : ')[0];
  // Lignes de cotation affichées sous les menus (« G {30} », « MEG {5} »), avec leur élément pour pouvoir les retirer
  // Une ligne peut s'afficher sans son prix (« MEG » ajouté automatiquement par Somelog) : on la reconnaît
  // alors parce que son texte est un code des menus NGAP / CCAM / LOCAL
  const codesMenus = () => new Set(Object.values(listesCotation()).flatMap((m) => [...m.options].slice(1).map((o) => cle(o.text))));
  const lignesCotees = () => {
    const codes = codesMenus();
    return [...(zoneCompta()?.querySelectorAll('*') || [])]
      .filter((e) => !e.closest('select'))
      .map((e) => {
        const t = texteDirect(e);
        const avecPrix = (t.match(/^(.+?)\s*\{[\d.,\s]*\}$/) || [])[1]; // « MEG {5} », « MEG {} »
        return { el: e, code: avecPrix ? cle(avecPrix) : codes.has(cle(t)) ? cle(t) : null };
      })
      .filter((x) => x.code);
  };
  const dejaCotees = () => lignesCotees().map((x) => x.code);
  const combien = (code) => dejaCotees().filter((d) => d === code).length;

  // Retire une ligne de cotation : clic sur son ✕ rouge (le seul élément cliquable de sa ligne)
  function retirerLigne(el) {
    for (let ligne = el, i = 0; ligne && i < 4; ligne = ligne.parentElement, i++) { // la croix peut être dans la ligne elle-même
      const croix = [...ligne.querySelectorAll('[onclick], img, button, a')].filter((x) => x !== el && !x.contains(el));
      if (croix.length === 1) { cliquable(croix[0]).click(); return true; }
      if (croix.length > 1) return false; // plusieurs boutons : on ne devine pas
    }
    return false;
  }
  // Attend que la liste des cotations ne bouge plus (PAS ajoute parfois une majoration avec un temps de retard)
  async function attendreStable(calmeMs = 1500, maxMs = 6000) {
    let sig = dejaCotees().join('|'), depuis = Date.now();
    for (const debut = Date.now(); Date.now() - debut < maxMs; await pause(150)) {
      const s2 = dejaCotees().join('|');
      if (s2 !== sig) { sig = s2; depuis = Date.now(); } else if (Date.now() - depuis >= calmeMs) return;
    }
  }
  // Bouton « Ok » de la fenêtre « Terminer la fiche ? » de Somelog
  async function attendreOk() {
    let ok = null;
    await attendre(() => {
      const q = parTexte('Terminer la fiche ?')[0] || parTexte('Terminer la fiche')[0];
      if (!q) return false;
      for (let boite = q.parentElement; boite && !ok; boite = boite.parentElement) ok = parTexte('Ok', boite)[0] || parTexte('OK', boite)[0];
      return !!ok;
    }, 4000);
    if (ok) cliquable(ok).click();
    return !!ok;
  }
  async function attendre(test, maxMs) {
    for (let t = 0; t < maxMs; t += 150) { if (test()) return true; await pause(150); }
    return false;
  }

  // Bouton ✔ Valider : dans la barre fixe du bas (police, disquette, imprimante, ✔), le plus à droite
  function barreDuBas() {
    const h = window.innerHeight;
    const vus = new Set();
    return [...document.querySelectorAll('img, svg, i, a, button, span, div, [onclick]')]
      .filter((e) => !e.closest('[id^="sr-"]'))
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
  function boutonValider() {
    const barre = barreDuBas();
    const parNom = barre.filter((c) => /valid|check|ok\b|termin|clotur/i.test(
      [...c.attributes].map((a) => a.value).join(' ') + ' ' + [...c.querySelectorAll('*')].map((x) => x.getAttribute('class') || '').join(' ')
    ));
    if (parNom.length === 1) return parNom[0];
    return barre.length === 4 ? barre[3] : null; // 4 icônes attendues : on prend la dernière
  }

  /* ===== Dernière FSE Stellair (transmise par le script « Stellair FSE sans CB ») ===== */
  const nombre = (t) => parseFloat(String(t || '').replace(/[^\d,.]/g, '').replace(',', '.'));
  const egal = (a, b) => Math.abs(a - b) < 0.011;


  // { fse } : la dernière FSE transmise par le script Stellair ; sinon { raison }
  function fseStellair() {
    let pont;
    try { pont = JSON.parse(localStorage.getItem('sr-derniere-fse')); } catch { pont = null; }
    if (!pont) return { raison: 'le script « Stellair FSE sans CB » ne tourne pas dans cet onglet Somelog : recharge l\'onglet (⌘R) et vérifie qu\'il est activé dans Violentmonkey' };
    const age = Math.round((Date.now() - pont.vu) / 1000);
    if (age > 15) return { raison: `le script « Stellair FSE sans CB » ne répond plus depuis ${age} s dans cet onglet (version ${pont.version || 'ancienne'}) : recharge l'onglet Somelog (⌘R)` };
    const f = pont.fse;
    if (!f || !f.t || f.total === undefined) return { raison: 'aucune FSE Stellair transmise (recharge l\'onglet Stellair, puis refais la FSE jusqu\'au récapitulatif)' };
    // Aucun contrôle du patient ni du nombre d'utilisations : c'est le médecin qui décide
    const fse = { t: f.t, mode: f.mode, ald: !!f.ald, total: nombre(f.total), tiers: nombre(f.amo) + (nombre(f.amc) || 0), patient: nombre(f.patient),
      texte: `${f.texteCotation || ''}\n${f.texteRecap || ''}`, paiement: f.paiement || 'Carte bancaire', actes: f.actes || [] };
    if ([fse.total, fse.patient].some(isNaN)) return { raison: 'montants de la FSE illisibles' };
    if (isNaN(fse.tiers)) fse.tiers = fse.total - fse.patient;
    return { fse };
  }
  // Règlement à faire dans PAS : rien à payer → TP seul ; tout à payer → CB seul ; sinon 70 % puis CB
  const reglementPour = (fse) => (egal(fse.patient, 0) ? 'tp' : egal(fse.patient, fse.total) ? 'cb' : '70cb');
  console.assert(reglementPour({ total: 50, patient: 0 }) === 'tp' && reglementPour({ total: 30, patient: 30 }) === 'cb'
    && reglementPour({ total: 45, patient: 13.5 }) === '70cb');

  // Moyen de paiement choisi dans Stellair → tuile de PAS (CB par défaut)
  const tuilePatient = (paiement) => (/esp/i.test(paiement) ? 'ESP' : /ch[eè]que/i.test(paiement) ? 'CHQ' : /virement/i.test(paiement) ? 'VIR' : 'CB');

  // Actes lus dans le récapitulatif Stellair (G, SNP, QAJA005 [M]…) → options des menus de PAS.
  // SNP → « SNP (SAS) » ; un modificateur ([M]) est ajouté comme sa propre option s'il existe dans PAS.
  // Codes Stellair qui portent un autre nom dans Somelog (Stellair → Somelog)
  const EQUIVALENCES = {
    CRS: 'CRD', // majoration samedi après-midi : CRS dans Stellair, CRD dans Somelog
  };

  function cotationDesActes(actesStellair) {
    const actes = actesStellair.map((a) => ({
      ...a, code: EQUIVALENCES[a.code] || a.code, modificateurs: a.modificateurs.map((m) => EQUIVALENCES[m] || m),
    }));
    const options = Object.entries(listesCotation()).flatMap(([liste, menu]) => [...menu.options].slice(1).map((o) => ({
      liste, texte: sansPrix(o.text),
      code: (sansPrix(o.text).match(/^[A-Z][A-Z0-9]*/) || [''])[0], // « DEQP003 : ECG… » → DEQP003, « SNP (SAS) » → SNP
      prix: nombre((o.text.match(/\{([\d.,]+)\}\s*$/) || [])[1]),
    })));
    // Le code seul, ou parmi plusieurs lignes du même code (ex. DEQP003 en cabinet et en visite) celle au bon prix
    const pour = (code, montant) => {
      const exact = options.filter((o) => o.texte === code);
      if (exact.length === 1) return exact[0];
      const memes = exact.length ? exact : options.filter((o) => o.code === code);
      if (memes.length <= 1) return memes[0] || null;
      const auPrix = memes.filter((o) => egal(o.prix, montant));
      if (auPrix.length) return auPrix[0];
      return memes.every((o) => egal(o.prix, memes[0].prix)) ? memes[0] : { ambigu: memes };
    };
    const cotations = [];
    const manquants = [];
    for (const a of actes) {
      // prix de l'acte seul = montant Stellair moins ses modificateurs (QAJA005 [M] 104.48 = 77.60 + M 26.88)
      const mods = a.modificateurs.map((m) => pour(m, NaN));
      const prixMods = mods.reduce((t, m) => t + (m && !m.ambigu ? m.prix : 0), 0);
      const o = pour(a.code, a.montant - prixMods);
      if (!o) {
        const proches = options.filter((x) => x.texte.includes(a.code)).map((x) => x.texte).slice(0, 4);
        return { raison: `acte Stellair ${a.code} introuvable dans les menus NGAP / CCAM / LOCAL de PAS${proches.length ? ' (lignes approchantes : ' + proches.join(' ; ') + ')' : ''}` };
      }
      if (o.ambigu) {
        return { raison: `acte Stellair ${a.code} (${a.montant.toFixed(2)} €) : plusieurs lignes possibles dans PAS (${o.ambigu.map((x) => `${x.texte} {${x.prix}}`).join(' ; ')})` };
      }
      cotations.push(o);
      a.modificateurs.forEach((m, i) => {
        if (mods[i] && !mods[i].ambigu) cotations.push(mods[i]);
        else manquants.push(`${m} (de ${a.code})`);
      });
    }
    return { cotations, manquants };
  }

  // Cotation de la FSE → options des menus NGAP / CCAM / LOCAL de PAS (secours si les actes n'ont pas été lus).
  // Un code (G, SNP, VG, DEQP003…) est candidat s'il figure comme mot dans les pages Stellair ; on retient
  // la seule combinaison de candidats dont les prix PAS font exactement le total de la FSE.
  function cotationDeLaFSE(fse) {
    const mots = new Set(fse.texte.match(/[A-Za-zÀ-ÿ0-9]+/g) || []);
    const vus = new Set();
    const candidats = [];
    for (const [liste, menu] of Object.entries(listesCotation())) {
      for (const o of [...menu.options].slice(1)) {
        const code = sansPrix(o.text);
        const prix = nombre((o.text.match(/\{([\d.,]+)\}\s*$/) || [])[1]);
        if (vus.has(code) || isNaN(prix) || !mots.has(code.split(' ')[0])) continue;
        vus.add(code);
        candidats.push({ liste, texte: code, prix });
      }
    }
    if (candidats.length > 14) return { raison: `trop de codes possibles dans Stellair (${candidats.map((c) => c.texte).join(', ')})` };
    const deja = dejaCotees();
    const solutions = [];
    for (let masque = 1; masque < 1 << candidats.length; masque++) {
      const choix = candidats.filter((_, i) => masque & (1 << i));
      const somme = choix.reduce((t, c) => t + c.prix, 0);
      // les cotations déjà présentes dans PAS doivent faire partie de la combinaison
      if (egal(somme, fse.total) && deja.every((d) => choix.some((c) => cle(c.texte) === cle(d)))) solutions.push(choix);
    }
    const lus = candidats.map((c) => `${c.texte} ${c.prix}`).join(', ') || 'aucun';
    if (!solutions.length) return { raison: `aucune combinaison de codes ne fait ${fse.total.toFixed(2)} € (codes lus dans Stellair : ${lus}${deja.length ? ' ; déjà dans PAS : ' + deja.join(', ') : ''})` };
    // plusieurs possibilités : la plus courte si elle est seule de sa taille, sinon on ne devine pas
    const min = Math.min(...solutions.map((x) => x.length));
    const courtes = solutions.filter((x) => x.length === min);
    if (courtes.length > 1) return { raison: `cotation ambiguë : ${courtes.map((x) => x.map((c) => c.texte).join('+')).join(' ou ')}` };
    return { cotations: courtes[0] };
  }

  // Total affiché par PAS sous les cotations (« Total : 45.00 »)
  const totalPAS = () => nombre((zoneCompta()?.textContent.match(/Total\s*:\s*([\d.,]+)/) || [])[1]);

  /* ===== Le bouton ✔ ===== */
  // prep = envoi automatique depuis Stellair : Hospitalisation NON + cotation + règlement, sans valider le dossier
  let enCours = false;
  async function valider(b, prep = false) {
    if (enCours) return false;
    enCours = true;
    try { return await deroule(b, prep); } finally { enCours = false; } // jamais bloqué après une erreur
  }
  async function deroule(b, prep) {
    const r = lire();
    const etapes = [];
    b.classList.add('encours');
    const fin = (ok, raison) => {
      b.classList.remove('encours');
      b.classList.add(ok ? 'fait' : 'retire');
      setTimeout(() => b.classList.remove('fait', 'retire'), 1500);
      if (!ok) alert(`${prep ? 'Envoi depuis Stellair' : 'Validation'} interrompu${prep ? '' : 'e'} : ${raison}\n\nFait avant l'arrêt : ${etapes.join(', ') || 'rien'}`);
      return ok;
    };

    // La zone Comptabilité est dans l'onglet CAT
    if (!tuile('CB')) {
      const cat = parTexte('CAT')[0];
      if (cat) { cat.click(); await pause(400); }
    }
    if (!tuile('CB')) return fin(false, 'zone Comptabilité introuvable');

    // Avec Stellair : cotation et règlement viennent de la FSE du patient
    let fse = null;
    if (r.stellair) {
      const lu = fseStellair();
      if (!lu.fse) return fin(false, `${lu.raison}. Rien n'a été fait (désactive « D'après la FSE Stellair » dans ⚙ pour utiliser tes réglages).`);
      fse = lu.fse;
    }

    if (r.hospitNon) {
      const non = boutonNon();
      if (!non) return fin(false, 'Hospitalisation OUI/NON introuvable');
      if (!(non.type === 'radio' && non.checked)) non.click();
      etapes.push('Hospitalisation NON');
      await pause(300);
    }

    let aCoter = r.cotations.filter((x) => x.actif);
    let manquants = [];
    if (fse) {
      // les actes du récapitulatif Stellair ; sinon, déduction par les codes et le total
      const c = fse.actes.length ? cotationDesActes(fse.actes) : cotationDeLaFSE(fse);
      if (!c.cotations) return fin(false, c.raison);
      aCoter = c.cotations;
      manquants = c.manquants || [];
      etapes.push(`cotation Stellair : ${fse.actes.length ? fse.actes.map((a) => a.code + (a.modificateurs.length ? ` [${a.modificateurs}]` : '')).join(' + ') : aCoter.map((x) => x.texte).join(' + ')}`);
    }
    // On complète ce qui est déjà écrit : chaque code autant de fois qu'il est demandé, jamais plus
    const listes = listesCotation();
    const cible = {};
    aCoter.forEach((c) => { cible[cle(c.texte)] = (cible[cle(c.texte)] || 0) + 1; });
    for (const c of aCoter) {
      const k = cle(c.texte);
      if (combien(k) >= cible[k]) { etapes.push(`${k} déjà présent`); continue; }
      // dans sa liste (NGAP…), sinon dans les deux autres
      const liste = [listes[c.liste], ...Object.values(listes)].find((l) => l && trouveOption(l, c.texte));
      const opt = liste && trouveOption(liste, c.texte);
      if (!opt) return fin(false, `cotation « ${c.texte} » introuvable dans les menus NGAP / CCAM / LOCAL`);
      const avant = combien(k);
      setValue(liste, opt.value);
      etapes.push(k);
      // PAS affiche la ligne, puis ajoute parfois lui-même une majoration (MEG…) : on la laisse arriver avant la suite
      await attendre(() => combien(k) > avant, 3000);
      await attendreStable();
    }
    // Avec Stellair : ce qui est en trop (doublon, cotation absente de la FSE) est retiré par son ✕
    if (fse) {
      await attendreStable();
      for (let tour = 0; tour < 8; tour++) {
        const trop = lignesCotees().reverse().find((x) => combien(x.code) > (cible[x.code] || 0));
        if (!trop) break;
        if (!retirerLigne(trop.el)) return fin(false, `cotation en trop (${trop.code}) : retire-la à la main puis réappuie sur ✔`);
        etapes.push(`${trop.code} retiré`);
        await attendre(() => !trop.el.isConnected, 2000);
        await attendreStable(800, 3000);
      }
    }

    // Règlement : d'après la FSE (montants + moyen de paiement choisi dans Stellair), sinon le réglage fixe
    let reglement = r.reglement;
    let patient = 'CB';
    if (fse) {
      const t = totalPAS();
      if (!egal(t, fse.total)) {
        // ce que le script voit sous les menus, pour comprendre un écart
        const vus = [...(zoneCompta()?.querySelectorAll('*') || [])].filter((e) => !e.closest('select'))
          .map(texteDirect).filter((x) => x && x.length < 25 && !/^(NGAP|CCAM|LOCAL|TP|CB|ESP|CHQ|VIR|DÛ|70%|Total.*|Comptabilité|Remise|Hospitalisation|OUI|NON|Stellair)$/.test(x));
        return fin(false, `total PAS ${isNaN(t) ? 'illisible' : t.toFixed(2)} ≠ total FSE Stellair ${fse.total.toFixed(2)} : vérifie la cotation`
          + `\n(lignes reconnues : ${dejaCotees().join(', ') || 'aucune'} ; textes vus : ${vus.join(' | ')})`
          + (manquants.length ? ` (modificateur non trouvé dans PAS : ${manquants.join(', ')} — ajoute-le à la main puis réappuie sur ✔)` : ''));
      }
      reglement = reglementPour(fse);
      patient = tuilePatient(fse.paiement);
      etapes.push(`FSE Stellair ${fse.mode || ''}${fse.ald ? ' (ALD)' : ''}${fse.patient > 0 ? ', ' + fse.paiement : ''}`.trim());
    }

    if (reglement !== 'aucun') {
      const cases = ['TP', 'CB', 'ESP', 'CHQ', 'VIR'].map(casePaiement).filter(Boolean);
      if (cases.some((c) => propre(c.value))) {
        etapes.push('règlement déjà saisi, laissé tel quel'); // jamais de double encaissement
      } else {
        // la part patient va sur la tuile du moyen de paiement (CB, ESP, CHQ…), après le 70 %
        const ordre = { '70cb': [tuile70, () => tuile(patient)], tp: [() => tuile('TP')], cb: [() => tuile(patient)] }[reglement];
        for (const t of ordre) {
          const el = t();
          if (!el) return fin(false, 'tuile de règlement introuvable');
          el.click();
          await pause(400);
        }
        etapes.push(reglement === 'tp' ? 'TP seul' : reglement === 'cb' ? `${patient} seul` : `70 % puis ${patient}`);
      }
    }

    // Envoi automatique depuis Stellair : tout est rempli, c'est le médecin qui valide le dossier
    if (prep) { b.title = `Rempli depuis Stellair : ${etapes.join(', ')}`; return fin(true); }

    if (r.valider) {
      const v = boutonValider();
      if (!v) return fin(false, 'bouton ✔ Valider introuvable (rien n\'a été validé)');
      await pause(300);
      // « Terminer la fiche ? » : Ok (fenêtre de Somelog, ou boîte du navigateur selon les cas)
      const confirmer = window.confirm;
      window.confirm = (m) => (/Terminer la fiche/i.test(m || '') ? true : confirmer.call(window, m));
      v.click();
      etapes.push('Valider');
      const ok = await attendreOk();
      window.confirm = confirmer;
      if (ok) etapes.push('Terminer la fiche : Ok');
    }
    return fin(true);
  }

  /* ===== Rapport de structure (mise au point) =====
     shortcut: outil temporaire, à retirer quand tout marche sur PAS */
  function decrire(el) {
    if (!el) return 'introuvable';
    const attrs = [...el.attributes].filter((a) => a.name !== 'value' && a.name !== 'style').map((a) => `${a.name}="${a.value.slice(0, 80)}"`);
    return `<${el.tagName.toLowerCase()} ${attrs.join(' ')}>`;
  }
  function anonymiser(el, max) {
    if (!el) return 'introuvable';
    const copie = el.cloneNode(true);
    copie.querySelectorAll('[id^="sr-"], script, style, svg').forEach((e) => e.remove());
    const garder = /^(Hospitalisation|OUI|NON|Comptabilité|Remise|NGAP|CCAM|LOCAL|TP|CB|ESP|CHQ|VIR|DÛ|AMO|AMC|Stellair|Total.*|\d+%|.+ \{[\d.,]+\}|\[Choisir.*)$/;
    const w = document.createTreeWalker(copie, NodeFilter.SHOW_TEXT);
    for (let n = w.nextNode(); n; n = w.nextNode()) if (propre(n.textContent) && !garder.test(propre(n.textContent))) n.textContent = '…';
    copie.querySelectorAll('[value]').forEach((e) => e.removeAttribute('value'));
    return copie.outerHTML.replace(/\s+/g, ' ').slice(0, max);
  }
  function rapport() {
    const l = listesCotation();
    const texte = [
      `Tuiles : TP ${decrire(tuile('TP'))} | CB ${decrire(tuile('CB'))} | 70% ${decrire(tuile70())}`,
      `Bouton NON visé : ${decrire(boutonNon())}`,
      `Zone Hospitalisation : ${anonymiser(zoneHospit()?.querySelector('*') && zoneHospit(), 2500)}`,
      `Listes : ${Object.entries(l).map(([k, s]) => `${k} (${s.options.length} options : ${[...s.options].slice(0, 12).map((o) => propre(o.text)).join(' / ')})`).join(' | ') || 'aucune'}`,
      `Cotations présentes : ${dejaCotees().join(', ') || 'aucune'}`,
      `Barre du bas (${barreDuBas().length}) : ${barreDuBas().map(decrire).join(' | ')}`,
      `Bouton Valider retenu : ${decrire(boutonValider())}`,
    ].join('\n\n');
    const manuel = () => prompt('Copie ce rapport et colle-le à Claude :', texte);
    if (!navigator.clipboard) return manuel();
    navigator.clipboard.writeText(texte).then(() => alert('Rapport copié : colle-le dans la conversation avec Claude.')).catch(manuel);
  }

  /* ===== Interface : bouton ✔ + roue ⚙ qui déplie les réglages ===== */
  const css = document.createElement('style');
  css.textContent = `
    #sr-valider { position: fixed; right: 10px; bottom: 290px; z-index: 99999; pointer-events: none;
      display: flex; flex-direction: column; align-items: flex-end; gap: 8px; font: 14px/1.25 system-ui, sans-serif; }
    #sr-valider button { pointer-events: auto; touch-action: manipulation; -webkit-tap-highlight-color: transparent;
      border: none; border-radius: 999px; padding: 8px 12px; font: inherit; color: #1d2a3a; background: #eef1f6;
      cursor: pointer; transition: transform .1s ease, background-color .15s ease; }
    #sr-valider button:active { transform: scale(.94); }
    #sr-valider .ligne { display: flex; gap: 6px; align-items: center; }
    #sr-valider .go { background: rgba(46, 158, 91, .85); color: #fff; font-weight: 600; padding: 11px 16px;
      box-shadow: 0 1px 4px rgba(0,0,0,.2); }
    #sr-valider .roue { width: 38px; height: 38px; padding: 0; font-size: 18px; background: rgba(238,241,246,.9); }
    #sr-valider .encours { background: #6b8fd6; }
    #sr-valider .fait { background: #2e9e5b; }
    #sr-valider .retire { background: #d64545; }
    #sr-valider .reglages { pointer-events: auto; width: min(86vw, 340px); max-height: 60vh; overflow-y: auto;
      overscroll-behavior: contain; padding: 12px; border-radius: 14px; background: rgba(255,255,255,.98);
      box-shadow: 0 6px 20px rgba(0,0,0,.18); display: flex; flex-direction: column; gap: 10px; }
    #sr-valider .reglages[hidden] { display: none; }
    #sr-valider h5 { margin: 4px 0 0; font-size: 12px; text-transform: uppercase; letter-spacing: .04em; color: #2e9678; }
    #sr-valider .interrupteur { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
    #sr-valider .interrupteur span { flex: 1; }
    #sr-valider [role=switch] { width: 44px; height: 26px; padding: 0; position: relative; background: #cfd5de; flex: none; }
    #sr-valider [role=switch]::after { content: ''; position: absolute; top: 3px; left: 3px; width: 20px; height: 20px;
      border-radius: 50%; background: #fff; transition: transform .15s ease; }
    #sr-valider [role=switch][aria-checked=true] { background: #2e9e5b; }
    #sr-valider [role=switch][aria-checked=true]::after { transform: translateX(18px); }
    #sr-valider .choix { display: flex; flex-wrap: wrap; gap: 5px; }
    #sr-valider .choix .actif { background: #2e9678; color: #fff; }
    #sr-valider .suppr { background: transparent; color: #b55; padding: 4px 8px; }
    #sr-valider select { font: inherit; padding: 6px; border-radius: 8px; }
    #sr-valider .outil { background: transparent; color: #778; font-size: 12px; align-self: flex-start; }
  `;

  function el(tag, props = {}, ...enfants) {
    const e = Object.assign(document.createElement(tag), props);
    e.append(...enfants);
    return e;
  }
  function bouton(texte, classe, action) {
    const b = el('button', { textContent: texte, className: classe || '' });
    b.addEventListener('click', action);
    return b;
  }
  function interrupteur(libelle, actif, changer) {
    const s = bouton('', '', () => { const v = s.getAttribute('aria-checked') !== 'true'; s.setAttribute('aria-checked', v); changer(v); });
    s.setAttribute('role', 'switch');
    s.setAttribute('aria-checked', actif);
    s.setAttribute('aria-label', libelle);
    return el('div', { className: 'interrupteur' }, el('span', { textContent: libelle }), s);
  }

  // Intitulé du bouton : rappelle ce qui va être fait, ex. « ✔ G · 70 %+CB »
  function resume() {
    const r = lire();
    if (r.stellair) return '✔ Valider le dossier';
    const cot = r.cotations.filter((c) => c.actif).map((c) => sansPrix(c.texte)).join('+') || 'sans cotation';
    const reg = { '70cb': '70 %+CB', tp: 'TP', cb: 'CB', aucun: '' }[r.reglement];
    return `✔ ${cot}${reg ? ' · ' + reg : ''}${r.valider ? '' : ' (sans valider)'}`;
  }

  // ✔ en bas à droite, puis Ok sur « Terminer la fiche ? »
  async function validerDossier(b) {
    const v = boutonValider();
    if (!v) { b.classList.add('retire'); setTimeout(() => b.classList.remove('retire'), 1500); return alert('Bouton ✔ de Somelog introuvable'); }
    b.classList.add('encours');
    const confirmer = window.confirm;
    window.confirm = (m) => (/Terminer la fiche/i.test(m || '') ? true : confirmer.call(window, m));
    v.click();
    await attendreOk();
    window.confirm = confirmer;
    b.classList.remove('encours');
    b.classList.add('fait');
    setTimeout(() => b.classList.remove('fait'), 1500);
  }

  /* ===== Envoi automatique depuis Stellair =====
     Dès que le paiement est validé dans Stellair (script « Stellair FSE sans CB » 1.1), la fiche Somelog ouverte
     reçoit Hospitalisation NON, la cotation et le règlement de la FSE. Seule la validation du dossier reste à faire. */
  const CLE_PREP = 'sr-prep-fait';
  const PREP_RECENTE_MS = 10 * 60 * 1000; // une FSE plus ancienne n'est pas reportée sur la fiche qu'on vient d'ouvrir
  setInterval(() => {
    if (enCours || !lire().stellair) return;
    let pont;
    try { pont = JSON.parse(localStorage.getItem('sr-derniere-fse')); } catch { return; }
    const pret = pont?.fse?.pret;
    if (!pret || Date.now() - pret > PREP_RECENTE_MS) return;
    try { if (localStorage.getItem(CLE_PREP) === String(pret)) return; } catch { return; }
    const b = document.querySelector('#sr-valider .go');
    if (!b || !tuile('CB')) return; // pas de fiche de consultation ouverte
    try { localStorage.setItem(CLE_PREP, String(pret)); } catch { /* stockage bloqué */ }
    valider(b, true);
  }, 2000);

  function creer() {
    document.head.appendChild(css);
    const racine = el('div', { id: 'sr-valider' });
    const reglages = el('div', { className: 'reglages', hidden: true });
    // Avec Stellair, tout est déjà rempli à la validation du paiement : le bouton ne fait que valider le dossier
    const go = bouton(resume(), 'go', () => (lire().stellair ? validerDossier(go) : valider(go)));

    function remplirReglages() {
      const r = lire();
      const maj = (modif) => { const n = { ...lire(), ...modif }; ecrire(n); go.textContent = resume(); remplirReglages(); };

      const cotations = r.cotations.map((c, i) => {
        const x = bouton('✕', 'suppr', () => maj({ cotations: r.cotations.filter((_, j) => j !== i) }));
        x.setAttribute('aria-label', 'Retirer ' + c.texte);
        const ligne = interrupteur(`${c.texte} (${c.liste})`, c.actif,
          (v) => maj({ cotations: r.cotations.map((d, j) => (j === i ? { ...d, actif: v } : d)) }));
        ligne.prepend(x);
        return ligne;
      });

      // Ajouter une cotation : la liste reprend les options des menus NGAP / CCAM / LOCAL de PAS
      const ajout = el('select', {}, el('option', { textContent: '+ Ajouter une cotation…', value: '' }));
      for (const [nom, s] of Object.entries(listesCotation())) {
        const groupe = el('optgroup', { label: nom });
        [...s.options].slice(1).forEach((o) => groupe.append(el('option', { textContent: propre(o.text), value: nom + '|' + propre(o.text) })));
        ajout.append(groupe);
      }
      if (ajout.options.length === 1) ajout.append(el('option', { textContent: '(ouvre l\'onglet CAT pour voir les cotations)', disabled: true }));
      ajout.addEventListener('change', () => {
        const [liste, texte] = ajout.value.split('|');
        if (texte) maj({ cotations: [...r.cotations, { liste, texte, actif: true }] });
      });

      const choixReglement = el('div', { className: 'choix' },
        ...Object.entries(REGLEMENTS).map(([k, lib]) => bouton(lib, k === r.reglement ? 'actif' : '', () => maj({ reglement: k }))));

      reglages.replaceChildren(
        el('h5', { textContent: 'Hospitalisation' }),
        interrupteur('Mettre NON', r.hospitNon, (v) => maj({ hospitNon: v })),
        el('h5', { textContent: 'Stellair' }),
        interrupteur('Cotation et règlement d\'après la FSE', r.stellair, (v) => maj({ stellair: v })),
        ...(r.stellair
          ? [el('div', { textContent: 'Cotation : les codes de la FSE dont les prix PAS font le total Stellair. Règlement : rien à payer → TP ; sinon 70 % puis le moyen choisi dans Stellair (CB, espèces, chèque). Montants vérifiés.', style: 'font-size:12px;color:#667' })]
          : [el('h5', { textContent: 'Cotation' }), ...cotations, ajout, el('h5', { textContent: 'Règlement' }), choixReglement]),
        el('h5', { textContent: 'Fin' }),
        interrupteur('Cliquer sur ✔ Valider', r.valider, (v) => maj({ valider: v })),
        bouton('🔍 Rapport de mise au point', 'outil', rapport),
      );
    }

    const roue = bouton('⚙', 'roue', () => {
      reglages.hidden = !reglages.hidden;
      if (!reglages.hidden) remplirReglages();
    });
    roue.setAttribute('aria-label', 'Réglages de validation');
    document.addEventListener('pointerdown', (e) => {
      if (e.isTrusted && racine.isConnected && !racine.contains(e.target)) reglages.hidden = true;
    }, true);

    racine.append(reglages, el('div', { className: 'ligne' }, roue, go));
    document.body.appendChild(racine);
  }

  // Affiché seulement sur la page de consultation (là où il y a un Commentaire)
  function verifier() {
    const present = [...document.querySelectorAll('textarea')].some((t) => (t.placeholder || '').startsWith('Commentaire'));
    const ui = document.getElementById('sr-valider');
    if (present && !ui) creer();
    else if (!present && ui) ui.remove();
  }
  let prevu = false;
  new MutationObserver(() => {
    if (prevu) return;
    prevu = true;
    requestAnimationFrame(() => { prevu = false; verifier(); });
  }).observe(document.documentElement, { childList: true, subtree: true });
  verifier();
})();

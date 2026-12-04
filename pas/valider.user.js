// ==UserScript==
// @name         Valider la consultation (bêta)
// @namespace    saisie-rapide-valider
// @version      0.4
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
  const propre = (t) => (t || '').replace(/\s+/g, ' ').trim();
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
  const dejaCotees = () => [...(zoneCompta()?.querySelectorAll('*') || [])]
    .filter((e) => !e.closest('select'))
    .map((e) => texteDirect(e).match(/^(.+?) \{[\d.,]+\}$/)?.[1]).filter(Boolean).map(sansPrix);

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
  const FSE_RECENTE_MS = 30 * 60 * 1000;
  const nombre = (t) => parseFloat(String(t || '').replace(/[^\d,.]/g, '').replace(',', '.'));
  const egal = (a, b) => Math.abs(a - b) < 0.011;

  // { fse } si la FSE est récente et faite pour le patient affiché dans PAS ; sinon { raison }
  function fseStellair() {
    let pont;
    try { pont = JSON.parse(localStorage.getItem('sr-derniere-fse')); } catch { pont = null; }
    if (!pont || Date.now() - pont.vu > 15000) return { raison: 'script « Stellair FSE sans CB » absent ou trop ancien (version 0.5 nécessaire)' };
    const f = pont.fse;
    // Une FSE faite avant la mise à jour 0.5 du script Stellair (onglet Stellair pas rechargé) n'est pas transmise
    if (!f || !f.t || f.total === undefined) return { raison: 'aucune FSE Stellair transmise depuis la mise à jour (recharge l\'onglet Stellair, puis repasse la carte Vitale)' };
    if (Date.now() - f.t > FSE_RECENTE_MS) return { raison: 'la dernière FSE Stellair a plus de 30 minutes' };
    if (!f.somelog || f.somelog.nom !== pont.patient.nom || f.somelog.ddn !== pont.patient.ddn) {
      return { raison: `la dernière FSE Stellair n'est pas celle de ce patient (${f.somelog ? f.somelog.nom : 'patient inconnu'})` };
    }
    const fse = { mode: f.mode, ald: !!f.ald, total: nombre(f.total), tiers: nombre(f.amo) + (nombre(f.amc) || 0), patient: nombre(f.patient) };
    if ([fse.total, fse.patient].some(isNaN)) return { raison: 'montants de la FSE illisibles' };
    if (isNaN(fse.tiers)) fse.tiers = fse.total - fse.patient;
    return { fse };
  }
  // Règlement à faire dans PAS : rien à payer → TP seul ; tout à payer → CB seul ; sinon 70 % puis CB
  const reglementPour = (fse) => (egal(fse.patient, 0) ? 'tp' : egal(fse.patient, fse.total) ? 'cb' : '70cb');
  console.assert(reglementPour({ total: 50, patient: 0 }) === 'tp' && reglementPour({ total: 30, patient: 30 }) === 'cb'
    && reglementPour({ total: 45, patient: 13.5 }) === '70cb');

  // Total affiché par PAS sous les cotations (« Total : 45.00 »)
  const totalPAS = () => nombre((zoneCompta()?.textContent.match(/Total\s*:\s*([\d.,]+)/) || [])[1]);

  /* ===== Le bouton ✔ ===== */
  async function valider(b) {
    const r = lire();
    const etapes = [];
    b.classList.add('encours');
    const fin = (ok, raison) => {
      b.classList.remove('encours');
      b.classList.add(ok ? 'fait' : 'retire');
      setTimeout(() => b.classList.remove('fait', 'retire'), 1500);
      if (!ok) alert(`Validation interrompue : ${raison}\n\nFait avant l'arrêt : ${etapes.join(', ') || 'rien'}`);
      return ok;
    };

    // La zone Comptabilité est dans l'onglet CAT
    if (!tuile('CB')) {
      const cat = parTexte('CAT')[0];
      if (cat) { cat.click(); await pause(400); }
    }
    if (!tuile('CB')) return fin(false, 'zone Comptabilité introuvable');

    if (r.hospitNon) {
      const non = boutonNon();
      if (!non) return fin(false, 'Hospitalisation OUI/NON introuvable');
      if (!(non.type === 'radio' && non.checked)) non.click();
      etapes.push('Hospitalisation NON');
      await pause(300);
    }

    const listes = listesCotation();
    for (const c of r.cotations.filter((x) => x.actif)) {
      // dans sa liste (NGAP…), sinon dans les deux autres
      const liste = [listes[c.liste], ...Object.values(listes)].find((l) => l && trouveOption(l, c.texte));
      const opt = liste && trouveOption(liste, c.texte);
      if (!opt) return fin(false, `cotation « ${c.texte} » introuvable dans les menus NGAP / CCAM / LOCAL`);
      if (dejaCotees().includes(sansPrix(c.texte))) {
        etapes.push(`${sansPrix(c.texte)} déjà présent`);
        continue;
      }
      setValue(liste, opt.value);
      etapes.push(c.texte);
      await pause(700); // PAS ajoute la cotation et recalcule le total
    }

    // Règlement : d'après la FSE Stellair si l'option est active, sinon le réglage fixe
    let reglement = r.reglement;
    let fse = null;
    if (r.stellair) {
      const lu = fseStellair();
      if (!lu.fse) return fin(false, `${lu.raison}. Règlement non fait (désactive « D'après la FSE Stellair » dans ⚙ pour utiliser le réglage fixe).`);
      fse = lu.fse;
      // La cotation de PAS doit donner le même total que la FSE (SNP ou ECG oublié d'un côté…)
      const t = totalPAS();
      if (!egal(t, fse.total)) return fin(false, `total PAS ${isNaN(t) ? 'illisible' : t.toFixed(2)} ≠ total FSE Stellair ${fse.total.toFixed(2)} : vérifie la cotation`);
      reglement = reglementPour(fse);
      etapes.push(`FSE Stellair ${fse.mode || ''}${fse.ald ? ' (ALD)' : ''}`.trim());
    }

    if (reglement !== 'aucun') {
      const cases = ['TP', 'CB', 'ESP', 'CHQ', 'VIR'].map(casePaiement).filter(Boolean);
      if (cases.some((c) => propre(c.value))) {
        etapes.push('règlement déjà saisi, laissé tel quel'); // jamais de double encaissement
      } else {
        const ordre = { '70cb': [tuile70, () => tuile('CB')], tp: [() => tuile('TP')], cb: [() => tuile('CB')] }[reglement];
        for (const t of ordre) {
          const el = t();
          if (!el) return fin(false, 'tuile de règlement introuvable');
          el.click();
          await pause(400);
        }
        if (!cases.some((c) => propre(c.value))) return fin(false, 'le règlement ne s\'est pas rempli');
        etapes.push(REGLEMENTS[reglement]);
      }
      // Les montants de PAS doivent être ceux de la FSE : TP = part AMO + AMC, CB = reste à payer
      if (fse) {
        const tp = nombre(casePaiement('TP')?.value) || 0;
        const cb = nombre(casePaiement('CB')?.value) || 0;
        if (!egal(tp, fse.tiers) || !egal(cb, fse.patient)) {
          return fin(false, `montants PAS (TP ${tp.toFixed(2)}, CB ${cb.toFixed(2)}) ≠ FSE Stellair (tiers payant ${fse.tiers.toFixed(2)}, patient ${fse.patient.toFixed(2)}) : corrige à la main`);
        }
      }
    }

    if (r.valider) {
      const v = boutonValider();
      if (!v) return fin(false, 'bouton ✔ Valider introuvable (rien n\'a été validé)');
      await pause(300);
      v.click();
      etapes.push('Valider');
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
    const cot = r.cotations.filter((c) => c.actif).map((c) => sansPrix(c.texte)).join('+') || 'sans cotation';
    const reg = r.stellair ? 'Stellair' : { '70cb': '70 %+CB', tp: 'TP', cb: 'CB', aucun: '' }[r.reglement];
    return `✔ ${cot}${reg ? ' · ' + reg : ''}${r.valider ? '' : ' (sans valider)'}`;
  }

  function creer() {
    document.head.appendChild(css);
    const racine = el('div', { id: 'sr-valider' });
    const reglages = el('div', { className: 'reglages', hidden: true });
    const go = bouton(resume(), 'go', () => valider(go));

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
        el('h5', { textContent: 'Cotation' }),
        ...cotations, ajout,
        el('h5', { textContent: 'Règlement' }),
        interrupteur('D\'après la FSE Stellair', r.stellair, (v) => maj({ stellair: v })),
        ...(r.stellair ? [el('div', { textContent: 'Rien à payer → TP seul · tout à payer → CB seul · sinon 70 % puis CB. Montants vérifiés avec la FSE.', style: 'font-size:12px;color:#667' })] : [choixReglement]),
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

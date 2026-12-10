/* demo.js — Mode démo : tout se passe dans le navigateur (aucun serveur, aucune radio).
 *  - on pose des balises au clic,
 *  - on lance des drones (scénarios + type), qui volent sur la carte,
 *  - chaque balise « entend » un drone s'il est dans sa portée (curseur),
 *  - à 2 balises ou plus, on triangule : la zone estimée s'allume et on la compare au drone réel,
 *  - « Lancer la démo vidéo » joue un scénario de ~90 s avec sous-titres.
 */
"use strict";

const TYPES = {
  fpv:  { nom: "FPV",          vitesse: 22, bruit: 1.0 },   // m/s, facteur de portée (plus bruyant = entendu plus loin)
  dji:  { nom: "Quadri DJI",   vitesse: 10, bruit: 0.7 },
  aile: { nom: "Voilure fixe", vitesse: 18, bruit: 1.3 },
};
const BRUIT_MESURE = 0.12;   // erreur sur la distance estimée par le son (±12 %)

const D = {
  balises: [], drones: [], notes: [], portee: 100, type: "fpv", vitesse: 1, pause: false,
  verite: true, poser: false, cinema: false, enDemo: false, nDrone: 0, alerteAcq: false,
};

// ---------------------------------------------------------------- carte
const M = creerCarte("carte", { minZoom: 12 });
const carte = M.carte;
M.definirZone(SITE.lat, SITE.lon, 4000);
carte.setView([SITE.lat, SITE.lon], 16);
$("c-calque").onclick = () => $("c-calque").classList.toggle("actif", M.basculerCalque());
$("c-centre").onclick = () => recentrer();

const dessin = new DessinBalises(carte, { onClic: (id) => { dessin.selectionner(dessin.sel === id ? null : id); term.filtrerBalise(dessin.sel); } });
// ------------------------------------------------- « Retour » (annuler)
const historique = [];   // pile d'actions annulables : { nom, annuler() }
function memoriser(nom, annuler) { historique.push({ nom, annuler }); if (historique.length > 50) historique.shift(); }
function retour() {
  if (outils.retirerPoint()) return;              // pendant un tracé : enlève le dernier point
  if (D.poser) { modePoser(false); return; }
  const a = historique.pop();
  if (!a) { toast("Rien à annuler"); return; }
  a.annuler(); term.log("INFO", `Retour : « ${a.nom} » annulé`); toast(`Annulé : ${a.nom}`);
}
document.addEventListener("keydown", (ev) => {
  if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "z" && $("voile").hidden) { ev.preventDefault(); retour(); }
  if (ev.key === "Delete" && dessin.sel && $("voile").hidden && !/INPUT|TEXTAREA/.test(document.activeElement.tagName)) supprimerBalise(dessin.sel);
});

function ajouterNote(n, memo = true) {
  D.notes.push(n); notesVue.rendre(D.notes);
  if (memo) memoriser(`marque ${n.libelle || n.type}`, () => { D.notes = D.notes.filter((x) => x !== n); notesVue.rendre(D.notes); });
}
const notesVue = new DessinNotes(carte, {
  passerClic: () => outils.actif() || D.poser,
  onSupprimer: (id) => {
    const n = D.notes.find((x) => x.id === id);
    D.notes = D.notes.filter((x) => x.id !== id); notesVue.rendre(D.notes);
    if (n) memoriser(`suppression de ${n.libelle || n.type}`, () => { D.notes.push(n); notesVue.rendre(D.notes); });
  },
});
const outils = new OutilsMarquage(carte, {
  barre: $("outils"), aide: $("aide-outil"), auteur: () => "Démo",
  onNote: (n) => { ajouterNote({ ...n, id: Math.random().toString(36).slice(2, 9), ts: maintenant() }); term.log("INFO", `Marque ajoutée : ${n.libelle || n.type}`); },
  horsOutil: () => modePoser(false),
});
$("btn-retour").onclick = retour;
const coucheDrones = L.layerGroup().addTo(carte);
const coucheEstim = L.layerGroup().addTo(carte);
const term = new Terminal({ boite: $("term-lignes"), filtres: $("filtres"), pause: $("btn-pause"), filtreTag: $("filtre-balise"),
  onClicBalise: (id) => {
    const b = D.balises.find((x) => x.id === id);
    if (b) { carte.flyTo([b.lat, b.lon], Math.max(carte.getZoom(), 17)); setTimeout(() => dessin.clignoter(id), 600); }
    else { dessin.selectionner(null); term.filtrerBalise(null); }
  } });

// --------------------------------------------------------------- balises
function modePoser(on) {
  D.poser = on; $("btn-poser").classList.toggle("actif", on);
  $("btn-poser").textContent = on ? "Clique sur la carte…" : "Poser une balise";
  carte.getContainer().style.cursor = on ? "crosshair" : "";
  if (on && outils.actif()) outils.choisir(null);
}
$("btn-poser").onclick = () => modePoser(!D.poser);
carte.on("click", (ev) => { if (D.poser) poserBalise(ev.latlng.lat, ev.latlng.lng); });

function poserBalise(lat, lon) {
  let n = 1; while (D.balises.some((b) => b.id === "B" + n)) n++;
  const b = { id: "B" + n, nom: "B" + n, lat, lon, etat: "ecoute", detections: {}, batt: +(4.05 + Math.random() * 0.12).toFixed(2) };
  D.balises.push(b);
  term.log("INFO", `Balise posée · ${fmtCoord(lat, lon)} · écoute active`, b.id);
  majBalise(b); majListe();
  memoriser(`pose de ${b.id}`, () => supprimerBalise(b.id, false));
  return b;
}
function supprimerBalise(id, memo = true) {
  const b = D.balises.find((x) => x.id === id); if (!b) return;
  D.balises = D.balises.filter((x) => x !== b);
  dessin.effacer(id); if (dessin.sel === id) { dessin.selectionner(null); term.filtrerBalise(null); }
  term.log("INFO", "Balise supprimée", id);
  majListe();
  if (memo) memoriser(`suppression de ${id}`, () => { b.detections = {}; D.balises.push(b); majBalise(b); majListe(); term.log("INFO", "Balise remise", id); });
}
$("btn-effacer").onclick = () => { if (!D.balises.length && !D.notes.length || confirm("Tout effacer (balises, drones, marques) ?")) reinitialiser(); };
function reinitialiser() {
  D.balises = []; D.drones = []; D.notes = []; historique.length = 0;
  dessin.toutEffacer(); coucheDrones.clearLayers(); coucheEstim.clearLayers(); notesVue.rendre([]);
  majListe(); majBandeau(); term.log("INFO", "Simulation remise à zéro");
}

function majBalise(b) {
  const det = Object.values(b.detections);
  const proche = det.sort((x, y) => x.est - y.est)[0];
  b.etat = proche ? (proche.niveau === "ROUGE" ? "detection" : "orange") : "ecoute";
  b.rayon_m = proche ? proche.est : null;
  b.ondeM = Math.max(60, D.portee * 1.1);
  b.fiche = `<b>${b.nom}</b><br>Batterie ${b.batt} V · GPS OK<br>Portée ~${D.portee} m` +
    (proche ? `<br><span style="color:${proche.niveau === "ROUGE" ? "#ff5a3c" : "#f5a524"}">Drone à ~${Math.round(proche.est)} m</span>` : "");
  dessin.dessiner(b);
}
function majListe() {
  $("nb-balises").textContent = D.balises.length;
  $("liste-balises").innerHTML = D.balises.length ? D.balises.map((b) => {
    const past = { ecoute: "ok", orange: "ora", detection: "det" }[b.etat];
    const n = Object.keys(b.detections).length;
    return `<div class="balise-ligne" data-id="${b.id}"><span class="pastille ${past}"></span><span class="nom">${b.nom}</span>
      <span class="info">${n ? n + " drone" + (n > 1 ? "s" : "") : b.batt + " V"}</span>
      <button class="btn-x" data-suppr="${b.id}" title="Supprimer cette balise">✕</button></div>`;
  }).join("") : '<div class="petit">Clique « Poser une balise » puis sur la carte.</div>';
  document.querySelectorAll("#liste-balises .balise-ligne").forEach((el) => el.onclick = (ev) => {
    if (ev.target.closest("[data-suppr]")) { supprimerBalise(el.dataset.id); return; }
    const b = D.balises.find((x) => x.id === el.dataset.id); dessin.selectionner(b.id); carte.flyTo([b.lat, b.lon], 17); dessin.clignoter(b.id);
  });
}

// ------------------------------------------------------------- réglages
$("portee").oninput = () => {
  D.portee = +$("portee").value; $("val-portee").textContent = D.portee + " m";
  D.balises.forEach(majBalise);
};
$("types").onclick = (ev) => {
  const b = ev.target.closest("[data-type]"); if (!b) return;
  D.type = b.dataset.type; document.querySelectorAll("#types .btn").forEach((x) => x.classList.toggle("actif", x === b));
};
$("vitesses").onclick = (ev) => {
  const b = ev.target.closest("[data-v]"); if (!b) return;
  D.vitesse = +b.dataset.v; document.querySelectorAll("#vitesses [data-v]").forEach((x) => x.classList.toggle("actif", x === b));
};
$("btn-pause-sim").onclick = () => { D.pause = !D.pause; $("btn-pause-sim").classList.toggle("actif", D.pause); $("btn-pause-sim").textContent = D.pause ? "Reprendre" : "Pause"; };
$("btn-verite").onclick = () => { D.verite = !D.verite; $("btn-verite").classList.toggle("actif", D.verite); D.verite ? coucheDrones.addTo(carte) : carte.removeLayer(coucheDrones); };
function cinema(on) {
  D.cinema = on; document.body.classList.toggle("cinema", on); $("btn-cinema").classList.toggle("actif", on);
  setTimeout(() => carte.invalidateSize(), 50);
}
$("btn-cinema").onclick = () => cinema(!D.cinema);
$("sortir-cinema").onclick = () => cinema(false);
document.addEventListener("keydown", (ev) => { if ((ev.key === "c" || ev.key === "C") && $("voile").hidden && !/INPUT|TEXTAREA/.test(document.activeElement.tagName)) cinema(!D.cinema); });
$("btn-son").onclick = () => { Son.activer(!Son.actif); $("btn-son").textContent = Son.actif ? "Son activé" : "Activer le son"; majBandeau(); };

// ---------------------------------------------------------------- drones
const enMetres = (lat, lon, o) => [(lon - o[1]) * 111320 * Math.cos(o[0] * Math.PI / 180), (lat - o[0]) * 111320];
const enLatLon = (x, y, o) => [o[0] + y / 111320, o[1] + x / (111320 * Math.cos(o[0] * Math.PI / 180))];
const gauss = () => { let u = 0, v = 0; while (!u) u = Math.random(); while (!v) v = Math.random(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); };

function centreBalises() {
  if (!D.balises.length) return [SITE.lat, SITE.lon];
  return [D.balises.reduce((s, b) => s + b.lat, 0) / D.balises.length, D.balises.reduce((s, b) => s + b.lon, 0) / D.balises.length];
}

function lancerDrone(type, chemin, { pause = null, vitesse = null } = {}) {
  const id = "D" + (++D.nDrone);
  const t = TYPES[type];
  const d = { id, type, chemin, seg: 0, pos: chemin[0].slice(), vitesse: vitesse || t.vitesse, pause, trace: [], estim: null, vuPar: new Set(), localise: false, fini: false };
  d.marker = L.marker(d.pos, { interactive: false, zIndexOffset: 2000,
    icon: L.divIcon({ className: "drone-icone", html: new ms.Symbol("SHAPMFQ--------", { size: 20 }).asSVG(), iconSize: [30, 30], iconAnchor: [15, 15] }) }).addTo(coucheDrones);
  d.marker.bindTooltip(`${t.nom} · réel`, { permanent: true, direction: "bottom", className: "drone-lib", offset: [0, 10] });
  d.ligne = L.polyline([], { color: "#ff5a3c", weight: 2, opacity: .55, dashArray: "2 5", interactive: false }).addTo(coucheDrones);
  D.drones.push(d);
  term.log("INFO", `[simulation] ${t.nom} lancé (${id}) — invisible pour le système tant qu'aucune balise ne l'entend`);
  return d;
}

/* Chemin qui traverse la zone des balises en passant à `ecart` m du centre, venant de l'angle `ang`. */
function traversee(ang, ecart = 0, R = null) {
  const c = centreBalises();
  R = R || Math.max(500, D.portee * 3.5);
  const ux = Math.cos(ang), uy = Math.sin(ang), nx = -uy, ny = ux;
  return [enLatLon(-ux * R + nx * ecart, -uy * R + ny * ecart, c), enLatLon(ux * R + nx * ecart, uy * R + ny * ecart, c)];
}

const SCENARIOS = {
  isole() { lancerDrone(D.type, traversee(Math.random() * 6.28, (Math.random() - .5) * 80)); },
  essaim() {
    const a = Math.random() * 6.28;
    [-70, 0, 70].forEach((e, i) => setTimeout(() => lancerDrone(D.type, traversee(a, e)), i * 900));
  },
  rapide() { lancerDrone("fpv", traversee(Math.random() * 6.28, (Math.random() - .5) * 40), { vitesse: 32 }); },
  stationnaire() {
    const c = centreBalises(), a = Math.random() * 6.28, R = Math.max(500, D.portee * 3.5);
    const cible = enLatLon(Math.cos(a + 1) * 40, Math.sin(a + 1) * 40, c);
    lancerDrone(D.type, [enLatLon(Math.cos(a) * R, Math.sin(a) * R, c), cible, enLatLon(-Math.cos(a) * R, -Math.sin(a) * R, c)], { pause: { seg: 1, duree: 18 } });
  },
};
$("scenarios").onclick = (ev) => {
  const b = ev.target.closest("[data-sc]"); if (!b) return;
  if (!D.balises.length) { toast("Pose d'abord au moins une balise"); return; }
  SCENARIOS[b.dataset.sc]();
};

// ------------------------------------------------------------- moteur
/* Trilatération : point qui colle le mieux aux distances estimées (descente de gradient en mètres). */
function trilaterer(mesures, depart) {
  const o = [mesures[0].b.lat, mesures[0].b.lon];
  const pts = mesures.map((m) => ({ p: enMetres(m.b.lat, m.b.lon, o), r: m.est }));
  let [x, y] = depart ? enMetres(depart[0], depart[1], o) : [pts.reduce((s, q) => s + q.p[0], 0) / pts.length + 1, pts.reduce((s, q) => s + q.p[1], 0) / pts.length + 1];
  for (let i = 0; i < 80; i++) {
    let gx = 0, gy = 0;
    for (const q of pts) {
      const dx = x - q.p[0], dy = y - q.p[1], dist = Math.hypot(dx, dy) || 1e-6, e = dist - q.r;
      gx += e * dx / dist; gy += e * dy / dist;
    }
    x -= 0.5 * gx / pts.length; y -= 0.5 * gy / pts.length;
  }
  const residu = Math.sqrt(pts.reduce((s, q) => s + (Math.hypot(x - q.p[0], y - q.p[1]) - q.r) ** 2, 0) / pts.length);
  return { pos: enLatLon(x, y, o), residu };
}

let dernierTic = performance.now();
function tic() {
  const t = performance.now(), dtReel = (t - dernierTic) / 1000; dernierTic = t;
  if (!D.pause) avancer(Math.min(0.5, dtReel) * D.vitesse);
  requestAnimationFrame(tic);
}

let accu = 0;
function avancer(dt) {
  // 1. déplacer les drones
  for (const d of D.drones) {
    if (d.fini) continue;
    if (d.pause && d.seg === d.pause.seg && d.pause.duree > 0) { d.pause.duree -= dt; }
    else {
      let reste = d.vitesse * dt;
      while (reste > 0 && d.seg < d.chemin.length - 1) {
        const cible = d.chemin[d.seg + 1], [dx, dy] = enMetres(cible[0], cible[1], d.pos), dist = Math.hypot(dx, dy);
        if (dist <= reste) { d.pos = cible.slice(); d.seg++; reste -= dist; }
        else { d.pos = enLatLon(dx / dist * reste, dy / dist * reste, d.pos); reste = 0; }
      }
      if (d.seg >= d.chemin.length - 1) d.fini = true;
    }
    d.trace.push(d.pos.slice()); if (d.trace.length > 160) d.trace.shift();
  }
  // 2. la détection n'est recalculée que 5 fois par seconde (comme des fenêtres audio)
  accu += dt; if (accu < 0.2) { dessinerDrones(); return; } accu = 0;
  for (const b of D.balises) {
    const avant = { ...b.detections };
    b.detections = {};
    for (const d of D.drones) {
      if (d.fini) continue;
      const [dx, dy] = enMetres(d.pos[0], d.pos[1], [b.lat, b.lon]), dist = Math.hypot(dx, dy);
      const portee = D.portee * TYPES[d.type].bruit;
      if (dist > portee) continue;
      const niveau = dist < portee * 0.55 ? "ROUGE" : "ORANGE";
      const est = Math.max(8, dist * (1 + gauss() * BRUIT_MESURE));
      b.detections[d.id] = { niveau, est, conf: +(0.62 + 0.36 * (1 - dist / portee)).toFixed(2) };
      const prec = avant[d.id];
      if (!prec) term.log(niveau === "ROUGE" ? "ALERTE" : "WARN", `Drone ${niveau === "ROUGE" ? "confirmé" : "probable"} · confiance ${b.detections[d.id].conf} · ~${Math.round(est)} m`, b.id);
      else if (prec.niveau !== niveau && niveau === "ROUGE") { term.log("ALERTE", `Drone confirmé · ~${Math.round(est)} m`, b.id); D.alerteAcq = false; }
      d.vuPar.add(b.id);
    }
    for (const id of Object.keys(avant)) if (!b.detections[id]) term.log("INFO", "Fin de détection, retour en écoute", b.id);
    majBalise(b);
  }
  // 3. fusion + triangulation par drone
  for (const d of D.drones) {
    if (d.fini) { if (d.marker) nettoyerDrone(d); continue; }
    const mes = D.balises.filter((b) => b.detections[d.id]).map((b) => ({ b, est: b.detections[d.id].est }));
    if (mes.length >= 2) {
      const r = trilaterer(mes, d.estim && d.estim.pos);
      const lissage = d.estim ? 0.35 : 1;
      const pos = d.estim ? [d.estim.pos[0] + (r.pos[0] - d.estim.pos[0]) * lissage, d.estim.pos[1] + (r.pos[1] - d.estim.pos[1]) * lissage] : r.pos;
      const incert = Math.max(8, (mes.reduce((s, m) => s + m.est, 0) / mes.length) * BRUIT_MESURE * (mes.length === 2 ? 1.8 : 1.1) + r.residu);
      d.estim = { pos, incert, n: mes.length };
      const ids = mes.map((m) => m.b.id).join(", ");
      if (!d.localise) {
        d.localise = true;
        term.log("ALERTE", `FUSION ${mes.length}/${D.balises.length} : drone confirmé par ${ids} — zone probable ±${Math.round(incert)} m`);
        if (D.surLocalise) D.surLocalise(d, mes.length);
      }
      if (mes.length >= 3 && !d.localise3) {
        d.localise3 = true;
        const err = carte.distance(pos, d.pos);
        term.log("ALERTE", `Triangulation ${ids} : drone localisé ±${Math.round(incert)} m (écart avec la position réelle : ${Math.round(err)} m)`);
      }
    } else d.estim = null;
  }
  dessinerDrones(); majListe(); majBandeau(); majHud();
  if ((D.cinema || D.enDemo) && D.drones.length) suivreCamera();
}

function nettoyerDrone(d) {
  coucheDrones.removeLayer(d.marker); coucheDrones.removeLayer(d.ligne);
  if (d.zone) { coucheEstim.removeLayer(d.zone); d.zone = null; }
  d.marker = null;
  term.log("INFO", `[simulation] ${TYPES[d.type].nom} ${d.id} sorti de la zone` + (d.vuPar.size ? ` (entendu par ${[...d.vuPar].join(", ")})` : " sans être entendu"));
  D.drones = D.drones.filter((x) => x !== d);
}

function dessinerDrones() {
  for (const d of D.drones) {
    if (!d.marker) continue;
    d.marker.setLatLng(d.pos); d.ligne.setLatLngs(d.trace);
    if (d.estim) {
      const lib = `${d.estim.n >= 3 ? "Drone localisé" : "Zone probable"} ±${Math.round(d.estim.incert)} m`;
      if (!d.zone) {
        d.zone = L.circle(d.estim.pos, { radius: d.estim.incert, color: "#ff5a3c", weight: 2, fillColor: "#ff5a3c", fillOpacity: .28, className: "estim", interactive: false }).addTo(coucheEstim);
        d.zone.bindTooltip(lib, { permanent: true, direction: "right", className: "estim-lib", offset: [10, 0] });
      }
      d.zone.setLatLng(d.estim.pos); d.zone.setRadius(d.estim.incert); d.zone.setTooltipContent(lib);
    } else if (d.zone) { coucheEstim.removeLayer(d.zone); d.zone = null; }
  }
}

function majBandeau() {
  const rouges = D.balises.filter((b) => Object.values(b.detections).some((x) => x.niveau === "ROUGE"));
  const on = rouges.length > 0 && !D.alerteAcq;
  $("bandeau").hidden = !on; document.body.classList.toggle("alarme", on);
  if (on) $("bandeau-texte").textContent = `ALERTE · drone confirmé · ${rouges.map((b) => b.id).join(", ")}`;
  if (!rouges.length) D.alerteAcq = false;
  Son.alarme(on);
}
$("bandeau-acq").onclick = () => { D.alerteAcq = true; term.log("INFO", "Alerte acquittée"); majBandeau(); };

function majHud() {
  const det = D.balises.filter((b) => Object.keys(b.detections).length).length;
  const loc = D.drones.filter((d) => d.estim).length;
  $("hud").innerHTML = `Balises <b>${D.balises.length}</b> · en détection <b>${det}</b><br>Drones en vol <b>${D.drones.length}</b> · localisés <b>${loc}</b><br>Portée <b>${D.portee} m</b> · x${D.vitesse}`;
}

let derniereCam = 0;
function suivreCamera() {
  const t = performance.now(); if (t - derniereCam < 900) return; derniereCam = t;
  const pts = [];
  D.drones.forEach((d) => { if (d.vuPar.size || D.enDemo) pts.push(d.pos); if (d.estim) pts.push(d.estim.pos); });
  D.balises.forEach((b) => pts.push([b.lat, b.lon]));
  if (D.enDemo) SCHEMA.convoi.forEach((p) => pts.push(p));
  if (!pts.length) return;
  const b = L.latLngBounds(pts);
  carte.flyToBounds(b.pad(D.enDemo ? 0.12 : 0.2), { maxZoom: D.enDemo ? 16.8 : 17.5, duration: 0.9, easeLinearity: 0.5 });
}
function recentrer() {
  if (D.balises.length) carte.flyToBounds(L.latLngBounds(D.balises.map((b) => [b.lat, b.lon])).pad(0.6), { maxZoom: 17 });
  else carte.flyTo([SITE.lat, SITE.lon], 16);
}

// ------------------------------------------------------- démo vidéo auto
const attendre = (s) => new Promise((r) => setTimeout(r, s * 1000));
async function sousTitre(txt, petit = "", duree = null) {
  $("sous-titre").innerHTML = `${esc(txt)}${petit ? `<small>${esc(petit)}</small>` : ""}`;
  $("sous-titre").classList.add("vu");
  if (duree) { await attendre(duree); $("sous-titre").classList.remove("vu"); }
}
const cacherSousTitre = () => $("sous-titre").classList.remove("vu");

/* attend que les drones aient été entendus puis soient ressortis de la zone d'écoute, et les retire */
async function attendreSortie(drones, maxS = 60) {
  const t0 = performance.now();
  while ((performance.now() - t0) / 1000 < maxS) {
    const encore = drones.some((d) => !d.fini && (!d.vuPar.size || D.balises.some((b) => b.detections[d.id])));
    if (!encore) break;
    await attendre(0.5);
  }
  await attendre(1.5);
  drones.forEach((d) => { d.fini = true; });
}

/* Le schéma tactique de la vidéo (dessiné par l'équipe en mode opérationnel, le 10 déc.) */
const SCHEMA = {
  zones: [
    { style: "allie", libelle: "Zone alliée", coords: [[48.816435, 7.824872], [48.815292, 7.828599], [48.807665, 7.835032], [48.809177, 7.843354], [48.805211, 7.847795], [48.805279, 7.828752], [48.805917, 7.813334], [48.807228, 7.808381], [48.818081, 7.807922]] },
    { style: "neutre", libelle: "No man's land", coords: [[48.817774, 7.814982], [48.82365, 7.829578], [48.823876, 7.845978], [48.816869, 7.841599], [48.808054, 7.852246], [48.805567, 7.848382], [48.809862, 7.843832], [48.808167, 7.835331], [48.81557, 7.829578], [48.817152, 7.825285]] },
    { style: "ennemi", libelle: "Zone ennemie", coords: [[48.8179, 7.814407], [48.824652, 7.82904], [48.824492, 7.840332], [48.824412, 7.847375], [48.817101, 7.842639], [48.816022, 7.843429], [48.813145, 7.846464], [48.80831, 7.853204], [48.810668, 7.868079], [48.819498, 7.873421], [48.824452, 7.859943], [48.829767, 7.852597], [48.827889, 7.812161]] },
  ],
  convoi: [[48.808688, 7.840232], [48.811033, 7.837592], [48.813053, 7.838386], [48.814466, 7.837334]],
  basePC: [48.807126, 7.833289],
  baseEnnemie: [48.8160, 7.8545],          // à droite (à l'est) du convoi, dans la zone ennemie
  balises: [[48.813107, 7.842377], [48.811477, 7.8435], [48.814384, 7.840845]],   // B1, B2, B3
};
const PORTEE_VIDEO = 150;   // m : les balises du schéma sont à ~200 m les unes des autres

/* chemin départ -> passage (décalé de `ecart` m sur le côté) -> arrivée */
function cheminVia(depart, via, fin, ecart = 0) {
  const [dx, dy] = enMetres(fin[0], fin[1], depart), L_ = Math.hypot(dx, dy) || 1, nx = -dy / L_, ny = dx / L_;
  const dec = (p) => enLatLon(nx * ecart, ny * ecart, p);
  return [dec(depart), dec(via), dec(fin)];
}

/* Vidéo : l'approche est jouée en accéléré (x4, affiché dans le cadre), puis retour au temps réel dès qu'une balise entend un drone */
async function accelererJusquaDetection(drones, maxS = 40) {
  D.vitesse = 4; majHud();
  const t0 = performance.now();
  while ((performance.now() - t0) / 1000 < maxS && !drones.some((d) => d.vuPar.size)) await attendre(0.2);
  D.vitesse = 1; majHud();
}

async function demoVideo() {
  if (D.enDemo) return;
  D.enDemo = true; $("btn-video").disabled = true; $("btn-video").textContent = "Démo en cours…";
  reinitialiser(); modePoser(false);
  D.portee = PORTEE_VIDEO; $("portee").value = PORTEE_VIDEO; $("val-portee").textContent = PORTEE_VIDEO + " m"; D.vitesse = 1;
  const toutLeSchema = L.latLngBounds(SCHEMA.zones.flatMap((z) => z.coords));

  // 1. titre puis la vue satellite descend sur le site
  $("intro").hidden = false; $("intro").classList.remove("fin");
  carte.setView([SITE.lat, SITE.lon], 12.5);
  await attendre(3.2);
  $("intro").classList.add("fin");
  carte.flyToBounds(toutLeSchema, { duration: 4.5, padding: [20, 20] });
  await attendre(5); $("intro").hidden = true;

  // 2. le commandement pose la situation tactique
  sousTitre("La situation tactique", "Zone alliée, no man's land, zone ennemie — dessinées par le commandement");
  for (const z of SCHEMA.zones) {
    ajouterNote({ id: "z-" + z.style, type: "zone", style: z.style, coords: z.coords, libelle: z.libelle, auteur: "PC", ts: maintenant() }, false);
    await attendre(1.3);
  }
  ajouterNote({ id: "pc", type: "point", sidc: "SFGPI----------", coords: [SCHEMA.basePC], libelle: "Base PC", auteur: "PC", ts: maintenant() }, false);
  await attendre(1);
  ajouterNote({ id: "convoi", type: "ligne", style: "convoi", coords: SCHEMA.convoi, libelle: "Convoi Alpha", auteur: "PC", ts: maintenant() }, false);
  await attendre(1);
  ajouterNote({ id: "be", type: "point", sidc: "SHGPI----------", coords: [SCHEMA.baseEnnemie], libelle: "Base ennemie", auteur: "Renseignement", ts: maintenant() }, false);
  await attendre(2.5);

  // 3. déploiement des balises entre le convoi et la zone ennemie
  const zoneBalises = L.latLngBounds([...SCHEMA.balises, ...SCHEMA.convoi, SCHEMA.baseEnnemie]);
  carte.flyToBounds(zoneBalises.pad(0.1), { duration: 2.5 });
  sousTitre("Déploiement des balises acoustiques", "Larguées par drone devant le convoi, elles écoutent le ciel en permanence");
  await attendre(2.6);
  for (const p of SCHEMA.balises) { poserBalise(p[0], p[1]); await attendre(1.2); }
  await attendre(2);
  await sousTitre("Écoute permanente", "Rien dans le ciel : les ondes blanches montrent que les balises écoutent", 4);

  // 4. un FPV décolle de la base ennemie vers le convoi
  sousTitre("Un drone FPV décolle de la base ennemie", "Cible : le convoi Alpha. Le système ne le voit pas encore");
  // les balises du schéma sont presque alignées (B3–B1–B2) : le drone passe entre deux balises -> fusion à 2
  const [b1, b2, b3] = SCHEMA.balises, milieu = (p, q) => [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
  const entre13 = milieu(b1, b3), entre12 = milieu(b1, b2);
  const localise = new Promise((r) => { D.surLocalise = () => r(); });
  const fpv = lancerDrone("fpv", [SCHEMA.baseEnnemie, entre13, [48.8125, 7.8378]], { vitesse: 25 });
  await accelererJusquaDetection([fpv]);
  await Promise.race([localise, attendre(25)]);
  sousTitre("Fusion : deux balises entendent le même drone", "Chaque balise estime la distance au son — l'intersection des cercles donne la zone du drone");
  await attendreSortie([fpv]);
  cacherSousTitre(); await attendre(1);

  // 5. essaim venant du nord-est
  sousTitre("Essaim de 3 drones", "Chaque drone est suivi séparément, l'alerte part en quelques secondes");
  const essaim = [];
  for (const e of [-30, 0, 30]) essaim.push(lancerDrone("fpv", cheminVia([48.8150, 7.8520], entre12, [48.8095, 7.8385], e), { vitesse: 14 }));
  await accelererJusquaDetection(essaim);
  await attendre(12);
  sousTitre("Alerte, historique, export", "Tout est horodaté dans le terminal pour le débriefing");
  await attendreSortie(essaim);

  // 6. fin : retour sur toute la carte
  D.surLocalise = null;
  carte.flyToBounds(toutLeSchema, { duration: 3, padding: [20, 20] });
  await sousTitre("BOURDONS 54 — détecter · localiser · alerter", "Réseau de balises acoustiques à IA embarquée · Hackathon 54", 6);
  D.enDemo = false; $("btn-video").disabled = false; $("btn-video").textContent = "Lancer la démo vidéo";
}
$("btn-video").onclick = demoVideo;

// ---------------------------------------------------------------- départ
term.log("INFO", "Mode démo : simulation locale, aucune radio, aucun envoi");
majListe(); majHud();
requestAnimationFrame(tic);
if (location.hash === "#video") demoVideo();

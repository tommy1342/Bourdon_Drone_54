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
const notesVue = new DessinNotes(carte, { onSupprimer: (id) => { D.notes = D.notes.filter((n) => n.id !== id); notesVue.rendre(D.notes); } });
const outils = new OutilsMarquage(carte, {
  barre: $("outils"), aide: $("aide-outil"), auteur: () => "Démo",
  onNote: (n) => { D.notes.push({ ...n, id: Math.random().toString(36).slice(2, 9), ts: maintenant() }); notesVue.rendre(D.notes); term.log("INFO", `Marque ajoutée : ${n.libelle || n.type}`); },
  horsOutil: () => modePoser(false),
});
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
  return b;
}
$("btn-effacer").onclick = () => reinitialiser();
function reinitialiser() {
  D.balises = []; D.drones = []; D.notes = [];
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
      <span class="info">${n ? n + " drone" + (n > 1 ? "s" : "") : b.batt + " V"}</span></div>`;
  }).join("") : '<div class="petit">Clique « Poser une balise » puis sur la carte.</div>';
  document.querySelectorAll("#liste-balises .balise-ligne").forEach((el) => el.onclick = () => {
    const b = D.balises.find((x) => x.id === el.dataset.id); carte.flyTo([b.lat, b.lon], 17); dessin.clignoter(b.id);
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
  if (D.cinema || D.enDemo) suivreCamera();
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
  if (!pts.length) return;
  const b = L.latLngBounds(pts);
  carte.flyToBounds(b.pad(0.2), { maxZoom: 17.5, duration: 0.9, easeLinearity: 0.5 });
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

async function demoVideo() {
  if (D.enDemo) return;
  D.enDemo = true; $("btn-video").disabled = true; $("btn-video").textContent = "Démo en cours…";
  reinitialiser(); modePoser(false);
  D.portee = 100; $("portee").value = 100; $("val-portee").textContent = "100 m"; D.vitesse = 1;
  // 1. titre puis vue satellite qui descend sur le site
  $("intro").hidden = false; $("intro").classList.remove("fin");
  carte.setView([SITE.lat, SITE.lon], 13);
  await attendre(3.2);
  $("intro").classList.add("fin");
  carte.flyTo([SITE.lat, SITE.lon], 17.2, { duration: 5 });
  await attendre(5.5); $("intro").hidden = true;

  // 2. déploiement
  sousTitre("Déploiement des balises acoustiques", "Larguées par drone, chaque balise écoute le ciel en permanence (micro + IA embarquée)");
  // balises à ~130 m les unes des autres : avec 100 m de portée, leurs zones d'écoute se recouvrent
  const pos = [[-70, 35], [70, 45], [5, -75]];
  for (const [e, n] of pos) { poserBalise(...decaler(SITE.lat, SITE.lon, e, n)); await attendre(1.3); }
  await attendre(2.5);
  await sousTitre("Écoute permanente", "Rien dans le ciel : les ondes blanches montrent que les balises écoutent", 4);

  // 3. marques tactiques
  sousTitre("Le commandement annote la carte", "Convoi à protéger, zone sensible — symboles OTAN");
  const convoi = [decaler(SITE.lat, SITE.lon, -330, -190), decaler(SITE.lat, SITE.lon, -90, -120), decaler(SITE.lat, SITE.lon, 230, -110)];
  D.notes.push({ id: "n1", type: "ligne", style: "convoi", coords: convoi, libelle: "Convoi Alpha", auteur: "PC", ts: maintenant() });
  D.notes.push({ id: "n2", type: "zone", style: "proteger", coords: [decaler(SITE.lat, SITE.lon, 150, -60), decaler(SITE.lat, SITE.lon, 250, -60), decaler(SITE.lat, SITE.lon, 250, 30), decaler(SITE.lat, SITE.lon, 150, 30)], libelle: "Dépôt", auteur: "PC", ts: maintenant() });
  notesVue.rendre(D.notes);
  await attendre(4.5);

  // 4. un FPV approche
  sousTitre("Un drone FPV approche", "Le système ne le voit pas encore : seules les balises peuvent l'entendre");
  let localise = new Promise((r) => { D.surLocalise = () => r(); });
  const fpv = lancerDrone("fpv", traversee(-2.4, 5, 330), { vitesse: 9 });
  await Promise.race([localise, attendre(35)]);
  sousTitre("Triangulation : les cercles se croisent", "Chaque balise estime la distance au son — leur intersection localise le drone");
  await attendreSortie([fpv]);
  cacherSousTitre(); await attendre(1);

  // 5. essaim
  sousTitre("Essaim de 3 drones", "Chaque drone est suivi séparément, l'alerte part en quelques secondes");
  const a = 0.6;
  const essaim = [];
  for (const e of [-40, 0, 40]) { essaim.push(lancerDrone("dji", traversee(a, e, 330), { vitesse: 9 })); await attendre(0.8); }
  await attendre(16);
  sousTitre("Alerte, historique, export", "Tout est horodaté dans le terminal pour le débriefing");
  await attendreSortie(essaim);

  // 6. fin
  D.surLocalise = null;
  await sousTitre("BOURDONS 54 — détecter · localiser · alerter", "Réseau de balises acoustiques à IA embarquée · Hackathon 54", 6);
  D.enDemo = false; $("btn-video").disabled = false; $("btn-video").textContent = "Lancer la démo vidéo";
  recentrer();
}
$("btn-video").onclick = demoVideo;

// ---------------------------------------------------------------- départ
term.log("INFO", "Mode démo : simulation locale, aucune radio, aucun envoi");
majListe(); majHud();
requestAnimationFrame(tic);
if (location.hash === "#video") demoVideo();

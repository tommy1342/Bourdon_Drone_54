/* app.js — page du PC central BOURDONS 54 (modèle A).
 * Reçoit l'état en direct du serveur par WebSocket et dessine :
 *   - la carte (satellite IGN + calque schématique, déplaçable dans la zone du site),
 *   - les balises avec leurs ondes, les cercles de détection,
 *   - le panneau de gauche, le terminal, les marques des soldats.
 */
"use strict";

// --------------------------------------------------------------- réglages
const CENTRE = [48.81262246272025, 7.838759873343537];  // site du hackathon (Haguenau)
const RAYON_ZONE_M = 2000;        // on peut se déplacer dans un carré de ±2 km autour du site
const ONDE_M = 220;               // taille des ondes d'écoute (décoratives) en mètres
const RAYON_INCONNU_M = 100;      // cercle de détection si la trame ne donne pas le niveau sonore

const IGN = (layer, fmt) => "https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0" +
  `&LAYER=${layer}&STYLE=normal&TILEMATRIXSET=PM&FORMAT=${fmt}&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}`;

// Symboles APP-6 proposés (codes MIL-STD-2525C, dessinés par milsymbol)
const SYMBOLES = [
  ["Ennemi", [["SHGPU----------", "Unité"], ["SHGPUCI--------", "Infanterie"], ["SHGPUCA--------", "Blindé"],
              ["SHGPEV---------", "Véhicule"], ["SHGPI----------", "Base"], ["SHAPMFQ--------", "Drone"]]],
  ["Ami", [["SFGPU----------", "Unité"], ["SFGPUCI--------", "Infanterie"], ["SFGPEV---------", "Convoi"],
           ["SFGPI----------", "Base / PC"], ["SFGPUSM--------", "Médical"], ["SFAPMFQ--------", "Drone ami"]]],
  ["Autre", [["SNGPU----------", "Civils"], ["SUGPU----------", "Inconnu"], ["SUAPMFQ--------", "Drone inconnu"],
             ["DANGER", "Danger / IED"], ["OBS", "Observation"], ["CP", "Point contrôle"]]],
];
const STYLES_LIGNE = {
  convoi: { nom: "Itinéraire de convoi", color: "#5aa9ff", weight: 4, fleche: true },
  front:  { nom: "Ligne de front / limite", color: "#ff5a3c", weight: 3 },
  axe:    { nom: "Axe d'approche ennemi", color: "#f5a524", weight: 3, dashArray: "9 7", fleche: true },
  repere: { nom: "Repère / chemin", color: "#ffffff", weight: 2, dashArray: "2 6" },
};
const STYLES_ZONE = {
  prendre:    { nom: "Secteur à prendre", color: "#5aa9ff", fillOpacity: .14, dashArray: "6 5" },
  proteger:   { nom: "Zone à protéger", color: "#3ddc97", fillOpacity: .13 },
  surveiller: { nom: "Zone à surveiller", color: "#eab308", fillOpacity: .10 },
  interdite:  { nom: "Zone interdite", color: "#ff5a3c", fillOpacity: .20 },
};

// ----------------------------------------------------------------- état
const S = {
  balises: {}, alertes: {}, journal: [], notes: [], passerelle: {},
  sel: null, filtreNiv: "TOUT", pause: false, son: false,
  outil: null, trace: [], calque: false,
};
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const heure = (ts) => new Date(ts * 1000).toLocaleTimeString("fr-FR");
const ilya = (ts) => { if (!ts) return "—"; const s = Math.max(0, Math.round(Date.now() / 1000 - ts)); return s < 60 ? `${s} s` : `${Math.round(s / 60)} min`; };
const operateur = () => $("operateur").value.trim() || "opérateur";

// ================================================================ CARTE
const dLat = RAYON_ZONE_M / 111320, dLon = RAYON_ZONE_M / (111320 * Math.cos(CENTRE[0] * Math.PI / 180));
const ZONE = L.latLngBounds([CENTRE[0] - dLat, CENTRE[1] - dLon], [CENTRE[0] + dLat, CENTRE[1] + dLon]);

const carte = L.map("carte", {
  center: CENTRE, zoom: 16, minZoom: 14, maxZoom: 19,
  maxBounds: ZONE.pad(0.05), maxBoundsViscosity: 0.9,   // on se balade, mais pas hors de la zone
  zoomControl: false, attributionControl: true,
});
L.control.zoom({ position: "bottomright" }).addTo(carte);
L.control.scale({ position: "bottomleft", imperial: false }).addTo(carte);

/* Couche « hybride » : tuile téléchargée (dossier tuiles/) en priorité, sinon internet. */
const TuileHybride = L.TileLayer.extend({
  initialize(local, distant, opts) { this._distant = distant; L.TileLayer.prototype.initialize.call(this, local, opts); },
  createTile(coords, done) {
    const img = L.TileLayer.prototype.createTile.call(this, coords, done);
    const distant = L.Util.template(this._distant, { x: coords.x, y: coords.y, z: coords.z });
    img.addEventListener("error", function bascule() { img.removeEventListener("error", bascule); img.src = distant; });
    return img;
  },
});
const opts = { maxZoom: 19, maxNativeZoom: 19, bounds: ZONE.pad(0.1) };
const sat = new TuileHybride("tuiles/ortho/{z}/{x}/{y}.jpg", IGN("ORTHOIMAGERY.ORTHOPHOTOS", "image/jpeg"),
  { ...opts, className: "sat-sombre", attribution: "Photo et calques © IGN" }).addTo(carte);
const calqueRoutes = new TuileHybride("tuiles/routes/{z}/{x}/{y}.png", IGN("TRANSPORTNETWORKS.ROADS", "image/png"),
  { ...opts, className: "calque-routes", maxNativeZoom: 18 });
const calqueBati = new TuileHybride("tuiles/bati/{z}/{x}/{y}.png", IGN("BUILDINGS.BUILDINGS", "image/png"),
  { ...opts, className: "calque-bati", maxNativeZoom: 18 });

$("c-calque").onclick = () => {
  S.calque = !S.calque;
  $("c-calque").classList.toggle("actif", S.calque);
  const el = sat.getContainer();
  el.classList.toggle("sat-sombre", !S.calque); el.classList.toggle("sat-calque", S.calque);
  if (S.calque) { calqueRoutes.addTo(carte); calqueBati.addTo(carte); }
  else { carte.removeLayer(calqueRoutes); carte.removeLayer(calqueBati); }
};
$("c-centre").onclick = () => carte.flyTo(CENTRE, 16);

const coucheBalises = L.layerGroup().addTo(carte);
const coucheNotes = L.layerGroup().addTo(carte);
const coucheTrace = L.layerGroup().addTo(carte);
$("c-notes").onclick = () => {
  const on = !carte.hasLayer(coucheNotes);
  on ? coucheNotes.addTo(carte) : carte.removeLayer(coucheNotes);
  $("c-notes").classList.toggle("actif", on);
};

/* mètres -> pixels au zoom actuel (pour dimensionner les ondes) */
function pixels(latlng, metres) {
  const p1 = carte.latLngToLayerPoint(latlng);
  const autre = L.latLng(latlng.lat, latlng.lng + metres / (111320 * Math.cos(latlng.lat * Math.PI / 180)));
  return Math.abs(carte.latLngToLayerPoint(autre).x - p1.x);
}

// ============================================================== BALISES
const dessins = {};   // id -> {point, ondes, cercle}

function classeBalise(b) {
  if (b.etat === "hors_ligne") return "hors";
  if (b.etat === "incident") return "incident";
  if (b.detection) return b.detection.niveau === "ROUGE" ? "detection" : "orange";
  return "ecoute";
}

function ficheHTML(b) {
  const d = b.detection;
  return `<b>${esc(b.nom)}</b> <span style="color:#8b939b">${esc(b.id)}</span><br>` +
    `Batterie ${b.batterie_v ?? "—"} V · GPS ${esc(b.fix ?? "—")}<br>` +
    `RSSI ${b.rssi_dbm ?? "—"} dBm · vu il y a ${ilya(b.dernier_msg)}` +
    (d ? `<br><span style="color:${d.niveau === "ROUGE" ? "#ff5a3c" : "#f5a524"}">Drone ${d.niveau === "ROUGE" ? "confirmé" : "probable"} · conf. ${d.confiance ?? "?"}</span>` : "");
}

function dessinerBalise(b) {
  let d = dessins[b.id];
  if (b.lat == null || b.lon == null) {           // pas encore de position : rien sur la carte
    if (d) { coucheBalises.removeLayer(d.groupe); delete dessins[b.id]; }
    return;
  }
  const ll = L.latLng(b.lat, b.lon);
  const cls = classeBalise(b);
  if (!d) {
    d = dessins[b.id] = { groupe: L.layerGroup().addTo(coucheBalises) };
    d.ondes = L.marker(ll, { interactive: false, keyboard: false, icon: L.divIcon({ className: "", html: "" }) }).addTo(d.groupe);
    d.point = L.marker(ll, { icon: L.divIcon({ className: "", html: "", iconSize: [0, 0] }), zIndexOffset: 1000 }).addTo(d.groupe);
    d.point.bindTooltip("", { className: "fiche", direction: "top", offset: [0, -10] });
    d.point.on("click", () => selectionner(b.id, false));
  }
  d.ondes.setLatLng(ll); d.point.setLatLng(ll);

  // ondes : blanches à l'écoute, chaudes en détection, rien si hors ligne
  const taille = Math.max(40, pixels(ll, ONDE_M) * 2);
  d.ondes.setIcon(L.divIcon({ className: "", iconSize: [taille, taille],
    html: `<div class="ondes ${cls === "detection" ? "rouge" : cls}" style="width:${taille}px;height:${taille}px"><i></i><i></i><i></i></div>` }));
  d.point.setIcon(L.divIcon({ className: "", iconSize: [0, 0], iconAnchor: [6, 6],
    html: `<div class="point-balise ${cls} ${S.sel === b.id ? "sel" : ""}"><span class="pt"></span><span class="lb">${esc(b.nom)}</span></div>` }));
  d.point.setTooltipContent(ficheHTML(b));

  // cercle de détection : petit = son fort (drone proche), grand = son faible (loin)
  if (b.detection) {
    const r = b.detection.rayon_m ?? RAYON_INCONNU_M;
    const coul = b.detection.niveau === "ROUGE" ? "#ff5a3c" : "#f5a524";
    const style = { color: coul, weight: 2, fillColor: coul, fillOpacity: .16, dashArray: b.detection.rayon_m ? null : "4 6", className: "cercle-det", interactive: false };
    if (!d.cercle) d.cercle = L.circle(ll, { radius: r, ...style }).addTo(d.groupe);
    d.cercle.setLatLng(ll); d.cercle.setRadius(r); d.cercle.setStyle(style);
  } else if (d.cercle) { d.groupe.removeLayer(d.cercle); d.cercle = null; }
}
carte.on("zoomend", () => Object.values(S.balises).forEach(dessinerBalise));

// ======================================================= PANNEAU GAUCHE
function rendreGauche() {
  const liste = Object.values(S.balises).sort((a, b) => a.id.localeCompare(b.id));
  $("nb-ligne").textContent = `${liste.filter((b) => b.en_ligne).length}/${liste.length}`;
  const ouvertes = Object.values(S.alertes).filter((a) => !a.acquittee);
  $("nb-alertes").textContent = ouvertes.length;

  $("liste-balises").innerHTML = liste.length ? liste.map((b) => {
    const c = classeBalise(b);
    const past = { hors: "", incident: "inc", detection: "det", orange: "ora", ecoute: "ok" }[c];
    return `<div class="balise-ligne ${S.sel === b.id ? "sel" : ""}" data-id="${esc(b.id)}">
      <span class="pastille ${past}"></span><span class="nom">${esc(b.nom)}</span>
      ${b.enregistree ? "" : '<span class="badge att">non enregistrée</span>'}
      <span class="info">${b.batterie_v ?? "—"} V · ${ilya(b.dernier_msg)}</span></div>`;
  }).join("") : '<div class="petit">Aucune balise pour l\'instant. Scanne un tag NFC sur la passerelle.</div>';
  document.querySelectorAll(".balise-ligne").forEach((el) => el.onclick = () => selectionner(el.dataset.id, true));

  // alertes à acquitter
  $("bloc-alertes").hidden = !ouvertes.length;
  const noms = { DETECT_RED: "Drone confirmé", TAMPER: "Balise manipulée", IMPACT: "Choc" };
  $("liste-alertes").innerHTML = ouvertes.map((a) => `<div class="alerte"><span class="txt"><b>${esc(a.balise)}</b> ${noms[a.kind] || a.kind}
    <span class="petit">${heure(a.ts)}${a.nb > 1 ? " · ×" + a.nb : ""}</span></span>
    <button class="btn-alerte" data-acq="${a.id}">Acquitter</button></div>`).join("");
  document.querySelectorAll("[data-acq]").forEach((el) => el.onclick = () => acquitter(el.dataset.acq));

  // bandeau
  $("bandeau").hidden = !ouvertes.length;
  document.body.classList.toggle("alarme", ouvertes.length > 0);
  if (ouvertes.length) {
    const a = ouvertes.sort((x, y) => y.ts - x.ts)[0];
    $("bandeau-texte").textContent = `ALERTE · ${a.balise} · ${noms[a.kind] || a.kind}` + (ouvertes.length > 1 ? `  (+${ouvertes.length - 1})` : "");
    $("bandeau-acq").onclick = () => acquitter(a.id);
  }
  rendreDetail();
}

function rendreDetail() {
  const b = S.balises[S.sel];
  $("detail").hidden = !b;
  if (!b) return;
  const d = b.detection;
  $("detail").innerHTML = `
    <div class="det-titre"><b>${esc(b.nom)}</b><button class="btn" id="det-fermer">Fermer</button></div>
    <dl>
      <dt>Identifiant</dt><dd>${esc(b.id)}</dd>
      <dt>Tag NFC</dt><dd>${esc(b.uid_nfc || "—")}</dd>
      <dt>État</dt><dd>${{ ecoute: "écoute", detection: "détection", hors_ligne: "hors ligne", incident: "incident" }[b.etat] || esc(b.etat)}</dd>
      <dt>Batterie</dt><dd>${b.batterie_v ?? "—"} V</dd>
      <dt>GPS</dt><dd>${esc(b.fix ?? "—")} · ${b.sats ?? "—"} sat.</dd>
      <dt>Position</dt><dd>${b.lat != null ? b.lat.toFixed(5) + ", " + b.lon.toFixed(5) : "inconnue"}${b.pos_figee ? " (figée)" : ""}</dd>
      <dt>Radio</dt><dd>${b.rssi_dbm ?? "—"} dBm · SNR ${b.snr_db ?? "—"}</dd>
      <dt>Compteur</dt><dd>${b.seq ?? "—"} · ${b.rejets} rejet(s)</dd>
      <dt>Dernier msg</dt><dd>il y a ${ilya(b.dernier_msg)}</dd>
      ${d ? `<dt>Détection</dt><dd>${d.niveau} · ${d.confiance ?? "?"} · ${d.dbfs ?? "?"} dBFS</dd>` : ""}
    </dl>
    <div class="rangee">
      <button class="btn" id="det-centrer">Centrer</button>
      <button class="btn" id="det-figer">${b.pos_figee ? "Modifier position" : "Figer position"}</button>
      <button class="btn" id="det-reinit" title="Si la balise a redémarré, son compteur repart de 0">Réinit. compteur</button>
    </div>`;
  $("det-fermer").onclick = () => selectionner(null);
  $("det-centrer").onclick = () => b.lat != null && carte.flyTo([b.lat, b.lon], 18);
  $("det-figer").onclick = () => fenetrePosition(b);
  $("det-reinit").onclick = () => api(`/api/balises/${b.id}/reinit_compteur`, {});
}

function selectionner(id, centrer) {
  S.sel = (S.sel === id && !centrer) ? null : id;
  const b = S.balises[S.sel];
  if (b && centrer && b.lat != null) carte.flyTo([b.lat, b.lon], Math.max(carte.getZoom(), 17));
  $("filtre-balise").hidden = !S.sel;
  $("filtre-balise").textContent = S.sel ? `${S.sel} ✕` : "";
  Object.values(S.balises).forEach(dessinerBalise);
  rendreGauche(); rendreTerminal();
}
$("filtre-balise").onclick = () => selectionner(null);

function clignoter(id) {
  const el = dessins[id] && dessins[id].point.getElement();
  const p = el && el.querySelector(".point-balise");
  if (p) { p.classList.remove("flash"); void p.offsetWidth; p.classList.add("flash"); }
}

// ============================================================== TERMINAL
function ligneHTML(e) {
  return `<div class="tl ${e.niveau} ${e.balise ? "clic" : ""}" ${e.balise ? `data-b="${esc(e.balise)}"` : ""}>
    <span class="h">${heure(e.ts)}</span><span class="n">${e.niveau}</span><span class="b">${esc(e.balise || "")}</span><span class="m">${esc(e.msg)}</span></div>`;
}
function visible(e) {
  return (S.filtreNiv === "TOUT" || e.niveau === S.filtreNiv) && (!S.sel || e.balise === S.sel);
}
function rendreTerminal() {
  const box = $("term-lignes");
  box.innerHTML = S.journal.filter(visible).slice(-400).map(ligneHTML).join("");
  if (!S.pause) box.scrollTop = box.scrollHeight;
}
function ajouterLog(e) {
  S.journal.push(e); if (S.journal.length > 1500) S.journal.shift();
  if (S.pause || !visible(e)) return;
  const box = $("term-lignes");
  box.insertAdjacentHTML("beforeend", ligneHTML(e));
  while (box.childElementCount > 400) box.firstElementChild.remove();
  box.scrollTop = box.scrollHeight;
}
$("term-lignes").onclick = (ev) => {          // clic sur une ligne -> centre la carte sur la balise
  const l = ev.target.closest(".tl.clic"); if (!l) return;
  const b = S.balises[l.dataset.b];
  if (b && b.lat != null) carte.flyTo([b.lat, b.lon], Math.max(carte.getZoom(), 17));
  setTimeout(() => clignoter(l.dataset.b), 600);
};
$("filtres").onclick = (ev) => {
  const bt = ev.target.closest("button[data-niv]"); if (!bt) return;
  S.filtreNiv = bt.dataset.niv;
  document.querySelectorAll("#filtres button[data-niv]").forEach((x) => x.classList.toggle("actif", x === bt));
  rendreTerminal();
};
$("btn-pause").onclick = () => {
  S.pause = !S.pause; $("btn-pause").textContent = S.pause ? "Reprendre" : "Pause";
  if (!S.pause) rendreTerminal();
};

// ================================================================= SON
let audio = null, bip = null;
$("btn-son").classList.add("attention");
$("btn-son").onclick = () => {
  S.son = !S.son;
  if (S.son && !audio) audio = new (window.AudioContext || window.webkitAudioContext)();
  $("btn-son").textContent = S.son ? "Son activé" : "Activer le son";
  $("btn-son").classList.toggle("attention", !S.son);
  majAlarme();
};
function sonner() {
  if (!audio) return;
  [0, 0.18].forEach((dt) => {
    const o = audio.createOscillator(), g = audio.createGain();
    o.type = "square"; o.frequency.value = 880;
    g.gain.setValueAtTime(0.08, audio.currentTime + dt); g.gain.exponentialRampToValueAtTime(0.0001, audio.currentTime + dt + 0.14);
    o.connect(g).connect(audio.destination); o.start(audio.currentTime + dt); o.stop(audio.currentTime + dt + 0.15);
  });
}
function majAlarme() {
  const ouvertes = Object.values(S.alertes).some((a) => !a.acquittee);
  if (ouvertes && S.son && !bip) { sonner(); bip = setInterval(sonner, 1200); }
  if ((!ouvertes || !S.son) && bip) { clearInterval(bip); bip = null; }
}
function acquitter(aid) { api(`/api/alertes/${aid}/acquitter`, { operateur: operateur() }); }

// ============================================================ FENÊTRES
function ouvrir(html, apres) { $("fenetre").innerHTML = html; $("voile").hidden = false; apres && apres(); }
function fermer() { $("voile").hidden = true; $("fenetre").innerHTML = ""; }
$("voile").onclick = (ev) => { if (ev.target === $("voile")) fermer(); };
function toast(txt) { $("toast").textContent = txt; $("toast").hidden = false; clearTimeout(toast.t); toast.t = setTimeout(() => $("toast").hidden = true, 3500); }

function iconeSymbole(code, taille = 30) {
  if (code === "DANGER") return `<svg viewBox="0 0 30 27" height="${taille * .9}"><path d="M15 2 28 25H2Z" fill="#f5a524" stroke="#000" stroke-width="1.5"/><text x="15" y="22" font-size="15" font-weight="700" text-anchor="middle" fill="#000">!</text></svg>`;
  if (code === "OBS") return `<svg viewBox="0 0 30 30" height="${taille}"><path d="M15 3 27 26H3Z" fill="#5aa9ff" fill-opacity=".85" stroke="#000" stroke-width="1.5"/><circle cx="15" cy="18" r="3" fill="#000"/></svg>`;
  if (code === "CP") return `<svg viewBox="0 0 30 30" height="${taille}"><rect x="3" y="5" width="24" height="20" fill="#5aa9ff" stroke="#000" stroke-width="1.5"/><text x="15" y="20" font-size="11" font-weight="700" text-anchor="middle" fill="#000">CP</text></svg>`;
  return new ms.Symbol(code, { size: taille * 0.7 }).asSVG();
}

function fenetrePosition(b) {
  ouvrir(`<h3>Position de ${esc(b.nom)}</h3>
    <div class="petit">Pour corriger avec le GPS du drone qui a posé la balise : saisis ses coordonnées, la position reste figée.</div>
    <label>Latitude</label><input id="f-lat" value="${b.lat ?? ""}">
    <label>Longitude</label><input id="f-lon" value="${b.lon ?? ""}">
    <div class="actions">
      ${b.pos_figee ? '<button class="btn" id="f-gps">Revenir au GPS de la balise</button>' : ""}
      <button class="btn" id="f-annuler">Annuler</button><button class="btn prim" id="f-ok">Figer</button></div>`, () => {
    $("f-annuler").onclick = fermer;
    if ($("f-gps")) $("f-gps").onclick = () => { api(`/api/balises/${b.id}/position`, { figee: false }); fermer(); };
    $("f-ok").onclick = () => {
      const lat = parseFloat($("f-lat").value.replace(",", ".")), lon = parseFloat($("f-lon").value.replace(",", "."));
      if (!isFinite(lat) || !isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) { toast("Coordonnées invalides"); return; }
      api(`/api/balises/${b.id}/position`, { lat, lon, figee: true }); fermer();
    };
  });
}

function fenetreNFC(uid) {
  const libres = ["B1", "B2", "B3", "B4", "B5", "B6"];
  // proposé par défaut : la première balise qui émet mais n'est pas encore enregistrée, sinon la première libre
  const defaut = libres.find((x) => S.balises[x] && !S.balises[x].enregistree) || libres.find((x) => !S.balises[x]) || "B1";
  ouvrir(`<h3>Nouveau tag NFC</h3>
    <div class="petit">Tag <b style="color:#e4e7ea">${esc(uid)}</b> scanné sur la passerelle. À quelle balise appartient-il ?</div>
    <label>Identifiant radio (celui envoyé en LoRa)</label>
    <select id="n-id">${libres.map((x) => `<option ${x === defaut ? "selected" : ""}>${x}</option>`).join("")}</select>
    <label>Nom affiché sur la carte</label><input id="n-nom" placeholder="Balise nord">
    <div class="actions"><button class="btn" id="n-annuler">Plus tard</button><button class="btn prim" id="n-ok">Enregistrer</button></div>`, () => {
    $("n-annuler").onclick = fermer;
    $("n-ok").onclick = () => {
      const id = $("n-id").value;
      api("/api/balises/associer", { uid, id, nom: $("n-nom").value.trim() || id, symbole: "SFGPES---------" });
      fermer();
    };
  });
}
$("btn-sim-nfc").onclick = () => {
  const uid = Array.from({ length: 4 }, () => Math.floor(Math.random() * 256).toString(16).padStart(2, "0")).join("").toUpperCase();
  api("/api/sim/nfc", { uid: "04" + uid });
};

// ===================================================== OUTILS DE MARQUAGE
const AIDES = {
  symbole: "Clique sur la carte pour poser un symbole. Échap pour annuler.",
  texte: "Clique sur la carte pour poser une note.",
  ligne: "Clique pour ajouter des points, double-clic (ou Entrée) pour terminer.",
  zone: "Clique pour dessiner la zone, double-clic (ou Entrée) pour fermer.",
  mesure: "Clique un point de départ puis un point d'arrivée.",
};
function choisirOutil(o) {
  S.outil = S.outil === o ? null : o;
  S.trace = []; coucheTrace.clearLayers();
  document.querySelectorAll("#outils button").forEach((b) => b.classList.toggle("actif", b.dataset.outil === S.outil));
  $("aide-outil").hidden = !S.outil; $("aide-outil").textContent = AIDES[S.outil] || "";
  carte.getContainer().style.cursor = S.outil ? "crosshair" : "";
  S.outil ? carte.doubleClickZoom.disable() : carte.doubleClickZoom.enable();
}
$("outils").onclick = (ev) => { const b = ev.target.closest("button[data-outil]"); if (b) choisirOutil(b.dataset.outil); };
document.addEventListener("keydown", (ev) => {
  if (ev.key === "Escape") { fermer(); choisirOutil(null); }
  if (ev.key === "Enter" && (S.outil === "ligne" || S.outil === "zone") && $("voile").hidden) finirTrace();
});

function distanceAzimut(a, b) {
  const d = carte.distance(a, b);
  const φ1 = a.lat * Math.PI / 180, φ2 = b.lat * Math.PI / 180, Δλ = (b.lng - a.lng) * Math.PI / 180;
  const az = (Math.atan2(Math.sin(Δλ) * Math.cos(φ2), Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(Δλ)) * 180 / Math.PI + 360) % 360;
  return `${d < 1000 ? Math.round(d) + " m" : (d / 1000).toFixed(2) + " km"} · ${Math.round(az)}°`;
}

carte.on("click", (ev) => {
  const ll = ev.latlng;
  if (!S.outil) return;
  if (S.outil === "symbole" || S.outil === "texte") { fenetreNote(S.outil === "symbole" ? "point" : "texte", [[ll.lat, ll.lng]]); return; }
  if (S.outil === "mesure") {
    if (S.trace.length >= 2) { S.trace = []; coucheTrace.clearLayers(); }
    S.trace.push(ll);
    L.circleMarker(ll, { radius: 4, color: "#5aa9ff", fillOpacity: 1 }).addTo(coucheTrace);
    if (S.trace.length === 2) {
      L.polyline(S.trace, { color: "#5aa9ff", weight: 2, dashArray: "5 5" }).addTo(coucheTrace)
        .bindTooltip(distanceAzimut(S.trace[0], S.trace[1]), { permanent: true, className: "mesure", direction: "center" });
    }
    return;
  }
  // ligne / zone : un 2e clic rapide au même endroit = double-clic -> on termine
  const maintenant = Date.now(), pt = ev.containerPoint, prec = S.dernierClic;
  S.dernierClic = { t: maintenant, p: pt };
  if (prec && maintenant - prec.t < 400 && pt.distanceTo(prec.p) < 10) { finirTrace(); return; }
  S.trace.push(ll);
  coucheTrace.clearLayers();
  const style = { color: "#5aa9ff", weight: 2, dashArray: "4 4" };
  (S.outil === "zone" && S.trace.length > 2 ? L.polygon(S.trace, style) : L.polyline(S.trace, style)).addTo(coucheTrace);
  S.trace.forEach((p) => L.circleMarker(p, { radius: 3, color: "#5aa9ff", fillOpacity: 1 }).addTo(coucheTrace));
});
function finirTrace() {
  // le double-clic a aussi ajouté un point (2 clics) : on retire le doublon
  const pts = S.trace.filter((p, i, t) => i === 0 || carte.distance(p, t[i - 1]) > 0.5);
  S.dernierClic = null;
  const min = S.outil === "zone" ? 3 : 2;
  if (pts.length < min) { toast(`Il faut au moins ${min} points`); return; }
  fenetreNote(S.outil, pts.map((p) => [p.lat, p.lng]));
}

function fenetreNote(type, coords) {
  const choix = type === "ligne" ? STYLES_LIGNE : type === "zone" ? STYLES_ZONE : null;
  let sidc = "SHGPU----------";
  const palette = type === "point" ? SYMBOLES.map(([g, liste]) => `<div class="palette-groupe">${g}</div><div class="palette">` +
    liste.map(([c, nom]) => `<button data-sidc="${c}" class="${c === sidc ? "actif" : ""}">${iconeSymbole(c, 30)}<span>${nom}</span></button>`).join("") + "</div>").join("") : "";
  ouvrir(`<h3>${{ point: "Poser un symbole", texte: "Note", ligne: "Tracer une ligne", zone: "Tracer une zone" }[type]}</h3>
    ${palette}
    ${choix ? `<label>Type</label><select id="m-style">${Object.entries(choix).map(([k, v]) => `<option value="${k}">${v.nom}</option>`).join("")}</select>` : ""}
    <label>Titre</label><input id="m-lib" placeholder="${type === "ligne" ? "Convoi Alpha" : type === "zone" ? "Objectif Nord" : "Base ennemie probable"}" maxlength="40">
    <label>Détails (optionnel)</label><textarea id="m-txt" rows="3" placeholder="Source, heure, fiabilité…"></textarea>
    <div class="petit">Auteur : ${esc(operateur())}</div>
    <div class="actions"><button class="btn" id="m-annuler">Annuler</button><button class="btn prim" id="m-ok">Enregistrer</button></div>`, () => {
    document.querySelectorAll("[data-sidc]").forEach((b) => b.onclick = () => {
      sidc = b.dataset.sidc;
      document.querySelectorAll("[data-sidc]").forEach((x) => x.classList.toggle("actif", x === b));
    });
    $("m-annuler").onclick = () => { fermer(); S.trace = []; coucheTrace.clearLayers(); };
    $("m-ok").onclick = () => {
      const lib = $("m-lib").value.trim();
      if (type === "texte" && !lib && !$("m-txt").value.trim()) { toast("Écris un titre ou un détail"); return; }
      api("/api/notes", { type, coords, sidc: type === "point" ? sidc : null, style: choix ? $("m-style").value : null,
        libelle: lib, texte: $("m-txt").value.trim(), auteur: operateur() });
      fermer(); S.trace = []; coucheTrace.clearLayers();
    };
    $("m-lib").focus();
  });
}

function popupNote(n) {
  const div = document.createElement("div");
  div.innerHTML = `<b>${esc(n.libelle || "(sans titre)")}</b><br>${n.texte ? esc(n.texte) + "<br>" : ""}
    <span style="color:#8b939b">${esc(n.auteur || "?")} · ${new Date(n.ts * 1000).toLocaleString("fr-FR")}</span><br>
    <button class="btn danger" style="margin-top:6px">Supprimer</button>`;
  div.querySelector("button").onclick = () => { if (confirm("Supprimer cette marque ?")) fetch(`/api/notes/${n.id}`, { method: "DELETE" }); };
  return div;
}

function fleche(a, b, couleur) {
  const p1 = carte.project(a), p2 = carte.project(b);
  const ang = Math.atan2(p2.x - p1.x, p1.y - p2.y) * 180 / Math.PI;
  return L.marker(b, { interactive: false, icon: L.divIcon({ className: "", iconSize: [14, 13], iconAnchor: [7, 6],
    html: `<div class="fleche" style="color:${couleur};transform:rotate(${ang}deg)"></div>` }) });
}

function rendreNotes() {
  coucheNotes.clearLayers();
  for (const n of S.notes) {
    let couche;
    if (n.type === "point") {
      const svg = iconeSymbole(n.sidc, 36);
      const ms_ = ["DANGER", "OBS", "CP"].includes(n.sidc) ? null : new ms.Symbol(n.sidc, { size: 36 * 0.7 });
      const t = ms_ ? ms_.getSize() : { width: 34, height: 32 };
      const anc = ms_ ? ms_.getAnchor() : { x: 17, y: 16 };
      couche = L.marker(n.coords[0], { icon: L.divIcon({ className: "mil-pin", html: svg, iconSize: [t.width, t.height], iconAnchor: [anc.x, anc.y] }) });
      if (n.libelle) couche.bindTooltip(esc(n.libelle), { permanent: true, direction: "bottom", className: "lib-trait", offset: [0, 10] });
    } else if (n.type === "texte") {
      couche = L.marker(n.coords[0], { icon: L.divIcon({ className: "", iconSize: [0, 0], html: `<div class="note-pin">${esc(n.libelle || "Note")}</div>` }) });
    } else if (n.type === "ligne") {
      const st = STYLES_LIGNE[n.style] || STYLES_LIGNE.repere;
      couche = L.layerGroup([L.polyline(n.coords, { ...st, opacity: .95 })]);
      if (st.fleche) couche.addLayer(fleche(L.latLng(n.coords.at(-2)), L.latLng(n.coords.at(-1)), st.color));
      if (n.libelle) couche.getLayers()[0].bindTooltip(esc(n.libelle), { permanent: true, direction: "center", className: "lib-trait" });
    } else if (n.type === "zone") {
      const st = STYLES_ZONE[n.style] || STYLES_ZONE.surveiller;
      couche = L.polygon(n.coords, { ...st, weight: 2, fillColor: st.color });
      if (n.libelle) couche.bindTooltip(esc(n.libelle), { permanent: true, direction: "center", className: "lib-trait" });
    }
    if (!couche) continue;
    const cible = couche instanceof L.LayerGroup ? couche.getLayers()[0] : couche;
    cible.bindPopup(() => popupNote(n));
    couche.addTo(coucheNotes);
  }
}
carte.on("zoomend", rendreNotes);   // flèches recalculées au zoom

// ============================================================= SERVEUR
async function api(url, corps) {
  try {
    const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(corps) });
    if (!r.ok) toast("Erreur serveur " + r.status);
    return r.ok;
  } catch { toast("Serveur injoignable"); return false; }
}

function majPasserelle(p) {
  S.passerelle = p;
  $("pass-pastille").className = "pastille " + (p.etat === "connectee" ? "ok" : "ko");
  $("pass-texte").textContent = p.etat === "connectee"
    ? (p.mode === "simulation" ? "Passerelle simulée" : `Passerelle connectée · ${p.detail}`)
    : "Passerelle déconnectée";
  $("pass-texte").title = p.detail || "";
  $("btn-sim-nfc").hidden = p.mode !== "simulation";
}

function connecter() {
  const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
  ws.onmessage = (ev) => {
    const { t, d } = JSON.parse(ev.data);
    if (t === "instantane") {
      S.balises = Object.fromEntries(d.balises.map((b) => [b.id, b]));
      S.alertes = Object.fromEntries(d.alertes.map((a) => [a.id, a]));
      S.journal = d.journal; S.notes = d.notes;
      majPasserelle(d.passerelle);
      coucheBalises.clearLayers(); for (const k in dessins) delete dessins[k];
      Object.values(S.balises).forEach(dessinerBalise);
      rendreGauche(); rendreTerminal(); rendreNotes(); majAlarme();
      if (d.nfc_en_attente) fenetreNFC(d.nfc_en_attente);
    } else if (t === "balise") {
      S.balises[d.id] = d; dessinerBalise(d); rendreGauche();
    } else if (t === "log") {
      ajouterLog(d);
    } else if (t === "alerte") {
      S.alertes[d.id] = d; rendreGauche(); majAlarme();
    } else if (t === "notes") {
      S.notes = d; rendreNotes();
    } else if (t === "passerelle") {
      majPasserelle(d);
    } else if (t === "nfc_inconnu") {
      fenetreNFC(d.uid);
    } else if (t === "nfc_connu") {
      toast(`Tag reconnu : balise ${d.balise}`); selectionner(d.balise, true);
    } else if (t === "fusion") {
      d.forEach(clignoter);
    }
  };
  ws.onclose = () => {
    majPasserelle({ etat: "deconnectee", detail: "serveur injoignable" });
    $("pass-texte").textContent = "Serveur injoignable… reconnexion";
    setTimeout(connecter, 2000);
  };
}

// opérateur mémorisé dans ce navigateur
try { $("operateur").value = localStorage.getItem("b54-operateur") || ""; } catch {}
$("operateur").oninput = () => { try { localStorage.setItem("b54-operateur", $("operateur").value); } catch {} };

setInterval(() => { rendreGauche(); Object.values(S.balises).forEach((b) => dessins[b.id] && dessins[b.id].point.setTooltipContent(ficheHTML(b))); }, 1000);
connecter();

/* commun.js — morceaux partagés par la démo et le mode opérationnel :
 *   carte (photo IGN + calque), dessin des balises et de leurs ondes,
 *   symboles APP-6 et marques des soldats, terminal, petites fenêtres.
 */
"use strict";

const SITE = { nom: "Haguenau (site du hackathon)", lat: 48.81262246272025, lon: 7.838759873343537, rayon: 2000 };

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const heure = (ts) => new Date(ts * 1000).toLocaleTimeString("fr-FR");
const maintenant = () => Date.now() / 1000;
const fmtCoord = (lat, lon) => `${lat.toFixed(6)}, ${lon.toFixed(6)}`;
const fmtDist = (m) => (m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(2)} km`);

// ---------------------------------------------------------------- CARTE
const IGN = (layer, fmt) => "https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0" +
  `&LAYER=${layer}&STYLE=normal&TILEMATRIXSET=PM&FORMAT=${fmt}&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}`;

/* Tuile téléchargée (dossier tuiles/) en priorité, internet sinon (sauf si horsLigne). */
const TuileHybride = L.TileLayer.extend({
  initialize(local, distant, opts) { this._distant = distant; L.TileLayer.prototype.initialize.call(this, local, opts); },
  createTile(coords, done) {
    const img = L.TileLayer.prototype.createTile.call(this, coords, done);
    if (this._distant) {
      const url = L.Util.template(this._distant, { x: coords.x, y: coords.y, z: coords.z });
      img.addEventListener("error", function bascule() { img.removeEventListener("error", bascule); img.src = url; });
    }
    return img;
  },
});

function zoneBounds(lat, lon, rayon) {
  const dLat = rayon / 111320, dLon = rayon / (111320 * Math.cos(lat * Math.PI / 180));
  return L.latLngBounds([lat - dLat, lon - dLon], [lat + dLat, lon + dLon]);
}

/* Crée la carte. Renvoie { carte, basculerCalque(), definirZone(lat,lon,rayon) } */
function creerCarte(idDiv, { horsLigne = false, minZoom = 14 } = {}) {
  const carte = L.map(idDiv, { zoomControl: false, attributionControl: true, minZoom, maxZoom: 19, zoomSnap: 0.25 });
  L.control.zoom({ position: "bottomright" }).addTo(carte);
  L.control.scale({ position: "bottomleft", imperial: false }).addTo(carte);
  const o = { maxZoom: 19, maxNativeZoom: 19 };
  const sat = new TuileHybride("tuiles/ortho/{z}/{x}/{y}.jpg", horsLigne ? null : IGN("ORTHOIMAGERY.ORTHOPHOTOS", "image/jpeg"),
    { ...o, className: "sat-sombre", attribution: "Photo et calques © IGN" }).addTo(carte);
  const routes = new TuileHybride("tuiles/routes/{z}/{x}/{y}.png", horsLigne ? null : IGN("TRANSPORTNETWORKS.ROADS", "image/png"),
    { ...o, className: "calque-routes", maxNativeZoom: 18 });
  const bati = new TuileHybride("tuiles/bati/{z}/{x}/{y}.png", horsLigne ? null : IGN("BUILDINGS.BUILDINGS", "image/png"),
    { ...o, className: "calque-bati", maxNativeZoom: 18 });
  let calque = false;
  return {
    carte,
    basculerCalque() {
      calque = !calque;
      const el = sat.getContainer();
      el.classList.toggle("sat-sombre", !calque); el.classList.toggle("sat-calque", calque);
      if (calque) { routes.addTo(carte); bati.addTo(carte); } else { carte.removeLayer(routes); carte.removeLayer(bati); }
      return calque;
    },
    definirZone(lat, lon, rayon) {
      const b = zoneBounds(lat, lon, rayon);
      carte.setMaxBounds(b.pad(0.08)); carte.options.maxBoundsViscosity = 0.9;
      return b;
    },
  };
}

/* mètres -> pixels au zoom actuel */
function pixels(carte, latlng, metres) {
  const p1 = carte.latLngToLayerPoint(latlng);
  const autre = L.latLng(latlng.lat, latlng.lng + metres / (111320 * Math.cos(latlng.lat * Math.PI / 180)));
  return Math.abs(carte.latLngToLayerPoint(autre).x - p1.x);
}

function decaler(lat, lon, estM, nordM) {
  return [lat + nordM / 111320, lon + estM / (111320 * Math.cos(lat * Math.PI / 180))];
}

// ------------------------------------------------------------ BALISES
/* Dessine une balise : point + nom + ondes (écoute) + cercle de détection.
 * b = { id, nom, lat, lon, etat: ecoute|detection|orange|hors|prevue, rayon_m?, ondeM? }  */
class DessinBalises {
  constructor(carte, { onClic } = {}) {
    this.carte = carte; this.onClic = onClic; this.groupe = L.layerGroup().addTo(carte); this.d = {}; this.sel = null;
    carte.on("zoomend", () => Object.values(this.d).forEach((x) => x.b && this.dessiner(x.b)));
  }
  effacer(id) { const x = this.d[id]; if (x) { this.groupe.removeLayer(x.g); delete this.d[id]; } }
  toutEffacer() { this.groupe.clearLayers(); this.d = {}; }
  dessiner(b) {
    if (b.lat == null) { this.effacer(b.id); return; }
    const ll = L.latLng(b.lat, b.lon);
    let x = this.d[b.id];
    if (!x) {
      x = this.d[b.id] = { g: L.layerGroup().addTo(this.groupe) };
      x.ondes = L.marker(ll, { interactive: false, keyboard: false, icon: L.divIcon({ className: "", html: "" }) }).addTo(x.g);
      x.pt = L.marker(ll, { icon: L.divIcon({ className: "", html: "" }), zIndexOffset: 1000 }).addTo(x.g);
      x.pt.on("click", () => this.onClic && this.onClic(b.id));
      x.nouveau = true;
    }
    x.b = b;
    x.ondes.setLatLng(ll); x.pt.setLatLng(ll);
    const cls = b.etat || "ecoute";
    // ondes décoratives : taille liée à la portée, mais bornée pour rester lisibles à tous les zooms
    const taille = Math.round(Math.min(340, Math.max(60, pixels(this.carte, ll, b.ondeM || 220) * 2)));
    // on ne recrée les icônes que si elles changent (sinon l'animation des ondes repart de zéro)
    const cleOndes = cls + taille;
    if (x.cleOndes !== cleOndes) {
      x.cleOndes = cleOndes;
      x.ondes.setIcon(L.divIcon({ className: "", iconSize: [taille, taille],
        html: (cls === "prevue" || cls === "deployee") ? "" : `<div class="ondes ${cls === "detection" ? "rouge" : cls}" style="width:${taille}px;height:${taille}px"><i></i><i></i><i></i></div>` }));
    }
    const clePt = cls + (this.sel === b.id) + b.nom;
    if (x.clePt !== clePt) {
      x.clePt = clePt;
      x.pt.setIcon(L.divIcon({ className: "", iconSize: [0, 0], iconAnchor: [7, 7],
        html: `<div class="point-balise ${cls} ${this.sel === b.id ? "sel" : ""} ${x.nouveau ? "apparait" : ""}"><span class="pt"></span><span class="lb">${esc(b.nom)}</span></div>` }));
      x.nouveau = false;
    }
    if (b.fiche) { if (!x.pt.getTooltip()) x.pt.bindTooltip("", { className: "fiche", direction: "top", offset: [0, -10] }); x.pt.setTooltipContent(b.fiche); }
    if (b.rayon_m) {
      const coul = cls === "detection" ? "#ff5a3c" : "#f5a524";
      const st = { color: coul, weight: 2, fillColor: coul, fillOpacity: .13, className: "cercle-det", interactive: false };
      if (!x.cercle) x.cercle = L.circle(ll, { radius: b.rayon_m, ...st }).addTo(x.g);
      x.cercle.setLatLng(ll); x.cercle.setRadius(b.rayon_m); x.cercle.setStyle(st);
    } else if (x.cercle) { x.g.removeLayer(x.cercle); x.cercle = null; }
  }
  clignoter(id) {
    const el = this.d[id] && this.d[id].pt.getElement();
    const p = el && el.querySelector(".point-balise");
    if (p) { p.classList.remove("flash"); void p.offsetWidth; p.classList.add("flash"); }
  }
  selectionner(id) { this.sel = id; Object.values(this.d).forEach((x) => x.b && this.dessiner(x.b)); }
}

// ------------------------------------------------- SYMBOLES ET MARQUES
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
  allie:  { nom: "Zone alliée", color: "#5aa9ff", fillOpacity: .16, dashArray: "8 6" },
  neutre: { nom: "Zone neutre / no man's land", color: "#e8e8e8", fillOpacity: .09, dashArray: "3 6" },
  ennemi: { nom: "Zone ennemie", color: "#ff5a3c", fillOpacity: .16, dashArray: "8 6" },
  autre:  { nom: "Autre (à surveiller)", color: "#eab308", fillOpacity: .12, dashArray: "8 6" },
};
// anciens types (marques déjà enregistrées) : toujours affichés, plus proposés
const ZONES_ANCIENNES = {
  prendre: STYLES_ZONE.allie, proteger: { color: "#3ddc97", fillOpacity: .13 },
  surveiller: STYLES_ZONE.autre, interdite: { color: "#ff5a3c", fillOpacity: .20 },
};

function iconeSymbole(code, taille = 30) {
  if (code === "DANGER") return `<svg viewBox="0 0 30 27" height="${taille * .9}"><path d="M15 2 28 25H2Z" fill="#f5a524" stroke="#000" stroke-width="1.5"/><text x="15" y="22" font-size="15" font-weight="700" text-anchor="middle" fill="#000">!</text></svg>`;
  if (code === "OBS") return `<svg viewBox="0 0 30 30" height="${taille}"><path d="M15 3 27 26H3Z" fill="#5aa9ff" fill-opacity=".85" stroke="#000" stroke-width="1.5"/><circle cx="15" cy="18" r="3" fill="#000"/></svg>`;
  if (code === "CP") return `<svg viewBox="0 0 30 30" height="${taille}"><rect x="3" y="5" width="24" height="20" fill="#5aa9ff" stroke="#000" stroke-width="1.5"/><text x="15" y="20" font-size="11" font-weight="700" text-anchor="middle" fill="#000">CP</text></svg>`;
  return new ms.Symbol(code, { size: taille * 0.7 }).asSVG();
}
function marqueurSymbole(code, ll, taille = 36) {
  const perso = ["DANGER", "OBS", "CP"].includes(code);
  const s = perso ? null : new ms.Symbol(code, { size: taille * 0.7 });
  const t = s ? s.getSize() : { width: 34, height: 32 }, a = s ? s.getAnchor() : { x: 17, y: 16 };
  return L.marker(ll, { icon: L.divIcon({ className: "mil-pin", html: iconeSymbole(code, taille), iconSize: [t.width, t.height], iconAnchor: [a.x, a.y] }) });
}

function fleche(carte, a, b, couleur) {
  const p1 = carte.project(a), p2 = carte.project(b);
  const ang = Math.atan2(p2.x - p1.x, p1.y - p2.y) * 180 / Math.PI;
  return L.marker(b, { interactive: false, icon: L.divIcon({ className: "", iconSize: [14, 13], iconAnchor: [7, 6],
    html: `<div class="fleche" style="color:${couleur};transform:rotate(${ang}deg)"></div>` }) });
}

/* Affiche une liste de marques. onSupprimer(id) facultatif (bouton dans la bulle). */
class DessinNotes {
  constructor(carte, { onSupprimer, passerClic } = {}) {
    this.carte = carte; this.onSupprimer = onSupprimer; this.passerClic = passerClic || (() => false);
    this.couche = L.layerGroup().addTo(carte); this.notes = [];
    carte.on("zoomend", () => this.rendre(this.notes));
  }
  visible(on) { on ? this.couche.addTo(this.carte) : this.carte.removeLayer(this.couche); }
  rendre(notes) {
    this.notes = notes; this.couche.clearLayers();
    for (const n of notes) {
      let c;
      if (n.type === "point") {
        c = marqueurSymbole(n.sidc, n.coords[0]);
        if (n.libelle) c.bindTooltip(esc(n.libelle), { permanent: true, direction: "bottom", className: "lib-trait", offset: [0, 10] });
      } else if (n.type === "texte") {
        c = L.marker(n.coords[0], { icon: L.divIcon({ className: "", iconSize: [0, 0], html: `<div class="note-pin">${esc(n.libelle || "Note")}</div>` }) });
      } else if (n.type === "ligne") {
        const st = STYLES_LIGNE[n.style] || STYLES_LIGNE.repere;
        c = L.layerGroup([L.polyline(n.coords, { ...st, opacity: .95 })]);
        if (st.fleche) c.addLayer(fleche(this.carte, L.latLng(n.coords.at(-2)), L.latLng(n.coords.at(-1)), st.color));
        if (n.libelle) c.getLayers()[0].bindTooltip(esc(n.libelle), { permanent: true, direction: "center", className: "lib-trait" });
      } else if (n.type === "zone") {
        const st = STYLES_ZONE[n.style] || ZONES_ANCIENNES[n.style] || STYLES_ZONE.autre;
        c = L.polygon(n.coords, { ...st, weight: 2, fillColor: st.color });
        if (n.libelle) c.bindTooltip(esc(n.libelle), { permanent: true, direction: "center", className: "lib-trait" });
      }
      if (!c) continue;
      const cible = c instanceof L.LayerGroup ? c.getLayers()[0] : c;
      // clic sur une marque : si un outil est actif (symbole, placement...), le clic va à la carte
      // -> on peut poser un symbole ou une balise PAR-DESSUS une zone déjà dessinée
      cible.on("click", (e) => {
        L.DomEvent.stop(e);
        if (this.passerClic()) {
          this.carte.fire("click", { latlng: e.latlng, layerPoint: e.layerPoint, containerPoint: e.containerPoint, originalEvent: e.originalEvent });
          return;
        }
        const div = document.createElement("div");
        div.innerHTML = `<b>${esc(n.libelle || "(sans titre)")}</b><br>${n.texte ? esc(n.texte) + "<br>" : ""}
          <span style="color:#8b939b">${esc(n.auteur || "?")} · ${new Date(n.ts * 1000).toLocaleString("fr-FR")}</span>` +
          (this.onSupprimer ? `<br><button class="btn danger" style="margin-top:6px">Supprimer</button>` : "");
        const bt = div.querySelector("button");
        if (bt) bt.onclick = () => { this.carte.closePopup(); this.onSupprimer(n.id); };
        L.popup().setLatLng(e.latlng).setContent(div).openOn(this.carte);
      });
      c.addTo(this.couche);
    }
  }
}

/* Outils de marquage (barre « Symbole / Ligne / Zone / Note / Mesure »).
 * onNote(note) reçoit la marque terminée. auteur() donne le nom de l'opérateur. */
class OutilsMarquage {
  constructor(carte, { barre, aide, onNote, auteur, horsOutil }) {
    Object.assign(this, { carte, barre, aide, onNote, auteur, horsOutil });
    this.outil = null; this.trace = []; this.couche = L.layerGroup().addTo(carte);
    this.AIDES = {
      symbole: "Clique sur la carte pour poser un symbole. Échap pour annuler.",
      texte: "Clique sur la carte pour poser une note.",
      ligne: "Clique pour ajouter des points, double-clic (ou Entrée) pour terminer.",
      zone: "Clique pour dessiner la zone, double-clic (ou Entrée) pour fermer.",
      mesure: "Clique un point de départ puis un point d'arrivée.",
    };
    barre.addEventListener("click", (ev) => { const b = ev.target.closest("button[data-outil]"); if (b) this.choisir(b.dataset.outil); });
    document.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape") this.choisir(null);
      if (ev.key === "Enter" && (this.outil === "ligne" || this.outil === "zone") && $("voile").hidden) this.finir();
    });
    carte.on("click", (ev) => this.clic(ev));
  }
  actif() { return !!this.outil; }
  /* « Retour » pendant un tracé : enlève le dernier point. Renvoie true si c'était le cas. */
  retirerPoint() {
    if (!(this.outil === "ligne" || this.outil === "zone" || this.outil === "mesure") || !this.trace.length) return false;
    this.trace.pop(); this.couche.clearLayers();
    const st = { color: "#5aa9ff", weight: 2, dashArray: "4 4" };
    if (this.trace.length > 1) (this.outil === "zone" && this.trace.length > 2 ? L.polygon(this.trace, st) : L.polyline(this.trace, st)).addTo(this.couche);
    this.trace.forEach((p) => L.circleMarker(p, { radius: 3, color: "#5aa9ff", fillOpacity: 1 }).addTo(this.couche));
    return true;
  }
  choisir(o) {
    this.outil = this.outil === o ? null : o;
    if (this.outil && this.horsOutil) this.horsOutil();
    this.trace = []; this.couche.clearLayers();
    this.barre.querySelectorAll("button[data-outil]").forEach((b) => b.classList.toggle("actif", b.dataset.outil === this.outil));
    this.aide.hidden = !this.outil; this.aide.textContent = this.AIDES[this.outil] || "";
    this.carte.getContainer().style.cursor = this.outil ? "crosshair" : "";
    this.outil ? this.carte.doubleClickZoom.disable() : this.carte.doubleClickZoom.enable();
  }
  clic(ev) {
    if (!this.outil) return;
    const ll = ev.latlng;
    if (this.outil === "symbole" || this.outil === "texte") { this.fenetre(this.outil === "symbole" ? "point" : "texte", [[ll.lat, ll.lng]]); return; }
    if (this.outil === "mesure") {
      if (this.trace.length >= 2) { this.trace = []; this.couche.clearLayers(); }
      this.trace.push(ll);
      L.circleMarker(ll, { radius: 4, color: "#5aa9ff", fillOpacity: 1 }).addTo(this.couche);
      if (this.trace.length === 2) {
        L.polyline(this.trace, { color: "#5aa9ff", weight: 2, dashArray: "5 5" }).addTo(this.couche)
          .bindTooltip(distanceAzimut(this.carte, this.trace[0], this.trace[1]), { permanent: true, className: "mesure", direction: "center" });
      }
      return;
    }
    const t = Date.now(), pt = ev.containerPoint, prec = this.dernierClic;
    this.dernierClic = { t, p: pt };
    if (prec && t - prec.t < 400 && pt.distanceTo(prec.p) < 10) { this.finir(); return; }
    this.trace.push(ll); this.couche.clearLayers();
    const st = { color: "#5aa9ff", weight: 2, dashArray: "4 4" };
    (this.outil === "zone" && this.trace.length > 2 ? L.polygon(this.trace, st) : L.polyline(this.trace, st)).addTo(this.couche);
    this.trace.forEach((p) => L.circleMarker(p, { radius: 3, color: "#5aa9ff", fillOpacity: 1 }).addTo(this.couche));
  }
  finir() {
    const pts = this.trace.filter((p, i, t) => i === 0 || this.carte.distance(p, t[i - 1]) > 0.5);
    this.dernierClic = null;
    const min = this.outil === "zone" ? 3 : 2;
    if (pts.length < min) { toast(`Il faut au moins ${min} points`); return; }
    this.fenetre(this.outil, pts.map((p) => [p.lat, p.lng]));
  }
  fenetre(type, coords) {
    const choix = type === "ligne" ? STYLES_LIGNE : type === "zone" ? STYLES_ZONE : null;
    let sidc = "SHGPU----------";
    const palette = type === "point" ? SYMBOLES.map(([g, liste]) => `<div class="palette-groupe">${g}</div><div class="palette">` +
      liste.map(([c, nom]) => `<button data-sidc="${c}" class="${c === sidc ? "actif" : ""}">${iconeSymbole(c, 30)}<span>${nom}</span></button>`).join("") + "</div>").join("") : "";
    ouvrir(`<h3>${{ point: "Poser un symbole", texte: "Note", ligne: "Tracer une ligne", zone: "Tracer une zone" }[type]}</h3>
      ${palette}
      ${choix ? `<label>Type</label><select id="m-style">${Object.entries(choix).map(([k, v]) => `<option value="${k}">${v.nom}</option>`).join("")}</select>` : ""}
      <label>Titre</label><input id="m-lib" maxlength="40" placeholder="${type === "ligne" ? "Convoi Alpha" : type === "zone" ? "Objectif Nord" : "Base ennemie probable"}">
      <label>Détails (optionnel)</label><textarea id="m-txt" rows="3" placeholder="Source, heure, fiabilité…"></textarea>
      <div class="petit">Auteur : ${esc(this.auteur())}</div>
      <div class="actions"><button class="btn" id="m-annuler">Annuler</button><button class="btn prim" id="m-ok">Enregistrer</button></div>`, () => {
      document.querySelectorAll("[data-sidc]").forEach((b) => b.onclick = () => {
        sidc = b.dataset.sidc; document.querySelectorAll("[data-sidc]").forEach((x) => x.classList.toggle("actif", x === b));
      });
      $("m-annuler").onclick = () => { fermer(); this.trace = []; this.couche.clearLayers(); };
      $("m-ok").onclick = () => {
        const lib = $("m-lib").value.trim(), txt = $("m-txt").value.trim();
        if (type === "texte" && !lib && !txt) { toast("Écris un titre ou un détail"); return; }
        this.onNote({ type, coords, sidc: type === "point" ? sidc : null, style: choix ? $("m-style").value : null, libelle: lib, texte: txt, auteur: this.auteur() });
        fermer(); this.trace = []; this.couche.clearLayers();
      };
      $("m-lib").focus();
    });
  }
}

function distanceAzimut(carte, a, b) {
  const d = carte.distance(a, b);
  const φ1 = a.lat * Math.PI / 180, φ2 = b.lat * Math.PI / 180, Δλ = (b.lng - a.lng) * Math.PI / 180;
  const az = (Math.atan2(Math.sin(Δλ) * Math.cos(φ2), Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(Δλ)) * 180 / Math.PI + 360) % 360;
  return `${fmtDist(d)} · ${Math.round(az)}°`;
}

// ------------------------------------------------------------ TERMINAL
class Terminal {
  constructor({ boite, filtres, pause, filtreTag, onClicBalise }) {
    Object.assign(this, { boite, onClicBalise, filtreTag });
    this.lignes = []; this.niv = "TOUT"; this.balise = null; this.enPause = false;
    filtres.addEventListener("click", (ev) => {
      const bt = ev.target.closest("button[data-niv]"); if (!bt) return;
      this.niv = bt.dataset.niv;
      filtres.querySelectorAll("button[data-niv]").forEach((x) => x.classList.toggle("actif", x === bt));
      this.rendre();
    });
    pause.onclick = () => { this.enPause = !this.enPause; pause.textContent = this.enPause ? "Reprendre" : "Pause"; if (!this.enPause) this.rendre(); };
    boite.addEventListener("click", (ev) => { const l = ev.target.closest(".tl.clic"); if (l && onClicBalise) onClicBalise(l.dataset.b); });
    if (filtreTag) filtreTag.onclick = () => onClicBalise && onClicBalise(null);
  }
  html(e) {
    return `<div class="tl ${e.niveau} ${e.balise ? "clic" : ""}" ${e.balise ? `data-b="${esc(e.balise)}"` : ""}>
      <span class="h">${heure(e.ts)}</span><span class="n">${e.niveau}</span><span class="b">${esc(e.balise || "")}</span><span class="m">${esc(e.msg)}</span></div>`;
  }
  ok(e) { return (this.niv === "TOUT" || e.niveau === this.niv) && (!this.balise || e.balise === this.balise); }
  filtrerBalise(id) {
    this.balise = id;
    if (this.filtreTag) { this.filtreTag.hidden = !id; this.filtreTag.textContent = id ? `${id} ✕` : ""; }
    this.rendre();
  }
  tout(liste) { this.lignes = liste.slice(-1500); this.rendre(); }
  rendre() { this.boite.innerHTML = this.lignes.filter((e) => this.ok(e)).slice(-400).map((e) => this.html(e)).join(""); if (!this.enPause) this.boite.scrollTop = this.boite.scrollHeight; }
  ajouter(e) {
    this.lignes.push(e); if (this.lignes.length > 1500) this.lignes.shift();
    if (this.enPause || !this.ok(e)) return;
    this.boite.insertAdjacentHTML("beforeend", this.html(e));
    while (this.boite.childElementCount > 400) this.boite.firstElementChild.remove();
    this.boite.scrollTop = this.boite.scrollHeight;
  }
  log(niveau, msg, balise = null) { const e = { ts: maintenant(), niveau, msg, balise }; this.ajouter(e); return e; }
}

// ------------------------------------------------------------ FENÊTRES
function ouvrir(html, apres) { $("fenetre").innerHTML = html; $("voile").hidden = false; apres && apres(); }
function fermer() { $("voile").hidden = true; $("fenetre").innerHTML = ""; }
function toast(txt) { const t = $("toast"); t.textContent = txt; t.hidden = false; clearTimeout(toast.t); toast.t = setTimeout(() => t.hidden = true, 3200); }
document.addEventListener("DOMContentLoaded", () => {
  const v = $("voile"); if (v) v.addEventListener("click", (ev) => { if (ev.target === v) fermer(); });
});
document.addEventListener("keydown", (ev) => { if (ev.key === "Escape" && $("voile") && !$("voile").hidden) fermer(); });

/* Bip d'alarme (WebAudio, nécessite un premier clic sur la page) */
const Son = {
  ctx: null, actif: false, boucle: null,
  activer(on) { this.actif = on; if (on && !this.ctx) this.ctx = new (window.AudioContext || window.webkitAudioContext)(); if (!on) this.stop(); },
  bip() {
    if (!this.ctx || !this.actif) return;
    [0, 0.18].forEach((dt) => {
      const o = this.ctx.createOscillator(), g = this.ctx.createGain(), t = this.ctx.currentTime + dt;
      o.type = "square"; o.frequency.value = 880; g.gain.setValueAtTime(0.07, t); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.14);
      o.connect(g).connect(this.ctx.destination); o.start(t); o.stop(t + 0.15);
    });
  },
  alarme(on) { if (on && this.actif && !this.boucle) { this.bip(); this.boucle = setInterval(() => this.bip(), 1200); } if ((!on || !this.actif) && this.boucle) this.stop(); },
  stop() { clearInterval(this.boucle); this.boucle = null; },
};

/* operationnel.js — Mode opérationnel : préparer et déployer les balises.
 *   1. choisir la zone de mission (zone préparée ou coordonnées),
 *   2. scanner le tag NFC d'une balise (ou la choisir dans la base),
 *   3. cliquer sur la carte pour fixer sa position prévue -> coordonnées pour le pilote du drone,
 *   4. une fois posée : GPS de la balise, écart avec la position prévue, bouton pour garder le GPS.
 * La radio est muette : ce mode n'envoie rien vers le terrain.
 */
"use strict";

const O = { zone: null, zones: [], base: [], placements: {}, notes: [], passerelle: {}, sel: null, placer: null, dl: null };

// ---------------------------------------------------------------- carte
const M = creerCarte("carte", { minZoom: 13 });
const carte = M.carte;
carte.setView([SITE.lat, SITE.lon], 15);
$("c-calque").onclick = () => $("c-calque").classList.toggle("actif", M.basculerCalque());
$("c-centre").onclick = () => recentrer();
const dessin = new DessinBalises(carte, { onClic: (id) => selectionner(id) });
const coucheEcarts = L.layerGroup().addTo(carte);
const notesVue = new DessinNotes(carte, {
  onSupprimer: (id) => fetch(`/api/notes/${id}`, { method: "DELETE" }),
  passerClic: () => outils.actif() || !!O.placer,     // poser un symbole / une balise par-dessus une zone
});
$("c-notes").onclick = () => { const on = !$("c-notes").classList.contains("actif"); $("c-notes").classList.toggle("actif", on); notesVue.visible(on); };
const operateur = () => $("operateur").value.trim() || "opérateur";
const outils = new OutilsMarquage(carte, { barre: $("outils"), aide: $("aide-outil"), auteur: operateur,
  onNote: (n) => api("/api/notes", n), horsOutil: () => modePlacer(null) });
// « Retour » : pendant un tracé enlève le dernier point, sinon annule la dernière action (côté serveur)
async function retour() {
  if (outils.retirerPoint()) return;
  if (O.placer) { modePlacer(null); return; }
  if (!O.retour) { toast("Rien à annuler"); return; }
  const nom = O.retour;
  if (await api("/api/annuler")) toast(`Annulé : ${nom}`);
}
$("btn-retour").onclick = retour;
document.addEventListener("keydown", (ev) => {
  if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "z" && $("voile").hidden && !/INPUT|TEXTAREA/.test(document.activeElement.tagName)) { ev.preventDefault(); retour(); }
});
const term = new Terminal({ boite: $("term-lignes"), filtres: $("filtres"), pause: $("btn-pause"), filtreTag: $("filtre-balise"),
  onClicBalise: (id) => selectionner(id, true) });

try { $("operateur").value = localStorage.getItem("b54-operateur") || ""; } catch {}
$("operateur").oninput = () => { try { localStorage.setItem("b54-operateur", $("operateur").value); } catch {} };

async function api(url, corps) {
  try {
    const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(corps || {}) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) toast(j.erreur ? "Erreur : " + j.erreur : "Erreur serveur " + r.status);
    return r.ok;
  } catch { toast("Serveur injoignable"); return false; }
}

// ------------------------------------------------------------ positions
const balise = (id) => O.base.find((b) => b.id === id);
function positionRetenue(p) {
  if (!p) return null;
  if (p.retenue === "gps" && p.gps_lat != null) return [p.gps_lat, p.gps_lon];
  if (p.lat_prevue != null) return [p.lat_prevue, p.lon_prevue];
  if (p.gps_lat != null) return [p.gps_lat, p.gps_lon];
  return null;
}
function statut(id) {
  const p = O.placements[id];
  if (!p) return ["stock", "en stock"];
  if (p.gps_lat != null) return ["deployee", "déployée"];
  return ["prevue", "prévue"];
}
function ecart(p) {
  return p && p.lat_prevue != null && p.gps_lat != null ? carte.distance([p.lat_prevue, p.lon_prevue], [p.gps_lat, p.gps_lon]) : null;
}

// ---------------------------------------------------------------- rendu
function rendre() {
  // zone
  $("zone-info").innerHTML = O.zone ? `<b style="color:var(--texte)">${esc(O.zone.nom)}</b><br><span style="font-family:var(--mono)">${fmtCoord(O.zone.lat, O.zone.lon)}</span> · rayon ${fmtDist(O.zone.rayon)}` : "Aucune zone choisie";
  const pc = O.passerelle.etat === "connectee";
  $("pass-pastille").className = "pastille " + (pc ? "ok" : "");
  $("pass-texte").textContent = pc ? `Lecteur NFC prêt (${O.passerelle.detail})` : "Lecteur NFC absent (passerelle non branchée)";
  if (!O.zone) ouvrirChoixZone(); else $("choix-zone").hidden = true;

  // base
  $("nb-base").textContent = `${Object.keys(O.placements).length}/${O.base.length} placées`;
  $("liste-base").innerHTML = O.base.length ? O.base.map((b) => {
    const [cls, txt] = statut(b.id);
    return `<div class="balise-ligne ${O.sel === b.id ? "sel" : ""}" data-id="${esc(b.id)}">
      <span class="nom">${esc(b.nom)}</span><span class="petit">${esc(b.id)}</span>
      <span class="statut ${cls}" style="margin-left:auto">${txt}</span></div>`;
  }).join("") : '<div class="petit">Base vide : scanne un tag NFC pour ajouter une balise.</div>';
  document.querySelectorAll("#liste-base .balise-ligne").forEach((el) => el.onclick = () => selectionner(el.dataset.id, true));

  // carte : position retenue (point nommé) + l'autre position en secondaire + écart
  coucheEcarts.clearLayers();
  const vus = new Set();
  for (const [id, p] of Object.entries(O.placements)) {
    const b = balise(id); if (!b) continue;
    const pos = positionRetenue(p); if (!pos) continue;
    vus.add(id);
    const [cls] = statut(id);
    dessin.dessiner({ id, nom: b.nom, lat: pos[0], lon: pos[1], etat: cls === "deployee" ? "deployee" : "prevue",
      fiche: `<b>${esc(b.nom)}</b> ${esc(id)}<br>${cls === "deployee" ? "Déployée" : "Position prévue"}<br><span style="font-family:var(--mono)">${fmtCoord(pos[0], pos[1])}</span>` });
    if (p.lat_prevue != null && p.gps_lat != null) {
      const autre = p.retenue === "gps" ? [p.lat_prevue, p.lon_prevue] : [p.gps_lat, p.gps_lon];
      L.polyline([pos, autre], { color: "#f5a524", weight: 1.5, dashArray: "3 5", interactive: false }).addTo(coucheEcarts)
        .bindTooltip(`écart ${fmtDist(ecart(p))}`, { permanent: true, direction: "center", className: "lib-trait" });
      L.circleMarker(autre, { radius: 5, color: "#f5a524", weight: 2, fillOpacity: 0, interactive: false }).addTo(coucheEcarts)
        .bindTooltip(p.retenue === "gps" ? "prévue" : "GPS", { permanent: true, direction: "right", className: "lib-trait", offset: [6, 0] });
    }
  }
  Object.keys(dessin.d).forEach((id) => { if (!vus.has(id)) dessin.effacer(id); });
  notesVue.rendre(O.notes);
  rendreDetail();
}

function boiteCoord(lat, lon, id) {
  return `<div class="coords"><span>${fmtCoord(lat, lon)}</span><button class="btn" data-copier="${fmtCoord(lat, lon)}" ${id ? `data-b="${id}"` : ""}>Copier</button></div>`;
}

function rendreDetail() {
  const b = balise(O.sel);
  $("detail").hidden = !b;
  if (!b) return;
  const p = O.placements[b.id];
  const [cls, txt] = statut(b.id);
  const e = ecart(p);
  $("detail").innerHTML = `
    <div class="det-titre"><b>${esc(b.nom)}</b><span class="statut ${cls}">${txt}</span></div>
    <div class="petit" style="margin:2px 0 10px">${esc(b.id)} · tag NFC ${esc(b.uid_nfc || "—")}</div>
    ${!p ? `<button class="btn prim" id="d-placer" style="width:100%">Placer sur la carte</button>` : `
      <div class="bloc-titre">Position prévue · à donner au pilote</div>
      ${p.lat_prevue != null ? boiteCoord(p.lat_prevue, p.lon_prevue, b.id) : '<div class="petit">—</div>'}
      <div class="bloc-titre" style="margin-top:10px">GPS de la balise (réel)</div>
      ${p.gps_lat != null ? boiteCoord(p.gps_lat, p.gps_lon) : '<div class="petit">Pas encore reçu (radio muette)</div>'}
      ${e != null ? `<div style="margin-top:8px">Écart : <span class="ecart">${fmtDist(e)}</span> · retenue : <b>${p.retenue === "gps" ? "GPS (réelle)" : "prévue"}</b></div>` : ""}
      ${p.gps_lat != null && p.retenue !== "gps" ? `<button class="btn prim" id="d-gps-retenir" style="width:100%;margin-top:8px">Basculer sur la position GPS (réelle)</button>` : ""}
      ${p.gps_lat != null && p.retenue === "gps" && p.lat_prevue != null ? `<button class="btn" id="d-prevue-retenir" style="width:100%;margin-top:8px">Revenir à la position prévue</button>` : ""}
      <div class="grille-btn" style="margin-top:10px">
        <button class="btn" id="d-placer">Déplacer</button>
        <button class="btn" id="d-gps">Saisir GPS reçu</button>
        <button class="btn" id="d-centrer">Centrer</button>
        <button class="btn danger" id="d-retirer">Retirer de la carte</button>
      </div>`}
    <button class="btn danger" id="d-supprimer" style="width:100%;margin-top:10px">Supprimer de la base (erreur de scan…)</button>`;
  $("d-placer").onclick = () => modePlacer(b.id);
  if ($("d-gps")) $("d-gps").onclick = () => fenetreGPS(b);
  if ($("d-centrer")) $("d-centrer").onclick = () => { const pos = positionRetenue(p); if (pos) carte.flyTo(pos, 18); };
  if ($("d-retirer")) $("d-retirer").onclick = () => { if (confirm(`Retirer ${b.nom} de la carte ?`)) api("/api/retirer", { id: b.id }); };
  $("d-supprimer").onclick = () => {
    if (confirm(`Supprimer ${b.nom} (${b.id}) de la base ? Elle disparaît aussi de la carte. (« Retour » permet d'annuler.)`)) { O.sel = null; api("/api/base/supprimer", { id: b.id }); }
  };
  if ($("d-gps-retenir")) $("d-gps-retenir").onclick = () => api("/api/retenir", { id: b.id, source: "gps" });
  if ($("d-prevue-retenir")) $("d-prevue-retenir").onclick = () => api("/api/retenir", { id: b.id, source: "prevue" });
  document.querySelectorAll("[data-copier]").forEach((bt) => bt.onclick = () => copier(bt.dataset.copier, bt.dataset.b));
}

async function copier(txt, bid) {
  try { await navigator.clipboard.writeText(txt); toast("Coordonnées copiées : " + txt); }
  catch { prompt("Copie ces coordonnées :", txt); }
  if (bid) term.log("INFO", `Coordonnées copiées pour le pilote : ${txt}`, bid);
}

function selectionner(id, centrer) {
  O.sel = id && O.sel === id && !centrer ? null : id;
  dessin.selectionner(O.sel); term.filtrerBalise(O.sel);
  const pos = O.sel && positionRetenue(O.placements[O.sel]);
  if (centrer && pos) carte.flyTo(pos, Math.max(carte.getZoom(), 17));
  rendre();
}

// ------------------------------------------------------------ placement
function modePlacer(id) {
  O.placer = id;
  if (id && outils.actif()) outils.choisir(null);
  carte.getContainer().style.cursor = id ? "crosshair" : "";
  $("aide-outil").hidden = !id;
  if (id) $("aide-outil").textContent = `Clique sur la carte pour placer ${balise(id).nom}. Échap pour annuler.`;
}
carte.on("click", async (ev) => {
  if (!O.placer) return;
  const id = O.placer; modePlacer(null);
  if (await api("/api/placer", { id, lat: ev.latlng.lat, lon: ev.latlng.lng })) { O.sel = id; toast(`${balise(id).nom} placée — copie les coordonnées pour le pilote`); }
});
document.addEventListener("keydown", (ev) => { if (ev.key === "Escape" && O.placer) modePlacer(null); });

function fenetreGPS(b) {
  ouvrir(`<h3>GPS reçu de ${esc(b.nom)}</h3>
    <div class="petit">Tant que la radio est muette, saisis la position envoyée par la balise (ou lue par le pilote).</div>
    <label>Coordonnées (latitude, longitude)</label><input id="g-coord" placeholder="48.812622, 7.838760">
    <div class="actions"><button class="btn" id="g-annuler">Annuler</button><button class="btn prim" id="g-ok">Enregistrer</button></div>`, () => {
    $("g-annuler").onclick = fermer;
    $("g-ok").onclick = () => {
      const c = lireCoord($("g-coord").value);
      if (!c) { toast("Format attendu : 48.812622, 7.838760"); return; }
      api("/api/gps", { id: b.id, lat: c[0], lon: c[1] }); fermer();
    };
    $("g-coord").focus();
  });
}
function lireCoord(txt) {
  const m = String(txt).trim().match(/^(-?\d+(?:[.,]\d+)?)\s*[,; ]\s*(-?\d+(?:[.,]\d+)?)$/);
  if (!m) return null;
  const lat = parseFloat(m[1].replace(",", ".")), lon = parseFloat(m[2].replace(",", "."));
  return Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? [lat, lon] : null;
}

// ----------------------------------------------------------------- NFC
$("btn-scan").onclick = () => {
  const pc = O.passerelle.etat === "connectee";
  ouvrir(`<div class="attente-nfc"><div class="accueil-logo"><span></span></div>
    <h3>${pc ? "Pose le tag de la balise sur le lecteur" : "Lecteur NFC absent"}</h3>
    <div class="petit" style="text-align:center">${pc ? "La balise sera reconnue automatiquement." : "Branche la passerelle et relance le serveur avec --port COMx, ou choisis la balise dans la base."}</div></div>
    <div class="actions"><button class="btn" id="s-test" title="Pour tester sans lecteur">Simuler un tag</button>
    <button class="btn" id="s-base">Choisir dans la base</button><button class="btn" id="s-annuler">Annuler</button></div>`, () => {
    $("s-annuler").onclick = fermer;
    $("s-base").onclick = fenetreBase;
    $("s-test").onclick = () => {
      const connu = O.base.find((b) => b.uid_nfc);
      const uid = connu && Math.random() < 0.5 ? connu.uid_nfc : "04" + Array.from({ length: 4 }, () => Math.floor(Math.random() * 256).toString(16).padStart(2, "0")).join("").toUpperCase();
      api("/api/nfc_test", { uid });
    };
  });
};
$("btn-choisir").onclick = () => fenetreBase();

function fenetreBase() {
  ouvrir(`<h3>Quelle balise as-tu en main ?</h3>
    ${O.base.map((b) => `<div class="zone-ligne" data-id="${esc(b.id)}"><span><b>${esc(b.nom)}</b> <span class="petit">${esc(b.id)}</span></span><span class="statut ${statut(b.id)[0]}">${statut(b.id)[1]}</span></div>`).join("")}
    <div class="actions"><button class="btn" id="b-nouv">Nouvelle balise</button><button class="btn" id="b-annuler">Annuler</button></div>`, () => {
    $("b-annuler").onclick = fermer;
    $("b-nouv").onclick = () => fenetreNouvelle(null);
    document.querySelectorAll(".zone-ligne[data-id]").forEach((el) => el.onclick = () => { fermer(); balisePrise(el.dataset.id); });
  });
}

function balisePrise(id) {
  O.sel = id; rendre(); dessin.selectionner(id); term.filtrerBalise(id);
  if (!O.placements[id]) modePlacer(id);
  else { const pos = positionRetenue(O.placements[id]); if (pos) carte.flyTo(pos, 17); toast(`${balise(id).nom} est déjà placée`); }
}

function fenetreNouvelle(uid) {
  let n = 1; while (O.base.some((b) => b.id === "B" + n)) n++;
  ouvrir(`<h3>Nouvelle balise</h3>
    ${uid ? `<div class="petit">Tag NFC <b style="color:var(--texte)">${esc(uid)}</b> inconnu. Associe-le à une balise.</div>` : ""}
    <label>Identifiant radio</label>
    <select id="n-id">${O.base.filter((b) => !b.uid_nfc).map((b) => `<option value="${esc(b.id)}">${esc(b.id)} · ${esc(b.nom)} (base, sans tag)</option>`).join("")}
      <option value="B${n}">B${n} · nouvelle</option></select>
    <label>Nom affiché</label><input id="n-nom" placeholder="Balise nord" maxlength="30">
    <div class="actions"><button class="btn" id="n-annuler">Annuler</button><button class="btn prim" id="n-ok">Ajouter</button></div>`, () => {
    $("n-annuler").onclick = fermer;
    $("n-ok").onclick = async () => {
      const id = $("n-id").value, ex = balise(id);
      const nom = $("n-nom").value.trim() || (ex ? ex.nom : id);
      if (await api("/api/base", { id, nom, uid })) { fermer(); setTimeout(() => balisePrise(id), 300); }
    };
  });
}

// ---------------------------------------------------------------- zone
$("btn-zone").onclick = () => ouvrirChoixZone(true);
function ouvrirChoixZone(fermable) {
  if (!$("choix-zone").hidden && !fermable) return;
  $("choix-zone").hidden = false;
  $("fen-zone").innerHTML = `<h3>Zone de mission</h3>
    <div class="petit">Zones déjà préparées (carte disponible hors ligne) :</div>
    ${O.zones.map((z, i) => `<div class="zone-ligne" data-z="${i}"><span><b>${esc(z.nom)}</b><br><span class="petit" style="font-family:var(--mono)">${fmtCoord(z.lat, z.lon)}</span></span><span class="petit">${fmtDist(z.rayon)}</span></div>`).join("")}
    <div class="bloc-titre" style="margin-top:8px">Nouvelle zone</div>
    <label>Nom</label><input id="z-nom" placeholder="Secteur Nord">
    <label>Centre (latitude, longitude)</label><input id="z-coord" placeholder="48.812622, 7.838760">
    <label>Rayon (m)</label><input id="z-rayon" type="number" value="2000" min="300" max="5000" step="100">
    <label style="display:flex;gap:8px;align-items:center;margin:4px 0 0"><input type="checkbox" id="z-dl" checked style="width:auto"> Télécharger la carte (si internet disponible)</label>
    <div class="actions">${fermable && O.zone ? '<button class="btn" id="z-annuler">Annuler</button>' : ""}<button class="btn prim" id="z-ok">Ouvrir cette zone</button></div>`;
  document.querySelectorAll("[data-z]").forEach((el) => el.onclick = () => {
    const z = O.zones[+el.dataset.z]; api("/api/zone", { ...z, telecharger: false });
  });
  if ($("z-annuler")) $("z-annuler").onclick = () => $("choix-zone").hidden = true;
  $("z-ok").onclick = () => {
    const c = lireCoord($("z-coord").value);
    if (!c) { toast("Centre attendu : 48.812622, 7.838760"); return; }
    api("/api/zone", { nom: $("z-nom").value.trim(), lat: c[0], lon: c[1], rayon: +$("z-rayon").value || 2000, telecharger: $("z-dl").checked });
  };
}
let zoneAffichee = null;
function appliquerZone() {
  if (!O.zone) return;
  const cle = `${O.zone.lat},${O.zone.lon},${O.zone.rayon}`;
  if (cle === zoneAffichee) return;
  zoneAffichee = cle;
  M.definirZone(O.zone.lat, O.zone.lon, O.zone.rayon);
  carte.setView([O.zone.lat, O.zone.lon], 16);
}
function recentrer() {
  const pts = Object.values(O.placements).map(positionRetenue).filter(Boolean);
  if (pts.length) carte.flyToBounds(L.latLngBounds(pts).pad(0.5), { maxZoom: 17.5 });
  else if (O.zone) carte.flyTo([O.zone.lat, O.zone.lon], 16);
}

// ------------------------------------------------------- fiche mission
$("btn-fiche").onclick = () => {
  const lignes = O.base.filter((b) => O.placements[b.id]).map((b) => {
    const p = O.placements[b.id], e = ecart(p);
    return `<tr><td>${esc(b.id)}</td><td>${esc(b.nom)}</td><td>${p.lat_prevue != null ? fmtCoord(p.lat_prevue, p.lon_prevue) : "—"}</td>
      <td>${p.gps_lat != null ? fmtCoord(p.gps_lat, p.gps_lon) : "—"}</td><td>${e != null ? fmtDist(e) : "—"}</td><td>${statut(b.id)[1]}</td></tr>`;
  }).join("");
  $("impression").innerHTML = `<h2>BOURDONS 54 — Fiche de déploiement</h2>
    <p>Zone : ${O.zone ? esc(O.zone.nom) + " (" + fmtCoord(O.zone.lat, O.zone.lon) + ")" : "—"}<br>Opérateur : ${esc(operateur())} · ${new Date().toLocaleString("fr-FR")}</p>
    <table border="1" cellpadding="6" style="border-collapse:collapse;width:100%"><tr><th>ID</th><th>Nom</th><th>Position prévue (lat, lon)</th><th>GPS reçu</th><th>Écart</th><th>Statut</th></tr>
    ${lignes || '<tr><td colspan="6">Aucune balise placée</td></tr>'}</table>`;
  window.print();
};

$("btn-nouvelle").onclick = () => {
  if (confirm("Nouvelle mission : la carte, les placements, les marques et le journal actuels sont archivés dans data/archives, puis tout repart de zéro. Continuer ?")) {
    zoneAffichee = null; O.sel = null; api("/api/nouvelle_mission");
  }
};

// ------------------------------------------------------------- serveur
function connecter() {
  const ws = new WebSocket(`ws://${location.host}/ws`);
  ws.onmessage = (ev) => {
    const { t, d } = JSON.parse(ev.data);
    if (t === "etat") {
      const premier = !O.recu; O.recu = true;
      Object.assign(O, { zone: d.zone, zones: d.zones, base: d.base, placements: d.placements, notes: d.notes, passerelle: d.passerelle, retour: d.retour });
      if (O.sel && !balise(O.sel)) O.sel = null;
      $("btn-retour").title = O.retour ? `Annuler : ${O.retour} (Ctrl+Z)` : "Rien à annuler";
      if (premier || d.journal.length < term.lignes.length) term.tout(d.journal);
      if (!O.zone) { zoneAffichee = null; dessin.toutEffacer(); }
      appliquerZone(); rendre(); afficherDl(d.telechargement);
    } else if (t === "log") term.ajouter(d);
    else if (t === "nfc_balise") { fermer(); toast(`Balise reconnue : ${balise(d.id) ? balise(d.id).nom : d.id}`); balisePrise(d.id); }
    else if (t === "nfc_nouveau") fenetreNouvelle(d.uid);
    else if (t === "telechargement") afficherDl(d);
  };
  ws.onclose = () => { $("pass-texte").textContent = "Serveur injoignable… reconnexion"; setTimeout(connecter, 2000); };
}
function afficherDl(d) {
  $("hud-dl").hidden = !d;
  if (d) $("hud-dl").innerHTML = `Téléchargement de la carte<br><b>${Math.round(100 * d.fait / Math.max(1, d.total))} %</b> · ${d.fait}/${d.total} tuiles`;
}
connecter();

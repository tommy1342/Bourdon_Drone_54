/* test_ia.js — Page Test : l'IA qui écoute en direct, et l'assistant d'enregistrement du golden set.
 *
 * IA : chaque fois que 0,5 s de son est arrivée, l'image log-mel de la dernière seconde passe dans le
 *      DS-CNN (ia.js, poids servis par le serveur local). Alerte quand 3 des 5 dernières images
 *      dépassent le seuil : exactement la règle de la balise et de l'évaluation (étape 7).
 * Golden set : assistant pas à pas (écoute sans drone, choix du drone, distance, action, durée).
 *      Le son est envoyé au serveur LOCAL (127.0.0.1) qui l'écrit dans ia_v2/sorties/golden/,
 *      au même format que ia_v2/01c_session_golden.py. Rien ne sort de ce PC.
 * Chargé après test.js : il en utilise les variables (A, B, ROLE, VERIFS, term, memo, derniers...).
 */
"use strict";

// ================================================================== IA EN DIRECT
const IAS = { info: null, erreur: null, charge: false, actif: memo.lire("ia-actif", false), seuil: memo.lire("ia-seuil", null),
  hist: [], alerte: false, debut: 0, n: 0, nHaut: 0, nAlertes: 0, ms: null, bloc: 0, enCours: false };
const PRESETS = [["Sensible", 0.9], ["Très sensible", 0.75]];

async function chargerModele() {
  try {
    const r = await fetch("/api/modele", { cache: "no-store" });
    if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error(j.erreur || `réponse ${r.status} du serveur`); }
    const brut = await r.json();
    const v = IA.charger(brut), ver = brut.version || "origine";
    IAS.info = v;
    if (!v.ok) throw new Error(`le calcul dans la page s'écarte de Keras (${v.ecart.toExponential(1)})`);
    // nouveau modèle : le seuil réglé pour l'ancien ne vaut plus, on reprend celui du modèle
    if (memo.lire("ia-version", null) !== ver) {
      if (IAS.seuil != null) toast(`Nouveau modèle IA (${ver}) : seuil remis à ${fr(v.seuil, 2)}`, "ok");
      IAS.seuil = v.seuil; memo.ecrire("ia-seuil", v.seuil); memo.ecrire("ia-version", ver);
    }
    if (IAS.seuil == null) IAS.seuil = v.seuil;
    term.log("INFO", `IA chargée et vérifiée (modèle ${ver}) : écart avec Keras ${v.ecart.toExponential(1)}, ${fr(v.ms, 0)} ms par image`);
  } catch (e) {
    IAS.erreur = /Failed to fetch|NetworkError/i.test(e.message) ? "serveur injoignable (lance « Lancer le mode test.bat »)" : e.message;
    term.log("WARN", "IA indisponible : " + IAS.erreur);
  }
  IAS.charge = true; majSeuilUI(); majVerdict();
}

/* appelé par test.js à chaque bloc de son de 20 ms */
window.surSon = (pcm) => {
  if (REC.etat === "enreg") enregistrerBloc(pcm);
  const b = Math.floor(A.total / 8000);
  if (b !== IAS.bloc) { IAS.bloc = b; if (IAS.actif && IA.pret && A.total >= 16000 && !IAS.enCours) setTimeout(inferer, 0); }
};
window.besoinAudio = () => IAS.actif || REC.etat === "compte" || REC.etat === "enreg" || testActif === "ia" || testActif === "golden";

const auDessus = (p) => p > IAS.seuil;
const voteDe = (ps) => ps.slice(-5).filter(auDessus).length;
function inferer() {
  IAS.enCours = true;
  try {
    const t0 = performance.now();
    const p = IA.predire(MEL.logmelStandardise(derniers(16000)));
    const ms = performance.now() - t0; IAS.ms = IAS.ms == null ? ms : IAS.ms * 0.9 + ms * 0.1;
    IAS.n++; if (auDessus(p)) IAS.nHaut++;
    const h = { t: Date.now(), p }; IAS.hist.push(h); if (IAS.hist.length > 140) IAS.hist.shift();
    const k = voteDe(IAS.hist.map((x) => x.p)); h.a = k >= 3;
    if (h.a && !IAS.alerte) { IAS.alerte = true; IAS.debut = Date.now(); IAS.nAlertes++; term.log("ALERTE", `IA : drone détecté (probabilité ${Math.round(p * 100)} %, ${k} images sur 5 au-dessus du seuil)`, "B1"); }
    else if (!h.a && IAS.alerte) { IAS.alerte = false; term.log("INFO", `IA : fin d'alerte après ${Math.round((Date.now() - IAS.debut) / 1000)} s`, "B1"); }
    if (REC.etat === "enreg") REC.live.push(p);
    majVerdict();
  } catch (e) { term.log("WARN", "IA : " + e.message); IAS.actif = false; }
  IAS.enCours = false;
}

function basculerIA() {
  if (!IA.pret) { toast(IAS.erreur ? "IA indisponible : " + IAS.erreur : "Modèle en cours de chargement…", "err"); return; }
  IAS.actif = !IAS.actif; memo.ecrire("ia-actif", IAS.actif);
  IAS.hist = []; IAS.alerte = false;
  term.log("INFO", IAS.actif ? "IA activée : elle écoute en continu" : "IA arrêtée");
  majAudioDemande(); majVerdict();
}
$("btn-ia").onclick = basculerIA;

function regler(v) {
  IAS.seuil = Math.round(v * 1000) / 1000; memo.ecrire("ia-seuil", IAS.seuil);
  majSeuilUI(); majVerdict(); rendreGolden();
}
$("seuil").oninput = () => regler(+$("seuil").value);
function majSeuilUI() {
  if (IAS.seuil == null) return;
  $("seuil").value = IAS.seuil; $("seuil-val").textContent = fr(IAS.seuil, 3);
  const pre = [];
  if (IAS.info) pre.push(["Réglage du modèle", IAS.info.seuil]);
  pre.push(...PRESETS);
  if (GS.conseil?.seuil != null) pre.push(["Conseillé par ton golden set", GS.conseil.seuil]);
  const html = pre.map(([nom, v]) => `<button class="btn ${Math.abs(v - IAS.seuil) < 0.0005 ? "actif" : ""}" data-seuil="${v}">${esc(nom)} · ${fr(v, 3)}</button>`).join("");
  if ($("prereglages").innerHTML !== html) $("prereglages").innerHTML = html;
}
$("prereglages").onclick = (ev) => { const b = ev.target.closest("[data-seuil]"); if (b) { regler(+b.dataset.seuil); toast(`Seuil réglé à ${fr(+b.dataset.seuil, 3)}`, "ok"); } };

function majVerdict() {
  const bt = $("btn-ia");
  bt.classList.toggle("actif", IAS.actif); bt.querySelector(".txt").textContent = IAS.actif ? "IA active · arrêter" : "Activer l'IA";
  const dern = IAS.hist.at(-1), frais = dern && Date.now() - dern.t < 1500;
  const k = voteDe(IAS.hist.map((x) => x.p));
  let etat = "arretee", txt = "IA arrêtée";
  if (!IA.pret) { etat = "arretee"; txt = IAS.charge ? "IA indisponible" : "Chargement du modèle…"; }
  else if (IAS.actif && !frais) { etat = "attente"; txt = "En attente du son de la balise"; }
  else if (IAS.actif && IAS.alerte) { etat = "alerte"; txt = "Drone détecté"; }
  else if (IAS.actif && k > 0) { etat = "probable"; txt = "Drone possible…"; }
  else if (IAS.actif) { etat = "calme"; txt = "Rien à signaler"; }
  $("verdict").className = "verdict " + etat; $("verdict-etat").textContent = txt;
  $("verdict-p").textContent = IAS.actif && frais ? `${fr(dern.p * 100, dern.p < 0.1 ? 1 : 0)} %` : "—";
  const dots = $("vote").querySelectorAll("i"), der5 = IAS.hist.slice(-5);
  dots.forEach((d, i) => { const x = der5[i - (5 - der5.length)]; d.className = IAS.actif && x ? (auDessus(x.p) ? "haut" : "bas") : ""; });
  $("vote-txt").textContent = IAS.actif ? `${k} / 5` : "—";
  $("ia-n").textContent = IAS.n; $("ia-pct").textContent = IAS.n ? `${Math.round(100 * IAS.nHaut / IAS.n)} %` : "—";
  $("ia-alertes").textContent = IAS.nAlertes; $("ia-ms").textContent = IAS.ms != null ? `${fr(IAS.ms, 0)} ms` : "—";
}

function dessinerGrapheIA() {
  const c = $("graphe-ia"); if (!c.clientWidth) return;
  const g = c.getContext("2d"), r = devicePixelRatio, w = c.width = c.clientWidth * r, h = c.height = c.clientHeight * r;
  g.clearRect(0, 0, w, h);
  const t1 = Date.now(), X = (t) => 44 * r + (1 - (t1 - t) / 60000) * (w - 54 * r), Y = (p) => h - 18 * r - p * (h - 28 * r);
  g.font = `${11 * r}px JetBrains Mono, monospace`; g.fillStyle = "#646e67"; g.strokeStyle = "#263029"; g.lineWidth = 1;
  for (const p of [0, 0.25, 0.5, 0.75, 1]) { g.beginPath(); g.moveTo(44 * r, Y(p)); g.lineTo(w, Y(p)); g.stroke(); g.fillText(`${p * 100}%`, 2, Y(p) + 4); }
  for (const s of [60, 45, 30, 15]) g.fillText(`−${s} s`, X(t1 - s * 1000) - 14 * r, h - 3 * r);
  const pts = IAS.hist.filter((x) => t1 - x.t < 61000);
  g.fillStyle = "rgba(255,79,61,.16)";                                      // périodes d'alerte
  pts.forEach((x, i) => { if (x.a) { const x0 = X(x.t - 250), x1 = X((pts[i + 1]?.t ?? x.t + 500) - 250); g.fillRect(x0, 4 * r, Math.max(x1 - x0, 2), h - 22 * r); } });
  if (IAS.seuil != null) { g.strokeStyle = "rgba(232,229,217,.7)"; g.setLineDash([5 * r, 4 * r]); g.beginPath(); g.moveTo(44 * r, Y(IAS.seuil)); g.lineTo(w, Y(IAS.seuil)); g.stroke(); g.setLineDash([]);
    g.fillStyle = "#e8e5d9"; g.fillText(`seuil ${fr(IAS.seuil, 3)}`, w - 100 * r, Y(IAS.seuil) - 5 * r); }
  if (!pts.length) { g.fillStyle = "#929c93"; g.fillText(IAS.actif ? "En attente du son…" : "Active l'IA (touche I) pour voir sa réponse en direct", 60 * r, h / 2); return; }
  g.strokeStyle = "#ffb020"; g.lineWidth = 2 * r; g.beginPath();
  pts.forEach((x, i) => (i ? g.lineTo(X(x.t), Y(x.p)) : g.moveTo(X(x.t), Y(x.p)))); g.stroke();
  pts.forEach((x) => { g.fillStyle = auDessus(x.p) ? "#ff4f3d" : "#ffb020"; g.beginPath(); g.arc(X(x.t), Y(x.p), 2.2 * r, 0, 7); g.fill(); });
}

// ================================================================== GOLDEN SET
const DIST = [{ id: "0_5", lib: "0 – 5 m", m: 3 }, { id: "5_15", lib: "5 – 15 m", m: 10 }, { id: "15_30", lib: "15 – 30 m", m: 22 }, { id: "30_60", lib: "30 – 60 m", m: 45 }, { id: "60_plus", lib: "plus de 60 m", m: 80 }];
const ACTIONS = [{ id: "decollage", lib: "Décollage" }, { id: "stationnaire", lib: "Stationnaire" }, { id: "passage", lib: "Passage" }, { id: "approche", lib: "Approche / éloignement" }, { id: "atterrissage", lib: "Atterrissage" }];
const TYPES = { quadri_petit: "quadri < 250 g", quadri: "quadri > 250 g", fpv: "FPV", aile: "aile volante", autre: "autre" };
const DUREES = [[30, "30 s"], [60, "1 min"], [120, "2 min"], [0, "Libre"]];
const OBJECTIF_S = 60, FRAIS_ENV_MIN = 20, MICRO = "ics43434";
const GS = { liste: [], ok: null, dossier: "", drones: memo.lire("drones", []), drone: memo.lire("drone", null), dist: memo.lire("dist", "5_15"),
  action: memo.lire("action", "stationnaire"), dureeEnv: memo.lire("duree-env", 60), dureeVol: memo.lire("duree-vol", 60), conseil: null };
const REC = { etat: "repos", classe: null, meta: null, morceaux: [], n: 0, t0: 0, duree: 0, trous: 0, tBloc: 0, live: [], sature: 0, alertes: [] };
const slugJS = (s) => String(s).normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 40) || "drone";
const libDist = (id) => DIST.find((d) => d.id === id)?.lib || "—";
const libAction = (id) => ACTIONS.find((a) => a.id === id)?.lib || "—";
const fmtTemps = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
const dateRec = (d) => { const m = String(d || "").match(/^(\d{4})(\d\d)(\d\d)_(\d\d)(\d\d)(\d\d)/); return m ? new Date(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : null; };

async function chargerGolden() {
  try {
    const r = await fetch("/api/golden", { cache: "no-store" }); const j = await r.json();
    GS.liste = j.liste || []; GS.dossier = j.dossier || ""; GS.ok = true;
    for (const e of GS.liste) { const d = e.meta?.drone; if (d && !GS.drones.some((x) => x.nom === d)) GS.drones.push({ nom: d, type: e.meta.type_drone || "autre" }); }
  } catch { GS.ok = false; }
  rendreGolden();
}

/* --- choix (puces) --- */
function puces(id, items, actuel, onclic) {
  $(id).innerHTML = items.map(([v, lib, extra]) => `<button type="button" class="puce ${String(v) === String(actuel) ? "actif" : ""}" data-v="${esc(v)}">${esc(lib)}${extra ? `<small>${esc(extra)}</small>` : ""}</button>`).join("");
  $(id).onclick = (ev) => { const b = ev.target.closest(".puce"); if (b && REC.etat === "repos") onclic(b.dataset.v); };
}
function rendreChoix() {
  puces("duree-env", DUREES, GS.dureeEnv, (v) => { GS.dureeEnv = +v; memo.ecrire("duree-env", +v); rendreChoix(); });
  puces("duree-vol", DUREES, GS.dureeVol, (v) => { GS.dureeVol = +v; memo.ecrire("duree-vol", +v); rendreChoix(); });
  puces("distances", DIST.map((d) => [d.id, d.lib]), GS.dist, (v) => { GS.dist = v; memo.ecrire("dist", v); rendreChoix(); });
  puces("actions", ACTIONS.map((a) => [a.id, a.lib]), GS.action, (v) => { GS.action = v; memo.ecrire("action", v); rendreChoix(); });
  const secs = (d) => GS.liste.filter((e) => e.meta?.drone === d).reduce((s, e) => s + (+e.duree_s || 0), 0);
  puces("drones", GS.drones.map((d) => [d.nom, d.nom, `${TYPES[d.type] || d.type} · ${Math.round(secs(d.nom))} s`]), GS.drone, (v) => { GS.drone = v; memo.ecrire("drone", v); rendreChoix(); });
  if (!GS.drones.length) $("drones").innerHTML = `<p class="petit pale" style="margin:0">Ajoute les drones qui vont voler (un par appareil). Ils restent mémorisés.</p>`;
  const d = GS.drones.find((x) => x.nom === GS.drone);
  $("btn-vol").disabled = !d;
  $("btn-vol").textContent = d ? `Enregistrer : ${d.nom} · ${libDist(GS.dist)} · ${libAction(GS.action).toLowerCase()}` : "Choisis d'abord un drone (étape 2)";
  $("resume-vol").innerHTML = d
    ? `Fais voler <b>${esc(d.nom)}</b> à <b>${esc(libDist(GS.dist))}</b> de la balise, en <b>${esc(libAction(GS.action).toLowerCase())}</b>, pendant ${GS.dureeVol ? `<b>${DUREES.find((x) => x[0] === GS.dureeVol)[1]}</b>` : "le temps que tu veux"}. Le compte à rebours de 3 s te laisse le temps de lancer le vol.`
    : "Choisis un drone (étape 2).";
}
$("form-drone").onsubmit = (ev) => {
  ev.preventDefault();
  const nom = $("nom-drone").value.trim().replace(/\s+/g, " ");
  if (!nom) return toast("Donne un nom au drone", "err");
  if (GS.drones.some((d) => d.nom.toLowerCase() === nom.toLowerCase())) return toast("Ce drone est déjà dans la liste", "err");
  GS.drones.push({ nom, type: $("type-drone").value }); GS.drone = nom;
  memo.ecrire("drones", GS.drones); memo.ecrire("drone", nom); $("nom-drone").value = "";
  toast(`${nom} ajouté`, "ok"); rendreGolden();
};

/* --- enregistrement --- */
function pretAEnregistrer() {
  if (!ROLE.balise) { toast("Branche d'abord la balise", "err"); return false; }
  if (ROLE.balise.fw !== "test_balise") { toast("La balise doit porter test_balise pour envoyer le son", "err"); return false; }
  if (GS.ok === false) { toast("Serveur injoignable : relance « Lancer le mode test.bat »", "err"); return false; }
  return true;
}
async function lancer(classe) {
  if (REC.etat !== "repos" || !pretAEnregistrer()) return;
  const d = GS.drones.find((x) => x.nom === GS.drone);
  if (classe === "drone" && !envFrais() && !(await confirmer("Pas d'écoute sans drone récente",
    "L'IA a besoin d'entendre l'environnement sans drone pour régler le seuil. Fais d'abord l'étape 1 (1 min), puis reviens ici. Enregistrer quand même ?", { ok: "Enregistrer quand même" }))) return;
  Object.assign(REC, { etat: "compte", classe, morceaux: [], n: 0, trous: 0, live: [], sature: 0, alertes: [], tBloc: 0,
    duree: classe === "drone" ? GS.dureeVol : GS.dureeEnv,
    meta: classe === "drone"
      ? { classe, nom: `${slugJS(d.nom)}_${GS.action}_${GS.dist}`, drone: d.nom, type_drone: d.type, distance: GS.dist, distance_m: DIST.find((x) => x.id === GS.dist).m, action: GS.action }
      : { classe, nom: "sans_drone", distance_m: "" } });
  majAudioDemande(); afficherEnreg();
  for (const k of [3, 2, 1]) {
    $("enreg-temps").textContent = k;
    $("enreg-reste").textContent = classe === "drone" ? "Lance le drone maintenant" : "Silence autour de la balise";
    await new Promise((r) => setTimeout(r, 1000));
    if (REC.etat !== "compte") return;                          // annulé pendant le compte à rebours
  }
  if (!audioFrais()) { toast("Pas de son de la balise : vérifie le câble", "err"); REC.etat = "repos"; afficherEnreg(); return; }
  REC.etat = "enreg"; REC.t0 = Date.now(); REC.tBloc = Date.now();
  term.log("INFO", `Golden : enregistrement ${classe === "drone" ? REC.meta.drone + ", " + libDist(REC.meta.distance) + ", " + libAction(REC.meta.action).toLowerCase() : "sans drone"} démarré`, "B1");
  afficherEnreg();
}
$("btn-env").onclick = () => lancer("pas_drone");
$("btn-vol").onclick = () => lancer("drone");

function enregistrerBloc(pcm) {
  const t = Date.now();
  if (t - REC.tBloc > 300) { REC.trous++; REC.alertes.push(`Coupure du son à ${fmtTemps(REC.n / 16000)} : le câble a bougé ?`); }
  REC.tBloc = t;
  const copie = Int16Array.from(pcm); REC.morceaux.push(copie); REC.n += copie.length;
  for (let i = 0; i < copie.length; i++) if (copie[i] > 32700 || copie[i] < -32700) { REC.sature++; break; }
  if (REC.duree && REC.n >= REC.duree * 16000) finir();
  else if (!REC.duree && REC.n >= 300 * 16000) finir();          // « libre » : 5 min au plus
}
setInterval(() => {                                              // surveillance pendant l'enregistrement
  if (REC.etat !== "enreg") return;
  if (Date.now() - REC.tBloc > 2000) { REC.alertes.push("Plus de son depuis 2 s : enregistrement arrêté. Vérifie le câble USB de la balise."); finir(); }
  afficherEnreg();
}, 250);

function afficherEnreg() {
  const actif = REC.etat === "compte" || REC.etat === "enreg" || REC.etat === "analyse";
  $("assistant").hidden = actif || REC.etat === "resultat"; $("enreg").hidden = !actif; $("resultat").hidden = REC.etat !== "resultat";
  if (!actif) return;
  const m = REC.meta, titre = REC.classe === "drone" ? `${m.drone} · ${libDist(m.distance)} · ${libAction(m.action).toLowerCase()}` : "Environnement sans drone";
  $("enreg-titre").textContent = titre;
  $("enreg").classList.toggle("drone", REC.classe === "drone");
  if (REC.etat === "analyse") { $("enreg-temps").textContent = "…"; $("enreg-reste").textContent = "L'IA analyse l'enregistrement"; return; }
  if (REC.etat !== "enreg") return;
  const s = REC.n / 16000;
  $("enreg-temps").textContent = fmtTemps(s);
  $("enreg-reste").textContent = REC.duree ? `encore ${Math.max(0, Math.ceil(REC.duree - s))} s` : "arrête quand tu veux (5 min au plus)";
  $("enreg-progres").style.width = (REC.duree ? Math.min(100, 100 * s / REC.duree) : Math.min(100, s / 3)) + "%";
  $("enreg-sous").textContent = IAS.actif ? "" : "IA arrêtée : le résultat sera calculé à la fin";
  const db = A.blocs.length ? Math.max(...A.blocs.slice(-5)) : null;
  $("enreg-niv").textContent = db != null ? `${fr(db, 0)} dBFS` : "—";
  const p = IAS.actif ? IAS.hist.at(-1)?.p : null;
  $("enreg-p").textContent = p != null ? `${Math.round(p * 100)} %` : "—";
  $("enreg-pct").textContent = REC.live.length ? `${Math.round(100 * REC.live.filter(auDessus).length / REC.live.length)} %` : "—";
  $("enreg-alerte").textContent = !IAS.actif ? "—" : IAS.alerte ? "OUI" : "non";
  $("enreg-alerte").classList.toggle("mauvais", IAS.actif && IAS.alerte && REC.classe !== "drone");
  $("enreg-alerte").classList.toggle("bon", IAS.actif && IAS.alerte && REC.classe === "drone");
  const al = [...new Set(REC.alertes)];
  if (REC.sature > 3) al.push("Le son sature : éloigne un peu le drone ou la source.");
  $("enreg-alertes").innerHTML = al.map((t) => `<div class="bandeau warn"><span>${esc(t)}</span></div>`).join("");
}

/* fin : assemblage, analyse par l'IA (une image toutes les 0,5 s, comme la balise), résultat */
async function finir() {
  if (REC.etat !== "enreg") return;
  REC.etat = "analyse"; afficherEnreg();
  const x = new Int16Array(REC.n); let o = 0; for (const m of REC.morceaux) { x.set(m, o); o += m.length; }
  REC.pcm = x; REC.morceaux = [];
  let e = 0, clip = 0; for (let i = 0; i < x.length; i++) { const v = x[i] / 32768; e += v * v; if (Math.abs(v) >= 0.999) clip++; }
  REC.niveau = 10 * Math.log10(e / x.length || 1e-12); REC.ecretage = 100 * clip / x.length;
  REC.probas = null;
  if (IA.pret && x.length >= 16000) {
    REC.probas = []; const f = new Float32Array(16000);
    for (let d = 0; d + 16000 <= x.length; d += 8000) {
      for (let i = 0; i < 16000; i++) f[i] = x[d + i] / 32768;
      REC.probas.push(Math.round(IA.predire(MEL.logmelStandardise(f)) * 10000) / 10000);
      if (REC.probas.length % 8 === 0) await new Promise((r) => setTimeout(r, 0));   // la page reste fluide
    }
  }
  REC.etat = "resultat"; afficherEnreg(); afficherResultat();
  majAudioDemande();
}
function analyse(probas, seuil) {
  if (!probas || !probas.length) return null;
  const haut = probas.map((p) => p > seuil), alerte = haut.map((_, i) => haut.slice(Math.max(0, i - 4), i + 1).filter(Boolean).length >= 3);
  let episodes = 0; alerte.forEach((a, i) => { if (a && !alerte[i - 1]) episodes++; });
  const prem = alerte.indexOf(true);
  return { pct: haut.filter(Boolean).length / haut.length, episodes, detecte: prem >= 0, delai: prem >= 0 ? prem * 0.5 + 1 : null, max: Math.max(...probas), n: probas.length };
}
function afficherResultat() {
  const s = REC.pcm.length / 16000, a = analyse(REC.probas, IAS.seuil), drone = REC.classe === "drone";
  $("res-titre").textContent = drone ? `${REC.meta.drone} · ${libDist(REC.meta.distance)} · ${libAction(REC.meta.action).toLowerCase()}` : "Environnement sans drone";
  const ch = [["Durée", `${fr(s, 0)} s`], ["Niveau moyen", `${fr(REC.niveau, 0)} dBFS`],
    ["Images au-dessus du seuil", a ? `${Math.round(a.pct * 100)} %` : "IA non chargée"],
    [drone ? "Détecté" : "Fausses alertes", !a ? "—" : drone ? (a.detecte ? `oui, en ${fr(a.delai)} s` : "non") : String(a.episodes)]];
  $("res-chiffres").innerHTML = ch.map(([k, v]) => `<div><span>${k}</span><b>${esc(v)}</b></div>`).join("");
  const avis = [];
  if (REC.niveau < -80) avis.push(["err", "Le micro n'a presque rien capté : vérifie la balise avant de garder."]);
  if (REC.ecretage > 0.1) avis.push(["warn", `Son saturé (${fr(REC.ecretage, 2)} % des points) : la source était trop près.`]);
  if (REC.trous) avis.push(["warn", `${REC.trous} coupure(s) du son pendant l'enregistrement.`]);
  if (a && drone) avis.push(a.detecte ? ["ok", `L'IA l'a reconnu en ${fr(a.delai)} s (probabilité max ${Math.round(a.max * 100)} %). Garde-le : il confirme le réglage.`]
                                      : ["info", `L'IA ne l'a pas reconnu à ce seuil (probabilité max ${Math.round(a.max * 100)} %). Garde-le : c'est exactement ce genre de son qui manque à l'IA.`]);
  if (a && !drone) avis.push(a.episodes ? ["info", `L'IA a cru entendre un drone ${a.episodes} fois. Garde-le : il sert à régler le seuil pour éviter ces fausses alertes.`]
                                        : ["ok", "Aucune fausse alerte : parfait. Garde-le, il sert de référence."]);
  $("res-avis").innerHTML = avis.map(([k, t]) => `<div class="bandeau ${k}"><span>${esc(t)}</span></div>`).join("");
  requestAnimationFrame(() => dessinerProbas($("res-graphe"), REC.probas, IAS.seuil));
  $("btn-garder").disabled = false; $("btn-garder").focus();
}
function dessinerProbas(c, probas, seuil) {
  if (!c.clientWidth) return;
  const g = c.getContext("2d"), r = devicePixelRatio, w = c.width = c.clientWidth * r, h = c.height = c.clientHeight * r;
  g.clearRect(0, 0, w, h);
  g.font = `${10 * r}px JetBrains Mono, monospace`; g.fillStyle = "#646e67";
  if (!probas || !probas.length) { g.fillText("Pas de réponse de l'IA (modèle non chargé)", 8 * r, h / 2); return; }
  const X = (i) => 6 * r + i * (w - 12 * r) / Math.max(1, probas.length - 1), Y = (p) => h - 6 * r - p * (h - 12 * r);
  const al = analyse(probas, seuil) && probas.map((_, i) => probas.slice(Math.max(0, i - 4), i + 1).filter((p) => p > seuil).length >= 3);
  g.fillStyle = "rgba(255,79,61,.18)"; al.forEach((a, i) => { if (a) g.fillRect(X(i) - (w / probas.length) / 2, 0, w / probas.length + 1, h); });
  g.strokeStyle = "rgba(232,229,217,.6)"; g.setLineDash([4 * r, 4 * r]); g.beginPath(); g.moveTo(0, Y(seuil)); g.lineTo(w, Y(seuil)); g.stroke(); g.setLineDash([]);
  g.strokeStyle = "#ffb020"; g.lineWidth = 1.8 * r; g.beginPath(); probas.forEach((p, i) => (i ? g.lineTo(X(i), Y(p)) : g.moveTo(X(i), Y(p)))); g.stroke();
}

async function garder() {
  if (REC.etat !== "resultat") return;
  $("btn-garder").disabled = true;
  const meta = { ...REC.meta, micro: MICRO, probas: REC.probas, pas_s: 0.5, seuil_pendant: IAS.seuil, paquets_perdus: REC.trous,
    duree_demandee_s: REC.duree, session: new Date().toISOString().slice(0, 10), page: "test.html" };
  try {
    const r = await fetch("/api/golden?meta=" + encodeURIComponent(JSON.stringify(meta)), { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: REC.pcm.buffer });
    const j = await r.json();
    if (!j.ok) throw new Error(j.erreur);
    toast("Gardé sur ce PC : " + j.fichier.split("/").pop(), "ok");
    term.log("INFO", `Golden : ${j.fichier} gardé (${fr(j.duree_s, 0)} s, ${fr(j.niveau_dbfs, 0)} dBFS)`, "B1");
    REC.etat = "repos"; REC.pcm = null; afficherEnreg(); await chargerGolden();
  } catch (e) {
    $("btn-garder").disabled = false;
    toast("Pas gardé : " + e.message + ". Le son est toujours là, réessaie.", "err");
    term.log("WARN", "Golden : envoi au serveur local impossible (" + e.message + ")");
  }
}
function jeter() { if (REC.etat !== "resultat") return; REC.etat = "repos"; REC.pcm = null; afficherEnreg(); rendreGolden(); toast("Enregistrement jeté"); }
function annuler() { if (REC.etat !== "compte" && REC.etat !== "enreg") return; REC.etat = "repos"; REC.morceaux = []; afficherEnreg(); majAudioDemande(); toast("Enregistrement annulé"); }
$("btn-garder").onclick = garder; $("btn-jeter").onclick = jeter; $("btn-stop").onclick = finir; $("btn-annuler").onclick = annuler;

/* --- état du golden set : plan de vol, seuil conseillé, liste --- */
const envs = () => GS.liste.filter((e) => e.classe === "pas_drone" && e.micro === MICRO);
const vols = () => GS.liste.filter((e) => e.classe === "drone" && e.micro === MICRO);
function envFrais() { const d = envs().map((e) => dateRec(e.date)).filter(Boolean).sort((a, b) => b - a)[0]; return d && (Date.now() - d) / 60000 < FRAIS_ENV_MIN ? d : null; }

/* seuil conseillé : le plus bas qui ne donne AUCUNE fausse alerte sur les écoutes sans drone,
   et qu'aucune image sans drone ne dépasse (marge de 0,005) ; « provisoire » sous 2 min d'écoute */
function calculerConseil() {
  const neg = envs().filter((e) => e.meta?.probas?.length >= 5), pos = vols().filter((e) => e.meta?.probas?.length >= 5);
  const minutesNeg = neg.reduce((t, e) => t + (+e.duree_s || 0), 0) / 60;
  if (!neg.length || !pos.length) return { seuil: null, neg: neg.length, pos: pos.length, minutesNeg };
  const mesurer = (s) => ({ fa: neg.reduce((n, e) => n + analyse(e.meta.probas, s).episodes, 0), det: pos.filter((e) => analyse(e.meta.probas, s).detecte).length });
  const maxNeg = Math.max(...neg.flatMap((e) => e.meta.probas));
  let seuil = null;
  for (let s = 0.5; s <= 0.9951; s += 0.005) if (mesurer(s).fa === 0) { seuil = s; break; }
  if (seuil != null) seuil = Math.min(0.995, Math.max(seuil, Math.ceil((maxNeg + 0.005) / 0.005) * 0.005));
  if (seuil != null) seuil = Math.round(seuil * 1000) / 1000;
  return { seuil, ...(seuil != null ? mesurer(seuil) : {}), neg: neg.length, pos: pos.length, minutesNeg, maxNeg, provisoire: minutesNeg < 2, actuel: mesurer(IAS.seuil ?? 0.97) };
}

function rendreGolden() {
  rendreChoix();
  GS.conseil = calculerConseil(); majSeuilUI();
  // étape 1 : statut
  const fr_ = envFrais(), dernierEnv = envs().map((e) => dateRec(e.date)).filter(Boolean).sort((a, b) => b - a)[0];
  $("env-statut").className = "etape-statut " + (fr_ ? "ok" : dernierEnv ? "vieux" : "");
  $("env-statut").textContent = fr_ ? `faite il y a ${Math.max(1, Math.round((Date.now() - fr_) / 60000))} min` : dernierEnv ? `dernière il y a ${Math.round((Date.now() - dernierEnv) / 60000)} min : à refaire` : "à faire en premier";
  $("etape-env").classList.toggle("fait", !!fr_);
  // plan de vol
  const noms = [...new Set([...GS.drones.map((d) => d.nom), ...vols().map((e) => e.meta?.drone).filter(Boolean)])];
  const secs = (f) => Math.round(GS.liste.filter(f).reduce((t, e) => t + (+e.duree_s || 0), 0));
  const cellule = (v, obj, attrs) => `<td ${attrs || ""} class="${v >= obj ? "plein" : v > 0 ? "partiel" : ""}"><span style="--p:${Math.min(100, 100 * v / obj)}%"></span><b>${v ? v + " s" : "·"}</b></td>`;
  const envS = secs((e) => e.classe === "pas_drone" && e.micro === MICRO);
  let html = `<table class="plan-table"><thead><tr><th></th>${DIST.map((d) => `<th>${d.lib}</th>`).join("")}</tr></thead><tbody>`;
  html += `<tr class="ligne-env"><th>Sans drone</th><td colspan="${DIST.length}" class="${envS >= 180 ? "plein" : envS ? "partiel" : ""}"><span style="--p:${Math.min(100, envS / 1.8)}%"></span><b>${envS} s ${envS < 180 ? "· vise 3 min au total, à plusieurs moments" : "✓"}</b></td></tr>`;
  for (const n of noms) html += `<tr><th>${esc(n)}</th>${DIST.map((d) => cellule(secs((e) => e.meta?.drone === n && e.meta?.distance === d.id), OBJECTIF_S, `data-drone="${esc(n)}" data-dist="${d.id}" title="Choisir ${esc(n)} à ${d.lib}"`)).join("")}</tr>`;
  html += `</tbody></table>`;
  if (!noms.length) html += `<p class="petit pale" style="margin:8px 0 0">Les drones ajoutés à l'étape 2 apparaîtront ici, avec ce qu'il reste à enregistrer.</p>`;
  $("plan").innerHTML = html;
  // seuil conseillé
  const c = GS.conseil;
  let ch = `<div class="petit">Seuil conseillé par tes enregistrements</div>`;
  if (!c.neg || !c.pos) ch += `<p class="conseil-txt">Il faut au moins une écoute sans drone et un vol de drone (de 3 s ou plus) pour calculer un seuil. ${!c.neg ? "Commence par l'étape 1." : "Enregistre un drone (étapes 2 à 4)."}</p>`;
  else if (c.seuil == null) ch += `<p class="conseil-txt">Même au seuil le plus strict (0,995), l'IA déclenche une fausse alerte sur tes sons sans drone. Garde ces sons : ils serviront à réentraîner l'IA.</p>`;
  else ch += `<div class="conseil-val"><b>${fr(c.seuil, 3)}</b><span>le plus bas qu'aucun son sans drone n'a dépassé (avec une petite marge), sur tes ${fr(c.minutesNeg, 1)} min d'écoute sans drone</span></div>
      ${c.provisoire ? `<div class="bandeau warn"><span>Conseil provisoire : enregistre au moins 2 min sans drone (à plusieurs moments) pour qu'il soit fiable.</span></div>` : ""}
      <p class="conseil-txt">À ce seuil : <b>${c.det} vol(s) sur ${c.pos}</b> détecté(s) (${Math.round(100 * c.det / c.pos)} %).<br>
      Au seuil actuel (${fr(IAS.seuil ?? 0, 3)}) : ${c.actuel.fa} fausse(s) alerte(s), ${c.actuel.det} vol(s) sur ${c.pos} détecté(s).</p>
      <button class="btn prim" id="btn-appliquer" ${Math.abs(c.seuil - IAS.seuil) < 0.0005 ? "disabled" : ""}>${Math.abs(c.seuil - IAS.seuil) < 0.0005 ? "Seuil déjà appliqué" : `Appliquer ${fr(c.seuil, 3)}`}</button>`;
  $("conseil").innerHTML = ch;
  const ap = $("btn-appliquer"); if (ap) ap.onclick = () => { regler(c.seuil); toast(`Seuil réglé à ${fr(c.seuil, 3)}`, "ok"); };
  // liste
  const lignes = [...GS.liste].sort((a, b) => String(b.date).localeCompare(String(a.date)));
  $("golden-vide").hidden = lignes.length > 0;
  $("golden-liste").innerHTML = lignes.map((e) => {
    const m = e.meta || {}, a = analyse(m.probas, IAS.seuil), d = dateRec(e.date), drone = e.classe === "drone";
    const alerte = !a ? "—" : drone ? (a.detecte ? `<span class="etiq vert">oui, ${fr(a.delai)} s</span>` : `<span class="etiq">non</span>`) : (a.episodes ? `<span class="etiq rouge">${a.episodes} fausse(s)</span>` : `<span class="etiq vert">aucune</span>`);
    return `<tr><td>${d ? d.toLocaleString("fr-FR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }) : "—"}</td>
      <td class="contenu">${drone ? `<b>${esc(m.drone || e.nom)}</b> <span class="pale">${esc(TYPES[m.type_drone] || "")}</span>` : "Sans drone"}${e.micro !== MICRO ? ` <span class="pale">(${esc(e.micro)})</span>` : ""}</td>
      <td>${drone ? esc(libDist(m.distance)) : "—"}</td><td class="contenu">${drone ? esc(libAction(m.action)) : "—"}</td>
      <td>${fr(+e.duree_s || 0, 0)} s</td><td>${esc(e.niveau_dbfs)} dBFS</td><td>${a ? Math.round(a.pct * 100) + " %" : "—"}</td><td>${alerte}</td>
      <td class="actions-ligne"><button class="btn mini" data-ecouter="${esc(e.fichier)}">Écouter</button><button class="btn mini" data-suppr="${esc(e.fichier)}">Supprimer</button></td></tr>`;
  }).join("");
}
$("plan").onclick = (ev) => {
  const td = ev.target.closest("[data-drone]"); if (!td || REC.etat !== "repos") return;
  GS.drone = td.dataset.drone; GS.dist = td.dataset.dist; memo.ecrire("drone", GS.drone); memo.ecrire("dist", GS.dist);
  if (!GS.drones.some((d) => d.nom === GS.drone)) GS.drones.push({ nom: GS.drone, type: "autre" });
  rendreGolden(); toast(`${GS.drone} à ${libDist(GS.dist)} choisi`);
};
let lecteur = null;
$("golden-liste").onclick = async (ev) => {
  const ec = ev.target.closest("[data-ecouter]"), su = ev.target.closest("[data-suppr]");
  if (ec) {
    if (lecteur && lecteur._f === ec.dataset.ecouter) { lecteur.pause(); lecteur = null; ec.textContent = "Écouter"; return; }
    if (lecteur) lecteur.pause();
    document.querySelectorAll("[data-ecouter]").forEach((b) => (b.textContent = "Écouter"));
    lecteur = new Audio("/api/golden/son?f=" + encodeURIComponent(ec.dataset.ecouter)); lecteur._f = ec.dataset.ecouter;
    lecteur.onended = () => { ec.textContent = "Écouter"; lecteur = null; };
    lecteur.play().then(() => (ec.textContent = "Stop")).catch((e) => toast("Lecture impossible : " + e.message, "err"));
  }
  if (su) {
    if (!(await confirmer("Supprimer cet enregistrement ?", "Il part dans le dossier golden/_corbeille sur ce PC : tu pourras le récupérer à la main.", { ok: "Supprimer", danger: true }))) return;
    const r = await fetch("/api/golden/supprimer", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ fichier: su.dataset.suppr }) }).then((x) => x.json()).catch((e) => ({ ok: false, erreur: e.message }));
    if (r.ok) { toast("Mis à la corbeille", "ok"); chargerGolden(); } else toast("Suppression impossible : " + r.erreur, "err");
  }
};

// ================================================================== VÉRIFICATIONS, MESSAGES, MENU
VERIFS.ia = [
  { id: "mod", titre: "Modèle chargé et vérifié", f: () => IA.pret ? ["ok", `écart avec Keras ${IAS.info.ecart.toExponential(0)}`] : IAS.erreur ? ["ko", "voir le message"] : ["", "chargement…"] },
  { id: "son", titre: "Son de la balise", f: () => audioFrais() ? ["ok", "16 kHz en continu"] : !ROLE.balise ? ["", "branche la balise"] : ROLE.balise.fw !== "test_balise" ? ["ko", "firmware test_balise requis"] : ["", "demande envoyée…"] },
  { id: "marche", titre: "IA en marche", f: () => !IAS.actif ? ["", "appuie sur I"] : IAS.n && Date.now() - (IAS.hist.at(-1)?.t || 0) < 1500 ? ["ok", `${fr(IAS.ms, 0)} ms par image`] : ["", "attend 1 s de son"] },
  { id: "alerte", titre: "Alerte déclenchée", action: "Fais écouter un drone", f: () => IAS.nAlertes ? ["ok", `${IAS.nAlertes} alerte(s)`] : ["", ""] },
];
VERIFS.golden = [
  { id: "srv", titre: "Serveur prêt à enregistrer", f: () => GS.ok ? ["ok", "sons gardés sur ce PC"] : GS.ok === false ? ["ko", "serveur injoignable"] : ["", "…"] },
  { id: "env", titre: "Écoute sans drone récente", f: () => { const d = envFrais(); return d ? ["ok", `il y a ${Math.max(1, Math.round((Date.now() - d) / 60000))} min`] : envs().length ? ["", "à refaire (plus de 20 min)"] : ["", "étape 1"]; } },
  { id: "vol", titre: "Drones enregistrés", f: () => { const n = new Set(vols().map((e) => e.meta?.drone)).size; return vols().length ? ["ok", `${vols().length} vol(s), ${n} drone(s)`] : ["", "étapes 2 à 4"]; } },
  { id: "seuil", titre: "Seuil réglé sur tes vols", f: () => GS.conseil?.seuil == null ? ["", "il faut des deux"] : Math.abs(GS.conseil.seuil - IAS.seuil) < 0.0005 ? ["ok", `seuil ${fr(IAS.seuil, 3)}`] : ["", `conseil : ${fr(GS.conseil.seuil, 3)}`] },
];
construireVerifs("ia"); construireVerifs("golden");

function bandeauxIA() {
  const m = { ia: [], golden: [] };
  const brancher = `<button class="btn" data-action="brancher">Brancher la balise</button>`;
  if (IAS.erreur) m.ia.push(["err", `L'IA ne peut pas démarrer : ${esc(IAS.erreur)}.`]);
  for (const t of ["ia", "golden"]) {
    if (!ROLE.balise) m[t].push(["info", "Branche la balise : l'IA écoute son micro.", brancher]);
    else if (ROLE.balise.fw === "beacon_sim") m[t].push(["warn", "La balise porte <b>beacon_sim</b> : elle n'envoie pas le son. Téléverse <code>test_balise.ino</code>."]);
  }
  if (IA.pret && !IAS.actif) m.ia.push(["info", "L'IA est arrêtée. Active-la pour qu'elle écoute en continu, sur tous les panneaux.", `<button class="btn prim" data-action="ia">Activer l'IA</button>`]);
  if (GS.ok === false) m.golden.push(["err", "Le serveur local ne répond pas : impossible de garder les sons. Relance « Lancer le mode test.bat »."]);
  if (IA.pret && !IAS.actif && GS.ok) m.golden.push(["info", "Active l'IA pour voir pendant le vol si elle reconnaît le drone. Sans elle, le résultat s'affiche à la fin.", `<button class="btn" data-action="ia">Activer l'IA</button>`]);
  if (GS.ok && !envFrais() && envs().length) m.golden.push(["warn", "Ta dernière écoute sans drone date de plus de 20 min. Refais-la (étape 1) si le vent ou le lieu a changé."]);
  for (const [t, liste] of Object.entries(m)) {
    const html = liste.map(([k, txt, b]) => `<div class="bandeau ${k}"><span>${txt}</span>${b || ""}</div>`).join("");
    const el = $("ban-" + t); if (el.dataset.html !== html) { el.dataset.html = html; el.innerHTML = html; }
  }
  $("sv-ia").textContent = !IA.pret ? (IAS.erreur ? "indisponible" : "chargement…") : !IAS.actif ? "arrêtée" : IAS.alerte ? "DRONE DÉTECTÉ" : IAS.hist.length ? `${Math.round(IAS.hist.at(-1).p * 100)} % · rien` : "en attente";
  $("sv-ia").classList.toggle("alerte", IAS.actif && IAS.alerte);
  const tot = GS.liste.filter((e) => e.micro === MICRO).reduce((t, e) => t + (+e.duree_s || 0), 0);
  $("sv-golden").textContent = REC.etat === "enreg" ? `● enregistrement ${fmtTemps(REC.n / 16000)}` : GS.ok === false ? "serveur injoignable" : `${GS.liste.filter((e) => e.micro === MICRO).length} sons · ${fr(tot / 60, 1)} min`;
}
document.addEventListener("click", (ev) => { if (ev.target.closest("[data-action=ia]")) basculerIA(); });

window.surPanneau = (nom) => { if (nom === "golden") { chargerGolden(); } if (nom === "ia") majVerdict(); };
document.addEventListener("keydown", (ev) => {
  if (ev.ctrlKey || ev.metaKey || ev.altKey || enSaisie() || fenetreOuverte()) return;
  const k = ev.key;
  if (k === "i" || k === "I") basculerIA();
  else if (k === " " && REC.etat === "enreg") finir();
  else if (k === "Enter" && REC.etat === "resultat") garder();
  else if (k === "Escape" && (REC.etat === "compte" || REC.etat === "enreg")) annuler();
  else return;
  ev.preventDefault();
});
window.addEventListener("beforeunload", (ev) => { if (REC.etat === "enreg" || REC.etat === "resultat") { ev.preventDefault(); ev.returnValue = ""; } });

(function boucleIA() {
  if (testActif === "ia") dessinerGrapheIA();
  requestAnimationFrame(boucleIA);
})();
setInterval(() => { bandeauxIA(); if (testActif === "ia") majVerdict(); }, 500);
setInterval(() => { if (testActif === "golden" && REC.etat === "repos") rendreGolden(); }, 30000);   // statut « il y a X min »

chargerModele(); chargerGolden(); afficherEnreg(); majSeuilUI();
window.TEST.IAS = IAS; window.TEST.GS = GS; window.TEST.REC = REC; window.TEST.analyse = analyse;

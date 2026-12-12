/* test.js — Mode test des composants (câble USB, Web Serial, tout reste dans le navigateur).
 *
 * Branchement : un seul bouton. La page reconnaît chaque carte à ses messages :
 *   passerelle  gateway_arduino.ino    -> lignes JSON {"type":"lora_frame"|"rack_ack"|"bridge_log"|"nfc_scan", ...}
 *   balise      test_balise.ino        -> lignes JSON {"t":"etat"|"niv"|"aud"|"nmea"|"acc"|"info", ...}  (capteurs)
 *   balise      beacon_sim_arduino.ino -> lignes texte "[beacon] TX seq=12 kind=HEARTBEAT len=.. toa=.. ms"  (LoRa)
 *   balise      balise_lora.ino        -> lignes JSON {"t":"lora_tx"|"info", ...}  (balise fille sur batterie, LoRa)
 * La balise fille à distance n'est pas branchée : ses trames arrivent par la balise mère (passerelle) ; les pertes
 * sont alors comptées d'après les numéros de trame manquants (voir test_lora.js : distance, relevés de portée).
 * Une passerelle muette est reconnue en lui envoyant {"cmd":"PING"} : elle répond « commande inconnue ».
 * Les ports déjà autorisés sont rouverts tout seuls au chargement et quand on rebranche le câble.
 */
"use strict";

// ------------------------------------------------------------------ réglages
const PSK = "C2-SENTINEL-54RT::DEMO-PSK::v1";   // même phrase que les firmwares (clé = SHA-256)
const DELAI_PERTE_MS = 3000;                     // une trame émise non reçue après 3 s est comptée perdue
const BAUD = 115200;
const BROCHES = {
  micro: "BCLK → D0, WS → D1, DOUT → D6, SEL → GND, 3,3 V",
  accel: "SDA → D4, SCL → D5, 3,3 V (adresse 0x1D, ou 0x1C si SA0 à la masse)",
  gps: "TX du module → D7, module alimenté en 3,3 V ou 5 V",
};
ICONES.usb = '<path d="M12 3v13"/><path d="m9 6 3-3 3 3"/><path d="M12 12 7 9V7"/><path d="m12 14 5-3V9"/><circle cx="12" cy="19" r="2"/><rect x="5.5" y="5" width="3" height="2.5" rx=".5"/><circle cx="17" cy="8" r="1.3"/>';

const term = new Terminal({ boite: $("term-lignes"), filtres: $("filtres"), pause: $("btn-pause"), filtreTag: $("filtre-balise"), replier: $("btn-replier") });
const memo = { lire(k, d) { try { const v = localStorage.getItem("b54-test-" + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
               ecrire(k, v) { try { localStorage.setItem("b54-test-" + k, JSON.stringify(v)); } catch {} } };
const fr = (x, n = 1) => x.toFixed(n).replace(".", ",");
const ilYa = (t) => { const s = Math.round((Date.now() - t) / 1000); return s < 2 ? "à l'instant" : s < 60 ? `il y a ${s} s` : `il y a ${Math.round(s / 60)} min`; };

// ================================================================== CARTES USB
const ROLE = { passerelle: null, balise: null };   // carte qui tient chaque rôle
const CARTES = new Map();                          // SerialPort -> Carte
let nCartes = 0;
const NOM_FW = { gateway: "gateway_arduino · passerelle", test_balise: "test_balise · capteurs", beacon_sim: "beacon_sim · LoRa", balise_lora: "balise_lora · fille LoRa" };

class Carte {
  constructor(port) {
    this.port = port; this.id = ++nCartes; this.role = null; this.fw = null;
    this.etat = "ouverture"; this.depuis = Date.now(); this.file = Promise.resolve();
  }
  get nom() { return this.role === "passerelle" ? "Balise mère" : this.role === "balise" ? "Balise" : `Carte n° ${this.id}`; }

  async ouvrir() {
    this.etat = "ouverture"; majCartes();
    try { await this.port.open({ baudRate: BAUD }); }
    catch (e) {
      if (/already open/i.test(e.message)) return;          // déjà ouverte par cette page
      this.etat = "occupee"; majCartes();
      if (!this.reessai) { term.log("WARN", "Un port est occupé par un autre programme (moniteur série d'Arduino ?). Nouvel essai toutes les 3 s."); }
      clearTimeout(this.reessai); this.reessai = setTimeout(() => this.ouvrir(), 3000);
      return;
    }
    clearTimeout(this.reessai); this.reessai = null;
    this.etat = "identification"; this.depuis = Date.now(); majCartes();
    this.lire();
    // une passerelle qui n'a rien reçu ne dit rien : on la fait parler
    setTimeout(() => { if (!this.role && this.etat === "identification") this.ecrire('{"cmd":"PING"}', true); }, 500);
    setTimeout(() => { if (!this.role && this.etat === "identification") this.ecrire('{"cmd":"PING"}', true); }, 2500);
    setTimeout(() => { if (!this.role && this.etat === "identification") { this.etat = "inconnue"; majCartes(); term.log("WARN", `${this.nom} : aucun message reconnu en 7 s`); } }, 7000);
  }

  async lire() {
    const dec = new TextDecoder(); let reste = "";
    try {
      this.lecteur = this.port.readable.getReader();
      for (;;) {
        const { value, done } = await this.lecteur.read();
        if (done) break;
        reste += dec.decode(value, { stream: true });
        let i;
        while ((i = reste.indexOf("\n")) >= 0) {
          const ligne = reste.slice(0, i).replace(/\r$/, ""); reste = reste.slice(i + 1);
          if (ligne.trim()) this.recu(ligne);
        }
        if (reste.length > 8000) reste = "";                    // garde-fou : pas de retour à la ligne
      }
    } catch (e) { if (this.etat !== "fermee") term.log("WARN", `${this.nom} : lecture interrompue (${e.message})`); }
    finally { try { this.lecteur.releaseLock(); } catch {} }
    this.fermer();
  }

  /* une ligne reçue : identification (format des messages), puis aiguillage */
  recu(ligne) {
    this.vu = Date.now();
    const fw = ligne.startsWith('{"type":') ? "gateway"
      : ligne.startsWith('{"t":"lora_tx"') || (ligne.startsWith('{"t":') && ligne.includes("balise_lora")) ? "balise_lora"
      : ligne.startsWith('{"t":') ? (this.fw === "balise_lora" ? "balise_lora" : "test_balise") : ligne.includes("[beacon]") ? "beacon_sim" : null;
    if (fw) this.attribuer(fw === "gateway" ? "passerelle" : "balise", fw);
    if (this.etat !== "prete") return;                          // lignes de démarrage de l'ESP32 avant identification
    if (this.role === "passerelle") ligneP(ligne); else ligneB(ligne);
  }
  attribuer(role, fw) {
    if (this.role === role && this.fw === fw) return;
    const autre = ROLE[role];
    if (autre && autre !== this) { if (this.etat !== "doublon") { this.etat = "doublon"; this.fw = fw; majCartes(); term.log("WARN", `Deux cartes se présentent comme ${role}. La deuxième est ignorée.`); } return; }
    const neuf = this.role !== role;
    this.role = role; this.fw = fw; this.etat = "prete"; ROLE[role] = this;
    if (neuf) { term.log("INFO", `${this.nom} reconnue : ${NOM_FW[fw]}`, role === "balise" ? "B1" : null); toast(`${this.nom} branchée (${NOM_FW[fw]})`, "ok"); }
    if (role === "balise") { B.audioEnvoye = null; delete T.dernierSeq.B1; setTimeout(majAudioDemande, 300); }
    if (role === "passerelle") P.depuis = Date.now();
    majCartes();
  }

  /* écrit une ligne ; les écritures passent une par une (un seul écrivain à la fois sur le port).
     Une écriture qui échoue ou qui reste bloquée plus de 1,5 s est abandonnée et signalée : la file ne reste jamais coincée. */
  ecrire(ligne, discret = false) {
    if (!this.port || !this.port.writable) { if (!discret) toast(`${this.nom} non branchée`, "err"); return Promise.resolve(false); }
    const tache = this.file.catch(() => {}).then(async () => {
      let w = null;
      try {
        w = this.port.writable.getWriter();
        const delai = new Promise((_, ko) => setTimeout(() => ko(new Error("pas de réponse du port en 1,5 s")), 1500));
        await Promise.race([w.write(new TextEncoder().encode(ligne + "\n")), delai]);
        return true;
      } catch (e) {
        term.log("WARN", `${this.nom} : envoi de ${ligne} impossible (${e.message})`, this.role === "balise" ? "B1" : null);
        return false;
      } finally { try { w && w.releaseLock(); } catch {} }
    });
    this.file = tache;
    return tache;
  }

  async fermer() {
    if (this.etat === "fermee") return;
    const nom = this.nom, role = this.role;
    this.etat = "fermee"; clearTimeout(this.reessai);
    if (role && ROLE[role] === this) ROLE[role] = null;
    CARTES.delete(this.port);
    try { await this.lecteur?.cancel(); } catch {}
    try { await this.port.close(); } catch {}
    if (role) { term.log("WARN", `${nom} débranchée`, role === "balise" ? "B1" : null); toast(`${nom} débranchée`, "err"); }
    if (role === "balise") B.audioEnvoye = null;
    majCartes();
  }
}

async function ouvrirPort(port) {
  const deja = CARTES.get(port);
  if (deja) { if (deja.etat === "occupee") deja.ouvrir(); else toast(`Cette carte est déjà branchée (${deja.nom})`); return; }
  const c = new Carte(port); CARTES.set(port, c); await c.ouvrir();
}

$("btn-brancher").onclick = async () => {
  if (!("serial" in navigator)) return toast("Web Serial indisponible : ouvre la page dans Chrome ou Edge", "err");
  try { await ouvrirPort(await navigator.serial.requestPort()); }
  catch (e) { if (e.name !== "NotFoundError") toast(e.message, "err"); }   // NotFoundError : liste fermée sans choix
};

if ("serial" in navigator) {
  navigator.serial.addEventListener("connect", (e) => { term.log("INFO", "Une carte autorisée vient d'être rebranchée"); setTimeout(() => ouvrirPort(e.target), 700); });
  navigator.serial.addEventListener("disconnect", (e) => { const c = CARTES.get(e.target); if (c) c.fermer(); });
  navigator.serial.getPorts().then((ports) => {
    if (ports.length) term.log("INFO", `${ports.length} carte(s) déjà autorisée(s) : ouverture automatique`);
    ports.forEach(ouvrirPort);
  });
} else {
  $("usb-aide").innerHTML = "<b style='color:var(--ambre)'>Ce navigateur n'a pas Web Serial.</b> Ouvre cette page dans Chrome ou Edge.";
  $("btn-brancher").disabled = true;
}

/* panneau « Cartes USB » */
function majCartes() {
  for (const role of ["passerelle", "balise"]) {
    const c = ROLE[role], el = $("slot-" + role);
    let cls = "", det = "absente";
    if (c) {
      cls = "ok"; det = NOM_FW[c.fw];
      if (role === "passerelle") det += P.nfc === true ? " · NFC prêt" : P.nfc === false ? " · NFC absent" : "";
    }
    el.querySelector(".pastille").className = "pastille " + cls;
    el.querySelector(".det").textContent = det;
    el.classList.toggle("present", !!c);
  }
  const autres = [...CARTES.values()].filter((c) => c.etat !== "prete" && c.etat !== "fermee");
  const TXT = {
    ouverture: ["", "Ouverture du port…"],
    identification: ["attente", "Identification… (écoute ses messages)"],
    occupee: ["err", "Port occupé : ferme le moniteur série d'Arduino ou l'autre onglet de cette page. Nouvel essai automatique."],
    inconnue: ["err", "Branchée, mais aucun message reconnu. Elle porte peut-être un autre firmware."],
    doublon: ["err", "Deuxième carte du même type : ignorée."],
  };
  $("autres-cartes").innerHTML = autres.map((c) => { const [k, t] = TXT[c.etat]; return `<div class="slot autre"><span class="pastille ${k}"></span><div><b>Carte n° ${c.id}</b><small class="det">${t}</small></div></div>`; }).join("");
  $("btn-brancher").classList.toggle("prim", !(ROLE.passerelle && ROLE.balise));
  document.body.classList.toggle("cartes-ok", !!(ROLE.passerelle || ROLE.balise));
}

// ================================================================== DÉCHIFFREMENT (WebCrypto, AES-GCM)
let cle = null;
async function laCle() {
  if (!cle) cle = await crypto.subtle.importKey("raw", await crypto.subtle.digest("SHA-256", new TextEncoder().encode(PSK)), "AES-GCM", false, ["decrypt"]);
  return cle;
}
const b64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
async function dechiffrer(p) {
  try {
    const clair = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64(p.nonce_b64), additionalData: new TextEncoder().encode(`${p.sender}:${p.seq}:${p.kind}`), tagLength: 128 }, await laCle(), b64(p.ct_b64));
    return new TextDecoder().decode(clair);
  } catch { return null; }
}

// ================================================================== PASSERELLE
const P = { nfc: null, depuis: 0, dernierTag: null };
async function ligneP(ligne) {
  let j; try { j = JSON.parse(ligne); } catch { term.log("INFO", "Passerelle : " + ligne); return; }
  const p = j.payload || {};
  if (j.type === "lora_frame") return recue(p);
  if (j.type === "rack_ack") {
    if (p.cmd === "PING") return;                                // notre question d'identification
    const ok = p.status === "ACK";
    T.ack = { ok, cmd: p.cmd, t: Date.now() };
    term.log(ok ? "INFO" : "WARN", `Commande ${p.cmd} : ${ok ? "émise par la passerelle" : p.status} (${p.detail})`);
    toast(`${p.cmd} : ${ok ? "émise" : p.status}`, ok ? "ok" : "err"); return;
  }
  if (j.type === "bridge_log") {
    if (/PN532 pret/i.test(p.msg)) P.nfc = true;
    if (/PN532 non detecte/i.test(p.msg)) P.nfc = false;
    majCartes();
    term.log(p.level === "INFO" ? "INFO" : p.level === "FATAL" ? "ERREUR" : "WARN", "Passerelle : " + p.msg); return;
  }
  if (j.type === "nfc_scan") { P.nfc = true; P.dernierTag = p.uid; majCartes(); term.log("INFO", `Tag NFC lu : ${p.uid}`); toast(`Tag NFC : ${p.uid}`, "ok"); return; }
  term.log("INFO", "Passerelle : " + ligne);
}

// ================================================================== LORA
const T = { trames: new Map(), dernierSeq: {}, nTx: 0, nRx: 0, nOk: 0, nKo: 0, nRejeu: 0, nPerdues: 0, rssi: [], snr: [], portee: null, ack: null, tRx: 0, dernierOk: null };
const trame = (sender, seq) => { const k = `${sender}#${seq}`; if (!T.trames.has(k)) T.trames.set(k, { sender, seq, ts: Date.now() }); return T.trames.get(k); };

/* côté balise : capteurs (JSON) ou simulation LoRa (texte) */
function ligneB(ligne) {
  if (ligne[0] === "{") {
    let j; try { j = JSON.parse(ligne); } catch { return; }
    if (j.t === "lora_tx") {                                     // balise fille branchée en USB : elle annonce chaque trame émise
      const t = trame("B1", +j.seq);
      t.kind = j.kind || "HEARTBEAT"; t.tx = Date.now(); t.len = j.len; T.nTx++;
      setTimeout(() => verifierPerte(t), DELAI_PERTE_MS);
      rendreTrame(t); majChiffres(); return;
    }
    if (j.t === "info" && /balise_lora : demarrage/.test(j.msg)) { delete T.dernierSeq.B1; term.log("INFO", "Balise fille redémarrée : compteur anti-rejeu remis à zéro", "B1"); }
    if (j.t) return capteur(j);
  }
  let m = ligne.match(/\[beacon\] TX seq=(\d+) kind=(\w+) len=(\d+) toa=(\d+)/);
  if (m) {
    const t = trame("B1", +m[1]);
    t.kind = m[2]; t.tx = Date.now(); t.len = +m[3]; T.nTx++;
    setTimeout(() => verifierPerte(t), DELAI_PERTE_MS);
    rendreTrame(t); majChiffres(); return;
  }
  if (/\[beacon\] B\d prete/.test(ligne)) { delete T.dernierSeq.B1; term.log("INFO", "Balise redémarrée : compteur anti-rejeu remis à zéro", "B1"); }
  m = ligne.match(/\[beacon\] REPLAY seq=(\d+)/);
  if (m) { term.log("INFO", `Balise : rejeu volontaire de la trame ${m[1]} (doit être bloqué)`, "B1"); return; }
  term.log(/erreur|error/i.test(ligne) ? "ERREUR" : "INFO", "Balise : " + ligne.replace(/^\[beacon\]\s*/, ""), "B1");
}

const comptageUSB = () => ROLE.balise?.fw === "beacon_sim" || ROLE.balise?.fw === "balise_lora";   // la balise annonce ses émissions
async function recue(p) {
  T.tRx = Date.now();
  let dernier = T.dernierSeq[p.sender] ?? -1, clairAvant;
  if (p.seq <= dernier) {
    // balise fille redémarrée sur batterie (coupure, reset) : numéros repartis de 1 et « allumée depuis » tout petit
    clairAvant = await dechiffrer(p);
    let up = null; try { up = JSON.parse(clairAvant).up; } catch {}
    const avant = T.dernierUp?.[p.sender];                       // un rejeu porte un « up » ancien, pas plus petit que le dernier
    if (clairAvant !== null && p.seq <= 5 && up != null && up < 300 && (avant == null || up < avant - 10)) {
      term.log("WARN", `La balise ${p.sender} a redémarré (allumée depuis ${up} s) : coupure de batterie ou reset ?`, p.sender);
      if (window.LORA) LORA.redemarrage();
      delete T.dernierSeq[p.sender]; dernier = -1;
    }
  }
  if (p.seq <= dernier) {                                       // anti-rejeu : numéro déjà vu ou plus ancien
    T.nRejeu++;
    rendreTrame({ sender: p.sender, seq: p.seq, kind: p.kind, rx: Date.now(), rssi: p.rssi_dbm, snr: p.snr_db, ts: Date.now() }, true); majChiffres();
    term.log("ALERTE", `Rejeu bloqué : trame ${p.seq} déjà reçue (dernière ${dernier})`, p.sender);
    return;
  }
  T.dernierSeq[p.sender] = p.seq;
  // balise à distance (pas branchée) : les numéros sautés sont des trames perdues
  if (!comptageUSB() && dernier >= 0 && p.seq > dernier + 1) {
    for (let s = Math.max(dernier + 1, p.seq - 60); s < p.seq; s++) {
      const tp = trame(p.sender, s);
      if (tp.rx || tp.perdue || tp.tx) continue;
      tp.perdue = true; tp.ts = Date.now(); T.nPerdues++;
      if (T.portee) T.portee.points.push({ rssi: null });
      if (window.LORA) LORA.perdue(tp);
      rendreTrame(tp);
    }
    term.log("WARN", `${p.seq - dernier - 1} trame(s) perdue(s) avant la n° ${p.seq}`, p.sender);
  }
  const t = trame(p.sender, p.seq);
  if (t.perdue) { t.perdue = false; T.nPerdues--; }
  t.rx = Date.now(); t.kind ??= p.kind; t.rssi = p.rssi_dbm; t.snr = p.snr_db;
  T.nRx++; T.rssi.push(p.rssi_dbm); T.snr.push(p.snr_db);
  if (T.rssi.length > 500) { T.rssi.shift(); T.snr.shift(); }
  const clair = clairAvant !== undefined ? clairAvant : await dechiffrer(p);
  t.ok = clair !== null; t.clair = clair; T.dernierOk = t.ok;
  if (t.ok) { try { const u = JSON.parse(clair).up; if (u != null) (T.dernierUp ||= {})[p.sender] = u; } catch {} }
  if (t.ok) T.nOk++; else { T.nKo++; term.log("ALERTE", `Trame ${p.seq} : authentification AES-GCM refusée`, p.sender); }
  if (T.portee) T.portee.points.push({ rssi: p.rssi_dbm });
  if (window.LORA) LORA.recue(p, t);
  rendreTrame(t); majChiffres(); dessinerRssi();
}
function verifierPerte(t) {
  if (t.rx || t.perdue) return;
  t.perdue = true; T.nPerdues++;
  if (T.portee) T.portee.points.push({ rssi: null });
  if (window.LORA) LORA.perdue(t);
  term.log("WARN", `Trame ${t.seq} émise mais pas reçue`, t.sender);
  rendreTrame(t); majChiffres(); dessinerRssi();
}

const moy = (a) => a.length ? a.reduce((s, x) => s + x, 0) / a.length : null;
function majChiffres() {
  const emises = T.nTx || (T.nRx + T.nPerdues);
  $("n-tx").textContent = emises; $("n-rx").textContent = T.nRx; $("n-perdues").textContent = T.nPerdues;
  $("n-ok").textContent = T.nOk; $("n-rejeu").textContent = T.nRejeu;
  $("taux").textContent = emises ? `${Math.round(100 * (emises - T.nPerdues) / emises)} %` : "—";
  $("n-perdues").classList.toggle("mauvais", T.nPerdues > 0);
  const r = moy(T.rssi.slice(-30)), s = moy(T.snr.slice(-30));
  $("rssi-moy").textContent = r == null ? "—" : `${r.toFixed(0)} dBm`;
  $("snr-moy").textContent = s == null ? "—" : `${fr(s)} dB`;
}
function rendreTrame(t, rejeu = false) {
  $("trames-vide").hidden = true;
  const id = "tr-" + t.sender + "-" + t.seq + (rejeu ? "-r" + t.ts : "");
  let tr = document.getElementById(id);
  if (!tr) { tr = document.createElement("tr"); tr.id = id; $("trames").prepend(tr); while ($("trames").children.length > 60) $("trames").lastElementChild.remove(); }
  const etat = rejeu ? `<span class="etiq rouge">Rejeu bloqué</span>` : t.perdue ? `<span class="etiq rouge">Perdue</span>`
    : t.rx == null ? `<span class="etiq">En attente…</span>` : t.ok ? `<span class="etiq vert">AES-GCM valide</span>` : `<span class="etiq rouge">Authentification refusée</span>`;
  let contenu = "";
  if (t.clair) { try { contenu = Object.entries(JSON.parse(t.clair)).map(([k, v]) => `${k}=${v}`).join(" · "); } catch { contenu = t.clair; } }
  tr.className = rejeu || t.perdue ? "ko" : "";
  tr.innerHTML = `<td>${new Date(t.ts).toLocaleTimeString("fr-FR")}</td><td>${t.seq}</td><td>${esc(t.kind || "?")}</td>
    <td>${t.tx ? "oui" : rejeu ? "rejeu" : "—"}</td><td>${t.rx ? (t.tx ? `+${t.rx - t.tx} ms` : "oui") : "—"}</td>
    <td>${t.rssi != null ? t.rssi.toFixed(0) : "—"}</td><td>${t.snr != null ? fr(t.snr) : "—"}</td><td>${etat}</td><td class="contenu">${esc(contenu)}</td>`;
}
function dessinerRssi() {
  const c = $("graphe-rssi"); if (!c.clientWidth) return;
  const g = c.getContext("2d"), r = devicePixelRatio, w = c.width = c.clientWidth * r, h = c.height = (c.clientHeight || 150) * r;
  g.clearRect(0, 0, w, h);
  const pts = T.portee ? T.portee.points : [...T.trames.values()].filter((t) => t.rx || t.perdue).sort((a, b) => a.ts - b.ts).slice(-120).map((t) => ({ rssi: t.perdue ? null : t.rssi }));
  const min = -130, max = -10, X = (i) => 46 * r + i * (w - 56 * r) / Math.max(1, pts.length - 1);
  const Y = (v) => h - 14 * r - (v - min) / (max - min) * (h - 26 * r);
  g.font = `${11 * r}px JetBrains Mono, monospace`; g.fillStyle = "#646e67"; g.strokeStyle = "#263029"; g.lineWidth = 1;
  for (const v of [-120, -90, -60, -30]) { g.beginPath(); g.moveTo(46 * r, Y(v)); g.lineTo(w, Y(v)); g.stroke(); g.fillText(v, 4, Y(v) + 4); }
  if (!pts.length) { g.fillStyle = "#929c93"; g.fillText("La courbe se remplit à chaque trame reçue", 60 * r, h / 2); return; }
  g.strokeStyle = "#4aa3ff"; g.lineWidth = 2 * r; g.beginPath(); let debut = true;
  pts.forEach((p, i) => { if (p.rssi == null) { debut = true; return; } debut ? g.moveTo(X(i), Y(p.rssi)) : g.lineTo(X(i), Y(p.rssi)); debut = false; });
  g.stroke();
  g.fillStyle = "#4aa3ff"; pts.forEach((p, i) => { if (p.rssi != null && pts.length < 60) { g.beginPath(); g.arc(X(i), Y(p.rssi), 2.5 * r, 0, 7); g.fill(); } });
  g.fillStyle = "#ff4f3d"; pts.forEach((p, i) => { if (p.rssi == null) g.fillRect(X(i) - 2 * r, h - 10 * r, 4 * r, 8 * r); });
}

$("btn-portee").onclick = () => {
  if (T.portee) {
    const p = T.portee, recues = p.points.filter((x) => x.rssi != null);
    term.log("INFO", `Test de portée terminé : ${recues.length} reçues, ${p.points.length - recues.length} perdues, signal le plus faible ${recues.length ? Math.min(...recues.map((x) => x.rssi)).toFixed(0) + " dBm" : "—"}`);
    T.portee = null; $("btn-portee").textContent = "Démarrer un test de portée"; $("btn-portee").classList.remove("actif"); $("portee-etat").textContent = "";
  } else {
    T.portee = { debut: Date.now(), points: [] };
    $("btn-portee").textContent = "Arrêter le test de portée"; $("btn-portee").classList.add("actif");
    $("portee-etat").textContent = "· Test de portée en cours : éloigne la balise et surveille la courbe. Sous −115 dBm, la liaison décroche.";
    term.log("INFO", "Test de portée démarré");
  }
  dessinerRssi();
};
document.querySelectorAll("[data-cmd]").forEach((b) => b.onclick = async () => {
  if (!ROLE.passerelle) return toast("Branche d'abord la passerelle", "err");
  if (await ROLE.passerelle.ecrire(b.dataset.cmd)) term.log("INFO", `Commande envoyée à la passerelle : ${b.dataset.cmd}`);
});
$("btn-raz").onclick = () => {
  Object.assign(T, { dernierUp: {}, trames: new Map(), dernierSeq: {}, nTx: 0, nRx: 0, nOk: 0, nKo: 0, nRejeu: 0, nPerdues: 0, rssi: [], snr: [], ack: null, tRx: 0, dernierOk: null });
  $("trames").innerHTML = ""; $("trames-vide").hidden = false; majChiffres(); dessinerRssi(); term.log("INFO", "Compteurs LoRa remis à zéro");
};

// ================================================================== BALISE : CAPTEURS (firmware test_balise)
const B = { etat: null, tEtat: 0, tAud: 0, tNmea: 0, tAcc: 0, niv: null, audioEnvoye: null, tAudioCmd: 0 };
function capteur(j) {
  switch (j.t) {
    case "info": term.log(/echec|absent|erreur/i.test(j.msg) ? "WARN" : "INFO", "Balise : " + j.msg, "B1"); break;
    case "etat": B.etat = j; B.tEtat = Date.now(); $("gps-oct").textContent = `· ${j.gps_oct.toLocaleString("fr-FR")} octets reçus du module`; corrigerAudio(j.audio); break;
    case "niv": B.niv = j.dbfs; if (!audioFrais()) niveau(j.dbfs); break;
    case "aud": son(j.d); break;
    case "nmea": nmea(j.l); break;
    case "acc": accel(j.x, j.y, j.z); break;
  }
}
/* le son (≈ 44 Ko/s sur le câble) n'est demandé qu'avec le panneau Micro ouvert ou le casque allumé */
const veutAudio = () => ROLE.balise?.fw === "test_balise" && (testActif === "micro" || A.ecoute || !!(window.besoinAudio && window.besoinAudio()));
function majAudioDemande() {
  if (ROLE.balise?.fw !== "test_balise") return;
  const v = veutAudio();
  if (v === B.audioEnvoye) return;
  B.audioEnvoye = v; B.tAudioCmd = Date.now();
  ROLE.balise.ecrire(JSON.stringify({ cmd: "audio", on: v }), true);
  if (B.audioDepuis == null || !v) B.audioDepuis = v ? Date.now() : null;
}
function corrigerAudio(etatCarte) {                             // si la carte n'a pas suivi (message perdu, redémarrage)
  if (Date.now() - B.tAudioCmd < 2500) return;
  if (!!etatCarte === veutAudio()) { B.audioDepuis = null; B.audioAlerte = false; return; }
  if (veutAudio() && B.audioDepuis && Date.now() - B.audioDepuis > 6000 && !B.audioAlerte) {
    B.audioAlerte = true; term.log("WARN", "La balise ne répond pas à la demande de son : nouvel essai toutes les 2 s", "B1");
  }
  B.audioEnvoye = null; majAudioDemande();
}
const audioFrais = () => Date.now() - B.tAud < 600;

// ------------------------------------------------------------------ micro
const GAINS = [1, 2, 4, 8, 16, 32, 64];
const A = { ctx: null, gain: null, noeud: null, ecoute: false, tEcoute: 0, ecouteMs: 0, delai: memo.lire("delai", 1), reserve: null, coupures: 0, recus: [],
  buf: new Float32Array(16000 * 30), pos: 0, total: 0, spectre: null, fige: false,
  blocs: [], pic: { db: -120, t: 0 }, fond: null, clap: null, freq: null };
function niveau(db) {
  const pct = (d) => Math.max(0, Math.min(100, (d + 90) / 90 * 100));
  $("vu-barre").style.width = pct(db) + "%";
  $("vu-barre").className = "vu-barre" + (db > -6 ? " sature" : db > -30 ? " fort" : "");
  $("vu-val").textContent = isFinite(db) ? `${fr(db)} dBFS` : "silence total";
  if (db > A.pic.db || Date.now() - A.pic.t > 2000) A.pic = { db, t: Date.now() };
  $("vu-pic").style.left = pct(A.pic.db) + "%";
}
function son(b64txt) {
  const oct = b64(b64txt), pcm = new Int16Array(oct.buffer, 0, oct.length >> 1), f = new Float32Array(pcm.length);
  let e = 0;
  for (let i = 0; i < pcm.length; i++) { f[i] = pcm[i] / 32768; e += f[i] * f[i]; }
  for (let i = 0; i < f.length; i++) { A.buf[A.pos] = f[i]; A.pos = (A.pos + 1) % A.buf.length; }
  A.total += f.length; B.tAud = Date.now();
  A.recus.push([B.tAud, f.length]); while (A.recus.length && B.tAud - A.recus[0][0] > 3000) A.recus.shift();
  // niveau de chaque bloc de 20 ms : bruit de fond (bas des 5 dernières secondes) et claquement de mains
  const db = 10 * Math.log10(e / f.length || 1e-12);
  A.blocs.push(db); if (A.blocs.length > 250) A.blocs.shift();
  if (A.blocs.length >= 50 && A.blocs.length % 10 === 0) { const s = [...A.blocs].sort((a, b) => a - b); A.fond = s[Math.floor(s.length * 0.2)]; }
  if (A.fond != null && db > A.fond + 20 && db > -60 && !A.clap) { A.clap = { db, t: Date.now() }; term.log("INFO", `Micro : son fort détecté (${fr(db)} dBFS, ${fr(db - A.fond, 0)} dB au-dessus du fond)`, "B1"); }
  if (A.ecoute && A.noeud) A.noeud.port.postMessage(f);
  if (window.surSon) window.surSon(pcm);                      // IA et golden set (test_ia.js)
}
setInterval(() => { if (audioFrais()) niveau(Math.max(...A.blocs.slice(-5))); }, 100);
/* débit réellement reçu de la balise (16 000 échantillons/s attendus) : mesuré sur les 2 dernières secondes */
function debitRecu() {
  const t = Date.now(), r = A.recus.filter(([ts]) => t - ts <= 2000);
  return r.length < 20 ? null : r.reduce((n, [, k]) => n + k, 0) / 2;
}

/* Retour casque : un flux continu, et non plus des morceaux de 20 ms joués l'un après l'autre (chaque raccord
 * faisait un petit clic, 50 fois par seconde : le « brbrbr »). Un petit programme audio (AudioWorklet) tourne en
 * permanence à 16 kHz et puise dans une réserve de son qui vise « délai » secondes. Les horloges de la balise et
 * de la carte son du PC ne battent jamais exactement au même rythme : au lieu de couper quand la réserve dérive,
 * la lecture accélère ou ralentit de moins de 1 % (inaudible). */
const CODE_LECTEUR = `
class LecteurB54 extends AudioWorkletProcessor {
  constructor() {
    super();
    this.T = 16000 * 12; this.buf = new Float32Array(this.T);
    this.e = 0; this.l = 0; this.cible = 16000; this.joue = false; this.g = 0; this.der = 0; this.coupures = 0; this.k = 0;
    this.pas0 = 16000 / sampleRate;
    this.port.onmessage = (ev) => {
      const d = ev.data;
      if (d.cible !== undefined) { this.cible = d.cible; this.joue = false; this.l = this.e; return; }   // nouveau délai : on repart à vide
      for (let i = 0; i < d.length; i++) { this.buf[this.e] = d[i]; this.e = (this.e + 1) % this.T; }
      if (this.dispo() > this.T - 16000) this.l = (this.e - this.cible + this.T) % this.T;               // sécurité : réserve pleine
    };
  }
  dispo() { return (this.e - Math.floor(this.l) + this.T) % this.T; }
  process(entrees, sorties) {
    const out = sorties[0][0], T = this.T;
    let n = this.dispo();
    if (!this.joue && n >= this.cible) this.joue = true;
    const ecart = (n - this.cible) / Math.max(1600, this.cible);
    const pas = this.pas0 * (1 + Math.max(-0.01, Math.min(0.01, ecart * 0.05)));
    for (let i = 0; i < out.length; i++) {
      if (this.joue && n > 2) {
        const i0 = Math.floor(this.l), f = this.l - i0, a = this.buf[i0], b = this.buf[(i0 + 1) % T];
        const v = a + (b - a) * f;
        this.l += pas; if (this.l >= T) this.l -= T;
        n = this.dispo();
        this.g = Math.min(1, this.g + 0.005); this.der = v; out[i] = v * this.g;
      } else {                       // réserve vide : fondu de 12 ms au lieu d'un clic, puis on attend qu'elle se remplisse
        if (this.joue) { this.joue = false; this.coupures++; }
        this.g = Math.max(0, this.g - 0.005); out[i] = this.der * this.g;
      }
    }
    if (++this.k % 25 === 0) this.port.postMessage({ n: this.dispo(), coupures: this.coupures, joue: this.joue });
    return true;
  }
}
registerProcessor("lecteur-b54", LecteurB54);`;

async function preparerLecteur() {
  let ctx;
  try { ctx = new AudioContext({ sampleRate: 16000, latencyHint: "playback" }); }   // 16 kHz : le navigateur rééchantillonne un flux continu
  catch { ctx = new AudioContext({ latencyHint: "playback" }); }                      // sinon le lecteur s'adapte (pas0)
  const url = URL.createObjectURL(new Blob([CODE_LECTEUR], { type: "text/javascript" }));
  await ctx.audioWorklet.addModule(url); URL.revokeObjectURL(url);
  const noeud = new AudioWorkletNode(ctx, "lecteur-b54", { numberOfInputs: 0, outputChannelCount: [1] });
  noeud.port.onmessage = (ev) => { A.reserve = ev.data.n / 16000; A.coupures = ev.data.coupures; A.joue = ev.data.joue; };
  A.gain = ctx.createGain(); A.gain.gain.value = GAINS[+$("gain").value];
  const lim = ctx.createDynamicsCompressor();                      // limiteur : protège les oreilles
  lim.threshold.value = -6; lim.ratio.value = 20; lim.attack.value = 0.002; lim.release.value = 0.1;
  noeud.connect(A.gain).connect(lim).connect(ctx.destination);
  A.ctx = ctx; A.noeud = noeud;
}
async function basculerEcoute() {
  if (!A.ctx) {
    try { await preparerLecteur(); }
    catch (e) { toast("Lecture du son impossible : " + e.message, "err"); return; }
  }
  A.ecoute = !A.ecoute;
  if (A.ecoute) { A.noeud.port.postMessage({ cible: Math.round(A.delai * 16000) }); A.coupures = 0; A.reserve = null; A.ctx.resume(); A.tEcoute = Date.now(); }
  else { A.ecouteMs += Date.now() - A.tEcoute; A.ctx.suspend(); }
  $("txt-ecoute").textContent = A.ecoute ? "Casque allumé · couper" : "Écouter dans le casque";
  $("btn-ecoute").classList.toggle("actif", A.ecoute);
  majAudioDemande();
}
/* réserve, coupures, débit : affichés dans le panneau Micro */
setInterval(() => {
  const d = debitRecu();
  $("mic-debit").textContent = d == null ? "—" : `${Math.round(d).toLocaleString("fr-FR")} /s`;
  $("mic-debit").classList.toggle("mauvais", d != null && d < 15600);
  $("ecoute-etat").textContent = !A.ecoute ? "" : A.reserve == null ? "démarrage…"
    : A.joue === false ? `remplissage de la réserve… ${fr(A.reserve)} / ${fr(A.delai)} s`
    : `réserve ${fr(A.reserve)} s · ` + (A.coupures ? `${A.coupures} coupure${A.coupures > 1 ? "s" : ""} (son arrivé en retard)` : "lecture continue");
}, 300);
$("btn-ecoute").onclick = basculerEcoute;
const majDelai = () => {
  A.delai = +$("delai").value; $("val-delai").textContent = fr(A.delai) + " s"; memo.ecrire("delai", A.delai);
  if (A.noeud && A.ecoute) A.noeud.port.postMessage({ cible: Math.round(A.delai * 16000) });
};
const majGain = () => { const g = GAINS[+$("gain").value]; $("val-gain").textContent = "×" + g; if (A.gain) A.gain.gain.value = g; memo.ecrire("gain", +$("gain").value); };
$("delai").value = A.delai; $("gain").value = memo.lire("gain", 3);
$("delai").oninput = majDelai; $("gain").oninput = majGain; majDelai(); majGain();
function basculerFige() { A.fige = !A.fige; $("btn-figer").classList.toggle("actif", A.fige); $("btn-figer").firstChild.textContent = A.fige ? "Reprendre " : "Figer l'image "; }
$("btn-figer").onclick = basculerFige;

function derniers(n) {
  const out = new Float32Array(n), L = A.buf.length;
  for (let i = 0; i < n; i++) out[i] = A.buf[(A.pos - n + i + L * 2) % L];
  return out;
}
/* palette des images : nuit -> vert-gris -> ambre -> blanc os */
const PALETTE = (() => {
  const pts = [[0, [12, 16, 14]], [0.35, [38, 70, 60]], [0.62, [200, 120, 30]], [0.85, [255, 176, 32]], [1, [240, 236, 222]]];
  return Array.from({ length: 256 }, (_, i) => {
    const t = i / 255; let k = 0; while (k < pts.length - 2 && t > pts[k + 1][0]) k++;
    const [t0, c0] = pts[k], [t1, c1] = pts[k + 1], u = (t - t0) / (t1 - t0);
    return c0.map((c, j) => Math.round(c + (c1[j] - c) * u));
  });
})();
const couleur = (z) => PALETTE[Math.max(0, Math.min(255, Math.round((z + 2.5) / 5 * 255)))];

function dessinerSpectre() {
  const c = $("graphe-spectre"), g = c.getContext("2d"), r = devicePixelRatio;
  const w = c.width = c.clientWidth * r, h = c.height = (c.clientHeight || 190) * r;
  g.clearRect(0, 0, w, h);
  const fx = (f) => 46 * r + Math.log(f / 30) / Math.log(8000 / 30) * (w - 56 * r);
  const dmin = -110, dmax = -10, fy = (d) => 8 * r + (1 - (d - dmin) / (dmax - dmin)) * (h - 30 * r);
  g.fillStyle = "rgba(74,163,255,.07)"; g.fillRect(fx(50), 8 * r, fx(4000) - fx(50), h - 30 * r);
  g.font = `${11 * r}px JetBrains Mono, monospace`; g.fillStyle = "#646e67"; g.strokeStyle = "#263029"; g.lineWidth = 1;
  for (const d of [-100, -80, -60, -40, -20]) { g.beginPath(); g.moveTo(46 * r, fy(d)); g.lineTo(w, fy(d)); g.stroke(); g.fillText(d, 4, fy(d) + 4); }
  for (const f of [50, 100, 200, 500, 1000, 2000, 4000, 8000]) { g.beginPath(); g.moveTo(fx(f), 8 * r); g.lineTo(fx(f), h - 22 * r); g.stroke(); g.fillText(f >= 1000 ? f / 1000 + "k" : f, fx(f) - 10 * r, h - 6 * r); }
  if (!A.total) { g.fillStyle = "#929c93"; g.fillText("En attente du son de la balise", 60 * r, h / 2); return; }
  if (!A.fige || !A.spectre) {
    const s = MEL.spectreDb(derniers(MEL.NFFT));
    if (!A.spectre) A.spectre = Float32Array.from(s);
    for (let k = 0; k < s.length; k++) A.spectre[k] = Math.max(s[k], A.spectre[k] * 0.85 + s[k] * 0.15);   // monte vite, redescend doucement
    // fréquence dominante dans la zone de l'IA, si elle dépasse nettement le reste
    const k0 = Math.ceil(50 * MEL.NFFT / 16000), k1 = Math.floor(4000 * MEL.NFFT / 16000);
    let km = k0; for (let k = k0; k <= k1; k++) if (A.spectre[k] > A.spectre[km]) km = k;
    const med = [...A.spectre.slice(k0, k1)].sort((a, b) => a - b)[Math.floor((k1 - k0) / 2)];
    A.freq = A.spectre[km] > med + 15 ? { f: km * 16000 / MEL.NFFT, db: A.spectre[km] } : null;
  }
  g.strokeStyle = A.fige ? "#e8e5d9" : "#ffb020"; g.lineWidth = 2 * r; g.beginPath();
  for (let k = 2; k < A.spectre.length; k++) { const x = fx(k * 16000 / MEL.NFFT), y = fy(Math.max(dmin, A.spectre[k])); k === 2 ? g.moveTo(x, y) : g.lineTo(x, y); }
  g.stroke();
  if (A.freq) {
    const x = fx(A.freq.f), y = fy(Math.max(dmin, A.freq.db));
    g.fillStyle = "#e8e5d9"; g.beginPath(); g.arc(x, y, 4 * r, 0, 7); g.fill();
    g.fillText(`${Math.round(A.freq.f)} Hz`, Math.min(x + 8 * r, w - 70 * r), y - 6 * r);
  }
  $("mic-freq").textContent = A.freq ? `${Math.round(A.freq.f)} Hz` : "aucune nette";
  $("mic-fond").textContent = A.fond != null ? `${fr(A.fond)} dBFS` : "—";
}
let dernierIA = 0;
function dessinerIA() {
  if (A.fige || A.total < 16000 || performance.now() - dernierIA < 500) return;
  dernierIA = performance.now();
  const z = MEL.logmelStandardise(derniers(MEL.WIN));
  const c = $("image-ia"), g = c.getContext("2d"), img = g.createImageData(MEL.NFR, MEL.NMELS);
  for (let m = 0; m < MEL.NMELS; m++) for (let f = 0; f < MEL.NFR; f++) {
    const [R, G2, B2] = couleur(z[m * MEL.NFR + f]), i = ((MEL.NMELS - 1 - m) * MEL.NFR + f) * 4;
    img.data[i] = R; img.data[i + 1] = G2; img.data[i + 2] = B2; img.data[i + 3] = 255;
  }
  const tmp = new OffscreenCanvas(MEL.NFR, MEL.NMELS); tmp.getContext("2d").putImageData(img, 0, 0);
  g.imageSmoothingEnabled = false; g.drawImage(tmp, 0, 0, c.width, c.height);
  // historique 30 s : décalage vers la gauche + les 32 tranches les plus récentes (0,5 s)
  const k = $("cascade"), gk = k.getContext("2d"), larg = Math.round(k.width / 60);
  gk.drawImage(k, -larg, 0);
  const col = new OffscreenCanvas(32, MEL.NMELS), gc = col.getContext("2d"), im2 = gc.createImageData(32, MEL.NMELS);
  for (let m = 0; m < MEL.NMELS; m++) for (let f = 0; f < 32; f++) {
    const [R, G2, B2] = couleur(z[m * MEL.NFR + MEL.NFR - 32 + f]), i = ((MEL.NMELS - 1 - m) * 32 + f) * 4;
    im2.data[i] = R; im2.data[i + 1] = G2; im2.data[i + 2] = B2; im2.data[i + 3] = 255;
  }
  gc.putImageData(im2, 0, 0);
  gk.imageSmoothingEnabled = false; gk.drawImage(col, k.width - larg, 0, larg, k.height);
}

// ------------------------------------------------------------------ GPS (phrases NMEA)
const G = { sats: {}, utilises: new Set(), lignes: [], carte: null, marqueur: null, cercle: null, centre: false,
  nOk: 0, nMauvaises: 0, tPremier: 0, ttff: null, fix: false, hdop: null, utilisesN: null, pos: null, horo: [] };
function nmeaOk(l) {
  const m = l.match(/^\$([^*]+)\*([0-9A-F]{2})$/i); if (!m) return false;
  let x = 0; for (const ch of m[1]) x ^= ch.charCodeAt(0);
  return x === parseInt(m[2], 16);
}
const degres = (v, h) => { if (!v) return null; const n = parseFloat(v), d = Math.floor(n / 100), r = d + (n - d * 100) / 60; return h === "S" || h === "W" ? -r : r; };
function nmea(l) {
  B.tNmea = Date.now(); if (!G.tPremier) G.tPremier = Date.now();
  G.lignes.push(l); if (G.lignes.length > 16) G.lignes.shift();
  if (testActif === "gps" && $("nmea-brut").closest("details").open) $("nmea-brut").textContent = G.lignes.join("\n");
  if (!nmeaOk(l)) { G.nMauvaises++; return; }
  G.nOk++; G.horo.push(Date.now()); if (G.horo.length > 60) G.horo.shift();
  const f = l.split("*")[0].split(","), type = f[0].slice(3), talker = f[0].slice(1, 3);
  if (type === "GGA") {
    const q = +f[6];
    G.fix = q > 0; G.hdop = f[8] ? +f[8] : null; G.utilisesN = f[7] ? +f[7] : null;
    if (G.fix && G.ttff == null) { G.ttff = (Date.now() - G.tPremier) / 1000; term.log("INFO", G.ttff < 1.5 ? "GPS : position déjà trouvée" : `GPS : position trouvée en ${Math.round(G.ttff)} s`, "B1"); }
    $("gps-fix").textContent = G.fix ? ({ 1: "trouvée", 2: "trouvée (DGPS)", 6: "estimée" }[q] || "trouvée") : "pas encore";
    $("gps-fix").classList.toggle("mauvais", !G.fix);
    $("gps-hdop").textContent = G.hdop != null ? `${fr(G.hdop)} ${G.hdop < 1.5 ? "très bonne" : G.hdop < 3 ? "bonne" : "moyenne"}` : "—";
    $("gps-alt").textContent = f[9] ? `${(+f[9]).toFixed(0)} m` : "—";
    if (f[1]) $("gps-heure").textContent = `${f[1].slice(0, 2)}:${f[1].slice(2, 4)}:${f[1].slice(4, 6)}`;
    $("gps-ttff").textContent = G.ttff == null ? (G.tPremier ? `${Math.round((Date.now() - G.tPremier) / 1000)} s…` : "—") : G.ttff < 1.5 ? "déjà trouvée" : `${Math.round(G.ttff)} s`;
    const lat = degres(f[2], f[3]), lon = degres(f[4], f[5]);
    if (G.fix && lat != null && lon != null) { G.pos = [lat, lon]; $("gps-lat").textContent = lat.toFixed(6); $("gps-lon").textContent = lon.toFixed(6); placerGps(lat, lon, G.hdop || 2); }
    majSats();
  } else if (type === "GSV") {
    for (let i = 4; i + 3 < f.length; i += 4) if (f[i]) G.sats[talker + f[i]] = { prn: f[i], talker, snr: f[i + 3] ? +f[i + 3] : 0, t: Date.now() };
  } else if (type === "GSA") {
    if (f[2] === "1") return;
    if (!G.gsaT || Date.now() - G.gsaT > 800) { G.utilises.clear(); G.gsaT = Date.now(); }
    for (let i = 3; i <= 14; i++) if (f[i]) G.utilises.add(f[i]);
  }
}
const satsEnVue = () => Object.values(G.sats).filter((s) => Date.now() - s.t < 8000);
function majSats() { $("gps-sats").textContent = `${G.utilisesN ?? "—"} / ${satsEnVue().length}`; }
function initCarteGps() {
  if (G.carte) { setTimeout(() => G.carte.invalidateSize(), 50); return; }
  G.carte = creerCarte("carte-gps", { minZoom: 5 }).carte; G.carte.setView([SITE.lat, SITE.lon], 15);
  if (G.pos) placerGps(...G.pos, G.hdop || 2);
}
function placerGps(lat, lon, hdop) {
  if (!G.carte) return;
  const ll = [lat, lon], rayon = Math.max(3, hdop * 5);       // estimation grossière : ~5 m par unité de HDOP
  if (!G.marqueur) {
    G.cercle = L.circle(ll, { radius: rayon, color: "#4aa3ff", weight: 1.5, fillOpacity: .15 }).addTo(G.carte);
    G.marqueur = L.circleMarker(ll, { radius: 6, color: "#0c100e", weight: 2, fillColor: "#4aa3ff", fillOpacity: 1 }).addTo(G.carte);
  }
  G.marqueur.setLatLng(ll); G.cercle.setLatLng(ll); G.cercle.setRadius(rayon);
  if (!G.centre) { G.carte.setView(ll, 17); G.centre = true; }
}
$("btn-centrer").onclick = () => { if (G.pos && G.carte) G.carte.setView(G.pos, 17); else toast("Pas encore de position"); };
const NOMS_CONSTEL = { GP: "GPS", GL: "GLONASS", GB: "BeiDou", BD: "BeiDou", GA: "Galileo", GQ: "QZSS" };
function dessinerSats() {
  const c = $("graphe-sats"); if (!c || !c.clientWidth) return;
  const g = c.getContext("2d"), r = devicePixelRatio, w = c.width = c.clientWidth * r, h = c.height = (c.clientHeight || 240) * r;
  g.clearRect(0, 0, w, h);
  const liste = satsEnVue().sort((a, b) => (a.talker + a.prn.padStart(3, "0")).localeCompare(b.talker + b.prn.padStart(3, "0")));
  g.font = `${10 * r}px JetBrains Mono, monospace`;
  if (!liste.length) { g.fillStyle = "#929c93"; g.fillText("Aucun satellite en vue pour l'instant", 10 * r, h / 2); return; }
  const bw = Math.min(28 * r, (w - 10 * r) / liste.length), base = h - 34 * r, ech = (base - 14 * r) / 50;
  g.strokeStyle = "#263029"; for (const v of [10, 20, 30, 40, 50]) { g.beginPath(); g.moveTo(0, base - v * ech); g.lineTo(w, base - v * ech); g.stroke(); }
  g.strokeStyle = "rgba(86,214,140,.35)"; g.setLineDash([4 * r, 4 * r]); g.beginPath(); g.moveTo(0, base - 30 * ech); g.lineTo(w, base - 30 * ech); g.stroke(); g.setLineDash([]);
  liste.forEach((s, i) => {
    const x = 5 * r + i * bw, hb = Math.max(2, s.snr * ech), utilise = G.utilises.has(s.prn);
    g.fillStyle = s.snr >= 30 ? "#56d68c" : s.snr >= 20 ? "#ffb020" : "#ff4f3d";
    if (utilise) g.fillRect(x + 2, base - hb, bw - 4, hb);
    else { g.strokeStyle = g.fillStyle; g.lineWidth = 1.5 * r; g.strokeRect(x + 2, base - hb, bw - 4, hb); }
    g.fillStyle = "#cfd4cb"; g.fillText(s.snr || "–", x + 3, base - hb - 4 * r);
    g.fillStyle = "#646e67"; g.fillText(s.prn, x + 3, base + 12 * r);
    g.fillText((NOMS_CONSTEL[s.talker] || s.talker).slice(0, 3), x + 1, base + 26 * r);
  });
}

// ------------------------------------------------------------------ accéléromètre
const AC = { pts: [], ref: null, base: null, n: 0, chocs: 0, chocJusqua: 0, inclMax: 0, delta: 0, norme: null, incl: 0 };
function accel(x, y, z) {
  B.tAcc = Date.now();
  AC.pts.push({ t: performance.now(), x, y, z }); while (AC.pts.length > 220) AC.pts.shift();
  if (!AC.ref) AC.ref = { x, y, z };
  if (!AC.base) AC.base = { x, y, z };
  AC.n++;
  if (AC.n > 20) { const a = 0.02; AC.base.x += a * (x - AC.base.x); AC.base.y += a * (y - AC.base.y); AC.base.z += a * (z - AC.base.z); }
  AC.delta = Math.hypot(x - AC.base.x, y - AC.base.y, z - AC.base.z); AC.norme = Math.hypot(x, y, z);
  const nr = Math.hypot(AC.ref.x, AC.ref.y, AC.ref.z), cos = (x * AC.ref.x + y * AC.ref.y + z * AC.ref.z) / ((AC.norme * nr) || 1);
  AC.incl = Math.acos(Math.max(-1, Math.min(1, cos))) * 180 / Math.PI;
  if (AC.delta < 0.15) AC.inclMax = Math.max(AC.inclMax, AC.incl);     // inclinaison tenue (pas pendant un choc)
  if (AC.n > 20 && AC.delta > 0.55 && performance.now() > AC.chocJusqua) {
    AC.chocs++; AC.chocJusqua = performance.now() + 1500;
    term.log("ALERTE", `Choc détecté : écart de ${fr(AC.delta, 2)} g`, "B1");
  }
  if (testActif !== "accel") return;
  $("acc-x").textContent = fr(x, 3) + " g"; $("acc-y").textContent = fr(y, 3) + " g"; $("acc-z").textContent = fr(z, 3) + " g";
  $("acc-n").textContent = fr(AC.norme, 3) + " g"; $("acc-incl").textContent = fr(AC.incl) + "°";
  $("acc-chocs").textContent = AC.chocs;
  const choc = performance.now() < AC.chocJusqua;
  $("acc-etat").textContent = choc ? "Choc !" : AC.delta > 0.08 ? "En mouvement" : "Immobile";
  $("acc-etat").classList.toggle("mauvais", choc);
}
const accHz = () => { const t1 = performance.now(), n = AC.pts.filter((p) => t1 - p.t < 2000).length; return n / 2; };
function prendreRef() { const p = AC.pts.at(-1); if (!p) return toast("Pas encore de mesure"); AC.ref = { x: p.x, y: p.y, z: p.z }; AC.inclMax = 0; toast("Position actuelle prise comme référence", "ok"); }
$("btn-ref").onclick = prendreRef;
function dessinerAcc() {
  const c = $("graphe-acc"); if (!c.clientWidth) return;
  const g = c.getContext("2d"), r = devicePixelRatio, w = c.width = c.clientWidth * r, h = c.height = (c.clientHeight || 220) * r;
  g.clearRect(0, 0, w, h);
  const y = (v) => h / 2 - v / 2.2 * (h / 2 - 10 * r), t1 = performance.now(), x = (t) => 46 * r + (1 - (t1 - t) / 10000) * (w - 60 * r);
  g.font = `${11 * r}px JetBrains Mono, monospace`; g.fillStyle = "#646e67"; g.strokeStyle = "#263029"; g.lineWidth = 1;
  for (const v of [-2, -1, 0, 1, 2]) { g.beginPath(); g.moveTo(46 * r, y(v)); g.lineTo(w, y(v)); g.stroke(); g.fillText((v > 0 ? "+" : "") + v + " g", 2, y(v) + 4); }
  if (!AC.pts.length) { g.fillStyle = "#929c93"; g.fillText("En attente des mesures de la balise", 60 * r, h / 2 - 12 * r); return; }
  for (const [axe, coul] of [["x", "#ff4f3d"], ["y", "#56d68c"], ["z", "#4aa3ff"]]) {
    g.strokeStyle = coul; g.lineWidth = 2 * r; g.beginPath();
    AC.pts.forEach((p, i) => { const px = x(p.t), py = y(p[axe]); i ? g.lineTo(px, py) : g.moveTo(px, py); });
    g.stroke(); g.fillStyle = coul; g.fillText(axe.toUpperCase(), w - 12 * r, y(AC.pts.at(-1)[axe]) + 4 * r);
  }
}
/* niveau à bulle : écart de la gravité par rapport à la position de référence, quel que soit le sens de montage */
function dessinerBulle() {
  const c = $("bulle"), g = c.getContext("2d"), r = devicePixelRatio, s = c.clientWidth * r;
  if (!s) return;
  c.width = c.height = s; const R = s / 2 - 8 * r, cx = s / 2, cy = s / 2;
  g.clearRect(0, 0, s, s);
  g.strokeStyle = "#263029"; g.lineWidth = 1 * r;
  for (const k of [1, 0.5]) { g.beginPath(); g.arc(cx, cy, R * k, 0, 7); g.stroke(); }
  g.beginPath(); g.moveTo(cx - R, cy); g.lineTo(cx + R, cy); g.moveTo(cx, cy - R); g.lineTo(cx, cy + R); g.stroke();
  g.fillStyle = "#646e67"; g.font = `${10 * r}px JetBrains Mono, monospace`; g.fillText("30°", cx + R * 0.5 + 3 * r, cy - 3 * r);
  const p = AC.pts.at(-1); if (!p || !AC.ref) return;
  const nr = Math.hypot(AC.ref.x, AC.ref.y, AC.ref.z) || 1, rh = [AC.ref.x / nr, AC.ref.y / nr, AC.ref.z / nr];
  const e = Math.abs(rh[0]) < 0.6 ? [1, 0, 0] : [0, 1, 0];
  const cr = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const nz = (v) => { const n = Math.hypot(...v) || 1; return v.map((q) => q / n); };
  const u = nz(cr(rh, e)), v = cr(rh, u), np = AC.norme || 1, q = [p.x / np, p.y / np, p.z / np];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  // sin(30°) = 0,5 tombe sur le cercle intérieur
  let bx = dot(q, u) * R, by = dot(q, v) * R; const d = Math.hypot(bx, by); if (d > R) { bx *= R / d; by *= R / d; }
  const ok = AC.incl < 3;
  g.fillStyle = ok ? "rgba(86,214,140,.85)" : AC.incl > 30 ? "rgba(255,176,32,.9)" : "rgba(74,163,255,.85)";
  g.beginPath(); g.arc(cx + bx, cy + by, 11 * r, 0, 7); g.fill();
}

// ================================================================== VÉRIFICATIONS GUIDÉES ET BILAN
/* chaque vérification renvoie [état, détail] ; état : "ok" | "ko" | "" (en attente). action : c'est à toi de faire quelque chose */
const fraisB = (t, ms = 3000) => Date.now() - t < ms;
const baliseCapteurs = () => ROLE.balise?.fw === "test_balise" && fraisB(B.tEtat, 5000);
function prerequisCapteurs() {
  if (!ROLE.balise) return ["", "branche la balise en USB"];
  if (ROLE.balise.fw === "beacon_sim") return ["ko", "la balise porte beacon_sim"];
  if (!fraisB(B.tEtat, 5000)) return ["", "attente des messages…"];
  return null;
}
const VERIFS = {
  lora: [
    { id: "pass", titre: "Balise mère branchée", f: () => ROLE.passerelle ? ["ok", P.nfc === false ? "passerelle, lecteur NFC absent" : "passerelle gateway_arduino"] : ["", "la passerelle, sur le PC"] },
    { id: "rx", titre: "Trames reçues", f: () => {
      if (!ROLE.passerelle) return ["", "—"];
      if (T.nRx && fraisB(T.tRx, LORA.delaiSilence())) return ["ok", `${T.nRx} reçues · dernière ${ilYa(T.tRx)}`];
      if (T.nRx) return ["ko", `plus rien depuis ${Math.round((Date.now() - T.tRx) / 1000)} s`];
      if (ROLE.balise?.fw === "test_balise") return ["ko", "la balise ne fait pas de LoRa"];
      return Date.now() - P.depuis > 15000 ? ["ko", "rien en 15 s : fille allumée ?"] : ["", "une trame toutes les 5 s"];
    } },
    { id: "aes", titre: "Déchiffrement valide", f: () => !T.nRx ? ["", "—"] : T.dernierOk ? ["ok", `${T.nOk}/${T.nRx} authentifiées`] : ["ko", "clé ou nonce différents"] },
    { id: "perte", titre: "Pas de perte", f: () => {
      const emises = T.nTx || (T.nRx + T.nPerdues);
      if (emises < 5) return ["", `${emises}/5 trames`];
      const taux = T.nPerdues / emises;
      return [taux < 0.1 ? "ok" : "ko", `${Math.round(100 * taux)} % perdues sur ${emises}${comptageUSB() ? "" : " (numéros manquants)"}`];
    } },
    { id: "bat", titre: "Fille sur batterie", f: () => LORA.verifBatterie() },
    { id: "pos", titre: "Position de la fille", f: () => LORA.verifPosition() },
    { id: "dist", titre: "Distance connue", f: () => LORA.verifDistance() },
    { id: "rejeu", titre: "Rejeu bloqué", action: "Facultatif, avec beacon_sim", f: () => T.nRejeu ? ["ok", `${T.nRejeu} rejeu(x) refusé(s)`] : ["", ""] },
    { id: "cmd", titre: "Commande émise", action: "Clique ARM ou SAFE", f: () => T.ack ? [T.ack.ok ? "ok" : "ko", `${T.ack.cmd} ${T.ack.ok ? "confirmée" : "refusée"}`] : ["", ""] },
  ],
  micro: [
    { id: "mic", titre: "Micro détecté", f: () => prerequisCapteurs() || (B.etat.mic ? ["ok", "I2S OK"] : ["ko", "pas de réponse I2S"]) },
    { id: "son", titre: "Son reçu sur le PC", f: () => { const p = prerequisCapteurs(); if (p) return ["", ""]; if (!B.etat.mic) return ["", "—"]; if (!audioFrais()) return B.audioAlerte ? ["ko", "la balise ne suit pas la demande"] : ["", "demande envoyée…"]; const d = debitRecu(); return d != null && d < 15600 ? ["ko", `${Math.round(d)} éch./s sur 16 000 : du son se perd`] : ["ok", d ? `${(d / 1000).toFixed(1).replace(".", ",")} k éch./s` : "16 kHz en continu"]; } },
    { id: "fond", titre: "Bruit de fond normal", f: () => {
      if (!audioFrais() || A.fond == null) return ["", "mesure sur 5 s"];
      if (A.fond < -100) return ["ko", "silence total : DOUT → D6 ?"];
      if (A.fond > -15) return ["ko", `${fr(A.fond)} dBFS : saturé`];
      return ["ok", `${fr(A.fond)} dBFS`];
    } },
    { id: "clap", titre: "Son fort entendu", action: "Tape dans tes mains", f: () => A.clap ? ["ok", `pic à ${fr(A.clap.db)} dBFS`] : ["", ""] },
    { id: "casque", titre: "Retour casque écouté", action: "Appuie sur E", f: () => (A.ecouteMs + (A.ecoute ? Date.now() - A.tEcoute : 0)) > 3000 ? ["ok", `délai ${fr(A.delai)} s`] : ["", ""] },
  ],
  gps: [
    { id: "nmea", titre: "Phrases GPS reçues", f: () => {
      const p = prerequisCapteurs(); if (p) return p;
      if (G.nMauvaises > 10 && G.nMauvaises > G.nOk * 0.2) return ["ko", "phrases abîmées : 9 600 bauds ?"];
      if (fraisB(B.tNmea)) return ["ok", `${G.horo.filter((t) => Date.now() - t < 5000).length / 5} phrases/s`];
      return B.etat.gps_oct ? ["", "attente…"] : ["ko", "aucun octet : TX → D7 ?"];
    } },
    { id: "sats", titre: "Satellites en vue", f: () => { const n = satsEnVue().length; return n >= 4 ? ["ok", `${n} en vue`] : fraisB(B.tNmea) ? ["", `${n} en vue, il en faut 4`] : ["", ""]; } },
    { id: "fix", titre: "Position trouvée", f: () => G.fix && fraisB(B.tNmea) ? ["ok", G.ttff < 1.5 ? "déjà trouvée" : `en ${Math.round(G.ttff)} s`] : fraisB(B.tNmea) ? ["", "jusqu'à 1 min à froid"] : ["", ""] },
    { id: "prec", titre: "Bonne précision", f: () => !G.fix ? ["", "HDOP < 2"] : G.hdop < 2 ? ["ok", `HDOP ${fr(G.hdop)}`] : ["", `HDOP ${fr(G.hdop)} : vise le ciel`] },
  ],
  accel: [
    { id: "acc", titre: "Accéléromètre détecté", f: () => prerequisCapteurs() || (B.etat.acc ? ["ok", "I2C OK"] : ["ko", "pas de réponse I2C"]) },
    { id: "flux", titre: "20 mesures par seconde", f: () => { if (!baliseCapteurs() || !B.etat.acc) return ["", ""]; const hz = accHz(); return hz >= 15 ? ["ok", `${fr(hz, 0)} /s`] : ["", `${fr(hz, 0)} /s`]; } },
    { id: "g", titre: "1 g au repos", f: () => {
      if (!fraisB(B.tAcc) || AC.norme == null) return ["", ""];
      if (AC.delta > 0.1) return AC.gOk ? ["ok", `${fr(AC.gOk, 2)} g mesuré au repos`] : ["", "pose la balise"];
      if (Math.abs(AC.norme - 1) < 0.1) { AC.gOk = AC.norme; return ["ok", `${fr(AC.norme, 2)} g`]; }
      return ["ko", `${fr(AC.norme, 2)} g : capteur à vérifier`];
    } },
    { id: "incl", titre: "Inclinaison suivie", action: "Incline la balise de 30°", f: () => AC.inclMax > 30 ? ["ok", `${fr(AC.inclMax, 0)}° atteints`] : fraisB(B.tAcc) && AC.inclMax > 3 ? ["", `${fr(AC.inclMax, 0)}° pour l'instant`] : ["", ""] },
    { id: "choc", titre: "Choc détecté", action: "Tape sur la balise", f: () => AC.chocs ? ["ok", `${AC.chocs} choc(s)`] : ["", ""] },
  ],
};
const NOMS_TEST = { lora: "Liaison LoRa", micro: "Micro", gps: "GPS", accel: "Accéléromètre", ia: "Détection IA", golden: "Golden set" };
const ETAT = {};   // dernier résultat par test : { verifs: [[état, détail]], sante }

function construireVerifs(test) {
  const liste = VERIFS[test];
  $("ver-" + test).innerHTML = liste.map((v, i) => `<li class="verif${v.action ? " action" : ""}" id="v-${test}-${v.id}">
    <span class="rond"><i>${i + 1}</i></span><div><b>${esc(v.titre)}</b><small></small></div></li>`).join("");
}
Object.keys(VERIFS).forEach(construireVerifs);
function evaluer() {
  for (const [test, liste] of Object.entries(VERIFS)) {
    const res = liste.map((v) => v.f());
    res.forEach(([etat, detail], i) => {
      const v = liste[i], li = $(`v-${test}-${v.id}`); if (!li) return;
      const txt = etat === "" && v.action ? (detail ? `${v.action} · ${detail}` : v.action) : detail;
      if (li.dataset.etat !== etat) { li.dataset.etat = etat; li.className = `verif${v.action ? " action" : ""} ${etat}`; li.querySelector("i").textContent = etat === "ok" ? "✓" : etat === "ko" ? "!" : i + 1; }
      const sm = li.querySelector("small"); if (sm.textContent !== txt) sm.textContent = txt;
    });
    const base = res.filter((_, i) => !liste[i].action);
    const sante = res.some(([e]) => e === "ko") ? "ko" : base.every(([e]) => e === "ok") ? "ok" : res.some(([e]) => e === "ok") ? "attente" : "";
    ETAT[test] = { res, sante };
    document.querySelector(`#sante [data-test=${test}] .pastille`).className = "pastille " + sante;
  }
  // valeurs résumées dans le menu
  $("sv-lora").textContent = LORA.resume();
  $("sv-micro").textContent = audioFrais() ? `${fr(Math.max(...A.blocs.slice(-5)), 0)} dBFS` : baliseCapteurs() && B.niv != null ? `${fr(B.niv, 0)} dBFS` : "—";
  $("sv-gps").textContent = fraisB(B.tNmea) ? (G.fix ? `${G.utilisesN} sat · HDOP ${fr(G.hdop)}` : `${satsEnVue().length} en vue`) : "—";
  if (testActif === "accel") $("acc-hz").textContent = fraisB(B.tAcc) ? fr(accHz(), 0) : "—";
  $("sv-accel").textContent = fraisB(B.tAcc) ? `${fr(AC.norme, 2)} g · ${fr(AC.incl, 0)}°` : "—";
  bandeaux();
}

/* messages en tête de panneau : ce qui manque et quoi faire */
function bandeaux() {
  const m = { lora: [], micro: [], gps: [], accel: [] };
  const brancher = (qui) => `<button class="btn" data-action="brancher">Brancher ${qui}</button>`;
  if (!ROLE.passerelle) m.lora.push(["info", "Branche la balise mère (la passerelle : ESP32-S3 + LoRa, avec le lecteur NFC) sur ce PC : c'est elle qui reçoit la fille.", brancher("la balise mère")]);
  if (ROLE.balise?.fw === "test_balise") m.lora.push(["warn", "La balise branchée porte <b>test_balise</b> : elle teste les capteurs mais n'émet pas en LoRa. Pour l'essai, téléverse <code>firmware/balise_lora/balise_lora.ino</code> sur la balise fille."]);
  else if (ROLE.balise?.fw === "balise_lora") m.lora.push(["info", "La balise fille est branchée en USB : ses émissions sont comptées une par une. Pour l'essai de portée, débranche-la, branche la batterie et éloigne-la."]);
  m.lora.push(...LORA.bandeaux());
  for (const t of ["micro", "gps", "accel"]) {
    if (!ROLE.balise) m[t].push(["info", "Branche la balise (circuit complet) en USB.", brancher("la balise")]);
    else if (ROLE.balise.fw === "beacon_sim") m[t].push(["warn", "La balise porte <b>beacon_sim</b> (simulation LoRa) : il ne remonte pas les capteurs. Téléverse <code>firmware/test_balise/test_balise.ino</code>."]);
  }
  if (baliseCapteurs()) {
    if (!B.etat.mic) m.micro.push(["err", `Le micro ne répond pas. Vérifie le câblage : ${BROCHES.micro}.`]);
    else if (audioFrais() && A.fond != null && A.fond < -100) m.micro.push(["err", `Le micro n'envoie que des zéros. Vérifie DOUT → D6 et SEL → GND.`]);
    else if (audioFrais() && debitRecu() != null && debitRecu() < 15600) m.micro.push(["warn", `La balise envoie ${Math.round(debitRecu()).toLocaleString("fr-FR")} échantillons par seconde au lieu de 16 000 : des morceaux de son se perdent (câble USB, PC très occupé, autre programme sur le port).`]);
    if (!B.etat.acc) m.accel.push(["err", `L'accéléromètre ne répond pas sur l'I2C. Vérifie : ${BROCHES.accel}.`]);
    if (!B.etat.gps_oct) m.gps.push(["err", `Aucun octet ne vient du GPS. Vérifie : ${BROCHES.gps}.`]);
    else if (fraisB(B.tNmea) && !G.fix) m.gps.push(["info", "Le GPS parle mais n'a pas encore de position. Mets l'antenne face au ciel ou contre une fenêtre : jusqu'à 1 min à froid."]);
  }
  for (const [t, liste] of Object.entries(m)) {
    const html = liste.map(([k, txt, bouton]) => `<div class="bandeau ${k}"><span>${txt}</span>${bouton || ""}</div>`).join("");
    const el = $("ban-" + t); if (el.dataset.html !== html) { el.dataset.html = html; el.innerHTML = html; }
  }
}
document.addEventListener("click", (ev) => { if (ev.target.closest("[data-action=brancher]")) $("btn-brancher").click(); });

/* bilan texte, à coller dans un message ou un compte rendu */
$("btn-bilan").onclick = async () => {
  evaluer();
  const L2 = [`BOURDONS 54 · bilan du test des composants · ${new Date().toLocaleString("fr-FR")}`, ""];
  L2.push(`Balise mère : ${ROLE.passerelle ? NOM_FW[ROLE.passerelle.fw] + (P.nfc === true ? ", NFC prêt" : P.nfc === false ? ", NFC absent" : "") : "non branchée"}`);
  L2.push(`Balise : ${ROLE.balise ? NOM_FW[ROLE.balise.fw] : "non branchée"}`, "");
  const MOT = { ok: "OK", ko: "PROBLÈME", attente: "PARTIEL", "": "NON TESTÉ" };
  for (const [t, liste] of Object.entries(VERIFS)) {
    L2.push(`${NOMS_TEST[t]} : ${MOT[ETAT[t].sante]}`);
    ETAT[t].res.forEach(([e, d], i) => L2.push(`  ${e === "ok" ? "✓" : e === "ko" ? "✗" : "·"} ${liste[i].titre}${d ? " (" + d + ")" : ""}`));
    L2.push("");
  }
  if (window.LORA) L2.push(...LORA.bilan());
  const txt = L2.join("\n").trim();
  try { await navigator.clipboard.writeText(txt); toast("Bilan copié : colle-le où tu veux", "ok"); }
  catch { term.log("INFO", "Bilan :\n" + txt); toast("Copie refusée : bilan écrit dans le journal", "err"); }
};

// ================================================================== NAVIGATION ET CLAVIER
let testActif = "lora";
document.querySelectorAll("#sante [data-test]").forEach((b) => b.onclick = () => montrerTest(b.dataset.test));
function montrerTest(nom) {
  testActif = nom; memo.ecrire("panneau", nom);
  document.querySelectorAll("#sante [data-test]").forEach((b) => b.classList.toggle("actif", b.dataset.test === nom));
  document.querySelectorAll(".panneau-test").forEach((p) => { p.hidden = p.id !== "test-" + nom; });
  $("bloc-commandes").hidden = nom !== "lora";
  if (nom === "lora" && window.LORA) LORA.montrer();
  $("zone-test").scrollTop = 0;
  if (nom === "gps") initCarteGps();
  majAudioDemande();
  requestAnimationFrame(() => { dessinerRssi(); dessinerSats(); dessinerAcc(); dessinerBulle(); if (window.surPanneau) window.surPanneau(nom); });
}
const RACCOURCIS = [["1 à 6", "Changer de test"], ["I", "Activer / arrêter l'IA"], ["Espace", "Golden : arrêter l'enregistrement"], ["Entrée", "Golden : garder le résultat"], ["Échap", "Golden : annuler"], ["B", "Brancher une carte"], ["E", "Micro : allumer / couper le casque"], ["F", "Micro : figer l'image"],
  ["R", "Accéléromètre : position actuelle = référence"], ["P", "LoRa : démarrer / arrêter le test de portée"], ["M", "LoRa : relevé de portée ici"], ["T", "Replier / déplier le journal"], ["?", "Cette aide"]];
$("btn-aide").onclick = () => aideRaccourcis(RACCOURCIS);
document.addEventListener("keydown", (ev) => {
  if (ev.ctrlKey || ev.metaKey || ev.altKey || enSaisie() || fenetreOuverte()) return;
  const k = ev.key.toLowerCase();
  const ordre = ["lora", "micro", "gps", "accel", "ia", "golden"];
  if (/^[1-6]$/.test(k)) montrerTest(ordre[+k - 1]);
  else if (k === "b") $("btn-brancher").click();
  else if (k === "e") basculerEcoute();
  else if (k === "f" && testActif === "micro") basculerFige();
  else if (k === "r" && testActif === "accel") prendreRef();
  else if (k === "p" && testActif === "lora") $("btn-portee").click();
  else if (k === "m" && testActif === "lora") $("btn-releve").click();
  else if (k === "?") aideRaccourcis(RACCOURCIS);
  else return;
  ev.preventDefault();
});

// ================================================================== BOUCLES
(function boucle() {
  if (testActif === "micro") { dessinerSpectre(); dessinerIA(); }
  else if (testActif === "accel") { dessinerAcc(); dessinerBulle(); }
  requestAnimationFrame(boucle);
})();
setInterval(() => { evaluer(); if (testActif === "gps") { dessinerSats(); majSats(); } }, 500);
window.addEventListener("resize", () => { dessinerRssi(); dessinerSats(); if (window.LORA) LORA.dessiner(); });

majCartes(); majChiffres();
montrerTest(memo.lire("panneau", "lora"));
term.log("INFO", "Mode test : clique « Brancher une carte » (ou touche B). Rien ne quitte ce PC.");

// pour les essais sans matériel : TEST.fausse() crée une carte sans port, TEST.fausse().recu(ligne) l'alimente
window.TEST = {
  T, A, G, AC, B, ROLE, evaluer, Carte,
  fausse() { const c = new Carte(null); c.etat = "identification"; c.ecrit = []; c.ecrire = (l) => { c.ecrit.push(l); return Promise.resolve(true); }; CARTES.set({}, c); return c; },
};

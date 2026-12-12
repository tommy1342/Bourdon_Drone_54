/* test_lora.js — Essais LoRa avec la balise fille sur batterie, reçue par la balise mère branchée au PC.
 *
 * La fille (firmware balise_lora.ino) envoie une trame de vie chiffrée toutes les 5 s. La mère (passerelle,
 * gateway_arduino.ino) la reçoit et la passe à la page par le câble USB ; test.js la déchiffre, puis appelle :
 *   LORA.recue(p, t)   trame reçue (p : ligne de la passerelle avec RSSI/SNR, t : trame avec son contenu déchiffré)
 *   LORA.perdue(t)     trame manquante (numéro sauté, ou émise par une balise en USB et jamais reçue)
 * Ici : état de la liaison lisible de loin, état de la fille (batterie, GPS, son, inclinaison), distance mère–fille
 * (GPS de la fille, ou saisie à la main), relevés de portée et export CSV. Rien ne quitte ce PC.
 */
"use strict";
const LORA = (() => {
  const F = { t: 0, j: null, rx: [], bats: [], pos: [], toa: null, redem: 0, rssi: [], snr: [] };   // la fille
  const J = [];                                    // journal de l'essai : { t, seq, rssi, snr, d, lat, lon, bat, db, perdue }
  let M = memo.lire("lora-mere", null);            // position de la mère { lat, lon, src, err }
  let distMain = memo.lire("lora-dist-main", null);
  let REL = memo.lire("lora-releves", []);
  let carte = null, placement = false;
  const mk = {};
  const SENSIBILITE = -123;                        // SX1262, SF7, 125 kHz : en dessous, la trame n'est plus décodée
  const SNR_MIN = -7.5;                            // SF7 : marge minimale sur le bruit

  // ------------------------------------------------------------------ calculs
  const rad = (x) => x * Math.PI / 180;
  function haversine(a, b) {
    const R = 6371000, dLa = rad(b[0] - a[0]), dLo = rad(b[1] - a[1]);
    const h = Math.sin(dLa / 2) ** 2 + Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(dLo / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  }
  const fixFille = () => (F.j && F.j.fix === "OK" && F.j.lat != null && Date.now() - F.t < 60000) ? [F.j.lat, F.j.lon, F.j.hdop ?? 2] : null;
  const precision = (hdop) => Math.max(3, Math.round((hdop || 2) * 5));      // ~5 m par unité de HDOP
  function distance() {
    if (distMain != null && distMain !== "") return { m: +distMain, src: "saisie à la main", err: null };
    const f = fixFille();
    if (M && f) return { m: haversine([M.lat, M.lon], f), src: "GPS", err: precision(f[2]) + (M.err || 0) };
    return null;
  }
  const fmtD = (m) => m == null ? "—" : m < 1000 ? `${Math.round(m)} m` : `${fr(m / 1000, 2)} km`;
  function periode() {
    const r = F.rx.slice(-12), iv = [];
    for (let i = 1; i < r.length; i++) { const ds = r[i].seq - r[i - 1].seq; if (ds > 0) iv.push((r[i].t - r[i - 1].t) / ds); }
    if (!iv.length) return 5000;
    iv.sort((a, b) => a - b); return Math.max(500, iv[Math.floor(iv.length / 2)]);
  }
  const delaiSilence = () => Math.max(15000, 3 * periode() + 2000);
  function etat() {
    if (!F.t) return "attente";
    if (Date.now() - F.t > delaiSilence()) return "perdue";
    const r = F.rssi.slice(-3), s = F.snr.slice(-3);
    const rm = r.reduce((a, b) => a + b, 0) / r.length, sm = s.reduce((a, b) => a + b, 0) / s.length;
    return rm < SENSIBILITE + 8 || sm < SNR_MIN + 3 ? "faible" : "bonne";
  }
  function receptionRecente(ms = 120000) {
    const t0 = Date.now() - ms, e = J.filter((x) => x.t >= t0);
    const rx = e.filter((x) => !x.perdue).length, ko = e.length - rx;
    return { rx, ko, taux: e.length ? rx / e.length : null };
  }
  const BAT = [[4.2, 100], [4.1, 90], [4.0, 80], [3.9, 65], [3.8, 50], [3.7, 35], [3.6, 20], [3.5, 10], [3.3, 0]];
  function pctBat(v) {
    if (v >= 4.2) return 100; if (v <= 3.3) return 0;
    for (let i = 1; i < BAT.length; i++) if (v >= BAT[i][0]) { const [v1, p1] = BAT[i - 1], [v0, p0] = BAT[i]; return Math.round(p0 + (v - v0) / (v1 - v0) * (p1 - p0)); }
    return 0;
  }
  function penteBat() {                            // V par heure, sur les 20 dernières minutes (si au moins 10 min)
    const b = F.bats.filter(([t]) => Date.now() - t < 20 * 60000);
    if (b.length < 5 || b.at(-1)[0] - b[0][0] < 10 * 60000) return null;
    const n = b.length, mt = b.reduce((s, [t]) => s + t, 0) / n, mv = b.reduce((s, [, v]) => s + v, 0) / n;
    let num = 0, den = 0; for (const [t, v] of b) { num += (t - mt) * (v - mv); den += (t - mt) ** 2; }
    return den ? num / den * 3600000 : null;
  }
  const fmtDuree = (s) => s < 90 ? `${Math.round(s)} s` : s < 5400 ? `${Math.round(s / 60)} min` : `${fr(s / 3600, 1)} h`;

  // ------------------------------------------------------------------ trames
  function recue(p, t) {
    let j = null; if (t.ok) { try { j = JSON.parse(t.clair); } catch {} }
    const now = Date.now();
    F.t = now; F.rx.push({ t: now, seq: p.seq }); if (F.rx.length > 50) F.rx.shift();
    F.rssi.push(p.rssi_dbm); F.snr.push(p.snr_db); if (F.rssi.length > 50) { F.rssi.shift(); F.snr.shift(); }
    if (p.toa_ms != null) F.toa = p.toa_ms;
    if (j) {
      F.j = j;
      if (j.battery_v != null && j.battery_v > 1) { F.bats.push([now, j.battery_v]); if (F.bats.length > 2000) F.bats.shift(); }
      if (j.fix === "OK" && j.lat != null) { F.pos.push({ t: now, lat: j.lat, lon: j.lon, hdop: j.hdop }); if (F.pos.length > 30) F.pos.shift(); }
    }
    const d = distance();
    J.push({ t: now, seq: p.seq, rssi: p.rssi_dbm, snr: p.snr_db, d: d ? d.m : null, lat: j?.fix === "OK" ? j.lat : null, lon: j?.fix === "OK" ? j.lon : null,
             bat: j?.battery_v ?? null, db: j?.db ?? null });
    if (J.length > 20000) J.shift();
    maj(); dessinerDist();
  }
  function perdue(t) {
    const d = distance();
    J.push({ t: Date.now(), seq: t.seq, perdue: true, d: d ? d.m : null });
    dessinerDist();
  }

  // ------------------------------------------------------------------ affichage
  const $t = (id, txt, cls) => { const el = $(id); if (!el) return; if (el.textContent !== txt) el.textContent = txt; if (cls !== undefined) el.className = cls; };
  function maj() {
    const e = etat(), boite = $("liaison"); if (!boite) return;
    boite.dataset.etat = e;
    const derniereBat = F.bats.length ? F.bats.at(-1)[1] : null;
    const TXT = {
      attente: ["En attente de la balise fille", ROLE.passerelle ? "Allume la fille : elle envoie une trame toutes les 5 s." : "Branche d'abord la balise mère sur ce PC."],
      bonne: ["Liaison bonne", "La fille est bien reçue."],
      faible: ["Liaison faible", `Signal près de la limite (${F.rssi.at(-1)?.toFixed(0)} dBm, SNR ${fr(F.snr.at(-1) ?? 0)} dB) : la portée maximale n'est plus loin.`],
      perdue: ["Liaison perdue", `Plus rien depuis ${Math.round((Date.now() - F.t) / 1000)} s : hors de portée, ou batterie vide${derniereBat ? ` (dernière tension ${fr(derniereBat, 2)} V)` : ""}.`],
    };
    $t("li-etat", TXT[e][0]); $t("li-detail", TXT[e][1]);
    const d = distance();
    $t("li-dist", d ? fmtD(d.m) : "—");
    $t("li-dist-src", d ? (d.src === "GPS" ? `GPS · ±${d.err} m` : d.src) : M ? "attente du GPS de la fille" : "mère pas placée");
    const r = F.rssi.at(-1), s = F.snr.at(-1);
    $t("li-rssi", r == null ? "—" : `${r.toFixed(0)} dBm`, r == null ? "" : r < SENSIBILITE + 8 ? "mauvais" : r < -105 ? "moyen" : "");
    $t("li-snr", s == null ? "" : `SNR ${fr(s)} dB · marge ${fr(s - SNR_MIN)} dB`);
    const rr = receptionRecente();
    $t("li-taux", rr.taux == null ? "—" : `${Math.round(100 * rr.taux)} %`, rr.taux == null ? "" : rr.taux < 0.8 ? "mauvais" : rr.taux < 0.95 ? "moyen" : "");
    $t("li-pertes", rr.taux == null ? "" : `${rr.ko} perdue(s) sur ${rr.rx + rr.ko} · 2 dernières min`);
    $t("li-age", F.t ? `${Math.round((Date.now() - F.t) / 1000)} s` : "—", F.t && Date.now() - F.t > delaiSilence() ? "mauvais" : "");
    $t("li-rythme", F.rx.length > 1 ? `une toutes les ${fr(periode() / 1000)} s` : "");
    // la fille
    const j = F.j || {};
    if (j.battery_v != null && j.battery_v > 1) {
      const v = j.battery_v, pente = penteBat();
      $t("f-bat", `${fr(v, 2)} V`, v < 3.5 ? "mauvais" : v < 3.7 ? "moyen" : "");
      $t("f-bat2", `≈ ${pctBat(v)} %${pente != null ? ` · ${pente >= 0 ? "+" : "−"}${fr(Math.abs(pente), 2)} V/h` : ""}`);
    } else { $t("f-bat", "—", ""); $t("f-bat2", F.j ? "non mesurée (pont sur D2 ?)" : ""); }
    if (F.j) {
      if (j.fix === "OK") { $t("f-gps", `${j.sats} sat.`, ""); $t("f-gps2", `HDOP ${fr(j.hdop ?? 0)} · ±${precision(j.hdop)} m`); }
      else { $t("f-gps", "pas de position", "moyen"); $t("f-gps2", `${j.sats ?? 0} sat. · antenne vers le ciel`); }
      $t("f-son", j.db != null ? `${fr(j.db, 0)} dBFS` : "—"); $t("f-son2", j.pk != null ? `pic ${fr(j.pk, 0)} dBFS` : "");
      $t("f-inc", j.inc != null ? `${j.inc}°` : "—"); $t("f-inc2", j.ch != null ? (j.ch > 0.3 ? `secousse ${fr(j.ch, 2)} g` : `stable · ${fr(j.ch, 2)} g`) : "", j.ch > 0.3 ? "moyen" : "");
      $t("f-up", j.up != null ? fmtDuree(j.up) : "—"); $t("f-up2", F.redem ? `${F.redem} redémarrage(s) vu(s)` : "");
    }
    if (F.toa != null) {
      const duty = 100 * F.toa / periode();
      $t("f-toa", `${Math.round(F.toa)} ms`); $t("f-toa2", `${fr(duty)} % du temps · règle 868 MHz : 1 %`, duty > 1 ? "moyen" : "");
    }
    $t("mere-etat", distMain != null && distMain !== "" ? "Distance saisie à la main : pense à la changer à chaque endroit (ou « Effacer » pour revenir au GPS)."
      : M ? `Mère placée (${M.src === "fille" ? "position de la fille posée contre elle" : "sur la carte"}) : ${M.lat.toFixed(5)}, ${M.lon.toFixed(5)}.` : "Mère pas encore placée.");
    majCarte();
  }

  // ------------------------------------------------------------------ carte
  function initCarte() {
    if (carte) { setTimeout(() => carte.invalidateSize(), 50); return; }
    carte = creerCarte("carte-lora", { minZoom: 5 }).carte;
    const f = fixFille();
    carte.setView(M ? [M.lat, M.lon] : f ? [f[0], f[1]] : [SITE.lat, SITE.lon], M || f ? 17 : 15);
    const main = () => { carte._b54Main = Date.now(); };          // l'utilisateur déplace ou zoome lui-même
    carte.on("dragstart", main); carte.getContainer().addEventListener("wheel", main, { passive: true });
    carte.on("click", (ev) => {
      if (!placement) return;
      placerMere({ lat: ev.latlng.lat, lon: ev.latlng.lng, src: "carte", err: 3 });
      placement = false; $("carte-lora").classList.remove("placement"); $("btn-mere-carte").classList.remove("actif");
    });
    majCarte(true);
  }
  function majCarte(centrer = false) {
    if (!carte) return;
    const f = fixFille();
    if (M) {
      if (!mk.mere) mk.mere = L.circleMarker([M.lat, M.lon], { radius: 7, color: "#0c100e", weight: 2, fillColor: "#e8e5d9", fillOpacity: 1 }).addTo(carte).bindTooltip("Mère", { permanent: true, direction: "top", className: "mere-etiquette", offset: [0, -8] });
      mk.mere.setLatLng([M.lat, M.lon]);
    } else if (mk.mere) { carte.removeLayer(mk.mere); mk.mere = null; }
    if (f) {
      if (!mk.fille) {
        mk.cercle = L.circle([f[0], f[1]], { radius: precision(f[2]), color: "#4aa3ff", weight: 1.5, fillOpacity: .15 }).addTo(carte);
        mk.fille = L.circleMarker([f[0], f[1]], { radius: 6, color: "#0c100e", weight: 2, fillColor: "#4aa3ff", fillOpacity: 1 }).addTo(carte);
      }
      mk.fille.setLatLng([f[0], f[1]]); mk.cercle.setLatLng([f[0], f[1]]); mk.cercle.setRadius(precision(f[2]));
    }
    if (M && f) {
      const pts = [[M.lat, M.lon], [f[0], f[1]]];
      if (!mk.ligne) mk.ligne = L.polyline(pts, { color: "#e8e5d9", weight: 1.5, dashArray: "5 6", opacity: .8 }).addTo(carte).bindTooltip("", { permanent: true, className: "mere-etiquette", direction: "center" });
      mk.ligne.setLatLngs(pts); mk.ligne.setTooltipContent(fmtD(haversine(pts[0], pts[1])));
      mk.ligne.openTooltip(L.latLng((pts[0][0] + pts[1][0]) / 2, (pts[0][1] + pts[1][1]) / 2));   // étiquette au milieu du trait
      // la fille sort de la vue (elle s'éloigne) : on recadre sur les deux balises, sauf si on vient de déplacer la carte à la main
      if (centrer || (!carte.getBounds().pad(-0.08).contains(pts[1]) && Date.now() - (carte._b54Main || 0) > 15000)) carte.fitBounds(L.latLngBounds(pts).pad(0.4), { maxZoom: 18 });
    } else if (centrer && (M || f)) carte.setView(M ? [M.lat, M.lon] : [f[0], f[1]], 17);
  }
  function placerMere(m) {
    M = m; memo.ecrire("lora-mere", M);
    term.log("INFO", `Position de la mère : ${M.lat.toFixed(6)}, ${M.lon.toFixed(6)} (${M.src === "fille" ? "fille posée contre la mère" : "placée sur la carte"})`);
    toast("Position de la mère enregistrée", "ok");
    maj(); majCarte(true);
  }

  // ------------------------------------------------------------------ relevés
  function releve() {
    const t0 = Date.now() - 30000, e = J.filter((x) => x.t >= t0), rx = e.filter((x) => !x.perdue);
    let ko = e.length - rx.length, note = "";
    if (!rx.length) {
      if (!F.t) return toast("Aucune trame reçue pour l'instant", "err");
      ko = Math.max(ko, Math.round(30000 / periode())); note = "aucune trame : hors de portée ?";
    }
    const lat = rx.filter((x) => x.lat != null), d = distance();
    let dm = d ? d.m : null;
    if (d && d.src === "GPS" && lat.length && M) dm = lat.reduce((s, x) => s + haversine([M.lat, M.lon], [x.lat, x.lon]), 0) / lat.length;
    const moy = (a) => a.length ? a.reduce((s, x) => s + x, 0) / a.length : null;
    const r = { n: REL.length + 1, t: Date.now(), d: dm, src: d ? d.src : null, err: d ? d.err : null, rx: rx.length, ko,
                rssi: moy(rx.map((x) => x.rssi)), rssiMin: rx.length ? Math.min(...rx.map((x) => x.rssi)) : null, snr: moy(rx.map((x) => x.snr)),
                bat: F.bats.length ? F.bats.at(-1)[1] : null, note: note || (d ? "" : "distance inconnue") };
    REL.push(r); memo.ecrire("lora-releves", REL);
    term.log("INFO", `Relevé ${r.n} : ${fmtD(r.d)}, ${r.rx} reçue(s), ${r.ko} perdue(s)${r.rssi != null ? `, RSSI ${r.rssi.toFixed(0)} dBm` : ""}`);
    toast(`Relevé ${r.n} : ${fmtD(r.d)} · ${r.rx}/${r.rx + r.ko} reçues`, r.rx ? "ok" : "err");
    rendreReleves(); dessinerDist();
  }
  function rendreReleves() {
    $("releves-vide").hidden = REL.length > 0;
    $("releves").innerHTML = REL.slice().reverse().map((r) => {
      const tot = r.rx + r.ko, taux = tot ? Math.round(100 * r.rx / tot) : null;
      return `<tr class="${r.rx ? "" : "ko"}"><td>${r.n}</td><td>${new Date(r.t).toLocaleTimeString("fr-FR")}</td><td>${fmtD(r.d)}${r.src === "GPS" && r.err ? ` <span class="pale">±${r.err}</span>` : ""}</td>
        <td>${r.rx}</td><td>${r.ko}</td><td>${taux == null ? "—" : taux + " %"}</td><td>${r.rssi != null ? r.rssi.toFixed(0) + " dBm" : "—"}</td>
        <td>${r.rssiMin != null ? r.rssiMin.toFixed(0) + " dBm" : "—"}</td><td>${r.snr != null ? fr(r.snr) + " dB" : "—"}</td><td>${r.bat != null ? fr(r.bat, 2) + " V" : "—"}</td><td class="contenu">${esc(r.note || "")}</td></tr>`;
    }).join("");
  }
  function exporterCsv() {
    if (!REL.length && !J.length) return toast("Rien à exporter pour l'instant", "err");
    const n = (x, k = 1) => x == null ? "" : String(+x.toFixed(k)).replace(".", ",");
    const L2 = ["type;heure;releve;distance_m;source_distance;seq;rssi_dbm;snr_db;recues;perdues;reception_pct;rssi_min_dbm;batterie_v;lat_fille;lon_fille;niveau_dbfs;note"];
    for (const r of REL) { const tot = r.rx + r.ko;
      L2.push(["releve", new Date(r.t).toLocaleString("fr-FR"), r.n, n(r.d, 0), r.src || "", "", n(r.rssi), n(r.snr), r.rx, r.ko, tot ? n(100 * r.rx / tot, 0) : "", n(r.rssiMin, 0), n(r.bat, 2), "", "", "", r.note || ""].join(";")); }
    for (const x of J) L2.push([x.perdue ? "trame_perdue" : "trame", new Date(x.t).toLocaleString("fr-FR"), "", n(x.d, 0), "", x.seq, n(x.rssi), n(x.snr), "", "", "", "", n(x.bat, 2), x.lat != null ? x.lat.toFixed(6).replace(".", ",") : "", x.lon != null ? x.lon.toFixed(6).replace(".", ",") : "", n(x.db), ""].join(";"));
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob(["﻿" + L2.join("\r\n")], { type: "text/csv;charset=utf-8" }));
    a.download = `portee_lora_${new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "")}.csv`;
    a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    toast("CSV enregistré dans tes téléchargements", "ok");
  }

  // ------------------------------------------------------------------ graphe : signal selon la distance
  function dessinerDist() {
    const c = $("graphe-dist"); if (!c || !c.clientWidth) return;
    const g = c.getContext("2d"), r = devicePixelRatio, w = c.width = c.clientWidth * r, h = c.height = (c.clientHeight || 150) * r;
    g.clearRect(0, 0, w, h);
    const pts = J.filter((x) => x.d != null), rel = REL.filter((x) => x.d != null);
    const dmax = Math.max(50, ...pts.map((x) => x.d), ...rel.map((x) => x.d)) * 1.12;
    const min = -130, max = -20, x0 = 46 * r;
    const X = (d) => x0 + d / dmax * (w - x0 - 10 * r), Y = (v) => h - 22 * r - (v - min) / (max - min) * (h - 32 * r);
    g.font = `${11 * r}px JetBrains Mono, monospace`; g.lineWidth = 1;
    for (const v of [-120, -90, -60, -30]) { g.strokeStyle = "#263029"; g.beginPath(); g.moveTo(x0, Y(v)); g.lineTo(w, Y(v)); g.stroke(); g.fillStyle = "#646e67"; g.fillText(v, 4, Y(v) + 4); }
    const pas = [10, 25, 50, 100, 250, 500, 1000, 2500].find((p) => dmax / p <= 6) || 5000;
    for (let d = 0; d <= dmax; d += pas) { g.fillStyle = "#646e67"; g.fillText(d >= 1000 ? `${d / 1000} km` : `${d} m`, X(d) - 8 * r, h - 6 * r); }
    g.strokeStyle = "rgba(255,79,61,.6)"; g.setLineDash([5 * r, 4 * r]); g.beginPath(); g.moveTo(x0, Y(SENSIBILITE)); g.lineTo(w, Y(SENSIBILITE)); g.stroke(); g.setLineDash([]);
    if (!pts.length && !rel.length) { g.fillStyle = "#929c93"; g.fillText("Place la mère (ou saisis la distance) : chaque trame se placera ici", x0 + 10 * r, h / 2); return; }
    for (const p of pts) {
      if (p.perdue) { g.fillStyle = "#ff4f3d"; g.fillRect(X(p.d) - 1.5 * r, h - 30 * r, 3 * r, 7 * r); }
      else { g.fillStyle = "rgba(74,163,255,.55)"; g.beginPath(); g.arc(X(p.d), Y(p.rssi), 2.4 * r, 0, 7); g.fill(); }
    }
    for (const q of rel) {
      if (q.rssi == null) { g.strokeStyle = "#ff4f3d"; g.lineWidth = 2 * r; g.beginPath(); g.arc(X(q.d), Y(SENSIBILITE), 6 * r, 0, 7); g.stroke(); continue; }
      g.strokeStyle = "rgba(232,229,217,.6)"; g.lineWidth = 1.5 * r; g.beginPath(); g.moveTo(X(q.d), Y(q.rssi)); g.lineTo(X(q.d), Y(q.rssiMin)); g.stroke();
      g.fillStyle = "#e8e5d9"; g.strokeStyle = "#0c100e"; g.beginPath(); g.arc(X(q.d), Y(q.rssi), 5.5 * r, 0, 7); g.fill(); g.stroke();
      g.fillStyle = "#0c100e"; g.font = `600 ${9 * r}px JetBrains Mono, monospace`; g.textAlign = "center"; g.fillText(q.n, X(q.d), Y(q.rssi) + 3 * r); g.textAlign = "start";
      g.font = `${11 * r}px JetBrains Mono, monospace`;
    }
  }

  // ------------------------------------------------------------------ boutons
  $("btn-mere-ici").onclick = () => {
    const p = F.pos.filter((x) => Date.now() - x.t < 60000).slice(-5);
    if (!p.length) return toast(F.t ? "La fille n'a pas encore de position GPS : attends qu'elle en trouve une (ciel dégagé)" : "Aucune trame de la fille pour l'instant", "err");
    const lat = p.reduce((s, x) => s + x.lat, 0) / p.length, lon = p.reduce((s, x) => s + x.lon, 0) / p.length;
    placerMere({ lat, lon, src: "fille", err: precision(p.at(-1).hdop) });
  };
  $("btn-mere-carte").onclick = () => {
    if (!carte) initCarte();
    placement = !placement;
    $("carte-lora").classList.toggle("placement", placement); $("btn-mere-carte").classList.toggle("actif", placement);
    if (placement) toast("Clique sur la carte à l'endroit de la balise mère");
  };
  $("dist-main").value = distMain ?? "";
  $("dist-main").oninput = () => { const v = $("dist-main").value.trim(); distMain = v === "" ? null : Math.max(0, +v); memo.ecrire("lora-dist-main", distMain); maj(); };
  $("btn-dist-effacer").onclick = () => { $("dist-main").value = ""; distMain = null; memo.ecrire("lora-dist-main", null); maj(); };
  $("btn-releve").onclick = releve;
  $("btn-csv").onclick = exporterCsv;
  $("btn-releves-raz").onclick = async () => {
    if (!REL.length) return;
    const ok = await confirmer("Effacer les relevés ?", `Les ${REL.length} relevés seront effacés. Pense à exporter le CSV avant.`, { ok: "Effacer", danger: true });
    if (!ok) return;
    REL = []; memo.ecrire("lora-releves", REL); rendreReleves(); dessinerDist(); toast("Relevés effacés");
  };
  rendreReleves();
  setInterval(() => { if (testActif === "lora") maj(); }, 1000);

  // ------------------------------------------------------------------ pour test.js (vérifications, messages, bilan)
  return {
    recue, perdue, delaiSilence, F, J,
    redemarrage() { F.redem++; },
    montrer() { initCarte(); maj(); requestAnimationFrame(dessinerDist); },
    dessiner() { dessinerDist(); },
    verifBatterie() {
      const v = F.j?.battery_v;
      if (v == null) return F.j ? ["", "pas de tension dans la trame"] : ["", "tension lue dans les trames"];
      if (v < 1) return ["", "non mesurée : sur USB ?"];
      if (v < 3.4) return ["ko", `${fr(v, 2)} V : à recharger`];
      return ["ok", `${fr(v, 2)} V · ≈ ${pctBat(v)} %`];
    },
    verifPosition() {
      if (!F.j) return ["", ""];
      return F.j.fix === "OK" ? ["ok", `${F.j.sats} sat. · ±${precision(F.j.hdop)} m`] : ["", "GPS sans position : ciel dégagé"];
    },
    verifDistance() {
      const d = distance();
      return d ? ["ok", `${fmtD(d.m)} (${d.src === "GPS" ? `GPS ±${d.err} m` : "à la main"})`] : ["", M ? "attente du GPS de la fille" : "place la mère ou saisis-la"];
    },
    bandeaux() {
      const m = [];
      if (etat() === "perdue" && T.nRx) m.push(["err", `Plus de trame de la fille depuis ${Math.round((Date.now() - F.t) / 1000)} s. Hors de portée, ou batterie vide${F.bats.length ? ` (dernière tension ${fr(F.bats.at(-1)[1], 2)} V)` : ""}. Fais un relevé ici (touche M) pour noter l'endroit, puis rapproche-toi.`]);
      const v = F.j?.battery_v; if (v != null && v > 1 && v < 3.5) m.push(["warn", `Batterie de la fille faible (${fr(v, 2)} V) : sous 3,3 V, elle va s'éteindre.`]);
      if (F.t && !distance() && distMain == null) m.push(["info", "Pour connaître la distance : pose la fille contre la mère et clique « La fille est à côté de la mère », ou place la mère sur la carte, ou saisis la distance à la main."]);
      return m;
    },
    resume() {
      if (!F.t) return T.nRx ? `${T.nRx} reçues` : ROLE.passerelle ? "en écoute" : "—";
      const e = etat(); if (e === "perdue") return "liaison perdue";
      const d = distance(); return `${F.rssi.at(-1).toFixed(0)} dBm${d ? " · " + fmtD(d.m) : ""}`;
    },
    bilan() {
      const L2 = ["Essai LoRa (balise fille) :"];
      if (!F.t) { L2.push("  aucune trame de la fille", ""); return L2; }
      const d = distance(), v = F.j?.battery_v;
      L2.push(`  dernière trame ${ilYa(F.t)} · RSSI ${F.rssi.at(-1).toFixed(0)} dBm · SNR ${fr(F.snr.at(-1))} dB${d ? ` · distance ${fmtD(d.m)} (${d.src})` : ""}${v > 1 ? ` · batterie ${fr(v, 2)} V` : ""}`);
      if (REL.length) {
        L2.push("  Relevés de portée :");
        for (const r of REL) { const tot = r.rx + r.ko; L2.push(`    ${r.n}. ${fmtD(r.d)} : ${r.rx}/${tot} reçues${r.rssi != null ? `, RSSI moyen ${r.rssi.toFixed(0)} dBm (min ${r.rssiMin.toFixed(0)}), SNR ${fr(r.snr)} dB` : ""}${r.note ? ` · ${r.note}` : ""}`); }
        const ok = REL.filter((r) => r.d != null && r.rx > 0 && r.rx / (r.rx + r.ko) >= 0.9);
        if (ok.length) L2.push(`  Plus grande distance avec au moins 90 % reçues : ${fmtD(Math.max(...ok.map((r) => r.d)))}`);
      }
      L2.push(""); return L2;
    },
  };
})();
window.LORA = LORA;
if (testActif === "lora") LORA.montrer();      // test.js a affiché le panneau avant que ce fichier soit chargé

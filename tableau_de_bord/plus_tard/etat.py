"""
etat.py — La « mémoire » du PC central.

Tout ce que la page web affiche vient d'ici :
  - les balises (état, batterie, GPS, dernière détection),
  - les alertes à acquitter,
  - le journal (terminal du bas) + l'historique CSV sur disque,
  - les notes / marques des soldats,
  - l'association tag NFC -> balise.

Ce fichier ne parle ni au port USB ni au navigateur : il reçoit des lignes de la
passerelle (`traiter_ligne`) et appelle `self.envoyer(message)` pour prévenir la page.
"""

import csv
import json
import time
import uuid
from pathlib import Path

from lora import Decodeur, TYPES

DOSSIER_DATA = Path(__file__).parent / "data"

HORS_LIGNE_S = 15        # sans message depuis 15 s -> balise « hors ligne »
DETECTION_DUREE_S = 8    # une détection reste affichée 8 s puis la balise repasse en écoute
FUSION_FENETRE_S = 5     # 2 balises qui détectent à moins de 5 s d'écart -> fusion confirmée
JOURNAL_MAX = 1500       # lignes gardées en mémoire pour le terminal

# Incidents qui déclenchent l'alarme sonore et demandent un acquittement
ALARME_KINDS = {"DETECT_RED", "TAMPER", "IMPACT"}


def rayon_estime(data: dict):
    """
    Estimation GROSSIÈRE de la distance du drone à partir du niveau sonore (dBFS).
    Plus le son est fort, plus le drone est proche -> petit cercle.
    -20 dBFS -> 30 m ; -60 dBFS -> 200 m (linéaire, borné).
    Sans niveau sonore dans la trame -> None (la page affiche un cercle neutre).
    """
    dbfs = data.get("dbfs", data.get("db"))
    if dbfs is None:
        return None
    r = 30 + (-20 - float(dbfs)) * 4.25
    return max(20.0, min(300.0, r))


class Etat:
    def __init__(self, envoyer=lambda msg: None, dossier: Path = DOSSIER_DATA):
        self.envoyer = envoyer
        self.dossier = Path(dossier)           # fonction fournie par le serveur (diffusion WebSocket)
        self.decodeur = Decodeur()
        self.balises: dict[str, dict] = {}
        self.alertes: dict[str, dict] = {}
        self.journal: list[dict] = []
        self.notes: list[dict] = []
        self.associations: dict[str, str] = {}   # uid NFC -> id balise
        self.passerelle = {"etat": "deconnectee", "detail": "", "mode": "usb"}
        self.nfc_en_attente: str | None = None
        self.dossier.mkdir(exist_ok=True)
        self._charger()

    # ------------------------------------------------------------------ disque
    def _charger(self):
        f = self.dossier / "balises.json"
        if f.exists():
            for b in json.loads(f.read_text(encoding="utf-8")):
                self.balises[b["id"]] = self._nouvelle_balise(b["id"]) | b
        f = self.dossier / "notes.json"
        if f.exists():
            self.notes = json.loads(f.read_text(encoding="utf-8"))
        f = self.dossier / "nfc.json"
        if f.exists():
            self.associations = json.loads(f.read_text(encoding="utf-8"))

    def _sauver_balises(self):
        garder = ("id", "nom", "symbole", "uid_nfc", "lat", "lon", "pos_figee", "enregistree")
        data = [{k: b.get(k) for k in garder} for b in self.balises.values()]
        (self.dossier / "balises.json").write_text(json.dumps(data, indent=1, ensure_ascii=False), encoding="utf-8")
        (self.dossier / "nfc.json").write_text(json.dumps(self.associations, indent=1), encoding="utf-8")

    def _sauver_notes(self):
        (self.dossier / "notes.json").write_text(json.dumps(self.notes, indent=1, ensure_ascii=False), encoding="utf-8")

    # ---------------------------------------------------------------- journal
    def log(self, niveau: str, msg: str, balise: str | None = None):
        """niveau : INFO | WARN | ALERTE | ERREUR. Ajoute une ligne au terminal + au CSV."""
        entree = {"ts": time.time(), "niveau": niveau, "balise": balise, "msg": msg}
        self.journal.append(entree)
        del self.journal[:-JOURNAL_MAX]
        f = self.dossier / "historique.csv"
        neuf = not f.exists()
        with f.open("a", newline="", encoding="utf-8") as fh:
            w = csv.writer(fh, delimiter=";")
            if neuf:
                w.writerow(["heure", "niveau", "balise", "message"])
            w.writerow([time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(entree["ts"])), niveau, balise or "", msg])
        self.envoyer({"t": "log", "d": entree})

    # ---------------------------------------------------------------- balises
    def _nouvelle_balise(self, bid: str) -> dict:
        return {
            "id": bid, "nom": bid, "symbole": "SFGPES---------", "uid_nfc": None,
            "enregistree": False, "lat": None, "lon": None, "pos_figee": False,
            "gps_lat": None, "gps_lon": None, "fix": None, "sats": None,
            "batterie_v": None, "rssi_dbm": None, "snr_db": None,
            "dernier_msg": None, "en_ligne": False, "etat": "hors_ligne",
            "detection": None, "incident": None, "seq": None, "rejets": 0,
        }

    def balise(self, bid: str) -> dict:
        if bid not in self.balises:
            self.balises[bid] = self._nouvelle_balise(bid)
            self.log("WARN", f"Balise {bid} inconnue : scanne son tag NFC pour l'enregistrer", bid)
        return self.balises[bid]

    def _pousser_balise(self, b: dict):
        self.envoyer({"t": "balise", "d": b})

    # ------------------------------------------------- lignes de la passerelle
    def traiter_ligne(self, obj: dict):
        t = obj.get("type")
        p = obj.get("payload", {})
        if t == "lora_frame":
            self._trame(p)
        elif t == "nfc_tag":
            self.nfc(str(p.get("uid", "")).upper())
        elif t == "rack_ack":
            self.log("INFO", f"Passerelle : {p.get('cmd')} {p.get('status')} ({p.get('detail', '')})")
        elif t == "bridge_log":
            niv = {"FATAL": "ERREUR", "WARN": "WARN"}.get(p.get("level"), "INFO")
            self.log(niv, f"Passerelle : {p.get('msg')}")

    def _trame(self, p: dict):
        r = self.decodeur.decoder(p)
        b = self.balise(r["sender"])
        maintenant = time.time()
        if not r["ok"]:
            b["rejets"] += 1
            if r["erreur"] == "REJEU":
                self.log("ERREUR", f"Trame rejouée rejetée (seq {r['seq']} ≤ {r['dernier_seq']}) — rejeu ou balise redémarrée", b["id"])
            else:
                self.log("ERREUR", f"Trame non authentifiée (mauvaise clé ou trame modifiée) seq {r['seq']}", b["id"])
            self._pousser_balise(b)
            return

        d = r["data"]
        b.update(dernier_msg=maintenant, en_ligne=True, seq=r["seq"],
                 rssi_dbm=r["rssi_dbm"], snr_db=r["snr_db"])
        kind = r["kind"]
        cat = TYPES.get(kind, "inconnu")

        if cat == "vie":
            b.update(batterie_v=d.get("battery_v"), fix=d.get("fix"), sats=d.get("sats"))
            if d.get("lat") is not None and d.get("fix") != "FALLBACK":
                b["gps_lat"], b["gps_lon"] = d["lat"], d["lon"]
                if not b["pos_figee"]:
                    b["lat"], b["lon"] = d["lat"], d["lon"]
            if b["etat"] in ("hors_ligne",):
                b["etat"] = "ecoute"
                self.log("INFO", "Balise de nouveau en ligne", b["id"])
            elif b["etat"] not in ("detection", "incident"):
                b["etat"] = "ecoute"
            self.log("INFO", f"Vie · batt {d.get('battery_v')} V · GPS {d.get('fix')} · RSSI {r['rssi_dbm']} dBm", b["id"])

        elif cat == "detection":
            niveau = "ROUGE" if kind == "DETECT_RED" else "ORANGE"
            conf = d.get("confidence")
            b["detection"] = {"niveau": niveau, "confiance": conf, "dbfs": d.get("dbfs", d.get("db")),
                              "rayon_m": rayon_estime(d), "ts": maintenant}
            b["etat"] = "detection"
            txt = f"Drone {'confirmé' if niveau == 'ROUGE' else 'probable'} · confiance {conf}"
            if b["detection"]["dbfs"] is not None:
                txt += f" · {b['detection']['dbfs']} dBFS (~{round(b['detection']['rayon_m'])} m)"
            self.log("ALERTE" if niveau == "ROUGE" else "WARN", txt, b["id"])
            self._fusion()

        elif cat == "incident":
            noms = {"GPS_JAM": "GPS brouillé", "TAMPER": "Balise manipulée / déplacée", "IMPACT": "Choc détecté"}
            b["incident"] = {"type": kind, "ts": maintenant}
            if kind != "GPS_JAM":
                b["etat"] = "incident"
            self.log("ERREUR" if kind in ALARME_KINDS else "WARN", noms[kind], b["id"])

        if kind in ALARME_KINDS:
            self._nouvelle_alerte(b["id"], kind)
        self._pousser_balise(b)

    def _fusion(self):
        """Fusion 2/N : au moins 2 balises en détection dans la même fenêtre de temps."""
        t = time.time()
        actives = [b["id"] for b in self.balises.values()
                   if b["detection"] and t - b["detection"]["ts"] < FUSION_FENETRE_S]
        if len(actives) >= 2:
            # on ne répète pas la même fusion à chaque trame (max 1 ligne / 10 s pour le même groupe)
            cle = tuple(sorted(actives))
            dernier = getattr(self, "_derniere_fusion", (None, 0))
            if cle == dernier[0] and t - dernier[1] < 10:
                return
            self._derniere_fusion = (cle, t)
            self.log("ALERTE", f"FUSION {len(actives)}/{len(self.balises)} : drone confirmé par " + ", ".join(sorted(actives)))
            self.envoyer({"t": "fusion", "d": sorted(actives)})

    # ---------------------------------------------------------------- alertes
    def _nouvelle_alerte(self, bid: str, kind: str):
        # une seule alerte ouverte par balise et par type (pas de spam)
        for a in self.alertes.values():
            if a["balise"] == bid and a["kind"] == kind and not a["acquittee"]:
                a["ts"] = time.time()
                a["nb"] += 1
                self.envoyer({"t": "alerte", "d": a})
                return
        aid = uuid.uuid4().hex[:8]
        a = {"id": aid, "balise": bid, "kind": kind, "ts": time.time(), "nb": 1, "acquittee": False, "par": None}
        self.alertes[aid] = a
        self.envoyer({"t": "alerte", "d": a})

    def acquitter(self, aid: str, operateur: str):
        a = self.alertes.get(aid)
        if not a or a["acquittee"]:
            return False
        a.update(acquittee=True, par=operateur or "?", ts_acq=time.time())
        self.log("INFO", f"Alerte {a['kind']} acquittée par {a['par']}", a["balise"])
        self.envoyer({"t": "alerte", "d": a})
        return True

    # ------------------------------------------------------------------- NFC
    def nfc(self, uid: str):
        if not uid:
            return
        bid = self.associations.get(uid)
        if bid:
            self.log("INFO", f"Tag NFC {uid} scanné : c'est la balise {bid}", bid)
            self.envoyer({"t": "nfc_connu", "d": {"uid": uid, "balise": bid}})
        else:
            self.nfc_en_attente = uid
            self.log("INFO", f"Nouveau tag NFC {uid} : à associer à une balise")
            self.envoyer({"t": "nfc_inconnu", "d": {"uid": uid}})

    def associer(self, uid: str, bid: str, nom: str, symbole: str):
        uid, bid = uid.upper(), bid.upper()
        # un tag = une balise : on retire une éventuelle ancienne association
        for u, x in list(self.associations.items()):
            if x == bid:
                del self.associations[u]
        self.associations[uid] = bid
        b = self.balises.get(bid) or self._nouvelle_balise(bid)
        self.balises[bid] = b
        b.update(uid_nfc=uid, nom=nom or bid, symbole=symbole or b["symbole"], enregistree=True)
        self.nfc_en_attente = None
        self._sauver_balises()
        self.log("INFO", f"Balise {bid} enregistrée (tag {uid}, nom « {b['nom']} »)", bid)
        self._pousser_balise(b)

    def position(self, bid: str, lat, lon, figee: bool):
        """Fige la position (ex. GPS du drone qui a posé la balise) ou revient au GPS de la balise."""
        b = self.balise(bid)
        if figee:
            b.update(lat=float(lat), lon=float(lon), pos_figee=True)
            self.log("INFO", f"Position figée à {float(lat):.6f}, {float(lon):.6f}", bid)
        else:
            b.update(pos_figee=False, lat=b["gps_lat"], lon=b["gps_lon"])
            self.log("INFO", "Position : retour au GPS de la balise", bid)
        self._sauver_balises()
        self._pousser_balise(b)

    def reinit_compteur(self, bid: str):
        self.decodeur.reinitialiser(bid)
        self.log("WARN", "Compteur anti-rejeu réinitialisé (balise redémarrée)", bid)

    # ----------------------------------------------------------------- notes
    def ajouter_note(self, note: dict) -> dict:
        note = {k: note.get(k) for k in ("type", "coords", "sidc", "style", "libelle", "texte", "auteur")}
        note.update(id=uuid.uuid4().hex[:8], ts=time.time())
        self.notes.append(note)
        self._sauver_notes()
        self.log("INFO", f"Marque ajoutée : {note['libelle'] or note['type']} (par {note['auteur'] or '?'})")
        self.envoyer({"t": "notes", "d": self.notes})
        return note

    def supprimer_note(self, nid: str):
        avant = len(self.notes)
        self.notes = [n for n in self.notes if n["id"] != nid]
        if len(self.notes) != avant:
            self._sauver_notes()
            self.envoyer({"t": "notes", "d": self.notes})

    # ----------------------------------------------------------- tic régulier
    def tic(self):
        """Appelé chaque seconde : balises hors ligne, fin des détections."""
        t = time.time()
        for b in self.balises.values():
            change = False
            if b["en_ligne"] and b["dernier_msg"] and t - b["dernier_msg"] > HORS_LIGNE_S:
                b.update(en_ligne=False, etat="hors_ligne")
                self.log("WARN", f"Hors ligne (aucun message depuis {HORS_LIGNE_S} s)", b["id"])
                change = True
            if b["detection"] and t - b["detection"]["ts"] > DETECTION_DUREE_S:
                b["detection"] = None
                if b["etat"] == "detection":
                    b["etat"] = "ecoute" if b["en_ligne"] else "hors_ligne"
                change = True
            if b["etat"] == "incident" and b["incident"] and t - b["incident"]["ts"] > 30:
                b["etat"] = "ecoute" if b["en_ligne"] else "hors_ligne"
                change = True
            if change:
                self._pousser_balise(b)

    def instantane(self) -> dict:
        """Tout l'état d'un coup, pour une page qui vient de s'ouvrir."""
        return {
            "balises": list(self.balises.values()),
            "alertes": [a for a in self.alertes.values() if not a["acquittee"]],
            "journal": self.journal[-400:],
            "notes": self.notes,
            "passerelle": self.passerelle,
            "nfc_en_attente": self.nfc_en_attente,
        }

    def set_passerelle(self, etat: str, detail: str = "", mode: str | None = None):
        self.passerelle.update(etat=etat, detail=detail)
        if mode:
            self.passerelle["mode"] = mode
        self.envoyer({"t": "passerelle", "d": self.passerelle})

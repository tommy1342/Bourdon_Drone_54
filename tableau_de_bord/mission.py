"""
mission.py — Le mode opérationnel (préparation et déploiement des balises).

Pour l'instant le PC central est MUET : il n'envoie rien et n'écoute pas la radio LoRa.
Il gère seulement :
  - la zone de mission (une zone préparée ou des coordonnées),
  - la base des balises disponibles (préremplie dans config/balises_connues.json + ajout au scan NFC),
  - le placement prévu de chaque balise -> coordonnées à donner au pilote du drone,
  - la position GPS réelle une fois posée (saisie pour l'instant), l'écart, et le choix de la position retenue,
  - les marques des soldats et le journal,
  - « Nouvelle mission » : archive tout et repart de zéro.

Tout est sauvegardé dans data/ (exclu de Git).
"""

import copy
import csv
import json
import math
import shutil
import threading
import time
import uuid
from pathlib import Path

ICI = Path(__file__).parent
CONFIG = ICI / "config"


def distance_m(lat1, lon1, lat2, lon2):
    dn = (lat2 - lat1) * 111_320
    de = (lon2 - lon1) * 111_320 * math.cos(math.radians((lat1 + lat2) / 2))
    return math.hypot(dn, de)


class Mission:
    def __init__(self, envoyer=lambda msg: None, dossier: Path = ICI / "data"):
        self.envoyer = envoyer
        self.dossier = Path(dossier)
        self.dossier.mkdir(exist_ok=True)
        self.journal: list[dict] = []
        self.passerelle = {"etat": "absente", "detail": "pas de passerelle (lecteur NFC) branchée"}
        self.telechargement = None
        self.pile = []          # « Retour » : états précédents (placements, notes, base)
        self._charger()

    # --------------------------------------------------------------- fichiers
    def _lire(self, f: Path, defaut):
        try:
            return json.loads(f.read_text(encoding="utf-8"))
        except (FileNotFoundError, json.JSONDecodeError):
            return defaut

    def _ecrire(self, f: Path, data):
        f.write_text(json.dumps(data, indent=1, ensure_ascii=False), encoding="utf-8")

    def _charger(self):
        self.zones = self._lire(CONFIG / "zones.json", [])
        connues = self._lire(CONFIG / "balises_connues.json", [])
        ajoutees = self._lire(self.dossier / "base_ajouts.json", [])
        supprimees = set(self._lire(self.dossier / "base_supprimees.json", []))
        self.base = {b["id"]: b for b in connues if b["id"] not in supprimees}
        for b in ajoutees:
            self.base[b["id"]] = {**self.base.get(b["id"], {}), **b}
        m = self._lire(self.dossier / "mission.json", {})
        self.zone = m.get("zone")
        self.placements = m.get("placements", {})
        self.notes = m.get("notes", [])
        self.debut = m.get("debut", time.time())
        self.journal = self._lire(self.dossier / "journal.json", [])[-1500:]

    def _sauver(self):
        self._ecrire(self.dossier / "mission.json", {"zone": self.zone, "placements": self.placements,
                                                       "notes": self.notes, "debut": self.debut})
        self._ecrire(self.dossier / "journal.json", self.journal[-1500:])

    def _pousser(self):
        self.envoyer({"t": "etat", "d": self.instantane()})

    def instantane(self):
        return {"retour": self.pile[-1]["nom"] if self.pile else None, "zone": self.zone, "zones": self.zones, "base": list(self.base.values()),
                "placements": self.placements, "notes": self.notes, "journal": self.journal[-400:],
                "passerelle": self.passerelle, "telechargement": self.telechargement}

    # ---------------------------------------------------------------- journal
    def log(self, niveau, msg, balise=None):
        e = {"ts": time.time(), "niveau": niveau, "balise": balise, "msg": msg}
        self.journal.append(e)
        self._sauver()
        self.envoyer({"t": "log", "d": e})

    def export_csv(self) -> Path:
        f = self.dossier / "journal_export.csv"
        with f.open("w", newline="", encoding="utf-8-sig") as fh:
            w = csv.writer(fh, delimiter=";")
            w.writerow(["heure", "niveau", "balise", "message"])
            for e in self.journal:
                w.writerow([time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(e["ts"])), e["niveau"], e["balise"] or "", e["msg"]])
        return f

    # ------------------------------------------------------------------ zone
    def choisir_zone(self, nom, lat, lon, rayon, telecharger):
        lat, lon, rayon = float(lat), float(lon), float(rayon or 2000)
        if not (-90 <= lat <= 90 and -180 <= lon <= 180):
            raise ValueError("coordonnées invalides")
        self.zone = {"nom": nom or f"Zone {lat:.4f}, {lon:.4f}", "lat": lat, "lon": lon, "rayon": rayon}
        if not any(abs(z["lat"] - lat) < 1e-6 and abs(z["lon"] - lon) < 1e-6 for z in self.zones):
            self.zones.append(dict(self.zone))
            self._ecrire(CONFIG / "zones.json", self.zones)
        self.log("INFO", f"Zone de mission : {self.zone['nom']} ({lat:.6f}, {lon:.6f}, rayon {rayon:.0f} m)")
        if telecharger:
            threading.Thread(target=self._telecharger, args=(lat, lon, rayon), daemon=True).start()
        self._pousser()

    def _telecharger(self, lat, lon, rayon):
        """Télécharge la carte de la zone en arrière-plan (si internet est disponible)."""
        from telecharger_carte import telecharger
        self.telechargement = {"fait": 0, "total": 1}
        self.envoyer({"t": "telechargement", "d": self.telechargement})

        def progres(i, n):
            self.telechargement = {"fait": i, "total": n}
            self.envoyer({"t": "telechargement", "d": self.telechargement})
        try:
            c = telecharger(lat, lon, rayon, progres)
            niv = "INFO" if c["erreurs"] < c["total"] * 0.2 else "WARN"
            self.log(niv, f"Carte téléchargée : {c['faits']} nouvelles tuiles, {c['erreurs']} erreurs"
                                        + (" (pas d'internet ?)" if niv == "WARN" else ""))
        except Exception as e:
            self.log("WARN", f"Téléchargement de la carte impossible : {e}")
        self.telechargement = None
        self.envoyer({"t": "telechargement", "d": None})

    # ----------------------------------------------------------------- base
    def nfc(self, uid: str):
        uid = uid.upper()
        b = next((x for x in self.base.values() if (x.get("uid_nfc") or "").upper() == uid), None)
        if b:
            self.log("INFO", f"Tag NFC {uid} scanné : balise {b['id']} « {b['nom']} »", b["id"])
            self.envoyer({"t": "nfc_balise", "d": {"id": b["id"], "uid": uid}})
        else:
            self.log("INFO", f"Tag NFC {uid} inconnu : à ajouter à la base")
            self.envoyer({"t": "nfc_nouveau", "d": {"uid": uid}})

    def ajouter_balise(self, bid, nom, uid=None):
        bid = bid.strip().upper()
        if not bid:
            raise ValueError("identifiant vide")
        b = {**self.base.get(bid, {}), "id": bid, "nom": nom or bid}
        if uid:
            # un tag = une balise
            for x in self.base.values():
                if (x.get("uid_nfc") or "").upper() == uid.upper() and x["id"] != bid:
                    x["uid_nfc"] = None
            b["uid_nfc"] = uid.upper()
        self._memoriser(f"ajout de {bid} à la base")
        self.base[bid] = b
        self._sauver_base()
        self.log("INFO", f"Balise {bid} « {b['nom']} » ajoutée à la base" + (f" (tag {uid.upper()})" if uid else ""), bid)
        self._pousser()

    def _sauver_base(self):
        """Base = config/balises_connues.json + ajouts/modifs (data/base_ajouts.json) - suppressions."""
        connues = {b["id"]: b for b in self._lire(CONFIG / "balises_connues.json", [])}
        ajouts = [b for bid, b in self.base.items() if connues.get(bid) != b]
        supprimees = [bid for bid in connues if bid not in self.base]
        self._ecrire(self.dossier / "base_ajouts.json", ajouts)
        self._ecrire(self.dossier / "base_supprimees.json", supprimees)

    def supprimer_balise(self, bid):
        """Erreur de manip (mauvais tag, balise en double...) : retire la balise de la base et de la carte."""
        if bid not in self.base:
            raise ValueError("balise inconnue")
        self._memoriser(f"suppression de {bid}")
        del self.base[bid]
        self.placements.pop(bid, None)
        self._sauver_base()
        self.log("INFO", "Balise supprimée de la base", bid)
        self._pousser()

    # ---------------------------------------------------------------- retour
    def _memoriser(self, nom):
        self.pile.append({"nom": nom, "placements": copy.deepcopy(self.placements),
                          "notes": copy.deepcopy(self.notes), "base": copy.deepcopy(self.base)})
        del self.pile[:-30]

    def annuler(self):
        if not self.pile:
            raise ValueError("rien à annuler")
        e = self.pile.pop()
        self.placements, self.notes, self.base = e["placements"], e["notes"], e["base"]
        self._sauver_base()
        self.log("INFO", f"Retour : « {e['nom']} » annulé")
        self._pousser()
        return e["nom"]

    # ------------------------------------------------------------- placement
    def placer(self, bid, lat, lon):
        if bid not in self.base:
            raise ValueError("balise inconnue")
        self._memoriser(f"placement de {bid}")
        p = self.placements.get(bid, {})
        p.update(lat_prevue=float(lat), lon_prevue=float(lon), ts_prevue=time.time())
        p.setdefault("retenue", "prevue")
        self.placements[bid] = p
        self.log("INFO", f"Position prévue {float(lat):.6f}, {float(lon):.6f} — à transmettre au pilote", bid)
        self._pousser()

    def gps(self, bid, lat, lon):
        """Position GPS envoyée par la balise une fois posée (saisie à la main tant que la radio est muette)."""
        self._memoriser(f"GPS de {bid}")
        p = self.placements.setdefault(bid, {"retenue": "gps"})
        p.update(gps_lat=float(lat), gps_lon=float(lon), ts_gps=time.time())
        txt = f"GPS de la balise : {float(lat):.6f}, {float(lon):.6f}"
        if p.get("lat_prevue") is not None:
            txt += f" — écart {distance_m(p['lat_prevue'], p['lon_prevue'], float(lat), float(lon)):.0f} m avec la position prévue"
        self.log("INFO", txt, bid)
        self._pousser()

    def retenir(self, bid, source):
        p = self.placements.get(bid)
        if not p or source not in ("prevue", "gps"):
            raise ValueError("rien à retenir")
        self._memoriser(f"position retenue de {bid}")
        p["retenue"] = source
        self.log("INFO", "Position retenue : " + ("GPS de la balise (réelle)" if source == "gps" else "position prévue"), bid)
        self._pousser()

    def retirer(self, bid):
        if bid in self.placements:
            self._memoriser(f"retrait de {bid}")
        if self.placements.pop(bid, None) is not None:
            self.log("INFO", "Balise retirée de la carte (retour en stock)", bid)
            self._pousser()

    # ----------------------------------------------------------------- notes
    def ajouter_note(self, note):
        n = {k: note.get(k) for k in ("type", "coords", "sidc", "style", "libelle", "texte", "auteur")}
        n.update(id=uuid.uuid4().hex[:8], ts=time.time())
        self._memoriser(f"marque {n['libelle'] or n['type']}")
        self.notes.append(n)
        self.log("INFO", f"Marque ajoutée : {n['libelle'] or n['type']} (par {n['auteur'] or '?'})")
        self._pousser()

    def supprimer_note(self, nid):
        self._memoriser("suppression d'une marque")
        self.notes = [n for n in self.notes if n["id"] != nid]
        self._sauver()
        self._pousser()

    # -------------------------------------------------------- nouvelle mission
    def nouvelle_mission(self):
        if self.zone or self.placements or self.notes:
            arch = self.dossier / "archives" / time.strftime("%Y-%m-%d_%H-%M-%S")
            arch.mkdir(parents=True, exist_ok=True)
            self.export_csv()
            for f in ("mission.json", "journal.json", "journal_export.csv"):
                if (self.dossier / f).exists():
                    shutil.copy2(self.dossier / f, arch / f)
        self.zone, self.placements, self.notes, self.journal, self.pile = None, {}, [], [], []
        self.debut = time.time()
        self.log("INFO", "Nouvelle mission : carte vide, base de balises conservée")
        self._pousser()

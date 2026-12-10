"""
lora.py — Décodage des trames LoRa reçues par la passerelle (ESP32-S3 + Wio-SX1262).

La passerelle (gateway_arduino.ino) ne déchiffre rien : elle envoie au PC, sur le
port USB, une ligne JSON par trame radio, avec le nonce et le texte chiffré en
base64. Ce fichier :
  1. vérifie et déchiffre la trame (AES-256-GCM, même clé et même AAD que la balise),
  2. rejette les trames rejouées (le compteur `seq` doit toujours augmenter),
  3. renvoie un dictionnaire simple utilisable par le reste du serveur.

Format radio (identique à beacon_sim_arduino.ino) :
  octet 0 : ID émetteur | octets 1..4 : seq | octet 5 : type | 6..17 : nonce | reste : chiffré + tag
Clé : SHA-256("C2-SENTINEL-54RT::DEMO-PSK::v1")   AAD : "<sender>:<seq>:<kind>"
"""

import base64
import hashlib
import json

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

# Clé partagée de démonstration (la même que dans beacon_sim_arduino.ino).
# À changer pour le vrai déploiement : changer la phrase ici ET le tableau KEY[] des balises.
PSK = "C2-SENTINEL-54RT::DEMO-PSK::v1"
CLE = hashlib.sha256(PSK.encode()).digest()

# Types de trames et ce qu'ils veulent dire pour l'opérateur
TYPES = {
    "HEARTBEAT": "vie",          # la balise dit « je suis là » + batterie + GPS
    "DETECT_AMBER": "detection", # drone probable (niveau orange)
    "DETECT_RED": "detection",   # drone confirmé (niveau rouge)
    "GPS_JAM": "incident",       # GPS brouillé
    "TAMPER": "incident",        # balise manipulée / déplacée
    "IMPACT": "incident",        # choc (chute, tir...)
}


class Decodeur:
    """Garde en mémoire le dernier seq accepté de chaque balise (anti-rejeu)."""

    def __init__(self, cle: bytes = CLE):
        self.aes = AESGCM(cle)
        self.dernier_seq: dict[str, int] = {}

    def reinitialiser(self, sender: str):
        """Après un redémarrage de balise, son compteur repart de 0 : on l'oublie."""
        self.dernier_seq.pop(sender, None)

    def decoder(self, payload: dict) -> dict:
        """
        payload = le champ "payload" d'une ligne {"type":"lora_frame", ...} de la passerelle.
        Renvoie {"ok": True, "sender", "seq", "kind", "data", "rssi_dbm", "snr_db"}
        ou {"ok": False, "erreur": "...", ...} si la trame est refusée.
        """
        sender = str(payload.get("sender", "?"))
        seq = int(payload.get("seq", -1))
        kind = str(payload.get("kind", "UNKNOWN"))
        base = {
            "sender": sender, "seq": seq, "kind": kind,
            "rssi_dbm": payload.get("rssi_dbm"), "snr_db": payload.get("snr_db"),
        }

        # 1. Authenticité : si un seul octet a été modifié (ou mauvaise clé), le tag GCM échoue.
        try:
            nonce = base64.b64decode(payload["nonce_b64"])
            chiffre = base64.b64decode(payload["ct_b64"])
            aad = f"{sender}:{seq}:{kind}".encode()
            clair = self.aes.decrypt(nonce, chiffre, aad)
            data = json.loads(clair.decode("utf-8"))
        except (InvalidTag, KeyError, ValueError):
            return {**base, "ok": False, "erreur": "AUTH"}

        # 2. Anti-rejeu : une trame déjà vue (seq <= dernier) est refusée.
        dernier = self.dernier_seq.get(sender)
        if dernier is not None and seq <= dernier:
            return {**base, "ok": False, "erreur": "REJEU", "dernier_seq": dernier}
        self.dernier_seq[sender] = seq

        return {**base, "ok": True, "data": data}


def chiffrer_trame(sender: str, seq: int, kind: str, data: dict, cle: bytes = CLE) -> dict:
    """
    Fabrique exactement ce qu'enverrait la passerelle pour une trame de balise.
    Sert au simulateur et aux tests (même chiffrement que la balise Arduino).
    """
    import os
    nonce = os.urandom(12)
    clair = json.dumps(data, separators=(",", ":")).encode()
    aad = f"{sender}:{seq}:{kind}".encode()
    chiffre = AESGCM(cle).encrypt(nonce, clair, aad)
    return {
        "sender": sender, "seq": seq, "kind": kind,
        "rssi_dbm": None, "snr_db": None, "len": 18 + len(chiffre),
        "nonce_b64": base64.b64encode(nonce).decode(),
        "ct_b64": base64.b64encode(chiffre).decode(),
    }

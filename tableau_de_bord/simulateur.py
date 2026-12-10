"""
simulateur.py — Fausse passerelle LoRa pour développer et faire la démo sans matériel.

Produit EXACTEMENT les mêmes lignes JSON que gateway_arduino.ino, avec de vraies
trames chiffrées AES-GCM (même clé que les balises). Le serveur les traite donc
comme s'il y avait 3 balises sur le terrain :
  - une trame de vie toutes les 4 s par balise (batterie, GPS),
  - un drone qui traverse la zone toutes les ~30 s (orange puis rouge quand il approche),
  - de temps en temps une trame rejouée (test anti-rejeu) et un choc sur B3.
"""

import asyncio
import math
import random
import time

from lora import chiffrer_trame

# Centre du site (Haguenau) — coordonnées données par l'équipe
CENTRE = (48.81262246272025, 7.838759873343537)
M_PAR_DEG_LAT = 111_320
M_PAR_DEG_LON = 111_320 * math.cos(math.radians(CENTRE[0]))


def decaler(lat, lon, est_m, nord_m):
    return lat + nord_m / M_PAR_DEG_LAT, lon + est_m / M_PAR_DEG_LON


def distance_m(a, b):
    dn = (a[0] - b[0]) * M_PAR_DEG_LAT
    de = (a[1] - b[1]) * M_PAR_DEG_LON
    return math.hypot(dn, de)


# Trois balises posées autour du centre (est, nord en mètres)
BALISES = {
    "B1": decaler(*CENTRE, -180, 60),
    "B2": decaler(*CENTRE, 150, 120),
    "B3": decaler(*CENTRE, 40, -170),
}


async def simuler(recevoir_ligne):
    """recevoir_ligne(dict) est appelé pour chaque ligne « reçue de la passerelle »."""
    seq = {b: random.randint(1, 50) for b in BALISES}
    derniere_trame = {}
    recevoir_ligne({"type": "bridge_log", "payload": {"level": "INFO", "msg": "SIMULATION — gateway LoRa 868.0 MHz SF7 BW125 pret"}})

    def envoyer(bid, kind, data):
        seq[bid] += 1
        p = chiffrer_trame(bid, seq[bid], kind, data)
        p["rssi_dbm"] = round(random.uniform(-96, -70), 1)
        p["snr_db"] = round(random.uniform(3, 10), 2)
        p["toa_ms"] = 46.3
        derniere_trame[bid] = p
        recevoir_ligne({"type": "lora_frame", "payload": p})

    debut = time.time()
    prochain_vie = {b: debut + i * 1.3 for i, b in enumerate(BALISES)}
    prochaine_detect = {b: 0.0 for b in BALISES}
    passage_debut = debut + 8
    choc_fait = False
    rejeu_fait_a = debut

    while True:
        t = time.time()

        # 1. trames de vie
        for bid, pos in BALISES.items():
            if t >= prochain_vie[bid]:
                prochain_vie[bid] = t + 4
                jitter = decaler(*pos, random.uniform(-2, 2), random.uniform(-2, 2))
                envoyer(bid, "HEARTBEAT", {
                    "battery_v": round(4.15 - (t - debut) / 7200 - (0.25 if bid == "B3" else 0), 2),
                    "fix": "OK", "lat": round(jitter[0], 6), "lon": round(jitter[1], 6),
                    "sats": random.randint(8, 12), "hdop": 0.8, "state": "SILENT_WATCH", "uplink": "SF7",
                })

        # 2. un drone traverse la zone d'ouest en est (40 s), toutes les 60 s
        cycle = (t - passage_debut) % 60
        if t > passage_debut and cycle < 40:
            avance = cycle / 40
            drone = decaler(*CENTRE, -450 + 900 * avance, 140 - 260 * avance)
            for bid, pos in BALISES.items():
                d = distance_m(drone, pos)
                if d < 260 and t >= prochaine_detect[bid]:
                    prochaine_detect[bid] = t + 1.5
                    dbfs = round(-20 - (d - 30) / 4.25 + random.uniform(-2, 2), 1)
                    kind = "DETECT_RED" if d < 110 else "DETECT_AMBER"
                    conf = round(min(0.98, 0.65 + (260 - d) / 500), 2)
                    envoyer(bid, kind, {"threat": "HOSTILE-01", "confidence": conf,
                                        "level": "RED" if kind == "DETECT_RED" else "AMBER",
                                        "dbfs": dbfs, "disc": "harmoniques rotor"})

        # 3. une trame rejouée toutes les ~45 s (le serveur doit la rejeter)
        if t - rejeu_fait_a > 45 and "B2" in derniere_trame:
            rejeu_fait_a = t
            recevoir_ligne({"type": "lora_frame", "payload": dict(derniere_trame["B2"])})

        # 4. un choc sur B3 une fois, après 75 s
        if not choc_fait and t - debut > 75:
            choc_fait = True
            envoyer("B3", "IMPACT", {"g": 4.2})

        await asyncio.sleep(0.25)

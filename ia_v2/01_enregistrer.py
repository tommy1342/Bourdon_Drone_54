"""
01_enregistrer.py — Étape 1 : enregistre le golden set avec le micro de la balise (INMP441 ou ICS-43434).

La XIAO (firmware 'enregistreur') envoie en continu des paquets de 776 octets :
    'B54A' (repère) + numéro du paquet (4 octets) + 256 échantillons de 3 octets (24 bits).
Ce script les reçoit, vérifie qu'aucun paquet ne manque et écrit un WAV 16 kHz / 24 bits
dans ia_v2/sorties/golden/<micro>/<classe>/ (dossier ignoré par Git : aucun son dans Git).

Exemples :
    python ia_v2/01_enregistrer.py --classe pas_drone --nom test_mains --duree 10
    python ia_v2/01_enregistrer.py --classe drone --nom hp_drone1 --distance 3 --duree 60 --micro ics43434
Pour une séance guidée avec liste à cocher : python ia_v2/01c_session_golden.py
"""
import argparse
import csv
import datetime
import struct
import time
from pathlib import Path

import numpy as np
import serial
import soundfile as sf

# ---------- Bloc 1 : le contrat avec le firmware (doit correspondre à enregistreur.c) ----------
REPERE = b"B54A"
N_ECH = 256                          # échantillons par paquet
TAILLE_PAQUET = 4 + 4 + 3 * N_ECH    # 776 octets
FS = 16000                           # Hz
DOSSIER = Path(__file__).parent / "sorties" / "golden"


# ---------- Bloc 2 : les options de la ligne de commande ----------
def lire_options():
    p = argparse.ArgumentParser(description="Enregistre le golden set depuis la XIAO + INMP441")
    p.add_argument("--port", default="COM13")
    p.add_argument("--classe", required=True, choices=["drone", "pas_drone"])
    p.add_argument("--nom", required=True, help="ex. piece_calme, voix, aspirateur, hp_drone1")
    p.add_argument("--distance", type=float, default=None, help="distance source-micro en mètres")
    p.add_argument("--duree", type=float, default=60, help="durée en secondes")
    p.add_argument("--micro", default="inmp441", choices=["inmp441", "ics43434"], help="micro utilisé")
    return p.parse_args()


# ---------- Bloc 3 : 3 octets -> un nombre entier signé ----------
def decoder_24bits(octets):
    b = np.frombuffer(octets, dtype=np.uint8).reshape(-1, 3).astype(np.int32)
    v = b[:, 0] | (b[:, 1] << 8) | (b[:, 2] << 16)       # recolle les 3 octets (petit d'abord)
    return np.where(v >= 1 << 23, v - (1 << 24), v)       # remet le signe (complément à 2)


# ---------- Bloc 4 : lire le flot USB et découper les paquets ----------
def ouvrir_port(port):
    """Ouvre le port série ; si ça échoue, explique pourquoi et liste les ports disponibles."""
    try:
        return serial.Serial(port, 115200, timeout=1)
    except serial.SerialException as e:
        from serial.tools import list_ports
        dispo = ", ".join(f"{p.device} ({p.description})" for p in list_ports.comports()) or "aucun"
        raise SystemExit(f"\nImpossible d'ouvrir {port}.\n"
                         f" - Si 'introuvable' : la XIAO est débranchée ou a changé de port.\n"
                         f" - Si 'accès refusé' : un autre programme l'utilise (moniteur série, graphique 01b...).\n"
                         f"Ports disponibles : {dispo}\n"
                         f"Relance avec --port COMxx.  (détail : {e})")


def enregistrer(port, duree):
    n_voulu = int(duree * FS / N_ECH)
    morceaux, perdus, dernier = [], 0, None
    tampon = b""
    with ouvrir_port(port) as ser:
        ser.reset_input_buffer()                          # jette les vieux octets en attente
        t0 = t_aff = time.time()
        while len(morceaux) < n_voulu:
            tampon += ser.read(4096)
            if time.time() - t0 > duree + 10:
                raise RuntimeError("Plus de données : la XIAO est-elle branchée et flashée avec 'enregistreur' ?")
            while True:                                   # extrait tous les paquets complets du tampon
                i = tampon.find(REPERE)
                if i < 0:
                    tampon = tampon[-3:]                  # garde un éventuel début de repère
                    break
                if len(tampon) - i < TAILLE_PAQUET:
                    tampon = tampon[i:]                   # paquet incomplet : on attend la suite
                    break
                paquet = tampon[i:i + TAILLE_PAQUET]
                tampon = tampon[i + TAILLE_PAQUET:]
                numero = struct.unpack("<I", paquet[4:8])[0]
                if dernier is not None and numero != dernier + 1:
                    perdus += (numero - dernier - 1) % 2**32
                dernier = numero
                morceaux.append(decoder_24bits(paquet[8:]))
            if time.time() - t_aff >= 1 and morceaux:     # affichage du niveau chaque seconde
                x = morceaux[-1] / 2**23
                db = 20 * np.log10(np.sqrt(np.mean((x - x.mean()) ** 2)) + 1e-12)
                print(f"  {len(morceaux) * N_ECH / FS:4.0f} / {duree:.0f} s | niveau {db:6.1f} dBFS | paquets perdus : {perdus}")
                t_aff = time.time()
    return np.concatenate(morceaux), perdus


# ---------- Bloc 5 : mesurer, écrire le WAV et la fiche CSV ----------
def mesurer(signal):
    """Niveau moyen (dBFS) et pourcentage d'échantillons qui saturent."""
    x = signal / 2**23                                    # 24 bits -> nombres entre -1 et +1
    niveau = 20 * np.log10(np.sqrt(np.mean((x - x.mean()) ** 2)) + 1e-12)
    ecretage = 100 * np.mean(np.abs(x) > 0.99)
    return niveau, ecretage


def avertissements(perdus, niveau, ecretage):
    """Liste des problèmes qui imposent de refaire l'enregistrement."""
    alertes = []
    if perdus > 0:
        alertes.append("des paquets ont été perdus")
    if niveau < -85:
        alertes.append("signal presque nul : vérifie le câblage du micro (SD sur D6, L/R sur GND)")
    if ecretage > 0.1:
        alertes.append("son trop fort, il sature : éloigne la source ou baisse le volume")
    return alertes


def sauver(signal, classe, nom, distance, micro, perdus):
    x = signal / 2**23
    niveau, ecretage = mesurer(signal)
    dossier = DOSSIER / micro / classe
    dossier.mkdir(parents=True, exist_ok=True)
    date = datetime.datetime.now().strftime("%Y%m%d_%H%M%S")
    chemin = dossier / f"{nom}_{date}.wav"
    sf.write(chemin, x, FS, subtype="PCM_24")

    fiche = DOSSIER / "golden.csv"
    nouveau = not fiche.exists()
    with open(fiche, "a", newline="", encoding="utf-8") as h:
        w = csv.writer(h)
        if nouveau:
            w.writerow(["fichier", "micro", "classe", "nom", "distance_m", "duree_s",
                        "paquets_perdus", "niveau_dbfs", "ecretage_pct", "date"])
        w.writerow([chemin.relative_to(DOSSIER).as_posix(), micro, classe, nom, distance,
                    round(len(x) / FS, 2), perdus, round(niveau, 1), round(ecretage, 3), date])
    return chemin


if __name__ == "__main__":
    opts = lire_options()
    print(f"Enregistrement '{opts.nom}' ({opts.classe}, micro {opts.micro}) pendant {opts.duree:.0f} s sur {opts.port}...")
    signal, perdus = enregistrer(opts.port, opts.duree)
    chemin = sauver(signal, opts.classe, opts.nom, opts.distance, opts.micro, perdus)
    niveau, ecretage = mesurer(signal)
    print(f"\nFichier : {chemin}")
    print(f"Durée {len(signal) / FS:.1f} s | niveau moyen {niveau:.1f} dBFS | écrêtage {ecretage:.3f} % | paquets perdus {perdus}")
    for a in avertissements(perdus, niveau, ecretage):
        print(f"ATTENTION : {a} -> refais cet enregistrement.")

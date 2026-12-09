"""
01c_session_golden.py — Séance guidée d'enregistrement du golden set, avec liste à cocher.

La liste des sons à enregistrer est dans ia_v2/golden_checklist.csv (une ligne = un son).
Le script affiche la liste avec des cases [x] / [ ], propose le prochain son à faire,
affiche la consigne, fait un compte à rebours, enregistre en affichant chaque seconde,
puis te demande si tu gardes l'enregistrement. Si oui, la case est cochée dans le CSV.
Il y a une colonne de cases par micro (inmp441, ics43434) : on refera la liste avec l'ICS.

Lancer :  python ia_v2/01c_session_golden.py                 (micro INMP441 par défaut)
          python ia_v2/01c_session_golden.py --micro ics43434
"""
import argparse
import csv
import datetime
import importlib.util
import time
from pathlib import Path

ICI = Path(__file__).parent
LISTE = ICI / "golden_checklist.csv"

# ---------- Bloc 1 : réutiliser les fonctions de 01_enregistrer.py (pas de copie de code) ----------
_spec = importlib.util.spec_from_file_location("enreg", ICI / "01_enregistrer.py")
enreg = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(enreg)


# ---------- Bloc 2 : lire / écrire la liste à cocher ----------
def lire_liste():
    with open(LISTE, newline="", encoding="utf-8") as h:
        return list(csv.DictReader(h))


def ecrire_liste(lignes):
    with open(LISTE, "w", newline="", encoding="utf-8") as h:
        w = csv.DictWriter(h, fieldnames=list(lignes[0].keys()))
        w.writeheader()
        w.writerows(lignes)


def afficher_liste(lignes, micro):
    print(f"\n===== Golden set — micro {micro.upper()} =====")
    for l in lignes:
        case = "[x]" if l[micro] else "[ ]"
        dist = f"{l['distance_m']} m" if l["distance_m"] else "  -  "
        print(f" {case} {l['n']:>2}. {l['classe']:<9} {l['nom']:<16} {dist:>6}  {l['duree_s']:>3} s")
    faits = sum(1 for l in lignes if l[micro])
    print(f" -> {faits} / {len(lignes)} faits\n")


# ---------- Bloc 3 : un enregistrement guidé ----------
def faire(ligne, port, micro):
    duree = float(ligne["duree_s"])
    distance = float(ligne["distance_m"]) if ligne["distance_m"] else None
    print(f"\n>>> {ligne['n']}. {ligne['nom']} ({ligne['classe']}, {duree:.0f} s)")
    print(f"    Consigne : {ligne['consigne']}")
    input("    Prépare-toi, puis appuie sur Entrée pour lancer...")
    for k in (3, 2, 1):
        print(f"    {k}...")
        time.sleep(1)
    print("    ENREGISTREMENT !")
    signal, perdus = enreg.enregistrer(port, duree)
    niveau, ecretage = enreg.mesurer(signal)
    print(f"    Bilan : niveau {niveau:.1f} dBFS | écrêtage {ecretage:.3f} % | paquets perdus {perdus}")
    alertes = enreg.avertissements(perdus, niveau, ecretage)
    for a in alertes:
        print(f"    ATTENTION : {a}")
    if niveau < -85:                                      # micro muet : on ne garde jamais
        print("    Micro muet -> enregistrement refusé. Vérifie les fils puis refais ce numéro.")
        return False
    defaut = "n" if alertes else "o"
    rep = input(f"    Garder cet enregistrement ? (o/n, Entrée = {defaut}) ").strip().lower() or defaut
    if rep != "o":
        print("    Pas gardé : la case reste vide, tu pourras le refaire.")
        return False
    chemin = enreg.sauver(signal, ligne["classe"], ligne["nom"], distance, micro, perdus)
    print(f"    Gardé : {chemin.name}")
    return True


# ---------- Bloc 4 : la boucle de la séance ----------
def main():
    p = argparse.ArgumentParser(description="Séance guidée golden set")
    p.add_argument("--port", default="COM13")
    p.add_argument("--micro", default="inmp441", choices=["inmp441", "ics43434"])
    opts = p.parse_args()

    while True:
        lignes = lire_liste()
        afficher_liste(lignes, opts.micro)
        a_faire = [l for l in lignes if not l[opts.micro]]
        if not a_faire:
            print("Tout est coché, bravo ! Le golden set de ce micro est complet.")
            break
        prochain = a_faire[0]["n"]
        choix = input(f"Numéro à enregistrer (Entrée = {prochain}, q = quitter) : ").strip().lower() or prochain
        if choix == "q":
            break
        ligne = next((l for l in lignes if l["n"] == choix), None)
        if ligne is None:
            print("Numéro inconnu.")
            continue
        if faire(ligne, opts.port, opts.micro):
            ligne[opts.micro] = datetime.date.today().isoformat()   # coche la case (avec la date)
            ecrire_liste(lignes)


if __name__ == "__main__":
    main()

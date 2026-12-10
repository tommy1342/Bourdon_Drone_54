"""
telecharger_carte.py — Télécharge la carte du site pour qu'elle marche SANS internet.

Source : IGN (Géoplateforme), données libres (Licence Ouverte Etalab 2.0, « © IGN »).
  - ortho   : photo satellite/aérienne (JPEG)
  - routes  : calque schématique des routes et chemins (PNG transparent)
  - bati    : calque schématique des bâtiments (PNG transparent)

Les tuiles vont dans static/tuiles/<couche>/<z>/<x>/<y>.<ext>. La page web les
utilise en priorité, et va sur internet seulement pour celles qui manquent.

Exemples :
  python telecharger_carte.py                          # site du hackathon (Haguenau)
  python telecharger_carte.py --lat 48.85 --lon 2.35   # autre site
  python telecharger_carte.py --rayon 3000             # zone plus large (plus long)
"""

import argparse
import math
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

URL = ("https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0"
       "&LAYER={layer}&STYLE=normal&TILEMATRIXSET=PM&FORMAT={fmt}"
       "&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}")

COUCHES = {
    "ortho":  ("ORTHOIMAGERY.ORTHOPHOTOS", "image/jpeg", "jpg"),
    "routes": ("TRANSPORTNETWORKS.ROADS", "image/png", "png"),
    "bati":   ("BUILDINGS.BUILDINGS", "image/png", "png"),
}

# PNG transparent 1x1 (pour les tuiles de calque vides)
VIDE_PNG = bytes.fromhex("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489"
                         "0000000d49444154785e6360606060000000050001196903cf0000000049454e44ae426082")

# zoom -> part du rayon couverte : très large de loin (intro), serrée au zoom max
ZOOMS = {12: 4.0, 13: 2.5, 14: 1.0, 15: 1.0, 16: 1.0, 17: 1.0, 18: 0.6, 19: 0.3}


def tuile(lat, lon, z):
    n = 2 ** z
    x = (lon + 180) / 360 * n
    y = (1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * n
    return int(x), int(y)


def telecharger(lat, lon, rayon, progres=None, zmax=19):
    """Télécharge les tuiles d'une zone. progres(fait, total) est appelé régulièrement (facultatif)."""
    dossier = Path(__file__).parent / "static" / "tuiles"
    dlat = rayon / 111_320
    dlon = rayon / (111_320 * math.cos(math.radians(lat)))
    liste = []
    for z, f in ZOOMS.items():
        if z > zmax:
            continue
        x0, y0 = tuile(lat + dlat * f, lon - dlon * f, z)
        x1, y1 = tuile(lat - dlat * f, lon + dlon * f, z)
        for x in range(x0, x1 + 1):
            for y in range(y0, y1 + 1):
                for nom in COUCHES:
                    liste.append((nom, z, x, y))

    def une_tuile(item):
        nom, z, x, y = item
        layer, fmt, ext = COUCHES[nom]
        f = dossier / nom / str(z) / str(x) / f"{y}.{ext}"
        if f.exists():
            return "deja"
        f.parent.mkdir(parents=True, exist_ok=True)
        try:
            req = urllib.request.Request(URL.format(layer=layer, fmt=fmt, z=z, x=x, y=y),
                                         headers={"User-Agent": "BOURDONS54-C2/1.0"})
            with urllib.request.urlopen(req, timeout=20) as r:
                f.write_bytes(r.read())
            return "faits"
        except urllib.error.HTTPError as e:
            if e.code == 404 and ext == "png":
                f.write_bytes(VIDE_PNG)   # pas de route/bâtiment ici : tuile transparente
                return "faits"
            return f"erreur {nom} {z}/{x}/{y} : {e}"
        except Exception as e:
            return f"erreur {nom} {z}/{x}/{y} : {e}"

    compte = {"faits": 0, "deja": 0, "erreurs": 0, "total": len(liste), "messages": []}
    # 8 téléchargements en parallèle (sinon ~1 tuile/s)
    with ThreadPoolExecutor(max_workers=8) as pool:
        for i, res in enumerate(pool.map(une_tuile, liste), 1):
            if res in ("faits", "deja"):
                compte[res] += 1
            else:
                compte["erreurs"] += 1
                if len(compte["messages"]) < 5:
                    compte["messages"].append(res)
            if progres and (i % 100 == 0 or i == len(liste)):
                progres(i, len(liste))
    compte["taille_mo"] = sum(p.stat().st_size for p in dossier.rglob("*") if p.is_file()) / 1e6
    return compte


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--lat", type=float, default=48.81262246272025)
    p.add_argument("--lon", type=float, default=7.838759873343537)
    p.add_argument("--rayon", type=float, default=2000, help="rayon en mètres (défaut 2000)")
    p.add_argument("--zmax", type=int, default=19, help="zoom max (ex. 16 pour une vue large sans le détail)")
    a = p.parse_args()
    t0 = time.time()
    print(f"Zone {a.lat:.5f}, {a.lon:.5f} (rayon {a.rayon:.0f} m)")
    c = telecharger(a.lat, a.lon, a.rayon, lambda i, n: print(f"  {i}/{n}  ({time.time() - t0:.0f} s)") if i % 500 == 0 or i == n else None, a.zmax)
    for m in c["messages"]:
        print("  " + m)
    print(f"Terminé : {c['faits']} téléchargées, {c['deja']} déjà là, {c['erreurs']} erreurs. Dossier : {c['taille_mo']:.1f} Mo")


if __name__ == "__main__":
    main()

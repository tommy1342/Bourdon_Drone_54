"""
09_export_web.py — Étape 9 : le modèle pour la page Test du site (IA dans le navigateur).

Lit le meilleur DS-CNN (sorties/06_entrainement/meilleur.keras), replie chaque BatchNormalization
dans la convolution qui la précède (poids × γ/√(var+ε), biais = β − moyenne × γ/√(var+ε)),
et écrit un fichier JSON lu par tableau_de_bord/static/ia.js :

  sorties/08_export/modele_web.json      (dans ia_v2/sorties/ : jamais publié sur GitHub)

Le fichier contient aussi une auto-vérification : 4 images de test SYNTHÉTIQUES (bruit tiré au sort,
aucune donnée de la base) et les sorties du modèle Keras. La page refait le calcul au chargement et
affiche l'écart : si le JavaScript ne retombe pas sur les mêmes nombres, elle refuse d'utiliser l'IA.

Lancer (dans le dossier Bourdon_Drone_54) :  python ia_v2/09_export_web.py
"""
import base64
import json
from pathlib import Path

import numpy as np

ICI = Path(__file__).parent
MODELE = ICI / "sorties" / "06_entrainement" / "meilleur.keras"
CONFIG = ICI / "sorties" / "04_features" / "config.json"
EVAL = ICI / "sorties" / "07_evaluation" / "resultats.json"
SORTIE = ICI / "sorties" / "08_export" / "modele_web.json"


def b64(a):
    return base64.b64encode(np.ascontiguousarray(a, dtype=np.float32).tobytes()).decode()


def replier(conv_w, bn):
    """conv sans biais + BN  ->  conv avec biais (dernier axe du noyau = canaux de sortie)."""
    gamma, beta, moy, var = bn.get_weights()
    k = gamma / np.sqrt(var + bn.epsilon)
    return conv_w * k, beta - moy * k


def main():
    import tensorflow as tf
    m = tf.keras.models.load_model(MODELE, compile=False)
    L = tf.keras.layers
    couches, i, ls = [], 0, [l for l in m.layers if not isinstance(l, (L.InputLayer, L.ReLU, L.Dropout))]
    while i < len(ls):
        l = ls[i]
        if isinstance(l, L.DepthwiseConv2D):
            w, b = replier(l.get_weights()[0][:, :, :, 0], ls[i + 1])          # (kh, kw, c)
            couches.append({"type": "dw", "k": list(w.shape[:2]), "pas": l.strides[0], "c": int(w.shape[2]), "w": b64(w), "b": b64(b)})
            i += 2
        elif isinstance(l, L.Conv2D):
            w, b = replier(l.get_weights()[0], ls[i + 1])                       # (kh, kw, cin, cout)
            couches.append({"type": "conv", "k": list(w.shape[:2]), "pas": l.strides[0], "cin": int(w.shape[2]), "cout": int(w.shape[3]), "w": b64(w), "b": b64(b)})
            i += 2
        elif isinstance(l, L.GlobalAveragePooling2D):
            couches.append({"type": "gap"}); i += 1
        elif isinstance(l, L.Dense):
            w, b = l.get_weights()
            couches.append({"type": "dense", "cin": int(w.shape[0]), "w": b64(w[:, 0]), "b": float(b[0])}); i += 1
        else:
            raise SystemExit(f"Couche inattendue : {l.name} ({type(l).__name__})")

    conf = json.loads(CONFIG.read_text(encoding="utf-8"))
    ev = json.loads(EVAL.read_text(encoding="utf-8"))
    rng = np.random.default_rng(54)
    essais = rng.normal(0, 1, (4, 64, 63)).astype(np.float32)
    essais[1] *= 0.3
    essais[2] += np.linspace(-1, 2, 64)[:, None]
    essais[3, 10:14, :] += 2.5                                                   # « harmonique » synthétique
    sorties = m.predict(essais[..., None], verbose=0)[:, 0]

    SORTIE.parent.mkdir(parents=True, exist_ok=True)
    SORTIE.write_text(json.dumps({
        "nom": "ds_cnn_bourdons", "source": MODELE.name, "entree": [64, 63],
        "mu": conf["mu"], "sigma": conf["sigma"],
        "seuil": ev["seuil_choisi"]["seuil"], "vote": [3, 5], "pas_s": 0.5,
        "couches": couches,
        "verification": {"entrees": [b64(e) for e in essais], "sorties": [float(s) for s in sorties]},
    }), encoding="utf-8")
    n = sum(np.prod(w.shape) for w in m.get_weights())
    print(f"{SORTIE}  ({SORTIE.stat().st_size / 1024:.0f} Ko, {len(couches)} couches, {n} paramètres)")
    print("sorties de vérification :", np.round(sorties, 5))


if __name__ == "__main__":
    main()

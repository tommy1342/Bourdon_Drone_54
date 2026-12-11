"""Étape 8 — export du DS-CNN pour la balise : TFLite int8 + modele_cnn.h (TFLite Micro).

  convertir   modèle int8 (entrée et sortie int8), calibré sur des fenêtres du train
  verifier    compare float et int8 sur la validation propre et bruitée (et au seuil choisi à l'étape 7)
  entete      écrit firmware/commun/modele_cnn.h (tableau C + échelles + seuil + liste des opérations)

Chaîne sur la balise : I2S -> mel_features.h (log-mel standardisé) -> quantification
  q = round(x / ENTREE_ECHELLE) + ENTREE_ZERO -> TFLite Micro -> sortie int8 -> comparer à SEUIL_INT8 -> vote 3/5.
"""
import argparse
import json
from pathlib import Path

import numpy as np

ICI = Path(__file__).parent
E4 = ICI / "sorties" / "04_features"
E6 = ICI / "sorties" / "06_entrainement"
E7 = ICI / "sorties" / "07_evaluation"
SORTIE = ICI / "sorties" / "08_export"
SORTIE.mkdir(parents=True, exist_ok=True)
FIRMWARE = ICI.parent / "firmware" / "commun"
CACHE = Path.home() / "cache_ia"
CONF = json.loads((E4 / "config.json").read_text())
MU, SG = CONF["mu"], CONF["sigma"]
TFL = SORTIE / "modele_cnn_int8.tflite"


def norm(x):
    return (x.astype(np.float32) - MU) / SG


def auc(y, p):
    o = np.argsort(p); r = np.empty(len(p)); r[o] = np.arange(1, len(p) + 1)
    n1 = y.sum(); n0 = len(y) - n1
    return float((r[y == 1].sum() - n1 * (n1 + 1) / 2) / (n1 * n0))


def rappel_a_fa(y, p, fa=0.01):
    s = np.quantile(p[y == 0], 1 - fa)
    return float(np.mean(p[y == 1] > s))


def convertir():
    import tensorflow as tf
    m = tf.keras.models.load_model(E6 / "meilleur.keras")
    X = np.load(CACHE / "Xtr.npy", mmap_mode="r"); y = np.load(CACHE / "ytr.npy")
    rng = np.random.default_rng(54)
    idx = np.sort(np.concatenate([rng.choice(np.where(y == c)[0], 300, replace=False) for c in (0, 1)]))
    calib = norm(X[idx])[..., None]

    def rep():
        for i in range(len(calib)):
            yield [calib[i:i + 1]]
    cv = tf.lite.TFLiteConverter.from_keras_model(m)
    cv.optimizations = [tf.lite.Optimize.DEFAULT]
    cv.representative_dataset = rep
    cv.target_spec.supported_ops = [tf.lite.OpsSet.TFLITE_BUILTINS_INT8]
    cv.inference_input_type = tf.int8
    cv.inference_output_type = tf.int8
    TFL.write_bytes(cv.convert())
    print(f"{TFL.name} : {TFL.stat().st_size / 1024:.1f} Ko")


def interp():
    import tensorflow as tf
    it = tf.lite.Interpreter(model_path=str(TFL)); it.allocate_tensors()
    return it


def predire_int8(it, X):
    e, s = it.get_input_details()[0], it.get_output_details()[0]
    se, ze = e["quantization"]; ss, zs = s["quantization"]
    out = np.empty(len(X), np.float32)
    for i in range(0, len(X)):
        q = np.clip(np.round(norm(X[i:i + 1]) / se) + ze, -128, 127).astype(np.int8)[..., None]
        it.set_tensor(e["index"], q); it.invoke()
        out[i] = (it.get_tensor(s["index"]).astype(np.float32)[0, 0] - zs) * ss
    return out


def verifier():
    import tensorflow as tf
    m = tf.keras.models.load_model(E6 / "meilleur.keras")
    it = interp()
    r = {"taille_ko": TFL.stat().st_size / 1024}
    seuil = json.loads((E7 / "resultats.json").read_text())["seuil_choisi"]["seuil"] if (E7 / "resultats.json").exists() else None
    for nom, lib in (("va", "val_propre"), ("vb", "val_bruitee")):
        X = np.load(CACHE / f"X{nom}.npy"); y = np.load(CACHE / f"y{nom}.npy")
        pf = m.predict(norm(X)[..., None], batch_size=512, verbose=0).ravel()
        pq = predire_int8(it, X)
        r[lib] = {"float": {"auc": auc(y, pf), "rappel_1pc_fa": rappel_a_fa(y, pf)},
                  "int8": {"auc": auc(y, pq), "rappel_1pc_fa": rappel_a_fa(y, pq)},
                  "ecart_moyen_proba": float(np.mean(np.abs(pf - pq))), "ecart_max_proba": float(np.max(np.abs(pf - pq)))}
        if seuil is not None:
            r[lib]["meme_decision_au_seuil"] = float(np.mean((pf > seuil) == (pq > seuil)))
    (SORTIE / "verification.json").write_text(json.dumps(r, indent=1))
    print(json.dumps(r, indent=1))


def entete():
    it = interp()
    e, s = it.get_input_details()[0], it.get_output_details()[0]
    se, ze = e["quantization"]; ss, zs = s["quantization"]
    ops = sorted({o["op_name"] for o in it._get_ops_details()} - {"DELEGATE"})   # DELEGATE = accélérateur du PC, pas dans le modèle
    seuil = json.loads((E7 / "resultats.json").read_text())["seuil_choisi"]["seuil"]
    seuil_q = int(np.clip(np.floor(seuil / ss + zs), -128, 127))     # sortie int8 > SEUIL_INT8  <=>  proba > seuil (arrondi prudent)
    octets = TFL.read_bytes()
    lignes = [", ".join(f"0x{b:02x}" for b in octets[i:i + 16]) for i in range(0, len(octets), 16)]
    h = f"""/* modele_cnn.h — généré par ia_v2/08_exporter.py, ne pas modifier à la main.
 * DS-CNN BOURDONS 54 : entrée log-mel 64×63 (réglage B, standardisé par mel_features.h), sortie = proba drone.
 * Taille : {len(octets)} octets. Opérations TFLite Micro à enregistrer : {", ".join(ops)}.
 */
#pragma once
#include <stdint.h>

#define MODELE_ENTREE_BANDES 64
#define MODELE_ENTREE_TRAMES 63
#define MODELE_ENTREE_ECHELLE {se:.9g}f
#define MODELE_ENTREE_ZERO    {ze}
#define MODELE_SORTIE_ECHELLE {ss:.9g}f
#define MODELE_SORTIE_ZERO    {zs}
/* seuil choisi sur la validation (étape 7) : proba {seuil:.4f} */
#define SEUIL_PROBA {seuil:.6f}f
#define SEUIL_INT8  ({seuil_q})
#define VOTE_K 3
#define VOTE_N 5

static inline int8_t modele_quantifier(float x) {{
  float q = x / MODELE_ENTREE_ECHELLE + (float)MODELE_ENTREE_ZERO;
  q = q < -128.f ? -128.f : (q > 127.f ? 127.f : q);
  return (int8_t)(q >= 0 ? q + 0.5f : q - 0.5f);
}}

alignas(16) static const unsigned char modele_cnn[] = {{
  {(","+chr(10)+"  ").join(lignes)}
}};
static const unsigned int modele_cnn_len = {len(octets)};
"""
    FIRMWARE.mkdir(parents=True, exist_ok=True)
    (FIRMWARE / "modele_cnn.h").write_text(h, encoding="utf-8")
    print(f"modele_cnn.h écrit ({len(octets)} octets), opérations : {ops}, seuil int8 {seuil_q}")


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("action", choices=["convertir", "verifier", "entete"])
    a = ap.parse_args()
    {"convertir": convertir, "verifier": verifier, "entete": entete}[a.action]()

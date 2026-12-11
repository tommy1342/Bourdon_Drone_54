"""
04_features.py — Étape 4 : transformer chaque seconde de son en image (spectrogramme log-mel).

Trois sous-étapes (chacune reprend là où elle s'est arrêtée) :
  extraire  : découpe chaque son en fenêtres de 1 s (pas 0,5 s) et calcule l'image (réglage A ou B)
  comparer  : entraîne le même petit CNN sur A et sur B, et compare sur la validation -> on garde le meilleur
  finaliser : moyenne/écart-type sur le train, écrit firmware/commun/mel_tables.h, et VÉRIFIE que le code C
              de la carte (firmware/commun/mel_features.h) donne les mêmes images que Python

  python ia_v2/04_features.py extraire --config B --splits train,val,test,portee
  python ia_v2/04_features.py comparer
  python ia_v2/04_features.py finaliser --config B
"""

import argparse
import json
import subprocess
import sys
import time
from multiprocessing import Pool
from pathlib import Path

import numpy as np
import pandas as pd
import soundfile as sf

ICI = Path(__file__).parent
sys.path.insert(0, str(ICI))
import mel  # noqa: E402

BASE_DEFAUT = r"C:\Users\tommy\OneDrive\Bureau\TRAVAIL\PROJET\Hackathon 54 MILITAIRE\Base_drone_v2"
SORTIE = ICI / "sorties" / "04_features"
FIRMWARE = ICI.parent / "firmware" / "commun"


def lire(chemin):
    x, sr = sf.read(chemin, dtype="float32", always_2d=True)
    assert sr == mel.SR, chemin
    return x.mean(axis=1)


def _images(args):
    chemin, nom = args
    try:
        fen = mel.fenetres(lire(chemin))
    except Exception:
        return None
    return np.stack([mel.logmel(w, nom) for w in fen]).astype(np.float16), np.array([mel.niveau_dbfs(w) for w in fen], np.float32)


# ------------------------------------------------------------------ extraire
def extraire(base, nom, splits):
    SORTIE.mkdir(parents=True, exist_ok=True)
    d = pd.read_csv(ICI / "sorties" / "03_decoupage" / "decoupage.csv")
    for split in splits:
        f = SORTIE / f"{nom}_{split}.npz"
        if f.exists():
            print(f"{f.name} déjà là"); continue
        s = d[d.split == split].reset_index(drop=True)
        t0 = time.time()
        with Pool(4) as pool:
            res = pool.map(_images, [(str(Path(base) / x), nom) for x in s.fichier], chunksize=8)
        X, y, src, grp, fic, niv = [], [], [], [], [], []
        for i, r in enumerate(res):
            if r is None:
                continue
            img, n = r
            X.append(img); niv.append(n)
            k = len(img)
            y += [1 if s.classe[i] in ("drone", "drone_lointain") else 0] * k
            src += [s.source[i]] * k; grp += [s.groupe[i]] * k; fic += [i] * k
        X = np.concatenate(X)
        np.savez(f, X=X, y=np.array(y, np.int8), source=np.array(src), groupe=np.array(grp),
                 fichier_idx=np.array(fic, np.int32), fichiers=s.fichier.values, niveau_dbfs=np.concatenate(niv))
        print(f"{f.name} : {len(X)} images {X.shape[1:]} ({time.time() - t0:.0f} s, drone {np.mean(y):.0%})")


# ------------------------------------------------------------------- comparer
def petit_cnn(forme):
    import tensorflow as tf
    L = tf.keras.layers
    m = tf.keras.Sequential([
        L.Input(forme + (1,)),
        L.Conv2D(16, 3, padding="same", activation="relu"), L.BatchNormalization(), L.MaxPool2D(2),
        L.Conv2D(32, 3, padding="same", activation="relu"), L.BatchNormalization(), L.MaxPool2D(2),
        L.Conv2D(48, 3, padding="same", activation="relu"), L.BatchNormalization(),
        L.GlobalAveragePooling2D(), L.Dropout(0.3), L.Dense(1, activation="sigmoid"),
    ])
    m.compile(optimizer=tf.keras.optimizers.Adam(1e-3), loss="binary_crossentropy", metrics=[tf.keras.metrics.AUC(name="auc")])
    return m


def charger(nom, split, mu=None, sigma=None):
    z = np.load(SORTIE / f"{nom}_{split}.npz", allow_pickle=True)
    X = z["X"].astype(np.float32)
    if mu is None:
        mu, sigma = float(X.mean()), float(X.std())
    return (X - mu) / sigma, z["y"].astype(np.float32), z["source"], mu, sigma


def rappel_a_fa(y, p, fa=0.01):
    """Rappel drone quand le seuil laisse passer au plus `fa` de fausses alarmes sur les pas_drone."""
    seuil = np.quantile(p[y == 0], 1 - fa)
    return float(np.mean(p[y == 1] > seuil)), float(seuil)


def comparer(epoques=8):
    import tensorflow as tf
    tf.random.set_seed(54); np.random.seed(54)
    res_f = SORTIE / "comparaison.json"
    res = json.loads(res_f.read_text()) if res_f.exists() else {}
    for nom in ("A", "B"):
        if nom in res and res[nom].get("fini"):
            continue
        Xtr, ytr, _, mu, sg = charger(nom, "train")
        Xva, yva, sva, _, _ = charger(nom, "val", mu, sg)
        ck = SORTIE / f"cmp_{nom}.keras"
        m = tf.keras.models.load_model(ck) if ck.exists() else petit_cnn(Xtr.shape[1:])
        fait = res.get(nom, {}).get("epoques", 0)
        poids = {0: 0.5 / np.mean(ytr == 0), 1: 0.5 / np.mean(ytr == 1)}
        t0 = time.time()
        while fait < epoques and time.time() - t0 < 90:          # par tranches (limite de temps d'exécution)
            m.fit(Xtr[..., None], ytr, batch_size=128, epochs=1, class_weight=poids, verbose=0, shuffle=True)
            fait += 1; m.save(ck)
            p = m.predict(Xva[..., None], batch_size=512, verbose=0).ravel()
            auc = float(tf.keras.metrics.AUC()(yva, p).numpy()); r1, _ = rappel_a_fa(yva, p)
            res.setdefault(nom, {"historique": []})["historique"].append({"epoque": fait, "auc_val": auc, "rappel_1pc_fa": r1})
            res[nom]["epoques"] = fait
            print(f"{nom} époque {fait} : AUC val {auc:.3f} · rappel à 1 % de fausses alarmes {r1:.1%}")
            res_f.write_text(json.dumps(res, indent=1))
        if fait >= epoques:
            p = m.predict(Xva[..., None], batch_size=512, verbose=0).ravel()
            par_source = {}
            _, seuil = rappel_a_fa(yva, p)
            for s in np.unique(sva):
                k = sva == s
                par_source[str(s)] = {"n": int(k.sum()), "drone": bool(yva[k].mean() > 0.5),
                                      "bien_classes": float(np.mean((p[k] > seuil) == (yva[k] > 0.5)))}
            res[nom].update(fini=True, parametres=int(m.count_params()), par_source=par_source,
                            meilleur_auc=max(h["auc_val"] for h in res[nom]["historique"]),
                            meilleur_rappel=max(h["rappel_1pc_fa"] for h in res[nom]["historique"]))
            res_f.write_text(json.dumps(res, indent=1))
        else:
            print("… pas fini, relancer « comparer » pour continuer"); return
    for nom in ("A", "B"):
        print(nom, "meilleur AUC", round(res[nom]["meilleur_auc"], 4), "meilleur rappel@1%FA", round(res[nom]["meilleur_rappel"], 4))


# ------------------------------------------------------------------ finaliser
def finaliser(nom, base):
    z = np.load(SORTIE / f"{nom}_train.npz", allow_pickle=True)
    X = z["X"].astype(np.float32)
    mu, sigma = float(X.mean()), float(X.std())
    FIRMWARE.mkdir(parents=True, exist_ok=True)
    mel.ecrire_tables_c(nom, FIRMWARE / "mel_tables.h", mu, sigma)
    conf = {"reglage": nom, **mel.CONFIGS[nom], "sr": mel.SR, "hop": mel.HOP, "n_frames": mel.N_FRAMES,
            "norm_rms": mel.NORM_RMS, "top_db": mel.TOP_DB, "mu": mu, "sigma": sigma}
    (SORTIE / "config.json").write_text(json.dumps(conf, indent=1))

    # --- vérification numérique C contre Python ---
    test = SORTIE / "test_c"; test.mkdir(exist_ok=True)
    rng = np.random.default_rng(1)
    t = np.arange(mel.WIN) / mel.SR
    signaux = {
        "sinus_440": 0.3 * np.sin(2 * np.pi * 440 * t),
        "bruit_blanc": 0.05 * rng.standard_normal(mel.WIN),
        "harmoniques_drone": sum(0.1 / k * np.sin(2 * np.pi * 180 * k * t + k) for k in range(1, 12)) + 0.01 * rng.standard_normal(mel.WIN),
        "tres_faible": 1e-4 * rng.standard_normal(mel.WIN),
    }
    d = pd.read_csv(ICI / "sorties" / "03_decoupage" / "decoupage.csv")
    for src in ("batear", "dronenoise", "esc50"):
        f = d[(d.source == src) & (d.split == "test")].fichier.iloc[0]
        signaux[f"vrai_{src}"] = mel.fenetres(lire(str(Path(base) / f)))[0]
    for k, s in signaux.items():
        np.asarray(s, np.float32).tofile(test / f"{k}.f32")
    (test / "test.c").write_text(r'''
#include <stdio.h>
#include <stdlib.h>
#include "mel_features.h"
static float w[MEL_WIN]; static float img[MEL_N_MELS][MEL_N_FRAMES];
int main(int argc, char** argv) {
  FILE* f = fopen(argv[1], "rb"); fread(w, sizeof(float), MEL_WIN, f); fclose(f);
  mel_image(w, img);
  FILE* g = fopen(argv[2], "wb"); fwrite(img, sizeof(float), MEL_N_MELS * MEL_N_FRAMES, g); fclose(g);
  return 0;
}''')
    subprocess.run(["gcc", "-O2", "-std=c99", f"-I{FIRMWARE}", str(test / "test.c"), "-o", str(test / "test_mel"), "-lm"], check=True)
    ecarts = {}
    for k, s in signaux.items():
        subprocess.run([str(test / "test_mel"), str(test / f"{k}.f32"), str(test / f"{k}.c_out")], check=True)
        c = np.fromfile(test / f"{k}.c_out", np.float32).reshape(mel.CONFIGS[nom]["n_mels"], mel.N_FRAMES)
        py = (mel.logmel(np.asarray(s, np.float32), nom) - mu) / sigma
        ecarts[k] = float(np.max(np.abs(c - py)))
    conf["verification_c"] = {"ecart_max_par_signal": ecarts, "ecart_max_db": max(ecarts.values()) * sigma}
    (SORTIE / "config.json").write_text(json.dumps(conf, indent=1))
    for k, v in ecarts.items():
        print(f"  {k:22s} écart max C/Python : {v:.2e} (unités standardisées) = {v * sigma:.4f} dB")
    print(f"mu = {mu:.3f} dB, sigma = {sigma:.3f} dB -> {FIRMWARE / 'mel_tables.h'}")


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("etape", choices=["extraire", "comparer", "finaliser"])
    p.add_argument("--config", default="B", choices=list(mel.CONFIGS))
    p.add_argument("--splits", default="train,val")
    p.add_argument("--base", default=BASE_DEFAUT)
    p.add_argument("--epoques", type=int, default=8)
    a = p.parse_args()
    if a.etape == "extraire":
        extraire(a.base, a.config, a.splits.split(","))
    elif a.etape == "comparer":
        comparer(a.epoques)
    else:
        finaliser(a.config, a.base)

"""
13_entrainer_annotations.py — Étape 13 : réentraîne le DS-CNN sur le golden set en faisant confiance aux annotations.

Différence avec l'étape 10 :
  - toutes les secondes d'un vol annoté comptent comme drone (Tom entend le drone au casque, même faible),
    sauf la première seconde (manipulation) ;
  - des « drones faibles » sont fabriqués : un vol proche et net (étiqueté « drone » par l'étape 11) est mélangé
    dans une écoute sans drone, 0 à 12 dB SOUS le fond dans la bande 0,5–6 kHz. Autant de mélanges
    « sans drone + sans drone » servent de contre-exemples, pour que l'IA n'apprenne pas « mélange = drone » ;
  - rien de ce qui sert au test n'entre dans l'apprentissage, mélanges compris.

Repart du meilleur modèle de l'étape 6. Écrit dans sorties/13_entrainement (rien n'est installé tout seul).
Tout tourne sur le PC : aucun son ne quitte la machine.

Actions :
  preparer   étiquettes + mélanges (reprenable)
  entrainer  avance l'entraînement pendant --budget secondes (relancer jusqu'à « terminé »)
  evaluer    compare ancien (étape 6), affiné v1 (étape 10) et nouveau, avec aussi une règle lente (moyenne sur 10 s)
"""
import argparse
import csv
import json
import time
import wave
from pathlib import Path

import numpy as np

ICI = Path(__file__).parent
GOLDEN = ICI / "sorties" / "golden"
E6 = ICI / "sorties" / "06_entrainement"
E10 = ICI / "sorties" / "10_affinage"
SORTIE = ICI / "sorties" / "13_entrainement"
SORTIE.mkdir(parents=True, exist_ok=True)
CACHE = Path.home() / "cache_ia"
CONF = json.loads((ICI / "sorties" / "04_features" / "config.json").read_text())
MU, SG = CONF["mu"], CONF["sigma"]
ETAT = SORTIE / "etat.json"
MICRO = "ics43434"

EPOQUES = 6
LOT_G, LOT_O = 48, 80
LR = 3e-4
N_MIX = 3000                 # drones faibles fabriqués (autant de contre-exemples / 2)
SNR_DB = (-12.0, 0.0)        # drone sous le fond, mesuré dans la bande 0,5–6 kHz

TEST = {
    "source_1_decollage_5_15_20261212_083639", "parrot_mk3_approche_30_60_20261212_090457",
    "parrot_mk3_approche_30_60_20261212_091331", "sans_drone_20261212_092636",
    "tundra_approche_30_60_20261212_104224", "tundra_stationnaire_15_30_20261212_104624", "sans_drone_20261212_105616",
    "dji_avata_2_approche_15_30_20261212_125134", "dji_avata_2_approche_30_60_20261212_125356", "sans_drone_20261212_125647",
    "source_1_decollage_30_60_20261212_145422",
}


def norm(x):
    return (x.astype(np.float32) - MU) / SG


def lignes():
    return [r for r in csv.DictReader(open(GOLDEN / "golden.csv", encoding="utf-8")) if r["micro"] == MICRO]


def lire_wav(f):
    with wave.open(str(f)) as w:
        return np.frombuffer(w.readframes(w.getnframes()), "<i2").astype(np.float32) / 32768


def rms_bande(w):
    F = np.fft.rfft(w * np.hanning(len(w)))
    f = np.fft.rfftfreq(len(w), 1 / 16000)
    m = (f >= 500) & (f <= 6000)
    return float(np.sqrt(np.mean(np.abs(F[m]) ** 2)) + 1e-12)


# ------------------------------------------------------------------ préparation
def preparer():
    import mel
    verif = {}
    for r in csv.DictReader(open(ICI / "sorties" / "11_verification" / "etiquettes.csv", encoding="utf-8")):
        verif.setdefault(r["enregistrement"], []).append(r["etiquette"])
    X, y, fic, part, src = [], [], [], [], []
    nets, fonds = [], []                                   # fenêtres brutes (1 s) pour les mélanges, apprentissage seulement
    for r in lignes():
        stem = Path(r["fichier"]).stem
        d = np.load(CACHE / "golden_v" / f"{stem}.npz")
        n = len(d["dbfs"]); drone = r["classe"] == "drone"
        lab = np.full(n, 1 if drone else 0, np.int8)
        if drone: lab[:2] = -1                              # première seconde : manipulation
        X.append(d["X"]); y.append(lab); fic += [stem] * n; src += ["reel"] * n
        p = "test" if stem in TEST else "apprentissage"; part += [p] * n
        if p == "apprentissage":
            s = lire_wav(GOLDEN / r["fichier"]); fen = mel.fenetres(s)
            v = verif.get(stem, [])
            for i, w in enumerate(fen):
                if drone and i < len(v) and v[i] == "drone" and i >= 2: nets.append(w)
                elif not drone: fonds.append(w)
    rng = np.random.default_rng(13)
    Xm, ym = [], []
    for k in range(N_MIX + N_MIX // 2):
        b = fonds[rng.integers(len(fonds))]
        if k < N_MIX:
            d = nets[rng.integers(len(nets))]; lab = 1
        else:
            d = fonds[rng.integers(len(fonds))]; lab = 0
        snr = rng.uniform(*SNR_DB)
        mix = b + d * (rms_bande(b) / rms_bande(d)) * 10 ** (snr / 20)
        Xm.append(mel.logmel(mix, "B")); ym.append(lab)
    X = np.concatenate(X + [np.array(Xm, np.float16)]); y = np.concatenate(y + [np.array(ym, np.int8)])
    fic += ["melange"] * len(ym); part += ["apprentissage"] * len(ym); src += ["melange"] * len(ym)
    np.savez(CACHE / "golden_v2.npz", X=X.astype(np.float16), y=y, fichier=np.array(fic), partage=np.array(part), source=np.array(src))
    part = np.array(part); src = np.array(src)
    for p in ("apprentissage", "test"):
        m = (part == p) & (src == "reel")
        print(f"{p:13s} réel : drone {int((y[m] == 1).sum())} · sans drone {int((y[m] == 0).sum())} · ignoré {int((y[m] == -1).sum())}")
    print(f"mélanges : {N_MIX} drones faibles (à partir de {len(nets)} fenêtres nettes) + {N_MIX // 2} contre-exemples, fonds pris dans {len(fonds)} fenêtres sans drone")


# ------------------------------------------------------------------ entraînement
def entrainer(budget):
    import tensorflow as tf
    import importlib.util
    spec = importlib.util.spec_from_file_location("e6", ICI / "06_entrainer.py"); e6 = importlib.util.module_from_spec(spec); spec.loader.exec_module(e6)
    g = np.load(CACHE / "golden_v2.npz")
    m_ = (g["partage"] == "apprentissage") & (g["y"] >= 0)
    Xg, yg = norm(g["X"][m_]), g["y"][m_].astype(np.float32)
    Xo = np.load(CACHE / "Xtr.npy", mmap_mode="r"); yo = np.load(CACHE / "ytr.npy")
    po = np.where(yo == 1, 0.5 / yo.mean(), 0.5 / (1 - yo.mean())); po /= po.sum()
    pg = np.where(yg == 1, 0.5 / yg.mean(), 0.5 / (1 - yg.mean())).astype(np.float32)
    lpe = int(np.ceil(len(yg) / LOT_G)); total = EPOQUES * lpe
    etat = json.loads(ETAT.read_text()) if ETAT.exists() else {"lot": 0, "pertes": []}
    if etat["lot"] >= total:
        print("terminé"); return
    m = tf.keras.models.load_model(SORTIE / "courant.keras" if etat["lot"] else E6 / "meilleur.keras", compile=False)
    opt = tf.keras.optimizers.Adam(tf.keras.optimizers.schedules.CosineDecay(LR, total, alpha=0.05))
    m.compile(optimizer=opt, loss="binary_crossentropy"); opt.iterations.assign(etat["lot"])
    rng = np.random.default_rng(2000 + etat["lot"]); t0 = time.time()
    while etat["lot"] < total and time.time() - t0 < budget:
        ep, k = divmod(etat["lot"], lpe)
        ordre = np.random.default_rng(ep).permutation(len(yg))
        bg = ordre[k * LOT_G:(k + 1) * LOT_G]
        bo = np.sort(rng.choice(len(yo), LOT_O, p=po, replace=False))
        xb = np.concatenate([e6.specaugment(Xg[bg].copy(), rng), e6.specaugment(norm(Xo[bo]), rng)])
        yb = np.concatenate([yg[bg], yo[bo].astype(np.float32)])
        wb = np.concatenate([pg[bg] * 1.5, np.ones(len(bo), np.float32)])
        etat["pertes"].append(float(m.train_on_batch(xb[..., None], yb, sample_weight=wb)))
        etat["lot"] += 1
    m.save(SORTIE / "courant.keras"); ETAT.write_text(json.dumps(etat))
    print(f"lot {etat['lot']}/{total} (époque {etat['lot'] / lpe:.1f}/{EPOQUES}) · perte moyenne des 40 derniers lots {np.mean(etat['pertes'][-40:]):.3f}"
          + (" · terminé" if etat["lot"] >= total else " · relancer pour continuer"))


# ------------------------------------------------------------------ évaluation
def vote(p, s):
    h = p > s
    return np.array([h[max(0, i - 4):i + 1].sum() >= 3 for i in range(len(h))])


def lent(p, s, n=20):
    c = np.convolve(p, np.ones(n) / n, "full")[:len(p)]
    k = min(n - 1, len(p))
    c[:k] = np.cumsum(p)[:k] / np.arange(1, k + 1)          # début : moyenne sur ce qu'on a
    return c > s


def bilan(p, g, mt, s, regle):
    vols, fa, minutes, tps = 0, 0, 0.0, []
    nv = 0
    for f in dict.fromkeys(g["fichier"][mt].tolist()):
        k = mt & (g["fichier"] == f); a = regle(p[k], s)
        if g["y"][k].max() == 1:
            nv += 1; vols += int(a.any()); tps.append(float(a.mean()))
        else:
            fa += int(np.sum(a & ~np.r_[False, a[:-1]])); minutes += k.sum() * 0.5 / 60
    return {"vols_detectes": vols, "vols": nv, "temps_en_alerte_pct": round(100 * float(np.mean(tps)), 1), "fausses_alertes": fa, "minutes_sans_drone": round(minutes, 1)}


def evaluer():
    import tensorflow as tf
    g = np.load(CACHE / "golden_v2.npz"); g = {k: g[k] for k in g.files}
    mt = (g["partage"] == "test")
    Xt = norm(g["X"][mt])[..., None]; gt = {k: v[mt] for k, v in g.items() if k != "X"}; tout = np.ones(mt.sum(), bool)
    Xva, yva = norm(np.load(CACHE / "Xva.npy"))[..., None], np.load(CACHE / "yva.npy")
    rap = {"test": sorted(TEST)}
    print("modèle    seuil | secondes de vol > seuil | règle 3/5 : temps en alerte, vols, fausses alertes | règle lente 10 s (seuil) : temps en alerte, vols, FA | sons publics : fausses images")
    for nom, ch in (("ancien", E6 / "meilleur.keras"), ("v1", E10 / "courant.keras"), ("v2", SORTIE / "courant.keras")):
        m = tf.keras.models.load_model(ch, compile=False)
        pt = m.predict(Xt, batch_size=512, verbose=0).ravel(); pva = m.predict(Xva, batch_size=512, verbose=0).ravel()
        np.save(SORTIE / f"p_test_{nom}.npy", pt)
        neg = np.sort(pva[yva == 0])
        r = {}
        for fa_cible in (0.09, 0.06, 0.03):                # seuil qui donne ce taux de fausses images sur les sons publics
            s = float(neg[int(np.ceil((1 - fa_cible) * len(neg))) - 1] + 1e-6)
            # règle lente : le plus bas seuil (pas de 0,01) sans fausse alerte sur les sans drone d'APPRENTISSAGE (réels)
            mtr = (g["partage"] == "apprentissage") & (g["source"] == "reel") & (g["y"] == 0)
            ptr = m.predict(norm(g["X"][mtr])[..., None], batch_size=512, verbose=0).ravel() if fa_cible == 0.09 else ptr
            ftr = g["fichier"][mtr]
            sl = next((x for x in np.arange(0.05, 0.99, 0.01) if not any(lent(ptr[ftr == f], x).any() for f in set(ftr.tolist()))), 0.99)
            sl = float(min(0.99, sl + 0.03))
            a = bilan(pt, gt, tout, s, vote); b = bilan(pt, gt, tout, sl, lent)
            vol = gt["y"] == 1
            r[f"fa_{int(fa_cible * 100)}pc"] = {"seuil": round(s, 3), "secondes_vol_detectees_pct": round(100 * float(np.mean(pt[vol] > s)), 1), "regle_3_5": a,
                                               "seuil_lent": round(sl, 2), "regle_lente": b}
            print(f"{nom:7s} {s:6.3f} | {100 * np.mean(pt[vol] > s):5.1f} % | {a['temps_en_alerte_pct']:5.1f} %  {a['vols_detectes']}/{a['vols']}  FA {a['fausses_alertes']} sur {a['minutes_sans_drone']} min"
                  f" | ({sl:.2f}) {b['temps_en_alerte_pct']:5.1f} %  {b['vols_detectes']}/{b['vols']}  FA {b['fausses_alertes']} | {100 * np.mean(pva[yva == 0] > s):.1f} %")
        rap[nom] = r
    (SORTIE / "rapport.json").write_text(json.dumps(rap, indent=1, ensure_ascii=False))


if __name__ == "__main__":
    a = argparse.ArgumentParser(); a.add_argument("action", choices=["preparer", "entrainer", "evaluer"]); a.add_argument("--budget", type=float, default=130)
    o = a.parse_args()
    {"preparer": preparer, "entrainer": lambda: entrainer(o.budget), "evaluer": evaluer}[o.action]()

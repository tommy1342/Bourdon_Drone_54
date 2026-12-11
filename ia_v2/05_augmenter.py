"""
05_augmenter.py — Étape 5 : fabriquer des exemples d'entraînement réalistes (TRAIN UNIQUEMENT).

Pourquoi : nos sons de drone sont souvent enregistrés de près, au calme, avec d'autres micros.
Sur le terrain : drone loin, vent, oiseaux, moteurs, et notre micro MEMS. On simule tout ça.

Pour chaque fenêtre de 1 s du TRAIN :
  drone     -> 2 copies : distance simulée (atténuation + perte des aigus), mélangée à un bruit
               de fond du train (rapport signal/bruit tiré entre 0 et +20 dB), puis « micro simulé ».
               DroneAudioSet (enregistré à 25-50 cm) : TOUJOURS éloigné, jamais gardé brut.
  pas_drone -> faux amis (hélico, moteurs, avion, tronçonneuse, insectes, aspirateur...) : 2 copies
               autres bruits : 1 copie sur 3 ; souvent mélangés à un 2e bruit de fond.
  « micro simulé » = coupe des graves (80-200 Hz), pente aléatoire des aigus, souffle du micro,
                     parfois saturation.
Le masquage aléatoire de bandes/temps (SpecAugment) se fera pendant l'entraînement (étape 6).

Aucun son de validation/test n'est utilisé ici (pas de fuite). Résultat :
  ia_v2/sorties/05_augmentation/B_train_aug.npz (+ résumé et figures)

  python ia_v2/05_augmenter.py augmenter   (à relancer jusqu'à « FINI » : travaille par tranches)
  python ia_v2/05_augmenter.py figure      (image avant/après)
  python ia_v2/05_augmenter.py verifier    (le petit CNN de l'étape 4, entraîné AVEC augmentation, jugé sur la validation)
"""

import json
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
SORTIE = ICI / "sorties" / "05_augmentation"
CONF = json.loads((ICI / "sorties" / "04_features" / "config.json").read_text())
NOM = CONF["reglage"]
SR, WIN = mel.SR, mel.WIN
GRAINE = 54
# rapport drone / bruit de fond (dB). Essai 1 : -5..+15 -> harmoniques noyées, l'IA apprenait « bruit = drone »
# (rappel validation 41 % contre 74 % sans augmentation). Essai 2 : 0..+20.
SNR_DRONE = (0.0, 20.0)

FAUX_AMIS = {"helicoptere", "esc50-helicopter", "esc50-engine", "esc50-airplane", "esc50-chainsaw", "esc50-hand_saw",
             "esc50-vacuum_cleaner", "esc50-washing_machine", "esc50-insects", "esc50-train", "esc50-siren",
             "exercise_bike", "dur"}
FONDS = {"rural", "fond", "esc50-wind", "esc50-rain", "esc50-chirping_birds", "esc50-crickets", "esc50-insects",
         "esc50-crow", "esc50-sea_waves", "esc50-thunderstorm", "esc50-water_drops", "esc50-engine", "esc50-airplane",
         "esc50-train", "esc50-hen", "esc50-rooster", "esc50-frog", "esc50-church_bells", "esc50-footsteps",
         "esc50-crackling_fire", "esc50-dog", "esc50-cow", "esc50-sheep", "esc50-car_horn", "esc50-helicopter",
         "running_tap", "helicoptere", "facile"}


# ---------------------------------------------------------------- effets
def filtre(x, gain_f):
    """Filtrage dans le domaine fréquentiel (gain_f : fonction fréquence -> gain linéaire)."""
    X = np.fft.rfft(x)
    f = np.fft.rfftfreq(len(x), 1 / SR)
    return np.fft.irfft(X * gain_f(f), n=len(x)).astype(np.float32)


def eloigner(x, rng, fort=False):
    """Distance simulée : perte des aigus (absorption de l'air) + atténuation."""
    fc = rng.uniform(1500, 4000) if fort else rng.uniform(2500, 8000)
    ordre = rng.choice([1, 2])
    y = filtre(x, lambda f: 1 / np.sqrt(1 + (f / fc) ** (2 * ordre)))
    return y * 10 ** (-rng.uniform(0, 20) / 20), fc


def rms(x):
    return float(np.sqrt(np.mean(np.asarray(x, np.float64) ** 2)) + 1e-12)


def melanger(sig, fond, snr_db):
    return sig + fond * (rms(sig) / rms(fond)) * 10 ** (-snr_db / 20)


def micro(x, rng):
    """Notre micro MEMS : coupe des graves, pente d'aigus, souffle propre, parfois saturation."""
    fh = rng.uniform(80, 200)
    pente = rng.uniform(-3, 3)                      # dB par octave au-dessus d'1 kHz
    def g(f):
        hp = (f / fh) ** 2 / (1 + (f / fh) ** 2)
        tilt = 10 ** (pente * np.log2(np.maximum(f, 1000) / 1000) / 20)
        return hp * tilt
    y = filtre(x, g)
    y = y + rng.standard_normal(len(y)).astype(np.float32) * rms(y) * 10 ** (-rng.uniform(25, 50) / 20)
    if rng.random() < 0.05:                         # saturation (cri, choc)
        y = np.clip(y * rng.uniform(2, 6) / (np.max(np.abs(y)) + 1e-9), -1, 1)
    return y.astype(np.float32), fh, pente


# ------------------------------------------------------------ données
def lire(base, f):
    x, _ = sf.read(str(Path(base) / f), dtype="float32", always_2d=True)
    return x.mean(axis=1)


def preparer_fonds(base, d, rng, n=3000):
    """Réserve de fenêtres de bruit de fond, prises UNIQUEMENT dans le train."""
    t = d[(d.split == "train") & (d.classe == "pas_drone") & d.sous_classe.isin(FONDS)]
    fen = []
    for f in t.sample(frac=1, random_state=GRAINE).fichier:
        for w in mel.fenetres(lire(base, f)):
            if rms(w) > 1e-4:
                fen.append(w)
        if len(fen) >= n:
            break
    return np.stack(fen[:n])


FONDS_MEM = None


def _travail(args):
    i, chemin, classe, sous_classe, source, graine = args
    rng = np.random.default_rng(graine)
    try:
        x, _ = sf.read(chemin, dtype="float32", always_2d=True)
    except Exception:
        return None
    sorties = []
    for w in mel.fenetres(x.mean(axis=1)):
        if classe == "drone":
            n = 2
        elif sous_classe in FAUX_AMIS:
            n = 2
        else:
            n = 1 if rng.random() < 1 / 3 else 0
        for _ in range(n):
            info = {"fichier_idx": i}
            if classe == "drone":
                s, fc = eloigner(w, rng, fort=(source == "droneaudioset"))
                snr = rng.uniform(SNR_DRONE[0], SNR_DRONE[1])
                y = melanger(s, FONDS_MEM[rng.integers(len(FONDS_MEM))], snr)
                info.update(type="drone_eloigne_bruite", snr=snr, coupure_hz=fc)
            else:
                y = w * 10 ** (rng.uniform(-10, 10) / 20)
                if rng.random() < 0.6:
                    snr = rng.uniform(0, 20)
                    y = melanger(y, FONDS_MEM[rng.integers(len(FONDS_MEM))], snr)
                    info.update(type="bruit_plus_fond", snr=snr)
                else:
                    info.update(type="bruit_seul", snr=np.nan)
            y, fh, pente = micro(y, rng)
            info.update(coupe_graves_hz=fh, pente_db_oct=pente)
            sorties.append((mel.logmel(y, NOM).astype(np.float16), 1 if classe == "drone" else 0, info))
    return sorties


def main(base=BASE_DEFAUT, budget_s=140):
    global FONDS_MEM
    SORTIE.mkdir(parents=True, exist_ok=True)
    d = pd.read_csv(ICI / "sorties" / "03_decoupage" / "decoupage.csv")
    tr = d[(d.split == "train") & (d.classe.isin(["drone", "pas_drone"]))].reset_index(drop=True)
    rng = np.random.default_rng(GRAINE)
    f_fonds = SORTIE / "fonds.npy"
    if not f_fonds.exists():
        np.save(f_fonds, preparer_fonds(base, d, rng))
    FONDS_MEM = np.load(f_fonds)

    # par tranches de 200 fichiers (on reprend là où on s'est arrêté)
    t0 = time.time()
    tranches = [tr.iloc[k:k + 200] for k in range(0, len(tr), 200)]
    for n, tr_k in enumerate(tranches):
        f = SORTIE / f"tranche_{n:03d}.npz"
        if f.exists():
            continue
        if time.time() - t0 > budget_s:
            print(f"… {n}/{len(tranches)} tranches faites, relancer pour continuer"); return
        jobs = [(int(i), str(Path(base) / r.fichier), r.classe, r.sous_classe, r.source, GRAINE * 100000 + int(i)) for i, r in tr_k.iterrows()]
        with Pool(4) as pool:
            res = [s for r in pool.map(_travail, jobs, chunksize=4) if r for s in r]
        X = np.stack([r[0] for r in res]); y = np.array([r[1] for r in res], np.int8)
        info = pd.DataFrame([r[2] for r in res])
        np.savez(f, X=X, y=y, fichier_idx=info.fichier_idx.values, type=info.type.values.astype(str),
                 snr=info.snr.values.astype(np.float32), coupe_graves_hz=info.coupe_graves_hz.values.astype(np.float32))
        print(f"tranche {n + 1}/{len(tranches)} : {len(X)} images ({time.time() - t0:.0f} s)")

    # assemblage
    parts = [np.load(SORTIE / f"tranche_{n:03d}.npz", allow_pickle=True) for n in range(len(tranches))]
    X = np.concatenate([p["X"] for p in parts]); y = np.concatenate([p["y"] for p in parts])
    fi = np.concatenate([p["fichier_idx"] for p in parts])
    typ = np.concatenate([p["type"] for p in parts]); snr = np.concatenate([p["snr"] for p in parts])
    np.savez(SORTIE / f"{NOM}_train_aug.npz", X=X, y=y, source=tr.source.values[fi], groupe=tr.groupe.values[fi],
             fichier_idx=fi, fichiers=tr.fichier.values, type=typ, snr=snr)
    for n in range(len(tranches)):
        try:
            (SORTIE / f"tranche_{n:03d}.npz").unlink()      # morceaux intermédiaires (inutiles maintenant)
        except OSError:
            pass
    orig = np.load(ICI / "sorties" / "04_features" / f"{NOM}_train.npz", allow_pickle=True)
    resume = {
        "images_originales_train": int(len(orig["y"])), "images_augmentees": int(len(y)),
        "drone_augmentees": int(y.sum()), "pas_drone_augmentees": int((1 - y).sum()),
        "par_type": pd.Series(typ).value_counts().to_dict(),
        "par_source": pd.Series(tr.source.values[fi]).value_counts().to_dict(),
        "snr_drone_moyen_db": float(np.nanmean(snr[y == 1])),
        "reserve_fonds": int(len(FONDS_MEM)),
    }
    (SORTIE / "resume.json").write_text(json.dumps(resume, indent=1, ensure_ascii=False))
    print("FINI", json.dumps(resume, ensure_ascii=False))




# ------------------------------------------------- figures et vérification
def figure_exemple(base=BASE_DEFAUT):
    """Une seconde de drone : brute, puis éloignée + vent/oiseaux + micro simulé (sources libres uniquement)."""
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    global FONDS_MEM
    FONDS_MEM = np.load(SORTIE / "fonds.npy")
    d = pd.read_csv(ICI / "sorties" / "03_decoupage" / "decoupage.csv")
    rng = np.random.default_rng(7)
    f = d[(d.split == "train") & (d.sous_classe == "dji-mini-3-pro")].fichier.iloc[0]
    fen = mel.fenetres(lire(base, f))
    w = fen[len(fen) // 2]
    s, fc = eloigner(w, rng, fort=True)
    fond = FONDS_MEM[rng.integers(len(FONDS_MEM))]
    etapes = [("1. drone enregistré de près", w), (f"2. éloigné (aigus coupés > {fc:.0f} Hz)", s),
              ("3. + bruit de fond, SNR 0 dB", melanger(s, fond, 0.0)), ("4. + micro MEMS simulé", micro(melanger(s, fond, 0.0), rng)[0])]
    fig, axs = plt.subplots(1, 4, figsize=(14, 3.4))
    for ax, (t, x) in zip(axs, etapes):
        ax.imshow(mel.logmel(x, NOM), origin="lower", aspect="auto", cmap="magma")
        ax.set_title(t, fontsize=9); ax.set_xticks([]); ax.set_yticks([])
    fig.suptitle("Augmentation : le même drone rendu « comme sur le terrain » (image 64 x 63)")
    plt.tight_layout(); plt.savefig(SORTIE / "fig_augmentation.png", dpi=100); plt.close()


def verifier(epoques=5, budget_s=140):
    """Même petit CNN que l'étape 4 : entraîné SANS puis AVEC augmentation, jugé sur la validation."""
    import importlib
    import tensorflow as tf
    e4 = importlib.import_module("04_features")
    tf.random.set_seed(54); np.random.seed(54)
    mu, sg = CONF["mu"], CONF["sigma"]
    o = np.load(ICI / "sorties" / "04_features" / f"{NOM}_train.npz", allow_pickle=True)
    garder = o["source"] != "droneaudioset"          # DroneAudioSet jamais brut (trop proche)
    a = np.load(SORTIE / f"{NOM}_train_aug.npz", allow_pickle=True)
    Xtr = np.concatenate([o["X"][garder], a["X"]]).astype(np.float32); ytr = np.concatenate([o["y"][garder], a["y"]]).astype(np.float32)
    Xtr = (Xtr - mu) / sg
    v = np.load(ICI / "sorties" / "04_features" / f"{NOM}_val.npz", allow_pickle=True)
    Xva = (v["X"].astype(np.float32) - mu) / sg; yva = v["y"].astype(np.float32); sva = v["source"]
    res_f = SORTIE / "verification.json"
    res = json.loads(res_f.read_text()) if res_f.exists() else {"historique": [], "epoques": 0}
    ck = SORTIE / "verif_cnn.keras"
    m = tf.keras.models.load_model(ck) if ck.exists() else e4.petit_cnn(Xtr.shape[1:])
    poids = {0: 0.5 / np.mean(ytr == 0), 1: 0.5 / np.mean(ytr == 1)}
    t0 = time.time()
    while res["epoques"] < epoques and time.time() - t0 < budget_s:
        m.fit(Xtr[..., None], ytr, batch_size=128, epochs=1, class_weight=poids, verbose=0, shuffle=True)
        res["epoques"] += 1; m.save(ck)
        p = m.predict(Xva[..., None], batch_size=512, verbose=0).ravel()
        auc = float(tf.keras.metrics.AUC()(yva, p).numpy()); r1, seuil = e4.rappel_a_fa(yva, p)
        res["historique"].append({"epoque": res["epoques"], "auc_val": auc, "rappel_1pc_fa": r1})
        print(f"avec augmentation, époque {res['epoques']} : AUC val {auc:.3f} · rappel à 1 % FA {r1:.1%}")
        par = {}
        for s in np.unique(sva):
            for cl in (0, 1):
                k = (sva == s) & (yva == cl)
                if k.sum():
                    par[f"{s}|{'drone' if cl else 'pas_drone'}"] = {"n": int(k.sum()), "bien_classes": float(np.mean((p[k] > seuil) == cl))}
        res["par_source"] = par
        res_f.write_text(json.dumps(res, indent=1))
    if res["epoques"] < epoques:
        print("… relancer « verifier » pour continuer")


def _val_bruitee(args):
    """Même recette que le train, mais avec des fonds pris dans la VALIDATION (pas de fuite)."""
    chemin, classe, graine = args
    rng = np.random.default_rng(graine)
    x, _ = sf.read(chemin, dtype="float32", always_2d=True)
    out = []
    for w in mel.fenetres(x.mean(axis=1)):
        if classe == "drone":
            s, _ = eloigner(w, rng)
            y = melanger(s, FONDS_MEM[rng.integers(len(FONDS_MEM))], rng.uniform(SNR_DRONE[0], SNR_DRONE[1]))
        else:
            y = melanger(w, FONDS_MEM[rng.integers(len(FONDS_MEM))], rng.uniform(0, 20)) if rng.random() < 0.6 else w
        out.append(mel.logmel(micro(y, rng)[0], NOM).astype(np.float16))
    return out


def robustesse(base=BASE_DEFAUT):
    """Juge les deux petits CNN (sans / avec augmentation) sur la validation propre ET sur une validation « bruitée »."""
    import importlib
    import tensorflow as tf
    global FONDS_MEM
    e4 = importlib.import_module("04_features")
    d = pd.read_csv(ICI / "sorties" / "03_decoupage" / "decoupage.csv")
    f_vb = SORTIE / f"{NOM}_val_bruitee.npz"
    if not f_vb.exists():
        v = d[(d.split == "val") & d.classe.isin(["drone", "pas_drone"])].reset_index(drop=True)
        dv = d.copy(); dv.loc[dv.split == "val", "split"] = "train_tmp"; dv.loc[dv.split == "train", "split"] = "x"
        dv.loc[dv.split == "train_tmp", "split"] = "train"
        FONDS_MEM = preparer_fonds(base, dv, np.random.default_rng(99), n=800)
        with Pool(4) as pool:
            res = pool.map(_val_bruitee, [(str(Path(base) / r.fichier), r.classe, 777 + i) for i, r in v.iterrows()], chunksize=4)
        X = np.concatenate([np.stack(r) for r in res]); y = np.concatenate([[1 if v.classe[i] == "drone" else 0] * len(r) for i, r in enumerate(res)])
        src = np.concatenate([[v.source[i]] * len(r) for i, r in enumerate(res)])
        np.savez(f_vb, X=X, y=y.astype(np.int8), source=src)
    mu, sg = CONF["mu"], CONF["sigma"]
    jeux = {"val_propre": np.load(ICI / "sorties" / "04_features" / f"{NOM}_val.npz", allow_pickle=True),
            "val_bruitee": np.load(f_vb, allow_pickle=True)}
    modeles = {"sans_augmentation": ICI / "sorties" / "04_features" / f"cmp_{NOM}.keras", "avec_augmentation": SORTIE / "verif_cnn.keras"}
    out = {}
    for mn, mp in modeles.items():
        m = tf.keras.models.load_model(mp)
        for jn, j in jeux.items():
            X = (j["X"].astype(np.float32) - mu) / sg; y = j["y"].astype(np.float32)
            p = m.predict(X[..., None], batch_size=512, verbose=0).ravel()
            auc = float(tf.keras.metrics.AUC()(y, p).numpy()); r1, _ = e4.rappel_a_fa(y, p)
            out[f"{mn}|{jn}"] = {"auc": auc, "rappel_1pc_fa": r1}
            print(f"{mn:18s} sur {jn:11s} : AUC {auc:.3f} · rappel à 1 % FA {r1:.1%}")
    (SORTIE / "robustesse.json").write_text(json.dumps(out, indent=1))


if __name__ == "__main__":
    # python ia_v2/05_augmenter.py [augmenter|figure|verifier] [--base CHEMIN]
    action = sys.argv[1] if len(sys.argv) > 1 and sys.argv[1] in ("augmenter", "figure", "verifier", "robustesse") else "augmenter"
    base = sys.argv[sys.argv.index("--base") + 1] if "--base" in sys.argv else BASE_DEFAUT
    if action == "augmenter":
        main(base)
    elif action == "figure":
        figure_exemple(base)
    elif action == "verifier":
        verifier()
    else:
        robustesse(base)

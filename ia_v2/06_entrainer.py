"""Étape 6 — entraîne le DS-CNN de la balise, par tranches reprenables.

Données : train d'origine SANS DroneAudioSet brut + train augmenté (étape 5).
Jugé à chaque époque sur la validation propre ET la validation bruitée.

Actions :
  preparer            copie compacte des données (cache local, float16)
  vitesse             taille du modèle et temps par époque estimé
  entrainer           avance l'entraînement pendant --budget secondes (relancer jusqu'à la fin)
  resume              affiche l'historique
"""
import argparse
import json
import time
from pathlib import Path

import numpy as np

ICI = Path(__file__).parent
E4 = ICI / "sorties" / "04_features"
E5 = ICI / "sorties" / "05_augmentation"
SORTIE = ICI / "sorties" / "06_entrainement"
SORTIE.mkdir(parents=True, exist_ok=True)
CACHE = Path.home() / "cache_ia"
CACHE.mkdir(exist_ok=True)
CONF = json.loads((E4 / "config.json").read_text())
MU, SG = CONF["mu"], CONF["sigma"]

EPOQUES = 16
LOT = 128
LARGEUR, BLOCS = 64, 4
ETAT = SORTIE / "etat.json"


# ------------------------------------------------------------------ données
def preparer():
    o = np.load(E4 / "B_train.npz", allow_pickle=True)
    garder = o["source"] != "droneaudioset"          # DroneAudioSet jamais brut (sessions trop proches)
    a = np.load(E5 / "B_train_aug.npz", allow_pickle=True)
    X = np.concatenate([o["X"][garder], a["X"]]).astype(np.float16)
    y = np.concatenate([o["y"][garder], a["y"]]).astype(np.uint8)
    np.save(CACHE / "Xtr.npy", X); np.save(CACHE / "ytr.npy", y)
    for nom, f in (("va", E4 / "B_val.npz"), ("vb", E5 / "B_val_bruitee.npz")):
        z = np.load(f, allow_pickle=True)
        np.save(CACHE / f"X{nom}.npy", z["X"].astype(np.float16))
        np.save(CACHE / f"y{nom}.npy", z["y"].astype(np.uint8))
        np.save(CACHE / f"s{nom}.npy", z["source"].astype(str))
    print(f"train {len(y)} images (drone {int(y.sum())}, pas_drone {int((y == 0).sum())})")


def norm(x):
    return (x.astype(np.float32) - MU) / SG


def specaugment(xb, rng):
    """Masque une bande de fréquences et un morceau de temps (le modèle apprend à ne pas dépendre d'un seul détail)."""
    n, F, T = xb.shape
    for i in range(n):
        if rng.random() < 0.8:
            f = rng.integers(0, 9); f0 = rng.integers(0, F - f + 1); xb[i, f0:f0 + f, :] = 0.0
            t = rng.integers(0, 11); t0 = rng.integers(0, T - t + 1); xb[i, :, t0:t0 + t] = 0.0
    return xb


# ------------------------------------------------------------------ modèle
def ds_cnn(largeur=LARGEUR, blocs=BLOCS, pas_total=1000):
    """DS-CNN (Hello Edge, ARM 2017) : 1 conv classique puis des blocs « depthwise + pointwise »."""
    import tensorflow as tf
    L = tf.keras.layers
    e = L.Input((64, 63, 1))
    x = L.Conv2D(largeur, (5, 3), strides=2, padding="same", use_bias=False)(e)
    x = L.ReLU()(L.BatchNormalization()(x))
    for i in range(blocs):
        x = L.DepthwiseConv2D(3, strides=2 if i == 1 else 1, padding="same", use_bias=False)(x)
        x = L.ReLU()(L.BatchNormalization()(x))
        x = L.Conv2D(largeur, 1, use_bias=False)(x)
        x = L.ReLU()(L.BatchNormalization()(x))
    x = L.GlobalAveragePooling2D()(x)
    x = L.Dropout(0.3)(x)
    s = L.Dense(1, activation="sigmoid")(x)
    m = tf.keras.Model(e, s, name="ds_cnn_bourdons")
    lr = tf.keras.optimizers.schedules.CosineDecay(2e-4, pas_total, warmup_target=2e-3, warmup_steps=pas_total // 20)
    m.compile(optimizer=tf.keras.optimizers.Adam(lr), loss="binary_crossentropy")
    return m


def macs(m):
    import tensorflow as tf
    tot = 0
    for l in m.layers:
        if isinstance(l, tf.keras.layers.DepthwiseConv2D):
            _, h, w, c = l.output.shape; tot += h * w * c * 9
        elif isinstance(l, tf.keras.layers.Conv2D):
            _, h, w, c = l.output.shape; k = l.kernel_size; tot += h * w * c * k[0] * k[1] * l.input.shape[-1]
    return tot


# ------------------------------------------------------------------ mesures
def auc(y, p):
    o = np.argsort(p); r = np.empty(len(p)); r[o] = np.arange(1, len(p) + 1)
    n1 = y.sum(); n0 = len(y) - n1
    return float((r[y == 1].sum() - n1 * (n1 + 1) / 2) / (n1 * n0))


def rappel_a_fa(y, p, fa=0.01):
    seuil = np.quantile(p[y == 0], 1 - fa)
    return float(np.mean(p[y == 1] > seuil)), float(seuil)


def evaluer(m, nom):
    X = np.load(CACHE / f"X{nom}.npy"); y = np.load(CACHE / f"y{nom}.npy")
    p = m.predict(norm(X)[..., None], batch_size=512, verbose=0).ravel()
    r1, s1 = rappel_a_fa(y, p, 0.01); r5, _ = rappel_a_fa(y, p, 0.05)
    return {"auc": auc(y, p), "rappel_1pc_fa": r1, "rappel_5pc_fa": r5, "seuil_1pc": s1}, p


# ------------------------------------------------------------------ entraînement
def entrainer(budget):
    import tensorflow as tf
    t0 = time.time()
    X = np.load(CACHE / "Xtr.npy"); y = np.load(CACHE / "ytr.npy")
    n = len(y); pas_epoque = n // LOT; pas_total = pas_epoque * EPOQUES
    poids = np.where(y == 1, 0.5 / y.mean(), 0.5 / (1 - y.mean())).astype(np.float32)
    etat = json.loads(ETAT.read_text()) if ETAT.exists() else {"pas": 0, "appels": 0, "historique": [], "meilleur": None}
    ck = SORTIE / "courant.keras"
    m = tf.keras.models.load_model(ck) if ck.exists() else ds_cnn(pas_total=pas_total)
    etat["appels"] += 1
    rng = np.random.default_rng(54 + etat["appels"])
    epoque = etat["pas"] // pas_epoque
    ordre = np.random.default_rng(1000 + epoque).permutation(n)       # même ordre pour toute l'époque
    pertes = []
    while etat["pas"] < pas_total and time.time() - t0 < budget:
        k = etat["pas"] % pas_epoque
        b = np.sort(ordre[k * LOT:(k + 1) * LOT])
        xb = specaugment(norm(X[b]), rng)
        pertes.append(float(m.train_on_batch(xb[..., None], y[b].astype(np.float32), sample_weight=poids[b])))
        etat["pas"] += 1
        if etat["pas"] % pas_epoque == 0:                       # fin d'époque : on juge
            ep = etat["pas"] // pas_epoque
            m.save(ck)
            propre, _ = evaluer(m, "va"); bruitee, _ = evaluer(m, "vb")
            score = 0.5 * (propre["rappel_1pc_fa"] + bruitee["rappel_1pc_fa"])
            etat["historique"].append({"epoque": ep, "perte": float(np.mean(pertes[-pas_epoque:])),
                                       "propre": propre, "bruitee": bruitee, "score": score})
            if etat["meilleur"] is None or score > etat["meilleur"]["score"]:
                etat["meilleur"] = {"epoque": ep, "score": score}
                m.save(SORTIE / "meilleur.keras")
            print(f"époque {ep}/{EPOQUES} · perte {etat['historique'][-1]['perte']:.3f} · propre AUC {propre['auc']:.3f} "
                  f"rappel@1%FA {propre['rappel_1pc_fa']:.1%} · bruitée AUC {bruitee['auc']:.3f} rappel@1%FA {bruitee['rappel_1pc_fa']:.1%}", flush=True)
            ordre = np.random.default_rng(1000 + ep).permutation(n)
            ETAT.write_text(json.dumps(etat, indent=1))
    m.save(ck)
    ETAT.write_text(json.dumps(etat, indent=1))
    ep_f = etat["pas"] / pas_epoque
    print(f"pas {etat['pas']}/{pas_total} (époque {ep_f:.2f}/{EPOQUES}) · perte récente {np.mean(pertes[-50:]) if pertes else float('nan'):.3f}"
          + (" · FINI" if etat["pas"] >= pas_total else " · relancer pour continuer"), flush=True)


def vitesse():
    import tensorflow as tf
    m = ds_cnn()
    print(f"paramètres {m.count_params()} · ~{m.count_params()/1024:.1f} Ko en int8 · {macs(m)/1e6:.1f} M MAC par image")
    xb = np.random.randn(LOT, 64, 63, 1).astype(np.float32); yb = (np.random.rand(LOT) > 0.5).astype(np.float32)
    m.train_on_batch(xb, yb)
    t = time.time()
    for _ in range(20):
        m.train_on_batch(xb, yb)
    dt = (time.time() - t) / 20
    n = len(np.load(CACHE / "ytr.npy"))
    print(f"{dt*1000:.0f} ms par lot de {LOT} · {n // LOT} lots par époque · ~{dt * (n // LOT):.0f} s par époque")


# ------------------------------------------------------------------ rapport
def rapport():
    """Figure de l'étape 6 : courbes par époque + meilleur modèle par source (val propre et bruitée)."""
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    import tensorflow as tf
    etat = json.loads(ETAT.read_text())
    h = etat["historique"]
    m = tf.keras.models.load_model(SORTIE / "meilleur.keras")
    res = {"meilleure_epoque": etat["meilleur"]["epoque"], "parametres": int(m.count_params()), "mac_par_image": int(macs(m))}
    par = {}
    for nom, lib in (("va", "propre"), ("vb", "bruitee")):
        r, p = evaluer(m, nom)
        res[lib] = r
        y = np.load(CACHE / f"y{nom}.npy"); src = np.load(CACHE / f"s{nom}.npy")
        for s_ in np.unique(src):
            for cl in (0, 1):
                k = (src == s_) & (y == cl)
                if k.sum() >= 20:
                    par.setdefault(lib, {})[f"{s_}|{'drone' if cl else 'pas_drone'}"] = {"n": int(k.sum()), "bien_classes": float(np.mean((p[k] > r["seuil_1pc"]) == cl))}
    res["par_source"] = par
    (SORTIE / "rapport.json").write_text(json.dumps(res, indent=1))
    ref = json.loads((E5 / "robustesse.json").read_text())
    ep = [x["epoque"] for x in h]
    fig, ax = plt.subplots(1, 3, figsize=(16, 4.6))
    for k, coul, lib in (("propre", "#2b6cb0", "validation propre"), ("bruitee", "#c53030", "validation bruitée")):
        ax[0].plot(ep, [x[k]["auc"] for x in h], "o-", color=coul, label=lib)
        ax[1].plot(ep, [100 * x[k]["rappel_1pc_fa"] for x in h], "o-", color=coul, label=lib)
    ax[0].axhline(ref["avec_augmentation|val_propre"]["auc"], color="#2b6cb0", ls=":", lw=1, label="petit CNN étape 5 (propre)")
    ax[0].axhline(ref["avec_augmentation|val_bruitee"]["auc"], color="#c53030", ls=":", lw=1, label="petit CNN étape 5 (bruitée)")
    ax[1].axhline(100 * ref["avec_augmentation|val_propre"]["rappel_1pc_fa"], color="#2b6cb0", ls=":", lw=1)
    ax[1].axhline(100 * ref["avec_augmentation|val_bruitee"]["rappel_1pc_fa"], color="#c53030", ls=":", lw=1)
    for a in ax[:2]:
        a.axvline(res["meilleure_epoque"], color="#555", ls="--", lw=1); a.set_xlabel("époque"); a.grid(alpha=.3)
    ax[0].set_title("AUC (1 = parfait)"); ax[0].legend(fontsize=8)
    ax[1].set_title("Drones détectés à 1 % de fausses alarmes (%)"); ax[1].legend(fontsize=8)
    # par source (validation bruitée), sans détailler Al-Emadi (autorisation limitée)
    d = {k: v for k, v in par.get("bruitee", {}).items() if not k.startswith("alemadi")}
    noms = sorted(d, key=lambda k: d[k]["bien_classes"])
    ax[2].barh(range(len(noms)), [100 * d[k]["bien_classes"] for k in noms], color=["#c53030" if k.endswith("|drone") else "#2f855a" for k in noms])
    ax[2].set_yticks(range(len(noms))); ax[2].set_yticklabels([f"{k} ({d[k]['n']})" for k in noms], fontsize=7.5)
    ax[2].set_xlim(0, 100); ax[2].set_title("Bien classés par source, val bruitée (%)\nrouge = drone, vert = pas drone"); ax[2].grid(alpha=.3, axis="x")
    fig.suptitle(f"Étape 6 — DS-CNN {res['parametres']} paramètres · meilleure époque {res['meilleure_epoque']}", fontsize=12)
    fig.tight_layout(); fig.savefig(SORTIE / "fig_entrainement.png", dpi=110)
    print(json.dumps({k: v for k, v in res.items() if k != "par_source"}, indent=1))


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("action", choices=["preparer", "vitesse", "entrainer", "resume", "rapport"])
    ap.add_argument("--budget", type=float, default=140)
    a = ap.parse_args()
    if a.action == "preparer":
        preparer()
    elif a.action == "vitesse":
        vitesse()
    elif a.action == "entrainer":
        entrainer(a.budget)
    elif a.action == "rapport":
        rapport()
    else:
        print(json.dumps(json.loads(ETAT.read_text()), indent=1))

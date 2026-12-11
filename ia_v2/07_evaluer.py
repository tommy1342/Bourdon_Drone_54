"""Étape 7 — évaluation du DS-CNN : seuil, vote 3/5, plan B (SVM), puis test UNE seule fois.

Actions (dans l'ordre) :
  seuil    choisit le seuil sur la VALIDATION (fenêtres + vote 3 sur 5 par enregistrement)
  svm      plan B : SVM linéaire sur des statistiques du log-mel (même découpage), jugé sur la validation
  test     applique le seuil choisi au TEST et à la PORTÉE — une seule fois (refuse de recommencer)
  figure   figure récapitulative

Le vote : la balise découpe le son en fenêtres de 1 s toutes les 0,5 s ; elle alerte quand au moins
3 des 5 dernières fenêtres dépassent le seuil (≈ 2,5 s de son).
"""
import argparse
import json
from pathlib import Path

import numpy as np

ICI = Path(__file__).parent
E4 = ICI / "sorties" / "04_features"
E5 = ICI / "sorties" / "05_augmentation"
E6 = ICI / "sorties" / "06_entrainement"
SORTIE = ICI / "sorties" / "07_evaluation"
SORTIE.mkdir(parents=True, exist_ok=True)
CACHE = Path.home() / "cache_ia"
CONF = json.loads((E4 / "config.json").read_text())
MU, SG = CONF["mu"], CONF["sigma"]
PAS_S = 0.5                      # une fenêtre toutes les 0,5 s
VOTE_K, VOTE_N = 3, 5
RES = SORTIE / "resultats.json"


def lire_res():
    return json.loads(RES.read_text()) if RES.exists() else {}


def ecrire_res(r):
    RES.write_text(json.dumps(r, indent=1, ensure_ascii=False))


def norm(x):
    return (x.astype(np.float32) - MU) / SG


def auc(y, p):
    o = np.argsort(p); r = np.empty(len(p)); r[o] = np.arange(1, len(p) + 1)
    n1 = y.sum(); n0 = len(y) - n1
    return float((r[y == 1].sum() - n1 * (n1 + 1) / 2) / (n1 * n0))


def rappel_a_fa(y, p, fa):
    s = float(np.quantile(p[y == 0], 1 - fa))
    return float(np.mean(p[y == 1] > s)), s


def predire(X):
    import tensorflow as tf
    m = tf.keras.models.load_model(E6 / "meilleur.keras")
    return m.predict(norm(X)[..., None], batch_size=512, verbose=0).ravel()


def charger(split):
    z = np.load(E4 / f"B_{split}.npz", allow_pickle=True)
    return z["X"], z["y"].astype(np.uint8), z["source"].astype(str), z["fichier_idx"]


# ------------------------------------------------------------------ vote 3 sur 5
def vote(p, fichier, seuil):
    """Alarme par fenêtre après vote (≥ K des N dernières fenêtres du MÊME enregistrement au-dessus du seuil)."""
    a = np.zeros(len(p), bool)
    deb = 0
    for i in range(1, len(p) + 1):
        if i == len(p) or fichier[i] != fichier[deb]:
            h = (p[deb:i] > seuil).astype(int)
            c = np.convolve(h, np.ones(VOTE_N, int))[:len(h)]      # somme glissante sur les N dernières
            a[deb:i] = c >= VOTE_K
            deb = i
    return a


def mesures_vote(p, y, fichier, seuil):
    a = vote(p, fichier, seuil)
    # fausses alertes : nombre de DÉBUTS d'alerte sur le son sans drone, ramené à l'heure
    neg = y == 0
    debuts = 0
    for f in np.unique(fichier[neg]):
        k = np.where((fichier == f) & neg)[0]
        aa = a[k]
        debuts += int(aa[0]) + int(np.sum(aa[1:] & ~aa[:-1]))
    heures = neg.sum() * PAS_S / 3600
    # enregistrements de drone : détecté ? au bout de combien de temps ?
    # seuls les enregistrements d'au moins N fenêtres (≈ 3 s) peuvent déclencher un vote K/N
    det, delais = 0, []
    tous = np.unique(fichier[y == 1])
    fichiers_drone = [f for f in tous if np.sum(fichier == f) >= VOTE_N]
    for f in fichiers_drone:
        k = np.where(fichier == f)[0]
        hit = np.where(a[k])[0]
        if hit.size:
            det += 1; delais.append((hit[0] + 1) * PAS_S + 0.5)
    return {"seuil": float(seuil), "fenetres_drone_en_alerte": float(a[y == 1].mean()), "fenetres_sans_drone_en_alerte": float(a[neg].mean()),
            "fausses_alertes_par_heure": debuts / max(heures, 1e-9), "heures_sans_drone": heures,
            "enregistrements_drone_detectes": det / max(1, len(fichiers_drone)), "n_enregistrements_drone": int(len(fichiers_drone)),
            "enregistrements_trop_courts_exclus": int(len(tous) - len(fichiers_drone)),
            "delai_median_s": float(np.median(delais)) if delais else None}


def seuil_cmd():
    X, y, src, fic = charger("val")
    p = predire(X)
    np.save(SORTIE / "p_val.npy", p)
    r = lire_res()
    r["val_fenetres"] = {"auc": auc(y, p)}
    for fa in (0.005, 0.01, 0.02, 0.05):
        r["val_fenetres"][f"rappel_{fa:g}_fa"], _ = rappel_a_fa(y, p, fa)
    # balayage du seuil : on garde le plus bas qui donne ≤ 1 fausse alerte par heure après vote
    grille = np.unique(np.quantile(p[y == 0], np.linspace(0.90, 0.9995, 120)))
    bal = [mesures_vote(p, y, fic, s) for s in grille]
    ok = [b for b in bal if b["fausses_alertes_par_heure"] <= 1.0]
    choix = min(ok, key=lambda b: b["seuil"]) if ok else max(bal, key=lambda b: b["seuil"])
    r["seuil_choisi"] = choix
    r["balayage_vote"] = [{k: b[k] for k in ("seuil", "fausses_alertes_par_heure", "enregistrements_drone_detectes", "fenetres_drone_en_alerte")} for b in bal]
    # bruitée (fenêtres seulement : pas d'ordre par enregistrement)
    Xb = np.load(CACHE / "Xvb.npy"); yb = np.load(CACHE / "yvb.npy")
    pb = predire(Xb)
    r["val_bruitee_fenetres"] = {"auc": auc(yb, pb), "rappel_au_seuil": float(np.mean(pb[yb == 1] > choix["seuil"])),
                                 "fausses_au_seuil": float(np.mean(pb[yb == 0] > choix["seuil"]))}
    ecrire_res(r)
    print(json.dumps({k: r[k] for k in ("val_fenetres", "seuil_choisi", "val_bruitee_fenetres")}, indent=1, ensure_ascii=False))


# ------------------------------------------------------------------ plan B : SVM
def stats(X):
    X = norm(X)
    return np.concatenate([X.mean(2), X.std(2), X.max(2)], 1)          # 64 bandes × (moyenne, écart-type, max)


def svm_cmd():
    from sklearn.svm import LinearSVC
    from sklearn.preprocessing import StandardScaler
    Xtr = np.load(CACHE / "Xtr.npy", mmap_mode="r"); ytr = np.load(CACHE / "ytr.npy")
    F = np.concatenate([stats(Xtr[i:i + 4000]) for i in range(0, len(ytr), 4000)])
    sc = StandardScaler().fit(F)
    poids = {0: 0.5 / np.mean(ytr == 0), 1: 0.5 / np.mean(ytr == 1)}
    clf = LinearSVC(C=0.05, class_weight=poids, max_iter=4000).fit(sc.transform(F), ytr)
    r = lire_res(); r["svm"] = {"parametres": int(clf.coef_.size + 1 + 2 * F.shape[1])}
    for nom, lib in (("va", "val_propre"), ("vb", "val_bruitee")):
        X = np.load(CACHE / f"X{nom}.npy"); y = np.load(CACHE / f"y{nom}.npy")
        p = clf.decision_function(sc.transform(stats(X)))
        r["svm"][lib] = {"auc": auc(y, p), "rappel_1pc_fa": rappel_a_fa(y, p, 0.01)[0]}
    ecrire_res(r)
    print(json.dumps(r["svm"], indent=1))


# ------------------------------------------------------------------ test (une fois)
def test_cmd():
    r = lire_res()
    if "test" in r:
        print("Le test a déjà été fait (", r["test"].get("date"), ") : on ne le refait pas, sinon on « triche » sur le test.")
        return
    assert "seuil_choisi" in r, "lancer d'abord « seuil »"
    import datetime
    s = r["seuil_choisi"]["seuil"]
    X, y, src, fic = charger("test")
    p = predire(X)
    t = {"date": datetime.datetime.now().isoformat(timespec="minutes"), "auc": auc(y, p),
         "rappel_au_seuil": float(np.mean(p[y == 1] > s)), "fausses_fenetres_au_seuil": float(np.mean(p[y == 0] > s)),
         "vote": mesures_vote(p, y, fic, s), "par_source": {}}
    for s_ in np.unique(src):
        for cl in (0, 1):
            k = (src == s_) & (y == cl)
            if k.sum() >= 10:
                t["par_source"][f"{s_}|{'drone' if cl else 'pas_drone'}"] = {"n": int(k.sum()), "bien_classes": float(np.mean((p[k] > s) == cl))}
    Xp, yp, srcp, ficp = charger("portee")
    pp = predire(Xp)
    t["portee_drone_lointain"] = {"n": int(len(pp)), "fenetres_detectees": float(np.mean(pp > s)),
                                  "vote": mesures_vote(pp, yp, ficp, s) if (yp == 1).any() else None}
    np.save(SORTIE / "p_test.npy", p)
    r["test"] = t
    ecrire_res(r)
    print(json.dumps({k: v for k, v in t.items() if k != "par_source"}, indent=1, ensure_ascii=False))


# ------------------------------------------------------------------ figure
def figure():
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    r = lire_res()
    fig, ax = plt.subplots(1, 3, figsize=(16, 4.6))
    b = r["balayage_vote"]
    ax[0].plot([x["fausses_alertes_par_heure"] for x in b], [100 * x["enregistrements_drone_detectes"] for x in b], "o-", ms=3, color="#2b6cb0")
    c = r["seuil_choisi"]
    ax[0].plot(c["fausses_alertes_par_heure"], 100 * c["enregistrements_drone_detectes"], "o", ms=10, color="#c53030", label=f"seuil choisi {c['seuil']:.3f}")
    ax[0].set_xscale("symlog", linthresh=0.5); ax[0].set_xlabel("fausses alertes par heure (vote 3/5)"); ax[0].set_ylabel("enregistrements de drone ≥ 3 s détectés (%)")
    ax[0].set_title("Validation : compromis du seuil"); ax[0].grid(alpha=.3); ax[0].legend()
    noms = ["DS-CNN", "SVM (plan B)"]
    vals_p = [r["val_fenetres"]["rappel_0.01_fa"], r.get("svm", {}).get("val_propre", {}).get("rappel_1pc_fa", 0)]
    ds_b = json.loads((E6 / "rapport.json").read_text())["bruitee"]["rappel_1pc_fa"] if (E6 / "rapport.json").exists() else 0
    vals_b = [ds_b, r.get("svm", {}).get("val_bruitee", {}).get("rappel_1pc_fa", 0)]
    x = np.arange(2)
    ax[1].bar(x - .18, [100 * v for v in vals_p], .36, label="val propre", color="#2b6cb0")
    ax[1].bar(x + .18, [100 * v for v in vals_b], .36, label="val bruitée", color="#c53030")
    ax[1].set_xticks(x); ax[1].set_xticklabels(noms); ax[1].set_ylim(0, 100); ax[1].legend()
    ax[1].set_title("Drones détectés à 1 % de fausses alarmes (%)"); ax[1].grid(alpha=.3, axis="y")
    if "test" in r:
        t = r["test"]; v = t["vote"]
        lignes = [f"AUC test : {t['auc']:.3f}",
                  f"fenêtres drone au-dessus du seuil : {100 * t['rappel_au_seuil']:.1f} %",
                  f"fenêtres sans drone au-dessus : {100 * t['fausses_fenetres_au_seuil']:.2f} %",
                  f"après vote 3/5 : {v['fausses_alertes_par_heure']:.2f} fausse(s) alerte(s) / h",
                  f"enregistrements de drone détectés : {100 * v['enregistrements_drone_detectes']:.0f} % ({v['n_enregistrements_drone']})",
                  f"délai médian : {v['delai_median_s']} s",
                  f"drone lointain (portée) : {100 * t['portee_drone_lointain']['fenetres_detectees']:.0f} % des fenêtres"]
        ax[2].text(0.02, 0.95, "TEST (fait une seule fois)\n\n" + "\n".join(lignes), va="top", fontsize=10.5, family="monospace")
    ax[2].axis("off")
    fig.suptitle("Étape 7 — évaluation", fontsize=12); fig.tight_layout(); fig.savefig(SORTIE / "fig_evaluation.png", dpi=110)
    print("figure écrite")


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("action", choices=["seuil", "svm", "test", "figure"])
    a = ap.parse_args()
    {"seuil": seuil_cmd, "svm": svm_cmd, "test": test_cmd, "figure": figure}[a.action]()

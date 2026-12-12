"""
10_affiner_golden.py — Étape 10 : affine le DS-CNN avec le golden set enregistré par la balise (micro ICS-43434).

Les étiquettes viennent de l'étape 11 (11_verifier_golden.py analyser), qui a vérifié seconde par seconde où le drone
s'entend vraiment :
  drone       fenêtre d'un vol où le drone est entendu          → apprise comme drone
  pas_drone   fenêtre d'un enregistrement sans drone            → apprise comme sans drone
  incertain   vol annoncé mais drone pas entendu (trop loin, avant le décollage...) → mise de côté
  suspect     sans drone annoncé mais tout indique un drone     → mise de côté

Le golden set est partagé PAR ENREGISTREMENT (jamais un même son des deux côtés) :
  apprentissage : sert à affiner le modèle
  test          : jamais vu pendant l'affinage, sert à juger honnêtement (vote 3 sur 5, comme sur la balise)
Chaque session (matin, fin de matinée, midi) a des vols et des sans drone en test.

L'affinage repart du meilleur modèle de l'étape 6. Chaque lot de 128 images mélange 48 images du golden
(apprentissage, avec SpecAugment) et 80 images tirées au sort du train d'origine, pour ne pas oublier les
bases publiques. Le modèle affiné est écrit à part (sorties/10_affinage) : il ne remplace rien tout seul.

Actions :
  preparer   lit les étiquettes de l'étape 11 et fait le partage apprentissage / test
  affiner    avance l'affinage pendant --budget secondes (relancer jusqu'à « terminé »)
  evaluer    compare l'ancien et le nouveau modèle, choisit le seuil, écrit rapport.json
"""
import argparse
import json
import time
from pathlib import Path

import numpy as np

ICI = Path(__file__).parent
E6 = ICI / "sorties" / "06_entrainement"
E7 = ICI / "sorties" / "07_evaluation"
SORTIE = ICI / "sorties" / "10_affinage"
SORTIE.mkdir(parents=True, exist_ok=True)
CACHE = Path.home() / "cache_ia"
CONF = json.loads((ICI / "sorties" / "04_features" / "config.json").read_text())
MU, SG = CONF["mu"], CONF["sigma"]
ETAT = SORTIE / "etat.json"

EPOQUES = 10                 # 1 époque = un passage sur les images golden d'apprentissage
LOT_G, LOT_O = 48, 80        # images golden / images d'origine par lot
LR = 3e-4

TEST = {
    "source_1_decollage_5_15_20261212_083639", "parrot_mk3_approche_30_60_20261212_090457",
    "parrot_mk3_approche_30_60_20261212_091331", "sans_drone_20261212_092636",
    "tundra_approche_30_60_20261212_104224", "tundra_stationnaire_15_30_20261212_104624", "sans_drone_20261212_105616",
    "dji_avata_2_approche_15_30_20261212_125134", "dji_avata_2_approche_30_60_20261212_125356", "sans_drone_20261212_125647",
}


def norm(x):
    return (x.astype(np.float32) - MU) / SG


def charger():
    g = np.load(CACHE / "golden_verifie.npz")
    return {k: g[k] for k in g.files}


# ------------------------------------------------------------------ partage
def preparer():
    g = charger()
    part = np.where(np.isin(g["fichier"], list(TEST)), "test", "apprentissage")
    (SORTIE / "partage.json").write_text(json.dumps({f: ("test" if f in TEST else "apprentissage") for f in dict.fromkeys(g["fichier"].tolist())}, indent=1, ensure_ascii=False))
    for p in ("apprentissage", "test"):
        m = part == p
        e = g["etiquette"][m]
        print(f"{p:13s} : {len(set(g['fichier'][m]))} enregistrements · drone {int((e == 'drone').sum())} · sans drone {int((e == 'pas_drone').sum())}"
              f" · mis de côté {int(np.isin(e, ['incertain', 'suspect']).sum())} (fenêtres de 1 s)")


# ------------------------------------------------------------------ affinage
def affiner(budget):
    import tensorflow as tf
    import importlib.util
    spec = importlib.util.spec_from_file_location("e6", ICI / "06_entrainer.py"); e6 = importlib.util.module_from_spec(spec); spec.loader.exec_module(e6)
    g = charger()
    m_ = ~np.isin(g["fichier"], list(TEST)) & np.isin(g["etiquette"], ["drone", "pas_drone"])
    Xg, yg = norm(g["X"][m_]), (g["etiquette"][m_] == "drone").astype(np.float32)
    Xo = np.load(CACHE / "Xtr.npy", mmap_mode="r"); yo = np.load(CACHE / "ytr.npy")
    po = np.where(yo == 1, 0.5 / yo.mean(), 0.5 / (1 - yo.mean())); po /= po.sum()     # tirage équilibré drone / sans drone
    pg = np.where(yg == 1, 0.5 / yg.mean(), 0.5 / (1 - yg.mean())).astype(np.float32)   # poids de classe golden
    lots_par_epoque = int(np.ceil(len(yg) / LOT_G)); total = EPOQUES * lots_par_epoque
    etat = json.loads(ETAT.read_text()) if ETAT.exists() else {"lot": 0, "pertes": []}
    if etat["lot"] >= total:
        print("terminé"); return
    m = tf.keras.models.load_model(SORTIE / "courant.keras" if etat["lot"] else E6 / "meilleur.keras", compile=False)
    lr = tf.keras.optimizers.schedules.CosineDecay(LR, total, alpha=0.05)
    opt = tf.keras.optimizers.Adam(lr)
    m.compile(optimizer=opt, loss="binary_crossentropy")
    opt.iterations.assign(etat["lot"])
    rng = np.random.default_rng(1000 + etat["lot"]); t0 = time.time()
    ordre = np.random.default_rng(etat["lot"] // lots_par_epoque).permutation(len(yg))
    while etat["lot"] < total and time.time() - t0 < budget:
        k = etat["lot"] % lots_par_epoque
        if k == 0:
            ordre = np.random.default_rng(etat["lot"] // lots_par_epoque).permutation(len(yg))
        bg = ordre[k * LOT_G:(k + 1) * LOT_G]
        bo = np.sort(rng.choice(len(yo), LOT_O, p=po, replace=False))
        xb = np.concatenate([e6.specaugment(Xg[bg].copy(), rng), e6.specaugment(norm(Xo[bo]), rng)])
        yb = np.concatenate([yg[bg], yo[bo].astype(np.float32)])
        wb = np.concatenate([pg[bg] * 1.5, np.ones(len(bo), np.float32)])                  # le golden compte un peu plus
        etat["pertes"].append(float(m.train_on_batch(xb[..., None], yb, sample_weight=wb)))
        etat["lot"] += 1
    m.save(SORTIE / "courant.keras")
    ETAT.write_text(json.dumps(etat))
    print(f"lot {etat['lot']}/{total} (époque {etat['lot'] / lots_par_epoque:.1f}/{EPOQUES}) · perte moyenne des 40 derniers lots {np.mean(etat['pertes'][-40:]):.3f}"
          + (" · terminé" if etat["lot"] >= total else " · relancer pour continuer"))


# ------------------------------------------------------------------ évaluation
def vote(p, seuil):
    h = p > seuil
    return np.array([h[max(0, i - 4):i + 1].sum() >= 3 for i in range(len(h))])


def auc(y, p):                                     # par les rangs
    if len(set(y.tolist())) < 2: return None
    r = np.argsort(np.argsort(p)) + 1; n1 = int(y.sum()); n0 = len(y) - n1
    return float((r[y == 1].sum() - n1 * (n1 + 1) / 2) / (n1 * n0))


def juger(p, g, m, seuil):
    """Sur les enregistrements de test : vols détectés (règle de la balise : 3 images sur 5), délai, fausses alertes."""
    res = {}
    for f in dict.fromkeys(g["fichier"][m].tolist()):
        k = m & (g["fichier"] == f); pk = p[k]; a = vote(pk, seuil); e = g["etiquette"][k]
        res[f] = {"drone": bool(g["annonce"][k][0]), "fenetres": int(k.sum()),
                  "entendu_detecte_pct": None if not (e == "drone").any() else round(float(np.mean(pk[e == "drone"] > seuil)) * 100, 1),
                  "detecte": bool(a.any()), "delai_s": None if not a.any() else float(np.argmax(a)) * 0.5 + 1,
                  "alertes": int(np.sum(a & ~np.r_[False, a[:-1]])), "temps_en_alerte_pct": round(float(a.mean()) * 100, 1)}
    return res


def evaluer():
    import tensorflow as tf
    g = charger(); mt = np.isin(g["fichier"], list(TEST))
    Xt = norm(g["X"][mt])[..., None]
    Xva, yva = norm(np.load(CACHE / "Xva.npy"))[..., None], np.load(CACHE / "yva.npy")
    Xvb, yvb = norm(np.load(CACHE / "Xvb.npy"))[..., None], np.load(CACHE / "yvb.npy")
    seuil_ancien = json.loads((E7 / "resultats.json").read_text())["seuil_choisi"]["seuil"]
    gt = {k: v[mt] for k, v in g.items() if k != "X"}; tout = np.ones(mt.sum(), bool)
    et = gt["etiquette"]; yt = (et == "drone"); neg = (et == "pas_drone")
    rapport = {"partage_test": sorted(TEST)}
    for nom, chemin in (("ancien", E6 / "meilleur.keras"), ("affine", SORTIE / "courant.keras")):
        m = tf.keras.models.load_model(chemin, compile=False)
        pr = lambda X: m.predict(X, batch_size=512, verbose=0).ravel()
        pt, pva, pvb = pr(Xt), pr(Xva), pr(Xvb)
        np.save(SORTIE / f"p_test_{nom}.npy", pt)
        # seuils : (1) celui de l'étape 7 / même taux de fausses images sur la validation d'origine ; (2) le plus bas
        # qui ne donne aucune alerte (vote 3/5) sur les sans drone de test
        if nom == "ancien":
            s_val = seuil_ancien; fa_ref = float(np.mean(pva[yva == 0] > s_val))
        else:
            negv = np.sort(pva[yva == 0]); k = int(np.ceil((1 - fa_ref) * len(negv))) - 1
            s_val = float(max(0.5, negv[min(max(k, 0), len(negv) - 1)] + 1e-6))
        s_terrain = 0.5
        for s in np.arange(0.5, 0.9951, 0.005):
            if all(not vote(pt[gt["fichier"] == f], s).any() for f in set(gt["fichier"][neg].tolist())):
                s_terrain = float(s); break
        else:
            s_terrain = 0.995
        r = {"auc_test_entendu_vs_sans_drone": auc(yt[yt | neg].astype(int), pt[yt | neg]),
             "validation_origine": {"auc": auc(yva, pva), "auc_bruitee": auc(yvb, pvb)}}
        for cle, s in (("seuil_validation", s_val), ("seuil_terrain", s_terrain)):
            rec = juger(pt, gt, tout, s)
            vols = [x for x in rec.values() if x["drone"]]; sd = [x for x in rec.values() if not x["drone"]]
            r[cle] = {"seuil": round(s, 4),
                      "fenetres_entendues_detectees_pct": round(float(np.mean(pt[yt] > s)) * 100, 1),
                      "vols_detectes": sum(x["detecte"] for x in vols), "vols": len(vols),
                      "fausses_alertes_sans_drone": sum(x["alertes"] for x in sd), "minutes_sans_drone": round(float(neg.sum()) * 0.5 / 60, 1),
                      "fausses_images_validation_origine_pct": round(float(np.mean(pva[yva == 0] > s)) * 100, 2),
                      "rappel_validation_origine_pct": round(float(np.mean(pva[yva == 1] > s)) * 100, 1),
                      "par_enregistrement": rec}
        rapport[nom] = r
        print(f"\n== {nom} · AUC test {r['auc_test_entendu_vs_sans_drone']:.3f} · AUC validation d'origine {r['validation_origine']['auc']:.3f} (bruitée {r['validation_origine']['auc_bruitee']:.3f})")
        for cle in ("seuil_validation", "seuil_terrain"):
            x = r[cle]
            print(f"   {cle:16s} {x['seuil']:.3f} : entendu détecté {x['fenetres_entendues_detectees_pct']:5.1f} % · vols {x['vols_detectes']}/{x['vols']} · fausses alertes {x['fausses_alertes_sans_drone']} sur {x['minutes_sans_drone']} min"
                  f" · val. d'origine : rappel {x['rappel_validation_origine_pct']} %, fausses images {x['fausses_images_validation_origine_pct']} %")
            for f, y in x["par_enregistrement"].items():
                print(f"      {f[:44]:44s} {'vol ' if y['drone'] else 'sans'} entendu détecté {str(y['entendu_detecte_pct']):>5s} % · {'détecté en %.1f s' % y['delai_s'] if y['detecte'] else 'pas détecté':17s} · alertes {y['alertes']:2d} · en alerte {y['temps_en_alerte_pct']:5.1f} %")
    (SORTIE / "rapport.json").write_text(json.dumps(rapport, indent=1, ensure_ascii=False))


if __name__ == "__main__":
    a = argparse.ArgumentParser(); a.add_argument("action", choices=["preparer", "affiner", "evaluer"]); a.add_argument("--budget", type=float, default=140)
    o = a.parse_args()
    {"preparer": preparer, "affiner": lambda: affiner(o.budget), "evaluer": evaluer}[o.action]()

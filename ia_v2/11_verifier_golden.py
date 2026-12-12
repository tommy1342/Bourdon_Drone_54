"""
11_verifier_golden.py — Étape 11 : vérifie, seconde par seconde, où l'on entend vraiment un drone dans le golden set.

Une annotation dit « un Parrot vole à 30-60 m pendant cet enregistrement », mais à 60 m il peut ne plus s'entendre
pendant de longs moments, et un « sans drone » peut contenir le drone d'une autre équipe. Ce script le vérifie
avec trois indices indépendants, calculés pour chaque fenêtre de 1 s (une toutes les 0,5 s) :
  peigne   raies harmoniques des hélices (fréquence de passage des pales et ses multiples), au-dessus du spectre lissé
  surplus  énergie au-dessus du bruit de fond mesuré dans les « sans drone » de la même session
  ia       probabilité donnée par le modèle actuel (étape 6)
Les seuils de « peigne » et « surplus » sont pris sur les sans drone de la même session (aucun réglage à la main).

Tout tourne sur le PC : aucun son ne quitte la machine.

Actions :
  mesurer   calcule les images log-mel et les indices de chaque son (reprenable, --budget secondes)
  ia        ajoute la probabilité du modèle actuel
  analyser  décide l'étiquette de chaque fenêtre, écrit etiquettes.csv, resume.json et une figure par enregistrement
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
SORTIE = ICI / "sorties" / "11_verification"
SORTIE.mkdir(parents=True, exist_ok=True)
CACHE = Path.home() / "cache_ia" / "golden_v"
CACHE.mkdir(parents=True, exist_ok=True)
CONF = json.loads((ICI / "sorties" / "04_features" / "config.json").read_text())
MU, SG = CONF["mu"], CONF["sigma"]
MICRO = "ics43434"
SR, N, H = 16000, 4096, 500           # spectre fin : 3,9 Hz par case, une trame toutes les 31 ms
DF = SR / N
BANDES = np.geomspace(60, 7000, 25)   # 24 bandes pour le surplus


def lignes_golden():
    return [r for r in csv.DictReader(open(GOLDEN / "golden.csv", encoding="utf-8")) if r["micro"] == MICRO]


def session(date):
    h = int(date.split("_")[1][:4])
    return "matin" if h < 1000 else ("fin de matinée" if h < 1200 else "midi")


def lire_wav(f):
    with wave.open(str(f)) as w:
        return np.frombuffer(w.readframes(w.getnframes()), "<i2").astype(np.float32) / 32768


# ------------------------------------------------------------------ mesures
def mesures(s):
    import mel
    from scipy.ndimage import median_filter, maximum_filter1d
    if len(s) < 16000:
        s = np.pad(s, (0, 16000 - len(s)))
    fen = mel.fenetres(s)
    n = len(fen)
    X = np.stack([mel.logmel(w, "B") for w in fen]).astype(np.float16)
    dbfs = np.array([mel.niveau_dbfs(w) for w in fen], np.float32)
    zeros = np.array([np.mean(w == 0) for w in fen], np.float32)            # paquets perdus = zéros numériques
    # spectre fin moyen de chaque fenêtre
    han = mel.hann(N).astype(np.float32)
    tr = np.lib.stride_tricks.sliding_window_view(s, N)[::H]
    P = np.empty((len(tr), N // 2 + 1), np.float32)
    for a in range(0, len(tr), 800):
        P[a:a + 800] = np.abs(np.fft.rfft(tr[a:a + 800] * han, axis=1)) ** 2 / han.sum() ** 2
    par = (SR - N) // H + 1                                                   # 24 trames dans 1 s
    S = np.stack([P[16 * i:16 * i + par].mean(0) for i in range(n)])
    dB = 10 * np.log10(S + 1e-14)
    f = np.arange(N // 2 + 1) * DF
    bandes = np.stack([10 * np.log10(S[:, (f >= a) & (f < b)].sum(1) + 1e-14) for a, b in zip(BANDES[:-1], BANDES[1:])], 1)
    # peigne harmonique : raies au-dessus du spectre lissé (31 cases ≈ 120 Hz), cherchées pour f0 de 40 à 450 Hz
    W = np.clip(dB - median_filter(dB, size=(1, 31), mode="nearest"), 0, 15)
    W = maximum_filter1d(W, 3, axis=1)
    f0 = np.arange(40, 450.01, 0.5)
    k = np.arange(1, 13)
    fh = f0[:, None] * k[None, :]
    ok = (fh <= 4000) & (fh >= 80)
    idx = np.clip(np.round(fh / DF).astype(int), 0, N // 2)
    peigne = np.empty(n, np.float32); f0m = np.empty(n, np.float32)
    for i in range(n):
        v = (W[i][idx] * ok).sum(1) / ok.sum(1)
        j = int(np.argmax(v)); peigne[i] = v[j]; f0m[i] = f0[j]
    raies = ((W[:, (f >= 80) & (f <= 4000)] >= 10).sum(1)).astype(np.float32)
    # spectrogramme réduit pour les figures (0–4 kHz, 1 case sur 4)
    fig = dB[:, : int(4000 / DF):4].astype(np.float16)
    return dict(X=X, dbfs=dbfs, zeros=zeros, bandes=bandes.astype(np.float32), peigne=peigne, f0=f0m, raies=raies, spectre=fig)


def mesurer(budget):
    t0 = time.time(); faits = 0; restants = 0
    for r in lignes_golden():
        stem = Path(r["fichier"]).stem
        if (CACHE / f"{stem}.npz").exists():
            continue
        if time.time() - t0 > budget:
            restants += 1; continue
        d = mesures(lire_wav(GOLDEN / r["fichier"]))
        np.savez(CACHE / f"{stem}.npz", **d)
        faits += 1
        print(f"  {stem}: {len(d['dbfs'])} fenêtres ({time.time() - t0:.0f} s)")
    print(f"mesurés {faits}, restants {restants}" + (" · relancer" if restants else " · terminé"))


def ia():
    import tensorflow as tf
    m = tf.keras.models.load_model(E6 / "meilleur.keras", compile=False)
    for r in lignes_golden():
        stem = Path(r["fichier"]).stem
        d = dict(np.load(CACHE / f"{stem}.npz"))
        if "p" in d:
            continue
        d["p"] = m.predict(((d["X"].astype(np.float32) - MU) / SG)[..., None], batch_size=256, verbose=0).ravel().astype(np.float32)
        np.savez(CACHE / f"{stem}.npz", **d)
        print(f"  {stem}: p moyenne {d['p'].mean():.2f}")


# ------------------------------------------------------------------ analyse
def charger():
    out = []
    for r in lignes_golden():
        stem = Path(r["fichier"]).stem
        d = dict(np.load(CACHE / f"{stem}.npz"))
        fj = (GOLDEN / r["fichier"]).with_suffix(".json")
        meta = json.loads(fj.read_text(encoding="utf-8")) if fj.exists() else {}
        out.append(dict(stem=stem, r=r, meta=meta, sess=session(r["date"]), drone=r["classe"] == "drone", **d))
    return out


def resume():
    E = charger()
    print(f"{'enregistrement':46s} {'sess':>5s} {'n':>4s} {'dBFS':>6s} {'peigne p50/p90':>15s} {'raies':>5s} {'p>0.5':>6s} {'p>.77':>6s} {'zéros':>5s}")
    for e in E:
        print(f"{e['stem'][:46]:46s} {e['sess'][:5]:>5s} {len(e['dbfs']):4d} {np.median(e['dbfs']):6.1f} "
              f"{np.median(e['peigne']):7.2f}/{np.quantile(e['peigne'], .9):5.2f} {np.median(e['raies']):5.0f} "
              f"{np.mean(e['p'] > .5) * 100:5.0f}% {np.mean(e['p'] > .77) * 100:5.0f}% {e['zeros'].max() * 100:4.0f}%")


# ---- indices calculés sur le spectre réduit (0–4 kHz, 15,6 Hz par case)
def carte_raies(sp):
    from scipy.ndimage import median_filter
    sp = sp.astype(np.float32)
    return sp - median_filter(sp, size=(1, 15), mode="nearest")


def pics(T, seuil=5.0):
    """pics locaux en fréquence au moins `seuil` dB au-dessus du spectre lissé"""
    g = np.zeros_like(T, bool)
    g[:, 1:-1] = (T[:, 1:-1] >= seuil) & (T[:, 1:-1] >= T[:, :-2]) & (T[:, 1:-1] >= T[:, 2:])
    return g


def persistance(T):
    """Raie présente dans la fenêtre i ET dans une fenêtre voisine qui ne la chevauche pas (i-2 ou i+2), à ±1 case près.
    Une hélice donne des raies qui durent ; une voix ou un choc non."""
    from scipy.ndimage import maximum_filter1d
    P = pics(T)
    V = maximum_filter1d((T >= 4).astype(np.uint8), 3, axis=1).astype(bool)
    av = np.zeros_like(V); ap = np.zeros_like(V)
    av[2:] = V[:-2]; ap[:-2] = V[2:]
    return P & (av | ap)


BINS = np.arange(256) * 15.625
ZONE = (BINS >= 80) & (BINS <= 3000)


HF = BANDES[:-1] >= 580                      # 13 bandes de 587 Hz à 6,3 kHz : là où un drone dépasse le fond


def heure(e):
    h = e["r"]["date"].split("_")[1]
    return int(h[:2]) * 3600 + int(h[2:4]) * 60 + int(h[4:6])


def refs_proches(e, E):
    """les sans drone de la même session enregistrés juste avant et juste après (le fond change au fil de la matinée)"""
    neg = [x for x in E if not x["drone"] and x is not e and x["sess"] == e["sess"] and len(x["dbfs"]) >= 40]
    av = [x for x in neg if heure(x) < heure(e)]; ap = [x for x in neg if heure(x) > heure(e)]
    out = ([max(av, key=heure)] if av else []) + ([min(ap, key=heure)] if ap else [])
    return out or neg


def n_aigus(e, E):
    ref = np.concatenate([x["bandes"] for x in refs_proches(e, E)])
    p90 = np.quantile(ref, .9, axis=0)
    return ((e["bandes"][:, HF] > p90[HF] + 1.0).sum(1))


def analyser():
    import matplotlib; matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    E = charger()
    for e in E:
        e["T"] = carte_raies(e["spectre"]); e["Pp"] = persistance(e["T"])
    sessions = sorted({e["sess"] for e in E})
    rep = {}
    for ss in sessions:
        Es = [e for e in E if e["sess"] == ss]
        neg = [e for e in Es if not e["drone"]]
        # raies fixes du lieu (moteur, ronronnement électrique...) : présentes dans plus de 20 % des fenêtres sans drone
        occ = np.concatenate([e["Pp"] for e in neg]).mean(0)
        masque = ZONE & ~np.convolve(occ > 0.2, np.ones(3), "same").astype(bool)
        bz = (BANDES[:-1] >= 150) & (BANDES[1:] <= 4100)
        def scores(e, ref):
            ton = (np.clip(e["T"], 0, 12) * e["Pp"] * masque).sum(1)
            p95 = np.quantile(np.concatenate([x["bandes"] for x in ref]), .95, axis=0)
            sur = np.clip(e["bandes"][:, bz] - p95[bz], 0, None).sum(1)
            return ton, sur
        # seuils : 99e centile des fenêtres sans drone, chaque sans drone étant jugé sans lui-même (validation croisée)
        tons, surs = [], []
        for e in neg:
            ref = [x for x in neg if x is not e] or neg
            t_, s_ = scores(e, ref); tons.append(t_); surs.append(s_)
        st, ss_ = float(np.quantile(np.concatenate(tons), .99)), float(np.quantile(np.concatenate(surs), .99))
        for e in Es:
            ref = [x for x in neg if x is not e] or neg
            e["ton"], e["sur"] = scores(e, ref)
            e["ind_ton"] = e["ton"] > st
            e["n_hf"] = n_aigus(e, E)
        # nombre de bandes aiguës exigé : le plus petit qui donne au plus 3 % de fenêtres « drone » dans les sans drone
        # calibré sur les sans drone encadrés par un sans drone avant ET après (comme les vols) ; plafond 9 bandes sur 12
        def encadre(e):
            nn = [x for x in neg if x is not e and len(x["dbfs"]) >= 40]
            return any(heure(x) < heure(e) for x in nn) and any(heure(x) > heure(e) for x in nn)
        nh = np.concatenate([e["n_hf"] for e in (neg if not any(encadre(x) for x in neg) else [x for x in neg if encadre(x)])])
        kh = min(next((k for k in range(4, 13) if np.mean(nh >= k) <= 0.03), 12), 9)
        for e in Es:
            e["ind_sur"] = e["n_hf"] >= kh
            e["occ"] = occ
        rep[ss] = {"seuil_raies": st, "bandes_aigues_exigees": int(kh), "taux_sans_drone": round(float(np.mean(nh >= kh)), 4), "raies_fixes_Hz": BINS[ZONE & ~masque & (occ > 0.2)].round().tolist()}
    # croissance le long des raies : une fenêtre voisine d'une fenêtre « entendue » est gardée si elle partage
    # une raie qui dure (même fréquence à ±2 cases), absente du fond de la session. C'est ce que fait un humain
    # sur un spectrogramme : suivre la raie du moteur tant qu'elle reste visible.
    from scipy.ndimage import maximum_filter1d
    def raies_libres(e):
        libre = ZONE & (np.convolve(e["occ"] > 0.05, np.ones(5), "same") == 0)
        return e["Pp"] & libre[None, :]
    def partage(a, b):
        return (a & maximum_filter1d(b.astype(np.uint8), 5, axis=1).astype(bool)).sum(1)
    # combien de raies deux fenêtres voisines SANS drone partagent-elles par hasard ? → nombre minimal exigé
    taux = {}
    for k in (1, 2, 3, 4):
        tot = 0; hit = 0
        for e in E:
            if e["drone"]: continue
            R = raies_libres(e); c = partage(R[1:], R[:-1]); tot += len(c); hit += int((c >= k).sum())
        taux[k] = hit / max(tot, 1)
    K = next((k for k in (1, 2, 3, 4) if taux[k] <= 0.03), 4)
    rep["croissance"] = {"raies_communes_exigees": K, "taux_hasard_sans_drone": {str(k): round(v, 4) for k, v in taux.items()}}
    lignes = []
    for e in E:
        p = e["p"]; n = len(p)
        ent = e["ind_ton"] | e["ind_sur"] | (p >= 0.5)
        e["graine"] = ent.copy()
        if e["drone"]:
            R = raies_libres(e); avance = True
            while avance:
                avance = False
                for i in range(n):
                    if ent[i]: continue
                    for j in (i - 1, i + 1):
                        if 0 <= j < n and ent[j] and partage(R[i:i + 1], R[j:j + 1])[0] >= K:
                            ent[i] = True; avance = True; break
        e["croissance"] = ent & ~e["graine"]
        # comblement : drone nettement audible sur tout l'enregistrement (aigus au-dessus du fond > 60 % du temps)
        # → tout le vol, de la première à la dernière fenêtre entendue ; sinon seulement les trous de 2 s au plus
        e["net"] = bool(e["drone"] and np.mean(e["ind_sur"]) >= 0.6)
        ent2 = ent.copy()
        idx = np.flatnonzero(ent)
        if e["drone"] and len(idx):
            if e["net"]:
                ent2[idx[0]:idx[-1] + 1] = True
            else:
                for a, b in zip(idx[:-1], idx[1:]):
                    if b - a <= 4: ent2[a:b] = True
        if e["drone"]:
            lab = np.where(ent2, "drone", "incertain")
            lab[:2] = "incertain"                                   # première seconde : démarrage, bruit de manipulation
        else:
            fort = e["ind_ton"] & e["ind_sur"] & (p >= 0.5)         # les trois indices d'accord : un drone passe peut-être
            lab = np.where(fort, "suspect", "pas_drone")
        e["lab"] = lab
        for i in range(n):
            lignes.append([e["stem"], e["sess"], i, i * 0.5, lab[i], round(float(p[i]), 4), round(float(e["ton"][i]), 2), round(float(e["sur"][i]), 2)])
        rep[e["stem"]] = {"annonce": "drone" if e["drone"] else "sans drone", "fenetres": int(n), "nettement_audible": e["net"],
                          "aigus_au_dessus_du_fond_pct": round(float(np.mean(e["ind_sur"])) * 100, 1),
                          "drone": int((lab == "drone").sum()), "incertain": int((lab == "incertain").sum()),
                          "suspect": int((lab == "suspect").sum()), "pas_drone": int((lab == "pas_drone").sum()),
                          "par_indice": {"raies": int(e["ind_ton"].sum()), "aigus": int(e["ind_sur"].sum()), "ia>=0.5": int((p >= .5).sum()), "suivi_raie": int(e["croissance"].sum())}}
    with open(SORTIE / "etiquettes.csv", "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f); w.writerow(["enregistrement", "session", "fenetre", "debut_s", "etiquette", "p_ia_actuelle", "raies", "surplus_dB"]); w.writerows(lignes)
    (SORTIE / "resume.json").write_text(json.dumps(rep, indent=1, ensure_ascii=False))
    np.savez(CACHE.parent / "golden_verifie.npz",
             X=np.concatenate([e["X"] for e in E]), etiquette=np.concatenate([e["lab"] for e in E]),
             fichier=np.concatenate([[e["stem"]] * len(e["p"]) for e in E]), sess=np.concatenate([[e["sess"]] * len(e["p"]) for e in E]),
             annonce=np.concatenate([[int(e["drone"])] * len(e["p"]) for e in E]))
    for k, v in rep.items():
        if "fenetres" in v:
            print(f"{k[:46]:46s} {v['annonce']:10s} drone {v['drone']:4d} · incertain {v['incertain']:4d} · suspect {v['suspect']:3d} · pas_drone {v['pas_drone']:4d} | raies {v['par_indice']['raies']:4d} aigus {v['par_indice']['aigus']:4d}{' NET' if v['nettement_audible'] else '    '} ia {v['par_indice']['ia>=0.5']:4d} suivi {v['par_indice']['suivi_raie']:4d}")
        else:
            print(k, json.dumps(v))
    figures_etiquettes(E)


def figures_etiquettes(E):
    import matplotlib; matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    from matplotlib.colors import ListedColormap
    dos = SORTIE / "figures"; dos.mkdir(exist_ok=True)
    code = {"pas_drone": 0, "incertain": 1, "drone": 2, "suspect": 3}
    cm = ListedColormap(["#5b6b7a", "#e8c547", "#d1343f", "#9b4dca"])
    for e in E:
        sp = e["spectre"].astype(np.float32); t = np.arange(len(sp)) * 0.5 + 0.5
        fig, ax = plt.subplots(4, 1, figsize=(14, 8), sharex=True, gridspec_kw={"height_ratios": [2.2, 2.2, .35, 1.4]})
        ext = [0, t[-1] + 0.5, 0, 4000]
        ax[0].imshow(sp.T, origin="lower", aspect="auto", extent=ext, cmap="magma", vmin=np.quantile(sp, .05), vmax=np.quantile(sp, .995)); ax[0].set_ylabel("Hz")
        ax[1].imshow((np.clip(e["T"], 0, 12) * e["Pp"]).T, origin="lower", aspect="auto", extent=ext, cmap="viridis", vmin=0, vmax=12); ax[1].set_ylabel("raies qui durent")
        ax[2].imshow(np.array([[code[x] for x in e["lab"]]]), aspect="auto", extent=[0, t[-1] + 0.5, 0, 1], cmap=cm, vmin=0, vmax=3, interpolation="nearest"); ax[2].set_yticks([])
        ax[2].set_ylabel("étiq.", rotation=0, labelpad=18)
        ax[3].plot(t, e["p"], color="crimson", label="IA actuelle")
        ax[3].plot(t, np.clip(e["ton"] / max(e["ton"].max(), 1), 0, 1), color="teal", label="raies (relatif)")
        ax[3].plot(t, e["n_hf"] / 13, color="gray", label="bandes aiguës au-dessus du fond /13")
        ax[3].set_ylim(0, 1.02); ax[3].legend(loc="upper right", fontsize=7, ncol=3); ax[3].set_xlabel("s")
        n = {k: int((e["lab"] == k).sum()) for k in code}
        ax[0].set_title(f"{e['stem']}  ·  {e['sess']}  ·  annoncé {'DRONE' if e['drone'] else 'sans drone'}   —   rouge drone {n['drone']} · jaune incertain {n['incertain']} · gris sans drone {n['pas_drone']} · violet suspect {n['suspect']}", fontsize=9)
        fig.tight_layout(); fig.savefig(dos / f"{e['stem']}.png", dpi=72); plt.close(fig)


def figures(quoi=None):
    import matplotlib; matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    from scipy.ndimage import median_filter
    E = charger()
    dos = SORTIE / "figures"; dos.mkdir(exist_ok=True)
    for e in E:
        if quoi and quoi not in e["stem"]:
            continue
        sp = e["spectre"].astype(np.float32)                   # (n, 256) : 0–4 kHz, 15,6 Hz par case
        ton = sp - median_filter(sp, size=(1, 15), mode="nearest")
        t = np.arange(len(sp)) * 0.5 + 0.5
        fig, ax = plt.subplots(3, 1, figsize=(14, 7.5), sharex=True, gridspec_kw={"height_ratios": [2.2, 2.2, 1.4]})
        ext = [0, t[-1] + 0.5, 0, 4000]
        ax[0].imshow(sp.T, origin="lower", aspect="auto", extent=ext, cmap="magma", vmin=np.quantile(sp, .05), vmax=np.quantile(sp, .995))
        ax[0].set_ylabel("Hz (niveau)")
        ax[1].imshow(np.clip(ton, 0, 12).T, origin="lower", aspect="auto", extent=ext, cmap="viridis", vmin=0, vmax=12)
        ax[1].set_ylabel("Hz (raies)")
        ax[2].plot(t, e["p"], color="crimson", label="IA actuelle")
        ax[2].plot(t, np.clip(e["peigne"] / 10, 0, 1), color="teal", label="peigne/10")
        ax[2].plot(t, np.clip((e["dbfs"] + 80) / 40, 0, 1), color="gray", label="niveau (−80…−40 dBFS)")
        ax[2].axhline(.77, color="crimson", ls=":", lw=.8); ax[2].set_ylim(0, 1.02); ax[2].legend(loc="upper right", fontsize=7, ncol=3)
        ax[2].set_xlabel("s")
        ax[0].set_title(f"{e['stem']}  ·  {e['sess']}  ·  {'DRONE annoncé' if e['drone'] else 'sans drone annoncé'}", fontsize=10)
        fig.tight_layout(); fig.savefig(dos / f"{e['stem']}.png", dpi=72); plt.close(fig)
    print("figures :", dos)


if __name__ == "__main__":
    a = argparse.ArgumentParser(); a.add_argument("action", choices=["mesurer", "ia", "resume", "figures", "analyser"]); a.add_argument("--quoi", default=None); a.add_argument("--budget", type=float, default=140)
    o = a.parse_args()
    if o.action == "mesurer": mesurer(o.budget)
    elif o.action == "ia": ia()
    elif o.action == "resume": resume()
    elif o.action == "figures": figures(o.quoi)
    else:
        analyser()

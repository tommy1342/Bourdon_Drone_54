"""
02_explorer_base.py — Étape 2 : explorer et vérifier la base de sons AVANT d'entraîner.

Ce que fait le script :
  1. lit metadata.csv (une ligne par fichier : classe, source, session, durée...)
  2. ouvre CHAQUE fichier WAV et vérifie : lisible ? 16 kHz mono ? durée conforme ?
     niveau (RMS, crête), écrêtage, silence, doublons exacts (même contenu audio)
  3. écrit la liste des fichiers à exclure (utilisée par l'étape 3)
  4. dessine des graphiques : minutes par source, niveaux, spectre moyen drone vs pas_drone,
     exemples de spectrogrammes

Rien n'est modifié dans la base. Résultats dans ia_v2/sorties/02_explorer/ (hors Git).

  python ia_v2/02_explorer_base.py --base "C:\\...\\Base_drone_v2"
"""

import argparse
import hashlib
import json
from multiprocessing import Pool
from pathlib import Path

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
import pandas as pd
import soundfile as sf

BASE_DEFAUT = r"C:\Users\tommy\OneDrive\Bureau\TRAVAIL\PROJET\Hackathon 54 MILITAIRE\Base_drone_v2"
SORTIE = Path(__file__).parent / "sorties" / "02_explorer"

SR = 16000
SEUIL_SILENCE_DBFS = -60      # plus faible que ça sur tout le fichier = quasi silence
SEUIL_ECRETAGE_PCT = 0.1      # plus de 0,1 % d'échantillons à fond = écrêté (signalé, pas exclu)

# Contrat des caractéristiques (le même que sur la carte, cf. plan)
N_FFT, HOP, N_MELS, FMIN, FMAX = 512, 256, 40, 50, 8000


# ------------------------------------------------------------------ mel (Slaney)
def hz_vers_mel(f):
    f = np.asarray(f, dtype=float)
    lin = f / (200.0 / 3)
    log = 15.0 + np.log(np.maximum(f, 1e-9) / 1000.0) / (np.log(6.4) / 27.0)
    return np.where(f >= 1000.0, log, lin)


def mel_vers_hz(m):
    m = np.asarray(m, dtype=float)
    lin = m * (200.0 / 3)
    log = 1000.0 * np.exp((np.log(6.4) / 27.0) * (m - 15.0))
    return np.where(m >= 15.0, log, lin)


def banc_mel():
    freqs = np.linspace(0, SR / 2, N_FFT // 2 + 1)
    pts = mel_vers_hz(np.linspace(hz_vers_mel(FMIN), hz_vers_mel(FMAX), N_MELS + 2))
    fb = np.zeros((N_MELS, len(freqs)))
    for i in range(N_MELS):
        g, c, d = pts[i], pts[i + 1], pts[i + 2]
        fb[i] = np.maximum(0, np.minimum((freqs - g) / (c - g), (d - freqs) / (d - c)))
        fb[i] *= 2.0 / (d - g)            # normalisation Slaney (aire constante)
    return fb


FB = banc_mel()
FENETRE = np.hanning(N_FFT + 1)[:-1]


def log_mel(x):
    """Spectrogramme log-mel (40 bandes x trames), pour les graphiques."""
    if len(x) < N_FFT:
        x = np.pad(x, (0, N_FFT - len(x)))
    n = 1 + (len(x) - N_FFT) // HOP
    trames = np.lib.stride_tricks.as_strided(x, (n, N_FFT), (x.strides[0] * HOP, x.strides[0]))
    spec = np.abs(np.fft.rfft(trames * FENETRE, axis=1)) ** 2
    return np.log10(FB @ spec.T + 1e-10)


# ---------------------------------------------------------------- vérification
def verifier(args):
    chemin, duree_meta = args
    r = {"ok": False, "sr": None, "canaux": None, "duree_lue": None, "rms_dbfs": None,
         "crete_dbfs": None, "ecretage_pct": None, "hash": None, "probleme": ""}
    try:
        x, sr = sf.read(chemin, dtype="float32", always_2d=True)
    except Exception as e:
        r["probleme"] = f"illisible ({type(e).__name__})"
        return r
    r.update(sr=sr, canaux=x.shape[1], duree_lue=round(len(x) / sr, 3))
    m = x.mean(axis=1)
    if len(m) == 0:
        r["probleme"] = "vide"
        return r
    rms = float(np.sqrt(np.mean(m.astype(np.float64) ** 2)))
    crete = float(np.max(np.abs(m)))
    r["rms_dbfs"] = round(20 * np.log10(rms + 1e-12), 1)
    r["crete_dbfs"] = round(20 * np.log10(crete + 1e-12), 1)
    r["ecretage_pct"] = round(100 * float(np.mean(np.abs(m) >= 0.999)), 3)
    r["hash"] = hashlib.md5((m * 32767).astype(np.int16).tobytes()).hexdigest()
    pb = []
    if sr != SR:
        pb.append(f"fréquence {sr} Hz")
    if x.shape[1] != 1:
        pb.append(f"{x.shape[1]} canaux")
    if duree_meta and abs(r["duree_lue"] - duree_meta) > 0.05:
        pb.append(f"durée {r['duree_lue']} s au lieu de {duree_meta} s")
    if r["rms_dbfs"] < SEUIL_SILENCE_DBFS:
        pb.append("quasi silencieux")
    r["probleme"] = ", ".join(pb)
    r["ok"] = True
    return r


def spectre_moyen(chemin):
    """Spectre mel moyen d'un fichier (normalisé à son propre niveau) pour comparer les classes."""
    try:
        x, _ = sf.read(chemin, dtype="float32", always_2d=True)
        x = x.mean(axis=1)
        x = x / (np.sqrt(np.mean(x ** 2)) + 1e-9) * 0.1
        return log_mel(x).mean(axis=1)
    except Exception:
        return None


# --------------------------------------------------------------------- figures
def figures(m, base, sortie):
    plt.rcParams.update({"figure.dpi": 110, "font.size": 9})
    ok = m[~m.exclu]

    # 1. minutes par source et par classe
    t = ok.pivot_table(index="source", columns="classe", values="duree_s", aggfunc="sum").fillna(0) / 60
    t = t.loc[t.sum(axis=1).sort_values().index]
    ax = t.plot.barh(stacked=True, figsize=(8, 4), color={"drone": "#e4572e", "pas_drone": "#4c8bf5", "drone_lointain": "#f3a712"})
    ax.set_xlabel("minutes"); ax.set_title("Minutes de son par source (après exclusions)")
    plt.tight_layout(); plt.savefig(sortie / "fig1_minutes_par_source.png"); plt.close()

    # 2. niveau RMS par classe
    plt.figure(figsize=(8, 3.5))
    for cl, c in [("drone", "#e4572e"), ("pas_drone", "#4c8bf5")]:
        plt.hist(m.loc[m.classe == cl, "rms_dbfs"].dropna(), bins=60, alpha=.6, label=cl, color=c)
    plt.axvline(SEUIL_SILENCE_DBFS, color="k", ls="--", lw=1, label="seuil silence")
    plt.xlabel("niveau RMS (dBFS)"); plt.ylabel("fichiers"); plt.legend(); plt.title("Niveau sonore des fichiers")
    plt.tight_layout(); plt.savefig(sortie / "fig2_niveaux.png"); plt.close()

    # 3. spectre mel moyen : drone vs pas_drone (échantillon de 300 fichiers par classe)
    rng = np.random.default_rng(0)
    centres = mel_vers_hz(np.linspace(hz_vers_mel(FMIN), hz_vers_mel(FMAX), N_MELS + 2))[1:-1]
    plt.figure(figsize=(8, 3.8))
    resultats = {}
    for cl, c in [("drone", "#e4572e"), ("pas_drone", "#4c8bf5")]:
        sel = ok[ok.classe == cl]
        sel = sel.iloc[rng.choice(len(sel), min(300, len(sel)), replace=False)]
        with Pool(4) as pool:
            sp = [s for s in pool.map(spectre_moyen, [str(base / f) for f in sel.fichier]) if s is not None]
        sp = np.array(sp)
        moy, et = sp.mean(0), sp.std(0)
        resultats[cl] = moy.tolist()
        plt.plot(centres, moy, color=c, label=f"{cl} ({len(sp)} fichiers)")
        plt.fill_between(centres, moy - et, moy + et, color=c, alpha=.12)
    plt.xscale("log"); plt.xlabel("fréquence (Hz)"); plt.ylabel("énergie log-mel")
    plt.title("Spectre moyen : où est l'énergie d'un drone ?"); plt.legend()
    plt.tight_layout(); plt.savefig(sortie / "fig3_spectre_moyen.png"); plt.close()

    # 4. exemples de spectrogrammes (1 s), sources libres uniquement
    exemples = []
    for cl, sources in [("drone", ["batear", "dronenoise", "neaptide", "svanstrom"]),
                        ("pas_drone", ["svanstrom", "esc50", "batear", "lasonotheque"])]:
        for s in sources:
            sel = ok[(ok.classe == cl) & (ok.source == s)]
            if cl == "pas_drone" and s == "svanstrom":
                sel = sel[sel.sous_classe.str.contains("heli", case=False, na=False)] if sel.sous_classe.str.contains("heli", case=False, na=False).any() else sel
            if len(sel):
                exemples.append(sel.iloc[rng.integers(len(sel))])
    fig, axs = plt.subplots(2, 4, figsize=(12, 5))
    for ax, e in zip(axs.flat, exemples):
        x, _ = sf.read(str(base / e.fichier), dtype="float32", always_2d=True)
        x = x.mean(axis=1)
        debut = max(0, len(x) // 2 - SR // 2)
        x = x[debut:debut + SR]
        x = x / (np.sqrt(np.mean(x ** 2)) + 1e-9) * 0.1
        ax.imshow(log_mel(x), origin="lower", aspect="auto", cmap="magma")
        ax.set_title(f"{e.classe} · {e.source}\n{e.sous_classe}", fontsize=8,
                     color="#e4572e" if e.classe == "drone" else "#4c8bf5")
        ax.set_xticks([]); ax.set_yticks([])
    fig.suptitle("Exemples : image mel 40 x 63 (1 seconde) que verra le CNN")
    plt.tight_layout(); plt.savefig(sortie / "fig4_exemples_spectrogrammes.png"); plt.close()
    return resultats, centres.tolist()


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--base", default=BASE_DEFAUT)
    p.add_argument("--processus", type=int, default=4)
    a = p.parse_args()
    base = Path(a.base)
    SORTIE.mkdir(parents=True, exist_ok=True)

    m = pd.read_csv(base / "metadata.csv")
    print(f"metadata.csv : {len(m)} fichiers")
    with Pool(a.processus) as pool:
        res = pool.map(verifier, [(str(base / f), d) for f, d in zip(m.fichier, m.duree_s)], chunksize=16)
    m = pd.concat([m, pd.DataFrame(res)], axis=1)

    # exclusions
    m["exclu"] = False
    m["raison"] = ""
    illisible = ~m.ok
    m.loc[illisible, ["exclu", "raison"]] = [True, "illisible"]
    silence = m.probleme.str.contains("quasi silencieux", na=False)
    m.loc[silence & ~m.exclu, ["exclu", "raison"]] = [True, "quasi silencieux"]
    dup = m.hash.notna() & m.duplicated("hash", keep="first")
    for i in m.index[dup & ~m.exclu]:
        premier = m.loc[(m.hash == m.at[i, "hash"])].index[0]
        m.at[i, "exclu"] = True
        m.at[i, "raison"] = f"doublon de {m.at[premier, 'fichier']}"
    lointain = m.classe == "drone_lointain"
    m.loc[lointain & ~m.exclu, "raison"] = "drone_lointain : hors entraînement (test de portée)"

    cols = ["fichier", "classe", "source", "session", "duree_s", "sr", "canaux", "duree_lue",
            "rms_dbfs", "crete_dbfs", "ecretage_pct", "probleme", "exclu", "raison"]
    m[cols].to_csv(SORTIE / "verification.csv", index=False)
    m.loc[m.exclu, ["fichier", "raison"]].to_csv(SORTIE / "exclusions.csv", index=False)

    spectres, centres = figures(m, base, SORTIE)

    ok = m[~m.exclu]
    resume = {
        "fichiers": int(len(m)), "exclus": int(m.exclu.sum()),
        "raisons": m.loc[m.exclu, "raison"].str.split(" de ").str[0].value_counts().to_dict(),
        "ecretes": int((m.ecretage_pct > SEUIL_ECRETAGE_PCT).sum()),
        "par_classe": ok.groupby("classe").agg(fichiers=("fichier", "size"), minutes=("duree_s", lambda x: round(x.sum() / 60, 1)),
                                               sessions=("session", "nunique")).to_dict("index"),
        "par_source": ok.groupby(["classe", "source"]).agg(fichiers=("fichier", "size"), minutes=("duree_s", lambda x: round(x.sum() / 60, 1)),
                                                           sessions=("session", "nunique")).reset_index().to_dict("records"),
        "niveau_median_dbfs": ok.groupby("classe").rms_dbfs.median().round(1).to_dict(),
        "spectre_moyen": spectres, "centres_hz": centres,
    }
    (SORTIE / "resume.json").write_text(json.dumps(resume, indent=1, ensure_ascii=False), encoding="utf-8")

    print(f"\nExclus : {resume['exclus']} / {resume['fichiers']}  {resume['raisons']}")
    print(f"Écrêtés (signalés, gardés) : {resume['ecretes']}")
    for cl, v in resume["par_classe"].items():
        print(f"  {cl:15s} {v['fichiers']:5d} fichiers  {v['minutes']:6.1f} min  {v['sessions']:4d} sessions")
    print(f"\nRésultats dans {SORTIE}")


if __name__ == "__main__":
    main()

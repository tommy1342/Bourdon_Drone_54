"""
03_decouper.py — Étape 3 : séparer les sons en train / validation / test, SANS fuite.

Règle d'or : deux morceaux d'un même enregistrement (même vol, même micro, même lieu)
ne doivent JAMAIS être l'un en entraînement et l'autre en test. Sinon l'IA « reconnaît
l'enregistrement » au lieu de reconnaître un drone, et le score de test est faux (trop beau).
On découpe donc par SESSION (colonne `session` de metadata.csv), jamais par fichier.

Méthode :
  - on enlève les fichiers exclus à l'étape 2 ; drone_lointain va dans un groupe à part « portee »
  - groupe = session ; si une source n'a qu'UNE session mais plusieurs enregistrements,
    on prend l'enregistrement comme groupe (signalé : séparation moins stricte)
  - strate = (classe, source, sous_classe) si elle a au moins 3 groupes, sinon (classe, source)
  - dans chaque strate, on répartit les groupes ~70 % / 15 % / 15 % des MINUTES (tirage fixe, graine 54)
  - une strate à 1 seul groupe va entièrement en train (signalé : non testable)

Sorties : ia_v2/sorties/03_decoupage/ (liste par fichier, résumé, figure)
          ia_v2/decoupage_groupes.csv  (liste FIGÉE groupe -> split, versionnée dans Git)

  python ia_v2/03_decouper.py --base "C:\\...\\Base_drone_v2"
"""

import argparse
import json
from pathlib import Path

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
import pandas as pd

ICI = Path(__file__).parent
BASE_DEFAUT = r"C:\Users\tommy\OneDrive\Bureau\TRAVAIL\PROJET\Hackathon 54 MILITAIRE\Base_drone_v2"
SORTIE = ICI / "sorties" / "03_decoupage"
FIGE = ICI / "decoupage_groupes.csv"
CIBLE = {"train": 0.70, "val": 0.15, "test": 0.15}
GRAINE = 54
CLIPS_INDEPENDANTS = {"svanstrom", "alemadi"}


def repartir(groupes: pd.DataFrame, rng) -> dict:
    """groupes : colonnes groupe, minutes. Renvoie {groupe: split}."""
    if len(groupes) == 1:
        return {groupes.groupe.iloc[0]: "train"}
    if len(groupes) == 2:
        g = groupes.sort_values("minutes", ascending=False).groupe.tolist()
        return {g[0]: "train", g[1]: "test"}
    # gros groupes d'abord (petit hasard pour départager), chacun va là où il manque le plus de minutes
    g = groupes.assign(h=rng.random(len(groupes))).sort_values(["minutes", "h"], ascending=[False, True])
    total = g.minutes.sum()
    rempli = {s: 0.0 for s in CIBLE}
    choix = {}
    for _, r in g.iterrows():
        vides = [s for s in CIBLE if rempli[s] == 0]          # ordre : train, val, test
        if vides and len(g) - len(choix) <= len(vides):     # garantir au moins 1 groupe par split
            s = vides[0]
        else:
            s = max(CIBLE, key=lambda k: CIBLE[k] * total - rempli[k])
        choix[r.groupe] = s
        rempli[s] += r.minutes
    return choix


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--base", default=BASE_DEFAUT)
    a = p.parse_args()
    SORTIE.mkdir(parents=True, exist_ok=True)
    rng = np.random.default_rng(GRAINE)

    m = pd.read_csv(Path(a.base) / "metadata.csv")
    excl = pd.read_csv(ICI / "sorties" / "02_explorer" / "exclusions.csv")
    m = m[~m.fichier.isin(excl.fichier)].copy()
    print(f"{len(m)} fichiers après exclusions de l'étape 2 ({len(excl)} exclus)")

    # groupe = session. Exception, seulement pour les sources dont les clips viennent d'enregistrements
    # DIFFÉRENTS (Svanström : vidéos distinctes ; Al-Emadi bruits : 5 sons distincts) : si un type de son
    # n'a qu'une session, on découpe par enregistrement, sinon il serait entièrement en train OU en test.
    # Jamais pour Batear : ses clips sont des morceaux consécutifs du MÊME vol (fuite garantie).
    m["groupe"] = m.session
    m["secours"] = False
    for niveau in (["classe", "source", "sous_classe"], ["classe", "source"]):
        for cle, d in m[m.source.isin(CLIPS_INDEPENDANTS) & ~m.secours].groupby(niveau):
            if d.session.nunique() == 1 and d.enregistrement.nunique() > 1:
                m.loc[d.index, "groupe"] = d.session + "::" + d.enregistrement
                m.loc[d.index, "secours"] = True

    # strates
    m["strate"] = m.classe + "|" + m.source
    for (cl, src, sc), d in m.groupby(["classe", "source", "sous_classe"]):
        if d.groupe.nunique() >= 3:
            m.loc[d.index, "strate"] = f"{cl}|{src}|{sc}"

    m["split"] = None
    m.loc[m.classe == "drone_lointain", "split"] = "portee"
    notes = []
    # une session peut toucher plusieurs strates (ex. un son ESC-50 coupé en 2 catégories) :
    # chaque groupe est rangé dans la strate où il a le plus de minutes, puis TOUT le groupe suit le même split
    app = m[m.classe != "drone_lointain"]
    gr = app.groupby(["groupe", "strate"]).duree_s.sum().div(60).rename("minutes").reset_index()
    gr = gr.sort_values("minutes", ascending=False).drop_duplicates("groupe")
    gr["minutes"] = gr.groupe.map(app.groupby("groupe").duree_s.sum().div(60))
    choix = {}
    for strate, d in gr.groupby("strate"):
        choix.update(repartir(d[["groupe", "minutes"]], rng))
        if len(d) == 1:
            notes.append(f"{strate} ({app[app.strate == strate].sous_classe.iloc[0]}) : un seul groupe -> tout en train (non testable)")
    m.loc[app.index, "split"] = app.groupe.map(choix)

    # vérification anti-fuite : un groupe = un seul split (hors « portee », test de distance à part)
    fuite = m[m.split != "portee"].groupby("groupe").split.nunique()
    assert (fuite == 1).all(), f"FUITE : {list(fuite[fuite > 1].index)}"
    partage = set(m.loc[m.split == "portee", "session"]) & set(m.loc[m.split == "train", "session"])
    if partage:
        notes.append("portee : vols " + ", ".join(sorted(partage)) + " dont la partie proche (< 150 m) est en train -> test de portée indicatif")
    for (cl, src, sc), d in m[m.secours].groupby(["classe", "source", "sous_classe"]):
        notes.append(f"{cl}|{src}|{sc} : une seule session -> découpé par enregistrement (séparation moins stricte)")

    # sauvegardes
    m[["fichier", "classe", "sous_classe", "source", "session", "groupe", "duree_s", "split"]].to_csv(SORTIE / "decoupage.csv", index=False)
    m.groupby("groupe").agg(classe=("classe", "first"), source=("source", "first"), split=("split", "first"),
                            fichiers=("fichier", "size"), minutes=("duree_s", lambda x: round(x.sum() / 60, 2))).to_csv(FIGE)

    t = m.pivot_table(index="split", columns="classe", values="duree_s", aggfunc="sum").fillna(0).div(60).round(1)
    t = t.reindex(["train", "val", "test", "portee"])
    par_source = m.pivot_table(index=["classe", "source"], columns="split", values="duree_s", aggfunc="sum").fillna(0).div(60).round(1)
    resume = {
        "minutes_par_split": t.fillna(0).to_dict("index"),
        "fichiers_par_split": m.groupby("split").size().to_dict(),
        "groupes_par_split": m.groupby("split").groupe.nunique().to_dict(),
        "minutes_par_source": {f"{k[0]}|{k[1]}": v for k, v in par_source.to_dict("index").items()},
        "notes": notes,
    }
    (SORTIE / "resume.json").write_text(json.dumps(resume, indent=1, ensure_ascii=False), encoding="utf-8")

    # figure
    fig, axs = plt.subplots(1, 2, figsize=(12, 4.2), gridspec_kw={"width_ratios": [1, 1.6]})
    t.drop(index="portee").plot.bar(ax=axs[0], color={"drone": "#e4572e", "pas_drone": "#4c8bf5", "drone_lointain": "#f3a712"}, rot=0)
    axs[0].set_ylabel("minutes"); axs[0].set_title("Minutes par groupe (train / val / test)")
    ps = par_source.reindex(columns=["train", "val", "test"]).fillna(0)
    ps = ps[ps.sum(axis=1) > 0]
    ps.div(ps.sum(axis=1), axis=0).mul(100).plot.barh(stacked=True, ax=axs[1], color=["#3a3f44", "#8fa3b8", "#e0c341"])
    axs[1].set_xlabel("% des minutes de la source"); axs[1].set_title("Chaque source est répartie (par session)")
    axs[1].set_yticklabels([f"{c} · {s}" for c, s in ps.index], fontsize=8)
    plt.tight_layout(); plt.savefig(SORTIE / "fig_decoupage.png", dpi=110); plt.close()

    print("\nMinutes par split :"); print(t.fillna(0).to_string())
    print("\nGroupes par split :", resume["groupes_par_split"])
    print("\nÀ savoir :"); [print("  - " + n) for n in notes]
    print(f"\nListe figée : {FIGE}")


if __name__ == "__main__":
    main()

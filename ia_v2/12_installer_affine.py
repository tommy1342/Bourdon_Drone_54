"""
12_installer_affine.py — Étape 12 : met le modèle affiné sur le golden set (étape 10) en service dans la page Test.

  1. exporte sorties/10_affinage/courant.keras au format de la page (même code que l'étape 9)
     → sorties/10_affinage/modele_web.json, avec son seuil et un numéro de version
  2. garde l'ancien modèle de la page : sorties/08_export/modele_web_avant_golden.json
  3. installe le nouveau : sorties/08_export/modele_web.json (celui que sert /api/modele)
  4. recalcule, avec le nouveau modèle, les probabilités rangées dans les fiches du golden set
     (l'ancienne série est gardée dans « probas_ancien_modele »), pour que le « seuil conseillé » de la page reste juste

Pour revenir à l'ancien modèle : python 12_installer_affine.py --revenir
"""
import argparse
import importlib.util
import json
import shutil
from pathlib import Path

import numpy as np

ICI = Path(__file__).parent
E10 = ICI / "sorties" / "10_affinage"
E13 = ICI / "sorties" / "13_entrainement"
E8 = ICI / "sorties" / "08_export"
GOLDEN = ICI / "sorties" / "golden"
# modèle en service : v2 = étape 13 (annotations de Tom + drones faibles fabriqués), seuil à 6 % de fausses images
MODELE = E13 / "courant.keras"
VERSION = "golden-2026-12-12-v2"
SEUIL = 0.94


def module(nom):
    spec = importlib.util.spec_from_file_location(nom.replace(".py", ""), ICI / nom)
    m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m); return m


def installer():
    ex = module("09_export_web.py")
    ex.MODELE = MODELE
    ex.SORTIE = MODELE.parent / "modele_web.json"
    ex.main()
    j = json.loads(ex.SORTIE.read_text(encoding="utf-8"))
    j.update({"seuil": SEUIL, "version": VERSION, "source": f"{MODELE.parent.name}/{MODELE.name} (golden set du 12/12, {VERSION})"})
    ex.SORTIE.write_text(json.dumps(j), encoding="utf-8")
    sauve = E8 / "modele_web_avant_golden.json"
    if not sauve.exists():
        shutil.copyfile(E8 / "modele_web.json", sauve)
    shutil.copyfile(ex.SORTIE, E8 / "modele_web.json")
    print(f"installé : {E8 / 'modele_web.json'} (version {VERSION}, seuil {SEUIL}) · ancien gardé : {sauve.name}")
    fiches()


def fiches():
    import tensorflow as tf
    import mel
    m = tf.keras.models.load_model(MODELE, compile=False)
    conf = json.loads((ICI / "sorties" / "04_features" / "config.json").read_text())
    import wave
    n = 0
    for fj in sorted(GOLDEN.glob("ics43434/*/*.json")):
        d = json.loads(fj.read_text(encoding="utf-8"))
        wav = fj.with_suffix(".wav")
        if not wav.exists() or d.get("probas_modele") == VERSION:
            continue
        with wave.open(str(wav)) as w:
            s = np.frombuffer(w.readframes(w.getnframes()), "<i2").astype(np.float32) / 32768
        X = np.stack([mel.logmel(x, "B") for x in mel.fenetres(s)])
        p = m.predict(((X - conf["mu"]) / conf["sigma"])[..., None], batch_size=256, verbose=0).ravel()
        if "probas" in d and "probas_ancien_modele" not in d:
            d["probas_ancien_modele"] = d["probas"]
        d["probas"] = [round(float(x), 4) for x in p]
        d["probas_modele"] = VERSION
        fj.write_text(json.dumps(d, ensure_ascii=False, indent=1), encoding="utf-8")
        n += 1
    print(f"fiches du golden set mises à jour : {n}")


def revenir():
    sauve = E8 / "modele_web_avant_golden.json"
    shutil.copyfile(sauve, E8 / "modele_web.json")
    for fj in sorted(GOLDEN.glob("ics43434/*/*.json")):
        d = json.loads(fj.read_text(encoding="utf-8"))
        if "probas_ancien_modele" in d:
            d["probas"] = d.pop("probas_ancien_modele"); d.pop("probas_modele", None)
            fj.write_text(json.dumps(d, ensure_ascii=False, indent=1), encoding="utf-8")
    print("ancien modèle remis en service")


if __name__ == "__main__":
    a = argparse.ArgumentParser(); a.add_argument("--revenir", action="store_true")
    (revenir if a.parse_args().revenir else installer)()

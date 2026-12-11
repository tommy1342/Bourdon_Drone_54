"""
mel.py — LE calcul des images (spectrogrammes log-mel) partagé par tous les scripts de l'IA
et reproduit à l'identique en C sur la carte (firmware/commun/mel_features.h).

Une image = 1 seconde de son (16 000 échantillons) :
  1. normalisation du niveau : la fenêtre est ramenée à un RMS de 0,1
     (l'IA ne doit pas apprendre « fort = drone » ; le niveau d'origine est gardé à part)
  2. STFT centrée (fenêtre de Hann périodique, zéros aux bords), pas de 256 -> 63 trames
  3. puissance -> bancs mel (Slaney, comme librosa) -> dB, plancher à (max - 80 dB)
  4. standardisation globale (moyenne / écart-type calculés sur le train, étape 4)

Deux réglages comparés à l'étape 4 :
  A : FFT 512,  40 bandes, 50–8000 Hz  (ancien SVM)
  B : FFT 1024, 64 bandes, 50–4000 Hz  (plus fin là où sont les harmoniques des hélices)
"""

import numpy as np

SR = 16000
WIN = 16000          # 1 s
HOP = 256
N_FRAMES = 1 + WIN // HOP     # 63
NORM_RMS = 0.1
TOP_DB = 80.0

CONFIGS = {
    "A": {"n_fft": 512, "n_mels": 40, "fmin": 50.0, "fmax": 8000.0},
    "B": {"n_fft": 1024, "n_mels": 64, "fmin": 50.0, "fmax": 4000.0},
}


def hz_vers_mel(f):
    f = np.asarray(f, dtype=np.float64)
    lin = f / (200.0 / 3)
    log = 15.0 + np.log(np.maximum(f, 1e-9) / 1000.0) / (np.log(6.4) / 27.0)
    return np.where(f >= 1000.0, log, lin)


def mel_vers_hz(m):
    m = np.asarray(m, dtype=np.float64)
    return np.where(m >= 15.0, 1000.0 * np.exp((np.log(6.4) / 27.0) * (m - 15.0)), m * (200.0 / 3))


def banc_mel(cfg):
    """Matrice (n_mels, n_fft/2+1) identique à librosa.filters.mel(htk=False, norm='slaney')."""
    n_fft, n_mels = cfg["n_fft"], cfg["n_mels"]
    freqs = np.linspace(0, SR / 2, n_fft // 2 + 1)
    mel_f = mel_vers_hz(np.linspace(hz_vers_mel(cfg["fmin"]), hz_vers_mel(cfg["fmax"]), n_mels + 2))
    fdiff = np.diff(mel_f)
    ramps = mel_f[:, None] - freqs[None, :]
    w = np.zeros((n_mels, len(freqs)))
    for i in range(n_mels):
        w[i] = np.maximum(0, np.minimum(-ramps[i] / fdiff[i], ramps[i + 2] / fdiff[i + 1]))
    w *= (2.0 / (mel_f[2:n_mels + 2] - mel_f[:n_mels]))[:, None]
    return w.astype(np.float32)


def hann(n):
    return (0.5 - 0.5 * np.cos(2 * np.pi * np.arange(n) / n)).astype(np.float32)   # périodique (librosa)


_cache = {}


def _tables(nom):
    if nom not in _cache:
        cfg = CONFIGS[nom]
        _cache[nom] = (hann(cfg["n_fft"]), banc_mel(cfg))
    return _cache[nom]


def niveau_dbfs(w):
    return float(20 * np.log10(np.sqrt(np.mean(np.asarray(w, np.float64) ** 2)) + 1e-12))


def logmel(w, nom="B"):
    """w : 16 000 échantillons (±1). Renvoie (n_mels, 63) en dB, AVANT standardisation globale."""
    cfg = CONFIGS[nom]
    n_fft = cfg["n_fft"]
    fen, fb = _tables(nom)
    w = np.asarray(w, dtype=np.float32)
    if len(w) < WIN:
        w = np.pad(w, (0, WIN - len(w)))
    w = w[:WIN]
    rms = np.sqrt(np.mean(w.astype(np.float64) ** 2))
    w = w * (NORM_RMS / rms if rms > 1e-9 else 0.0)
    x = np.pad(w, (n_fft // 2, n_fft // 2))                          # centré, zéros aux bords
    trames = np.lib.stride_tricks.sliding_window_view(x, n_fft)[::HOP][:N_FRAMES]
    p = np.abs(np.fft.rfft(trames * fen, axis=1)) ** 2               # (63, n_fft/2+1)
    db = 10.0 * np.log10(np.maximum(p @ fb.T, 1e-10))                # (63, n_mels)
    db = np.maximum(db, db.max() - TOP_DB)
    return db.T.astype(np.float32)


def fenetres(signal, pas=WIN // 2):
    """Découpe un son en fenêtres de 1 s (pas 0,5 s). Un son plus court qu'1 s donne 1 fenêtre complétée de zéros."""
    signal = np.asarray(signal, dtype=np.float32)
    if len(signal) <= WIN:
        return [np.pad(signal, (0, WIN - len(signal)))]
    return [signal[d:d + WIN] for d in range(0, len(signal) - WIN + 1, pas)]


# ------------------------------------------------------------- export pour le C
def ecrire_tables_c(nom, chemin, mu, sigma):
    """Écrit mel_tables.h : constantes, fenêtre de Hann, banc mel creux, standardisation."""
    cfg = CONFIGS[nom]
    n_fft, n_mels = cfg["n_fft"], cfg["n_mels"]
    fen, fb = _tables(nom)
    start, length, poids = [], [], []
    for m in range(n_mels):
        nz = np.nonzero(fb[m])[0]
        s, e = (int(nz[0]), int(nz[-1]) + 1) if len(nz) else (0, 0)
        start.append(s); length.append(e - s); poids.extend(fb[m, s:e].tolist())
    off = np.concatenate([[0], np.cumsum(length)[:-1]]).astype(int).tolist()

    def tab(vals, par_ligne=8):
        def c(v):
            t = f"{v:.9g}"
            return (t if any(ch in t for ch in ".e") else t + ".0") + "f"     # 0 -> 0.0f (C valide)
        vals = [c(v) for v in vals]
        return ",\n  ".join(", ".join(vals[i:i + par_ligne]) for i in range(0, len(vals), par_ligne))

    h = f"""// Fichier GÉNÉRÉ par ia_v2/04_features.py (réglage {nom}) — ne pas modifier à la main.
// Doit rester identique au calcul Python de ia_v2/mel.py.
#pragma once
#define MEL_SR {SR}
#define MEL_WIN {WIN}
#define MEL_HOP {HOP}
#define MEL_N_FFT {n_fft}
#define MEL_N_BINS {n_fft // 2 + 1}
#define MEL_N_MELS {n_mels}
#define MEL_N_FRAMES {N_FRAMES}
#define MEL_NORM_RMS {NORM_RMS}f
#define MEL_TOP_DB {TOP_DB}f
#define MEL_MU {mu:.9g}f      // standardisation globale (train)
#define MEL_SIGMA {sigma:.9g}f

static const float MEL_HANN[{n_fft}] = {{
  {tab(fen.tolist())}
}};
static const unsigned short MEL_START[{n_mels}] = {{ {", ".join(map(str, start))} }};
static const unsigned short MEL_LEN[{n_mels}] = {{ {", ".join(map(str, length))} }};
static const unsigned short MEL_OFF[{n_mels}] = {{ {", ".join(map(str, off))} }};
static const float MEL_W[{len(poids)}] = {{
  {tab(poids)}
}};
"""
    with open(chemin, "w", encoding="utf-8") as f:
        f.write(h)

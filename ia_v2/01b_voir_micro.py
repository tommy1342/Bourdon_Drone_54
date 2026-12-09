"""
01b_voir_micro.py — Voir le son du micro en DIRECT (n'enregistre rien).

Fenêtre avec 2 graphiques mis à jour 10 fois par seconde :
  1) la COURBE du son (la dernière seconde) : ça bouge quand tu parles ;
  2) le SPECTRE : quelles fréquences sont présentes (un sifflement = un pic,
     un drone = plusieurs pics régulièrement espacés, ses "harmoniques").

Marche avec les deux firmwares (ESP-IDF "enregistreur" ou Arduino "enregistreur_arduino").
Lancer :  python ia_v2/01b_voir_micro.py                 (ferme la fenêtre pour arrêter)
Écouter : python ia_v2/01b_voir_micro.py --ecouter       (le son sort aussi sur le PC)
          --gain 30 : amplification (le micro est faible) ; utilise un CASQUE (sinon larsen)
          nécessite une fois : pip install sounddevice
"""
import argparse
import struct
import threading
from collections import deque

import numpy as np
import serial
import matplotlib.pyplot as plt
from matplotlib.animation import FuncAnimation

# ---------- Bloc 1 : le contrat avec le firmware (le même que 01_enregistrer.py) ----------
REPERE = b"B54A"
N_ECH = 256
TAILLE_PAQUET = 4 + 4 + 3 * N_ECH   # 776 octets
FS = 16000
N_FFT = 2048                        # 128 ms de son pour calculer le spectre


def decoder_24bits(octets):
    b = np.frombuffer(octets, dtype=np.uint8).reshape(-1, 3).astype(np.int32)
    v = b[:, 0] | (b[:, 1] << 8) | (b[:, 2] << 16)
    return np.where(v >= 1 << 23, v - (1 << 24), v)


# ---------- Bloc 2 : un "lecteur" qui écoute l'USB en arrière-plan ----------
class Lecteur(threading.Thread):
    """Tourne en parallèle de la fenêtre : lit les paquets et garde la dernière seconde de son."""

    def __init__(self, port):
        super().__init__(daemon=True)
        self.ser = serial.Serial(port, 115200, timeout=0.2)
        self.son = deque(maxlen=FS)       # file qui ne garde que les 16 000 derniers échantillons
        self.a_jouer = deque(maxlen=FS // 2)  # file pour le haut-parleur (0,5 s max de retard)
        self.perdus, self.dernier, self.actif = 0, None, True

    def run(self):
        tampon = b""
        self.ser.reset_input_buffer()
        while self.actif:
            tampon += self.ser.read(4096)
            while True:
                i = tampon.find(REPERE)
                if i < 0:
                    tampon = tampon[-3:]
                    break
                if len(tampon) - i < TAILLE_PAQUET:
                    tampon = tampon[i:]
                    break
                paquet = tampon[i:i + TAILLE_PAQUET]
                tampon = tampon[i + TAILLE_PAQUET:]
                numero = struct.unpack("<I", paquet[4:8])[0]
                if self.dernier is not None and numero != self.dernier + 1:
                    self.perdus += (numero - self.dernier - 1) % 2**32
                self.dernier = numero
                x = decoder_24bits(paquet[8:]) / 2**23   # nombres entre -1 et +1
                self.son.extend(x)
                self.a_jouer.extend(x)
        self.ser.close()


# ---------- Bloc 3 : la fenêtre et ses 2 graphiques ----------
def main():
    p = argparse.ArgumentParser(description="Voir le son du micro en direct")
    p.add_argument("--port", default="COM13")
    p.add_argument("--ecouter", action="store_true", help="jouer le son du micro sur le PC")
    p.add_argument("--gain", type=float, default=30, help="amplification pour l'écoute")
    opts = p.parse_args()

    lecteur = Lecteur(opts.port)
    lecteur.start()

    # ---------- Bloc 3b (option) : envoyer le son au haut-parleur / casque du PC ----------
    sortie = None
    if opts.ecouter:
        import sounddevice as sd
        etat = {"moy": 0.0}

        def remplir(outdata, frames, temps, status):
            n = min(frames, len(lecteur.a_jouer))
            x = np.array([lecteur.a_jouer.popleft() for _ in range(n)] + [0.0] * (frames - n))
            etat["moy"] = 0.999 * etat["moy"] + 0.001 * x.mean()   # retire le décalage continu
            outdata[:, 0] = np.clip((x - etat["moy"]) * opts.gain, -1, 1)

        sortie = sd.OutputStream(samplerate=FS, channels=1, blocksize=512, callback=remplir)
        sortie.start()
        print(f"Écoute en cours (gain x{opts.gain:g}). Mets un casque pour éviter le larsen.")

    fig, (ax1, ax2) = plt.subplots(2, 1, figsize=(10, 7))
    fig.canvas.manager.set_window_title("BOURDONS 54 - micro en direct")
    t = np.arange(FS) / FS
    courbe, = ax1.plot(t, np.zeros(FS), lw=0.6)
    ax1.set(xlim=(0, 1), ylim=(-0.05, 0.05), xlabel="temps (s)", ylabel="amplitude",
            title="1) Le son : la dernière seconde")
    texte = ax1.text(0.01, 0.88, "", transform=ax1.transAxes)

    freqs = np.fft.rfftfreq(N_FFT, 1 / FS)
    spectre, = ax2.plot(freqs, np.full(len(freqs), -140.0), lw=0.8, color="tab:orange")
    ax2.set(xlim=(0, 8000), ylim=(-140, -20), xlabel="fréquence (Hz)", ylabel="niveau (dB)",
            title="2) Le spectre : quelles fréquences sont présentes")
    fenetre_hann = np.hanning(N_FFT)

    # ---------- Bloc 4 : mise à jour, appelée toutes les 100 ms ----------
    def mettre_a_jour(_):
        x = np.array(lecteur.son)
        if len(x) < N_FFT:
            texte.set_text("En attente du son... (XIAO branchée ? moniteur série fermé ?)")
            return
        x = x - x.mean()                                  # retire le décalage continu du micro
        y = np.zeros(FS)
        y[-len(x):] = x
        courbe.set_ydata(y)
        lim = max(0.002, 1.2 * np.abs(x).max())           # zoom automatique sur la courbe
        ax1.set_ylim(-lim, lim)

        bloc = x[-N_FFT:] * fenetre_hann                  # les 128 dernières ms, adoucies aux bords
        spectre.set_ydata(20 * np.log10(np.abs(np.fft.rfft(bloc)) / (N_FFT / 4) + 1e-12))

        db = 20 * np.log10(np.sqrt(np.mean(x[-1600:] ** 2)) + 1e-12)
        texte.set_text(f"niveau : {db:6.1f} dBFS   |   paquets perdus : {lecteur.perdus}")

    anim = FuncAnimation(fig, mettre_a_jour, interval=100, cache_frame_data=False)
    plt.tight_layout()
    plt.show()                                            # bloque jusqu'à la fermeture de la fenêtre
    lecteur.actif = False
    if sortie is not None:
        sortie.stop()


if __name__ == "__main__":
    main()

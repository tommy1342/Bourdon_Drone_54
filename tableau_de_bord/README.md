# Tableau de bord du PC central (C2) — BOURDONS 54

Page web qui affiche en direct les balises acoustiques posées sur le terrain : carte satellite,
ondes d'écoute, cercles de détection, alertes, terminal et marques tactiques des soldats.

```
Balises (XIAO ESP32-S3 + Wio-SX1262)  ──LoRa 868 MHz, AES-GCM──►  Passerelle (XIAO ESP32-S3 + Wio-SX1262 + NFC PN532)
                                                                        │ USB, une ligne JSON par trame
                                                                        ▼
                                                       serveur.py (Python, ce dossier)  ──WebSocket──►  page web
                                                                        │
                                                                        └─► data/ : historique.csv, notes.json, balises.json
```

## Installation (une fois)

```powershell
cd C:\h54\Bourdon_Drone_54
.\.venv\Scripts\Activate.ps1
pip install -r tableau_de_bord\requirements.txt
```

La carte du site (photo IGN + calque routes/bâtiments, 2 km autour du site) est déjà dans
`static/tuiles/`. Pour un autre site : `python telecharger_carte.py --lat .. --lon ..`
(sans tuiles, la page va les chercher sur internet).

## Lancer

```powershell
cd tableau_de_bord
python serveur.py --simulation     # sans matériel : 3 fausses balises + un drone qui passe
python serveur.py --port COM14     # avec la passerelle branchée (mets son vrai port COM)
```

Puis ouvrir **http://localhost:8054**. Clique « Activer le son » une fois (le navigateur l'exige).
Pour l'ouvrir depuis un autre PC du réseau : `--hote 0.0.0.0`, puis `http://<IP du PC>:8054`.

## Fichiers

| Fichier | Rôle |
|---|---|
| `serveur.py` | Lit la passerelle (USB), sert la page, envoie les mises à jour en direct (WebSocket), API |
| `etat.py` | Mémoire du C2 : balises, alertes, journal, notes, NFC ; sauvegarde dans `data/` |
| `lora.py` | Déchiffre les trames (AES-256-GCM) et rejette les trames rejouées |
| `simulateur.py` | Fausse passerelle pour développer / répéter la démo sans matériel |
| `telecharger_carte.py` | Télécharge la carte IGN pour travailler hors ligne |
| `static/` | La page : `index.html`, `style.css`, `app.js` (+ Leaflet et milsymbol dans `vendor/`) |
| `firmware_passerelle_nfc/` | Firmware de la passerelle = V1 de l'équipe + lecteur NFC PN532 |

## Messages attendus de la passerelle (USB, 115200 bauds, une ligne JSON)

- Trame LoRa : `{"type":"lora_frame","payload":{"sender":"B1","seq":42,"kind":"HEARTBEAT","rssi_dbm":-88,"snr_db":7.5,"nonce_b64":"…","ct_b64":"…"}}`
- Tag NFC : `{"type":"nfc_tag","payload":{"uid":"04A1B2C3D4"}}`
- Journal : `{"type":"bridge_log","payload":{"level":"INFO","msg":"…"}}`

Contenu chiffré utilisé par le C2 :
- `HEARTBEAT` : `battery_v`, `fix` (OK/FALLBACK), `lat`, `lon`, `sats`
- `DETECT_AMBER` / `DETECT_RED` : `confidence`, et **`dbfs`** (niveau sonore) pour la taille du cercle.
  Sans `dbfs`, le cercle est affiché en pointillés « distance inconnue ».
- `TAMPER`, `IMPACT`, `GPS_JAM` : incidents.

Alarme sonore + acquittement : `DETECT_RED`, `TAMPER`, `IMPACT`.

## Licences
Carte : © IGN (Licence Ouverte Etalab 2.0). Leaflet (BSD-2), milsymbol (MIT).

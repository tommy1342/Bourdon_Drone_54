# Site du PC central (C2) — BOURDONS 54

Un écran d'accueil, deux modes :

| Mode | À quoi il sert | Radio |
|---|---|---|
| **Démo** | Vidéo de présentation : poser des balises au clic, lancer des drones (scénarios, types), portée réglable, détection, triangulation, mode cinéma, **démo vidéo automatique (~90 s)** | aucune, tout tourne dans le navigateur |
| **Opérationnel** | Préparer une mission : zone, base de balises, scan NFC, placement sur la carte, **coordonnées pour le pilote du drone**, GPS réel et écart, marques des soldats, fiche mission | **muette** : rien n'est envoyé, les trames LoRa sont ignorées |

## Installation (une fois)

```powershell
cd C:\h54\Bourdon_Drone_54
.\.venv\Scripts\Activate.ps1
pip install -r tableau_de_bord\requirements.txt
```

## Lancer

```powershell
cd tableau_de_bord
python serveur.py                  # sans passerelle
python serveur.py --port COM14     # avec la passerelle branchée (pour le lecteur NFC)
```

Puis ouvrir **http://localhost:8054**.

- Démo : bouton « Lancer la démo vidéo », puis enregistrer l'écran (Win + Alt + R avec la Xbox Game Bar).
  Touche **C** = mode cinéma (carte plein écran). `demo.html#video` lance la démo directement.
- Opérationnel : choisir la zone → « Scanner une balise » → cliquer sur la carte → « Copier » les coordonnées.

## Carte
Photo aérienne IGN + calque routes/bâtiments (bouton « Calque »), déjà téléchargés pour Haguenau
(4 km × 4 km autour de 48.81262, 7.83876) dans `static/tuiles/` → marche sans internet.
Nouvelle zone : depuis la page (case « Télécharger la carte ») ou `python telecharger_carte.py --lat .. --lon ..`.

## Fichiers

| Fichier | Rôle |
|---|---|
| `serveur.py` | Sert les pages, API du mode opérationnel, lit le lecteur NFC de la passerelle |
| `mission.py` | Mode opérationnel : zone, base de balises, placements, GPS, notes, journal, nouvelle mission |
| `telecharger_carte.py` | Télécharge la carte IGN d'une zone (hors ligne) |
| `config/zones.json` | Zones préparées |
| `config/balises_connues.json` | Base de balises préremplie (id, nom, tag NFC) |
| `static/index.html` | Accueil |
| `static/demo.html` + `demo.js` | Mode démo (simulation dans le navigateur) |
| `static/operationnel.html` + `operationnel.js` | Mode opérationnel |
| `static/commun.js` | Carte, balises et ondes, symboles APP-6, outils de marquage, terminal |
| `firmware_passerelle_nfc/` | Firmware passerelle = V1 de l'équipe + lecteur NFC PN532 |
| `plus_tard/` | Déchiffrement LoRa et état en écoute (prêts, pas encore branchés) |
| `data/` | Mission en cours, journal, archives (exclu de Git) |

## Passerelle → PC (USB, 115200 bauds, une ligne JSON)
- Tag NFC : `{"type":"nfc_tag","payload":{"uid":"04A1B2C3D4"}}` ← seul message utilisé pour l'instant
- Trame LoRa : `{"type":"lora_frame",...}` ← ignorée (mode muet)

## Licences
Carte © IGN (Licence Ouverte Etalab 2.0). Leaflet (BSD-2), milsymbol (MIT).

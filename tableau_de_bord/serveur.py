"""
serveur.py — Le PC central (C2) de BOURDONS 54.

Rôle :
  passerelle ESP32-S3 (USB) --lignes JSON--> [ce serveur] --WebSocket--> page web (carte)
                                               |
                                               +--> data/ (historique CSV, notes, balises)

Lancement (dans le dossier tableau_de_bord) :
  python serveur.py --simulation        # sans matériel : 3 fausses balises
  python serveur.py --port COM14        # avec la passerelle branchée en USB
Puis ouvrir http://localhost:8054 dans le navigateur.
"""

import argparse
import asyncio
import json
import threading
import time
from contextlib import asynccontextmanager
from pathlib import Path

import uvicorn
from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from etat import Etat

ICI = Path(__file__).parent

parser = argparse.ArgumentParser(description="PC central BOURDONS 54")
parser.add_argument("--port", help="port série de la passerelle (ex. COM14)")
parser.add_argument("--baud", type=int, default=115200)
parser.add_argument("--simulation", action="store_true", help="fausses balises, sans matériel")
parser.add_argument("--web", type=int, default=8054, help="port de la page web (défaut 8054)")
parser.add_argument("--hote", default="127.0.0.1", help="0.0.0.0 pour l'ouvrir aux autres PC du réseau")
ARGS = parser.parse_args()

clients: set[WebSocket] = set()
file_envoi: asyncio.Queue = None
etat: Etat = None
serie = {"port": None}           # objet serial.Serial ouvert (pour envoyer des commandes)


def envoyer(msg: dict):
    """Appelé par Etat : met le message dans la file, le diffuseur l'envoie à toutes les pages."""
    if file_envoi is not None:
        file_envoi.put_nowait(msg)


# ---------------------------------------------------------------- tâches de fond
async def diffuseur():
    while True:
        msg = await file_envoi.get()
        morts = []
        for ws in list(clients):
            try:
                await ws.send_json(msg)
            except Exception:
                morts.append(ws)
        for ws in morts:
            clients.discard(ws)


async def horloge():
    while True:
        etat.tic()
        await asyncio.sleep(1)


def lecteur_serie(boucle: asyncio.AbstractEventLoop):
    """Thread : lit la passerelle ligne par ligne, se reconnecte tout seul si on la débranche."""
    import serial  # pyserial

    while True:
        try:
            with serial.Serial(ARGS.port, ARGS.baud, timeout=0.5) as s:
                serie["port"] = s
                boucle.call_soon_threadsafe(etat.set_passerelle, "connectee", ARGS.port, "usb")
                boucle.call_soon_threadsafe(etat.log, "INFO", f"Passerelle connectée sur {ARGS.port}")
                tampon = b""
                while True:
                    tampon += s.read(512)
                    while b"\n" in tampon:
                        ligne, tampon = tampon.split(b"\n", 1)
                        ligne = ligne.strip()
                        if not ligne:
                            continue
                        try:
                            obj = json.loads(ligne.decode("utf-8", "replace"))
                        except json.JSONDecodeError:
                            continue  # texte de debug de la carte : ignoré
                        boucle.call_soon_threadsafe(etat.traiter_ligne, obj)
        except Exception as e:  # port absent, câble débranché...
            serie["port"] = None
            boucle.call_soon_threadsafe(etat.set_passerelle, "deconnectee", f"{ARGS.port} : {e}", "usb")
            time.sleep(2)


def commande_passerelle(cmd: dict) -> bool:
    """Envoie une commande JSON (ARM/SAFE/DROP...) à la passerelle, qui la transmet en LoRa."""
    s = serie["port"]
    if s is None:
        return False
    s.write((json.dumps(cmd) + "\n").encode())
    return True


@asynccontextmanager
async def cycle_de_vie(app: FastAPI):
    global file_envoi, etat
    file_envoi = asyncio.Queue()
    dossier = ICI / ("data_simulation" if ARGS.simulation else "data")
    etat = Etat(envoyer, dossier)
    taches = [asyncio.create_task(diffuseur()), asyncio.create_task(horloge())]
    if ARGS.simulation:
        from simulateur import simuler
        etat.set_passerelle("connectee", "simulation (aucun matériel)", "simulation")
        taches.append(asyncio.create_task(simuler(etat.traiter_ligne)))
    elif ARGS.port:
        threading.Thread(target=lecteur_serie, args=(asyncio.get_running_loop(),), daemon=True).start()
    else:
        etat.set_passerelle("deconnectee", "aucun port : relance avec --port COMx ou --simulation")
    yield
    for t in taches:
        t.cancel()


app = FastAPI(lifespan=cycle_de_vie)


# ------------------------------------------------------------------- WebSocket
@app.websocket("/ws")
async def ws_route(ws: WebSocket):
    await ws.accept()
    clients.add(ws)
    await ws.send_json({"t": "instantane", "d": etat.instantane()})
    try:
        while True:
            await ws.receive_text()   # la page n'envoie rien par ici (tout passe par /api)
    except WebSocketDisconnect:
        clients.discard(ws)


# ----------------------------------------------------------------------- API
@app.post("/api/alertes/{aid}/acquitter")
async def api_acquitter(aid: str, corps: dict):
    return {"ok": etat.acquitter(aid, corps.get("operateur", ""))}


@app.post("/api/notes")
async def api_note(corps: dict):
    return etat.ajouter_note(corps)


@app.delete("/api/notes/{nid}")
async def api_supprimer_note(nid: str):
    etat.supprimer_note(nid)
    return {"ok": True}


@app.post("/api/balises/associer")
async def api_associer(corps: dict):
    etat.associer(corps["uid"], corps["id"], corps.get("nom", ""), corps.get("symbole", ""))
    return {"ok": True}


@app.post("/api/balises/{bid}/position")
async def api_position(bid: str, corps: dict):
    etat.position(bid, corps.get("lat"), corps.get("lon"), bool(corps.get("figee")))
    return {"ok": True}


@app.post("/api/balises/{bid}/reinit_compteur")
async def api_reinit(bid: str):
    etat.reinit_compteur(bid)
    return {"ok": True}


@app.post("/api/commande")
async def api_commande(corps: dict):
    ok = commande_passerelle(corps)
    etat.log("INFO" if ok else "ERREUR", f"Commande {corps.get('cmd')} " + ("envoyée" if ok else "impossible : passerelle absente"))
    return {"ok": ok}


@app.post("/api/sim/nfc")
async def api_sim_nfc(corps: dict):
    """Simulation uniquement : fait comme si on avait scanné un tag NFC sur la passerelle."""
    if not ARGS.simulation:
        return JSONResponse({"ok": False, "erreur": "simulation seulement"}, 400)
    etat.traiter_ligne({"type": "nfc_tag", "payload": {"uid": corps.get("uid", "04A1B2C3")}})
    return {"ok": True}


@app.get("/api/historique.csv")
async def api_historique():
    f = etat.dossier / "historique.csv"
    if not f.exists():
        return JSONResponse({"erreur": "historique vide"}, 404)
    return FileResponse(f, filename=f"historique_{time.strftime('%Y%m%d_%H%M')}.csv")


# La page web (dossier static/) — monté en dernier pour ne pas cacher /api et /ws
app.mount("/", StaticFiles(directory=ICI / "static", html=True), name="static")


if __name__ == "__main__":
    mode = "SIMULATION" if ARGS.simulation else (ARGS.port or "sans passerelle")
    print(f"\n  PC central BOURDONS 54 — {mode}\n  Ouvre http://localhost:{ARGS.web}\n")
    uvicorn.run(app, host=ARGS.hote, port=ARGS.web, log_level="warning")

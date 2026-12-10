"""
serveur.py — Le PC central (C2) de BOURDONS 54.

  http://localhost:8054                 -> accueil : « Démo » ou « Opérationnel »
  /demo.html                            -> démo : tout tourne dans le navigateur (aucune radio)
  /operationnel.html                    -> mission : zone, base de balises, NFC, placement, coordonnées

Le mode opérationnel est MUET pour l'instant : il n'envoie rien et ignore les trames LoRa.
Si la passerelle est branchée (--port), on lit seulement son lecteur NFC.

Lancement (dans le dossier tableau_de_bord) :
  python serveur.py                     # sans passerelle
  python serveur.py --port COM14        # avec la passerelle (lecteur NFC)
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

from mission import Mission

ICI = Path(__file__).parent

parser = argparse.ArgumentParser(description="PC central BOURDONS 54")
parser.add_argument("--port", help="port série de la passerelle (lecteur NFC), ex. COM14")
parser.add_argument("--baud", type=int, default=115200)
parser.add_argument("--web", type=int, default=8054, help="port de la page web (défaut 8054)")
parser.add_argument("--hote", default="127.0.0.1", help="laisser 127.0.0.1 : page accessible depuis ce PC uniquement")
ARGS = parser.parse_args()

clients: set[WebSocket] = set()
file_envoi: asyncio.Queue = None
boucle: asyncio.AbstractEventLoop = None
mission: Mission = None


def envoyer(msg: dict):
    """Peut être appelé depuis n'importe quel thread : on repasse par la boucle asyncio."""
    if boucle is not None:
        boucle.call_soon_threadsafe(file_envoi.put_nowait, msg)


async def diffuseur():
    while True:
        msg = await file_envoi.get()
        for ws in list(clients):
            try:
                await ws.send_json(msg)
            except Exception:
                clients.discard(ws)


def lecteur_passerelle():
    """Thread : lit la passerelle. Mode muet : on ne garde que les tags NFC, on n'envoie jamais rien."""
    import serial  # pyserial
    while True:
        try:
            with serial.Serial(ARGS.port, ARGS.baud, timeout=0.5) as s:
                mission.passerelle = {"etat": "connectee", "detail": f"{ARGS.port} · lecteur NFC"}
                boucle.call_soon_threadsafe(mission.log, "INFO", f"Passerelle connectée sur {ARGS.port} (lecture NFC seulement)")
                tampon = b""
                while True:
                    tampon += s.read(256)
                    while b"\n" in tampon:
                        ligne, tampon = tampon.split(b"\n", 1)
                        try:
                            obj = json.loads(ligne.decode("utf-8", "replace").strip() or "{}")
                        except json.JSONDecodeError:
                            continue
                        if obj.get("type") == "nfc_tag":
                            uid = str(obj.get("payload", {}).get("uid", ""))
                            if uid:
                                boucle.call_soon_threadsafe(mission.nfc, uid)
                        # lora_frame : ignoré volontairement (mode muet)
        except Exception as e:
            if mission.passerelle.get("etat") != "deconnectee":
                mission.passerelle = {"etat": "deconnectee", "detail": f"{ARGS.port} : {e}"}
                boucle.call_soon_threadsafe(mission.envoyer, {"t": "etat", "d": mission.instantane()})
            time.sleep(2)


@asynccontextmanager
async def cycle_de_vie(app: FastAPI):
    global file_envoi, boucle, mission
    file_envoi = asyncio.Queue()
    boucle = asyncio.get_running_loop()
    mission = Mission(envoyer)
    tache = asyncio.create_task(diffuseur())
    if ARGS.port:
        threading.Thread(target=lecteur_passerelle, daemon=True).start()
    yield
    tache.cancel()


app = FastAPI(lifespan=cycle_de_vie)


@app.websocket("/ws")
async def ws_route(ws: WebSocket):
    await ws.accept()
    clients.add(ws)
    await ws.send_json({"t": "etat", "d": mission.instantane()})
    try:
        while True:
            await ws.receive_text()
    except WebSocketDisconnect:
        clients.discard(ws)


def appel(fonction, *args):
    """Exécute une action de la mission et renvoie une erreur lisible si elle échoue."""
    try:
        fonction(*args)
        return {"ok": True}
    except (ValueError, KeyError, TypeError) as e:
        return JSONResponse({"ok": False, "erreur": str(e)}, 400)


@app.post("/api/zone")
async def api_zone(c: dict):
    return appel(mission.choisir_zone, c.get("nom"), c.get("lat"), c.get("lon"), c.get("rayon"), bool(c.get("telecharger")))


@app.post("/api/base")
async def api_base(c: dict):
    return appel(mission.ajouter_balise, c.get("id", ""), c.get("nom", ""), c.get("uid"))


@app.post("/api/placer")
async def api_placer(c: dict):
    return appel(mission.placer, c.get("id"), c.get("lat"), c.get("lon"))


@app.post("/api/gps")
async def api_gps(c: dict):
    return appel(mission.gps, c.get("id"), c.get("lat"), c.get("lon"))


@app.post("/api/retenir")
async def api_retenir(c: dict):
    return appel(mission.retenir, c.get("id"), c.get("source"))


@app.post("/api/retirer")
async def api_retirer(c: dict):
    return appel(mission.retirer, c.get("id"))


@app.post("/api/notes")
async def api_note(c: dict):
    return appel(mission.ajouter_note, c)


@app.delete("/api/notes/{nid}")
async def api_supprimer_note(nid: str):
    return appel(mission.supprimer_note, nid)


@app.post("/api/base/supprimer")
async def api_base_supprimer(c: dict):
    return appel(mission.supprimer_balise, c.get("id"))


@app.post("/api/annuler")
async def api_annuler():
    return appel(mission.annuler)


@app.post("/api/nouvelle_mission")
async def api_nouvelle_mission():
    return appel(mission.nouvelle_mission)


@app.post("/api/nfc_test")
async def api_nfc_test(c: dict):
    """Pour tester sans lecteur : fait comme si un tag avait été scanné."""
    return appel(mission.nfc, c.get("uid", "04A1B2C3D4"))


@app.get("/api/journal.csv")
async def api_journal():
    f = mission.export_csv()
    return FileResponse(f, filename=f"journal_mission_{time.strftime('%Y%m%d_%H%M')}.csv")


app.mount("/", StaticFiles(directory=ICI / "static", html=True), name="static")


if __name__ == "__main__":
    print(f"\n  PC central BOURDONS 54 — ouvre http://localhost:{ARGS.web}"
          f"\n  Passerelle : {ARGS.port or 'aucune (lecteur NFC absent)'} · mode opérationnel muet (rien n'est envoyé)\n")
    uvicorn.run(app, host=ARGS.hote, port=ARGS.web, log_level="warning")

# Plus tard : écoute des balises en direct

Code prêt mais **pas encore branché** (le mode opérationnel est muet pour l'instant) :

- `lora.py` : déchiffre les trames AES-256-GCM des balises (format de `gateway_arduino.ino` /
  `beacon_sim_arduino.ino`) et rejette les trames rejouées. Testé.
- `etat.py` : état des balises en écoute (vie, détections, incidents, alertes, fusion 2/N).

Quand on activera l'écoute, le serveur passera les lignes `lora_frame` de la passerelle à ces fichiers
et la page opérationnelle affichera les ondes et les détections comme dans la démo.

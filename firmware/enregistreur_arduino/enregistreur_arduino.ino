/*
  enregistreur_arduino.ino — Version Arduino du firmware "enregistreur" (étape 1, golden set).
  Fait EXACTEMENT la même chose que firmware/enregistreur (ESP-IDF) :
  lit le micro INMP441 en I2S et envoie le son brut 24 bits au PC par USB,
  en paquets de 776 octets : "B54A" + numéro (4 octets) + 256 échantillons x 3 octets.
  -> Le script ia_v2/01_enregistrer.py marche avec les deux versions.

  Réglages Arduino IDE (menu Outils) :
    Carte : "XIAO_ESP32S3"   |   USB CDC On Boot : "Enabled"   |   Core Debug Level : "None"
  Câblage (Notion) : VDD->3V3, GND->GND, L/R->GND, SCK->D0, WS->D1, SD->D6
*/
#include <ESP_I2S.h>

// ---------- Bloc 1 : réglages ----------
#define PIN_SCK  D0      // horloge des bits
#define PIN_WS   D1      // horloge gauche/droite
#define PIN_SD   D6      // données du micro
#define FS       16000   // 16 000 échantillons par seconde
#define N_ECH    256     // échantillons par paquet (= 16 ms)

I2SClass micro;          // l'objet qui représente le micro

// ---------- Bloc 2 : setup() = démarrage, une seule fois ----------
void setup() {
  Serial.begin(115200);                          // USB vers le PC (vitesse ignorée en USB natif)
  micro.setPins(PIN_SCK, PIN_WS, -1, PIN_SD);    // SCK, WS, pas de sortie, entrée = SD
  bool ok = micro.begin(I2S_MODE_STD, FS,
                        I2S_DATA_BIT_WIDTH_32BIT,  // cases de 32 bits (24 utiles)
                        I2S_SLOT_MODE_MONO,        // un seul micro
                        I2S_STD_SLOT_LEFT);        // canal gauche (L/R relié à GND)
  if (!ok) {                                     // micro non démarré : on s'arrête là
    while (true) delay(1000);
  }
}

// ---------- Bloc 3 : loop() = tourne en boucle, 62 fois par seconde ----------
void loop() {
  static int32_t  brut[N_ECH];                   // 256 échantillons bruts (32 bits)
  static uint8_t  paquet[8 + 3 * N_ECH];         // repère + numéro + son 24 bits
  static uint32_t numero = 0;

  size_t lus = micro.readBytes((char*)brut, sizeof(brut));   // attend 256 échantillons
  if (lus != sizeof(brut)) return;               // lecture incomplète : on recommence

  memcpy(paquet, "B54A", 4);                     // repère de début de paquet
  memcpy(paquet + 4, &numero, 4);                // numéro du paquet
  uint8_t* p = paquet + 8;
  for (int i = 0; i < N_ECH; i++) {
    int32_t s = brut[i] >> 8;                    // garde les 24 bits utiles
    p[0] = s & 0xFF;                             // octet faible
    p[1] = (s >> 8) & 0xFF;
    p[2] = (s >> 16) & 0xFF;                     // octet fort (avec le signe)
    p += 3;
  }
  Serial.write(paquet, sizeof(paquet));          // envoie le paquet au PC
  numero++;
}

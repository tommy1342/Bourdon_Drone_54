/*
 * passerelle_nfc.ino — Kit n° 2 (XIAO ESP32-S3 + Wio-SX1262 + lecteur NFC PN532) branché au PC.
 *
 * = gateway_arduino.ino (V1 de l'équipe, inchangée pour la partie LoRa)
 *   + lecteur NFC PN532 : quand on pose le tag d'une balise sur le lecteur, la
 *     passerelle envoie au PC :  {"type":"nfc_tag","payload":{"uid":"04A1B2C3D4"}}
 *     et le PC propose d'associer ce tag à une balise (B1, B2...).
 *
 * Câblage PN532 (mettre les 2 interrupteurs du module en mode I2C : 1=ON, 2=OFF) :
 *   PN532 VCC -> 3V3      PN532 GND -> GND
 *   PN532 SDA -> D4 (GPIO5)   PN532 SCL -> D5 (GPIO6)
 *   PN532 IRQ -> D2 (GPIO3)   PN532 RSTO/RST -> D3 (GPIO4)
 * (D4/D5/D2/D3 sont libres sur la passerelle : le Wio-SX1262 utilise le connecteur B2B.)
 *
 * Bibliothèques : RadioLib 7.8.1 + « Adafruit PN532 » (gestionnaire de bibliothèques,
 * installe aussi « Adafruit BusIO »).
 *
 * --- en-tête d'origine ---
 *
 * Rôle : modem LoRa du C2. Reçoit les trames binaires des balises, les met en
 * forme JSON sur le port série (115200) exactement comme l'attend
 * `SerialBridge` dans backend/app/bridge.py, et transmet les commandes de
 * l'opérateur (ARM / SAFE / DROP) vers le terrain.
 *
 * Dépendances : core Arduino-ESP32 ("esp32") + RadioLib 7.8.1 UNIQUEMENT.
 * Aucune autre bibliothèque à installer.
 *
 * Format d'une trame LoRa reçue (défini aussi dans beacon_sim_arduino.ino) :
 *   octet 0        : ID émetteur   (1 = B1, 2 = B2, 3 = B3, 9 = RACK)
 *   octets 1..4    : compteur anti-rejeu, uint32 big-endian
 *   octet 5        : code du type de trame (voir KIND_* ci-dessous)
 *   octets 6..17   : nonce AES-GCM (12 octets, aléatoire)
 *   octets 18..N   : ciphertext || tag GCM (16 octets)
 *
 * Le C2 ne fait AUCUNE hypothèse de format : il reçoit le nonce et le
 * ciphertext en base64 et vérifie l'authentification dans crypto_lora.py.
 * La clé AES ne quitte donc jamais les balises.
 *
 * Ligne JSON émise (une par trame, terminée par \n) :
 *   {"type":"lora_frame","payload":{"sender":"B1","seq":42,"kind":"HEARTBEAT",
 *    "rssi_dbm":-88.0,"snr_db":7.5,"toa_ms":46.34,"len":64,
 *    "nonce_b64":"...","ct_b64":"..."}}
 *
 * Commandes acceptées depuis le PC (une ligne JSON par commande) :
 *   {"cmd":"ARM","value":true}     {"cmd":"ARM","value":false}
 *   {"cmd":"SAFE"}                 {"cmd":"DROP","beacon":"B1"}
 * Réponse systématique :
 *   {"type":"rack_ack","payload":{"cmd":"ARM","status":"ACK","detail":"..."}}
 */

#include <RadioLib.h>
#include <Wire.h>
#include <Adafruit_PN532.h>

// --------------------------------------------------------------------------- //
// Brochage B2B du Wio-SX1262 sur le XIAO ESP32-S3 (côté plat du module)
// --------------------------------------------------------------------------- //
#define LORA_SCK   7
#define LORA_MISO  8
#define LORA_MOSI  9
#define LORA_CS    41
#define LORA_DIO1  39
#define LORA_RST   42
#define LORA_BUSY  40
#define LORA_RFSW  38

#define SERIAL_BAUD 115200

// Lecteur NFC PN532 en I2C
#define NFC_SDA  5    // D4
#define NFC_SCL  6    // D5
#define NFC_IRQ  3    // D2
#define NFC_RST  4    // D3
#define LORA_SYNCWORD 0x12

// --------------------------------------------------------------------------- //
// En-tête binaire partagé
// --------------------------------------------------------------------------- //
static const size_t HDR_LEN   = 6;    // id + seq(4) + kind
static const size_t NONCE_LEN = 12;
static const size_t TAG_LEN   = 16;
static const size_t MIN_FRAME = HDR_LEN + NONCE_LEN + TAG_LEN;

// Codes de type (doivent rester alignés avec beacon_sim_arduino.ino)
enum FrameKind : uint8_t {
  KIND_HEARTBEAT = 1, KIND_DETECT_AMBER = 2, KIND_DETECT_RED = 3,
  KIND_GPS_JAM   = 4, KIND_TAMPER       = 5, KIND_IMPACT     = 6,
  KIND_DROP_CMD  = 7, KIND_ARM          = 8, KIND_SAFE       = 9,
  KIND_UNKNOWN   = 255
};

static const char* kindName(uint8_t code) {
  switch (code) {
    case KIND_HEARTBEAT:    return "HEARTBEAT";
    case KIND_DETECT_AMBER: return "DETECT_AMBER";
    case KIND_DETECT_RED:   return "DETECT_RED";
    case KIND_GPS_JAM:      return "GPS_JAM";
    case KIND_TAMPER:       return "TAMPER";
    case KIND_IMPACT:       return "IMPACT";
    case KIND_DROP_CMD:     return "DROP_CMD";
    case KIND_ARM:          return "ARM";
    case KIND_SAFE:         return "SAFE";
    default:                return "UNKNOWN";
  }
}

static String senderName(uint8_t id) {
  switch (id) {
    case 1:  return "B1";
    case 2:  return "B2";
    case 3:  return "B3";
    case 9:  return "RACK";
    default: return "UNKNOWN";
  }
}

static uint8_t senderId(const String &name) {
  if (name == "B1") return 1;
  if (name == "B2") return 2;
  if (name == "B3") return 3;
  return 9;
}

// --------------------------------------------------------------------------- //
// Radio
// --------------------------------------------------------------------------- //
SX1262 radio = new Module(LORA_CS, LORA_DIO1, LORA_RST, LORA_BUSY);

volatile bool rxFlag = false;
void IRAM_ATTR onPacketReceived() { rxFlag = true; }

uint8_t  rxBuf[256];

// --------------------------------------------------------------------------- //
// NFC : lecture NON bloquante (on lance une détection, l'IRQ passe à LOW quand
// un tag est posé) pour ne jamais rater une trame LoRa pendant qu'on attend.
// --------------------------------------------------------------------------- //
Adafruit_PN532 nfc(NFC_IRQ, NFC_RST, &Wire);
bool     nfcOk = false;
String   nfcDernierUid = "";
uint32_t nfcDernierMs = 0;

static void nfcDemarrerDetection() {
  nfc.startPassiveTargetIDDetection(PN532_MIFARE_ISO14443A);
}

static void nfcInit() {
  Wire.begin(NFC_SDA, NFC_SCL);
  nfc.begin();
  uint32_t version = nfc.getFirmwareVersion();
  if (!version) {
    Serial.println("{\"type\":\"bridge_log\",\"payload\":{\"level\":\"WARN\",\"msg\":\"lecteur NFC PN532 introuvable (cablage ? mode I2C ?)\"}}");
    return;
  }
  nfc.SAMConfig();
  nfcOk = true;
  nfcDemarrerDetection();
  Serial.println("{\"type\":\"bridge_log\",\"payload\":{\"level\":\"INFO\",\"msg\":\"lecteur NFC PN532 pret\"}}");
}

static void nfcScruter() {
  if (!nfcOk || digitalRead(NFC_IRQ) != LOW) return;     // aucun tag posé
  uint8_t uid[7];
  uint8_t uidLen = 0;
  if (nfc.readDetectedPassiveTargetID(uid, &uidLen) && uidLen > 0) {
    String hex = "";
    for (uint8_t i = 0; i < uidLen; i++) {
      if (uid[i] < 0x10) hex += "0";
      hex += String(uid[i], HEX);
    }
    hex.toUpperCase();
    // anti-rebond : le même tag laissé sur le lecteur n'est signalé qu'une fois / 3 s
    if (hex != nfcDernierUid || millis() - nfcDernierMs > 3000) {
      Serial.print("{\"type\":\"nfc_tag\",\"payload\":{\"uid\":\"");
      Serial.print(hex);
      Serial.println("\"}}");
    }
    nfcDernierUid = hex;
    nfcDernierMs = millis();
  }
  delay(5);
  nfcDemarrerDetection();                                // on réarme pour le tag suivant
}
uint32_t txSeq = 0;                  // compteur des commandes émises (côté rack)

// --------------------------------------------------------------------------- //
// Base64 (encodeur minimal, pas de table externe)
// --------------------------------------------------------------------------- //
static String base64(const uint8_t *data, size_t len) {
  static const char *tbl =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  String out;
  out.reserve(((len + 2) / 3) * 4);
  for (size_t i = 0; i < len; i += 3) {
    uint32_t v = (uint32_t)data[i] << 16;
    if (i + 1 < len) v |= (uint32_t)data[i + 1] << 8;
    if (i + 2 < len) v |= (uint32_t)data[i + 2];
    out += tbl[(v >> 18) & 0x3F];
    out += tbl[(v >> 12) & 0x3F];
    out += (i + 1 < len) ? tbl[(v >> 6) & 0x3F] : '=';
    out += (i + 2 < len) ? tbl[v & 0x3F] : '=';
  }
  return out;
}

// --------------------------------------------------------------------------- //
// Émission d'une trame de commande vers le terrain
// --------------------------------------------------------------------------- //
static void emitAck(const String &cmd, const String &status, const String &detail) {
  Serial.print("{\"type\":\"rack_ack\",\"payload\":{\"cmd\":\"");
  Serial.print(cmd);
  Serial.print("\",\"status\":\"");
  Serial.print(status);
  Serial.print("\",\"detail\":\"");
  Serial.print(detail);
  Serial.print("\",\"ts\":");
  Serial.print(millis());
  Serial.println("}}");
}

static bool transmitCommand(uint8_t kindCode, const String &aadBody) {
  // Trame de commande : en-tête + corps JSON EN CLAIR (le rack n'a pas la PSK
  // des balises ; l'AAD n'est donc pas utilisé côté émetteur).
  uint8_t frame[160];
  size_t n = 0;
  frame[n++] = 9;                                  // RACK
  uint32_t seq = ++txSeq;
  frame[n++] = (seq >> 24) & 0xFF;
  frame[n++] = (seq >> 16) & 0xFF;
  frame[n++] = (seq >> 8) & 0xFF;
  frame[n++] = seq & 0xFF;
  frame[n++] = kindCode;
  size_t bodyLen = aadBody.length();
  if (bodyLen > sizeof(frame) - n) bodyLen = sizeof(frame) - n;
  memcpy(frame + n, aadBody.c_str(), bodyLen);
  n += bodyLen;

  int16_t st = radio.transmit(frame, n);
  radio.startReceive();                            // retour en écoute
  if (st == RADIOLIB_ERR_NONE) return true;
  Serial.print("{\"type\":\"bridge_log\",\"payload\":{\"level\":\"WARN\",\"msg\":\"TX LoRa code ");
  Serial.print(st);
  Serial.println("\"}}");
  return false;
}

// --------------------------------------------------------------------------- //
// Extraction d'une valeur chaîne dans une ligne JSON (parseur volontairement
// minimal : pas de dépendance JSON côté firmware)
// --------------------------------------------------------------------------- //
static bool jsonString(const String &line, const char *key, String &out) {
  String pat = String("\"") + key + "\"";
  int k = line.indexOf(pat);
  if (k < 0) return false;
  int colon = line.indexOf(':', k + pat.length());
  if (colon < 0) return false;
  int q1 = line.indexOf('"', colon + 1);
  if (q1 < 0) return false;
  int q2 = line.indexOf('"', q1 + 1);
  if (q2 < 0) return false;
  out = line.substring(q1 + 1, q2);
  return true;
}

static void handleSerialLine(String line) {
  line.trim();
  if (line.length() < 5) return;

  String cmd;
  if (!jsonString(line, "cmd", cmd)) return;
  cmd.toUpperCase();

  if (cmd == "ARM") {
    bool armed = line.indexOf("\"value\":true") >= 0 || line.indexOf("\"value\": true") >= 0;
    String body = String("{\"armed\":") + (armed ? "true" : "false") + ",\"operator\":\"C2\"}";
    bool ok = transmitCommand(armed ? KIND_ARM : KIND_SAFE, body);
    emitAck(cmd, ok ? "ACK" : "FAIL",
            ok ? String("CMD ") + (armed ? "ARM" : "SAFE") + " transmise en LoRa"
               : "echec TX LoRa");
    return;
  }

  if (cmd == "SAFE") {
    bool ok = transmitCommand(KIND_SAFE, "{\"armed\":false,\"operator\":\"C2\"}");
    emitAck(cmd, ok ? "ACK" : "FAIL", ok ? "CMD SAFE transmise en LoRa" : "echec TX LoRa");
    return;
  }

  if (cmd == "DROP") {
    String beacon;
    if (!jsonString(line, "beacon", beacon)) beacon = "B1";
    String body = String("{\"beacon\":\"") + beacon + "\",\"servo_ms\":220}";
    bool ok = transmitCommand(KIND_DROP_CMD, body);
    emitAck(cmd, ok ? "ACK" : "FAIL",
            ok ? String("CMD DROP ") + beacon + " transmise en LoRa" : "echec TX LoRa");
    return;
  }

  // SCENARIO (intrusion/replay/gps_jam/tamper) : géré par le C2, pas par le kit.
  if (cmd == "SCENARIO") {
    String name;
    jsonString(line, "name", name);
    emitAck(cmd, "ACK", String("Scenario ") + name + " traite par le C2 (aucune trame LoRa)");
    return;
  }

  emitAck(cmd, "REJECT", "commande inconnue");
}

// --------------------------------------------------------------------------- //
// Réception d'une trame LoRa -> JSON pour SerialBridge
// --------------------------------------------------------------------------- //
static void publishFrame(const uint8_t *buf, size_t len) {
  if (len < MIN_FRAME) return;                     // commande brute ou bruit
  uint8_t id = buf[0];
  uint32_t seq = ((uint32_t)buf[1] << 24) | ((uint32_t)buf[2] << 16) |
                 ((uint32_t)buf[3] << 8) | (uint32_t)buf[4];
  uint8_t kind = buf[5];
  const uint8_t *nonce = buf + HDR_LEN;
  const uint8_t *ct    = buf + HDR_LEN + NONCE_LEN;
  size_t ctLen = len - HDR_LEN - NONCE_LEN;
  if (ctLen < TAG_LEN) return;

  // RadioLib::getTimeOnAir() renvoie deja des MILLISECONDES.
  // (La consigne citait /1000.0 : cela donnerait des SECONDES et casserait la
  // somme EMCON du C2, qui additionne des ms. On emet donc toa_ms en ms, plus
  // toa_s en secondes pour rester lisible.)
  uint32_t toa_raw = radio.getTimeOnAir(len);
  float toa_ms = (toa_raw > 10000) ? (toa_raw / 1000.0f) : (float)toa_raw;
  float toa_s  = toa_ms / 1000.0f;
  float rssi = radio.getRSSI();
  float snr  = radio.getSNR();

  Serial.print("{\"type\":\"lora_frame\",\"payload\":{\"sender\":\"");
  Serial.print(senderName(id));
  Serial.print("\",\"seq\":");
  Serial.print(seq);
  Serial.print(",\"kind\":\"");
  Serial.print(kindName(kind));
  Serial.print("\",\"rssi_dbm\":");
  Serial.print(rssi, 1);
  Serial.print(",\"snr_db\":");
  Serial.print(snr, 2);
  Serial.print(",\"toa_ms\":");
  Serial.print(toa_ms, 2);
  Serial.print(",\"toa_s\":");
  Serial.print(toa_s, 3);
  Serial.print(",\"len\":");
  Serial.print((unsigned)len);
  Serial.print(",\"nonce_b64\":\"");
  Serial.print(base64(nonce, NONCE_LEN));
  Serial.print("\",\"ct_b64\":\"");
  Serial.print(base64(ct, ctLen));
  Serial.println("\"}}");
}

// --------------------------------------------------------------------------- //
void setup() {
  Serial.begin(SERIAL_BAUD);
  delay(300);

  SPI.begin(LORA_SCK, LORA_MISO, LORA_MOSI, LORA_CS);

  int16_t state = radio.begin(
      868.0,      // frequence MHz
      125.0,      // bande passante kHz
      7,          // spreading factor
      5,          // coding rate 4/5
      LORA_SYNCWORD,
      14,         // puissance dBm
      8,          // longueur de preambule
      1.8         // tension TCXO (Wio-SX1262 = 1.8 V)
  );
  if (state != RADIOLIB_ERR_NONE) {
    Serial.print("{\"type\":\"bridge_log\",\"payload\":{\"level\":\"FATAL\",\"msg\":\"radio.begin code ");
    Serial.print(state);
    Serial.println("\"}}");
    while (true) delay(1000);
  }

  // Wio-SX1262 : un seul GPIO de commande du commutateur RF (RX/TX interne).
  radio.setRfSwitchPins(LORA_RFSW, RADIOLIB_NC);
  radio.setDio2AsRfSwitch(true);
  radio.setPacketReceivedAction(onPacketReceived);
  radio.startReceive();

  Serial.println("{\"type\":\"bridge_log\",\"payload\":{\"level\":\"INFO\","
                 "\"msg\":\"gateway LoRa 868.0 MHz SF7 BW125 pret\"}}");

  nfcInit();
}

void loop() {
  // -- 1. trames radio ------------------------------------------------------
  if (rxFlag) {
    rxFlag = false;
    size_t len = radio.getPacketLength();
    if (len > 0 && len <= sizeof(rxBuf)) {
      int16_t st = radio.readData(rxBuf, len);
      if (st == RADIOLIB_ERR_NONE) publishFrame(rxBuf, len);
    }
    radio.startReceive();
  }

  // -- 2. lecteur NFC (non bloquant) ---------------------------------------
  nfcScruter();

  // -- 3. commandes du PC (une ligne JSON, non bloquant) --------------------
  static String line;
  while (Serial.available() > 0) {
    char c = (char)Serial.read();
    if (c == '\n' || c == '\r') {
      if (line.length() > 0) {
        // On bascule en TX : on coupe l'écoute, on émet, on réarme.
        radio.standby();
        handleSerialLine(line);
        line = "";
      }
    } else if (line.length() < 250) {
      line += c;
    }
  }
}

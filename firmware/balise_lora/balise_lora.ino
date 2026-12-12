/*
 * balise_lora.ino — Balise « fille » BOURDONS 54 pour les essais de portée LoRa, alimentée sur batterie.
 *
 * Carte : XIAO ESP32-S3 + Wio-SX1262, même breadboard que test_balise :
 *   Micro ICS-43434 : BCLK -> D0   WS -> D1   DOUT -> D6   SEL -> GND
 *   MMA8452Q        : SDA -> D4    SCL -> D5   (0x1D, ou 0x1C)
 *   GPS             : TX du module -> D7, 9 600 bauds
 *   Batterie        : D2 par un pont 2 x 100 kOhm (la tension lue est multipliée par 2)
 *   Wio-SX1262      : SCK 7, MISO 8, MOSI 9, CS 41, DIO1 39, RST 42, BUSY 40, RFSW 38 (carte B2B)
 *
 * Toutes les PERIODE_MS, la balise envoie une trame de vie HEARTBEAT chiffrée AES-GCM 256, exactement au format
 * de beacon_sim_arduino.ino : la passerelle (gateway_arduino.ino, la « balise mère » branchée au PC) la reçoit
 * et la page Test la déchiffre. Le C2 du projet c2-sentinel la comprend aussi (mêmes champs de base).
 *
 * Contenu de la trame (JSON compact, ~120 octets) :
 *   battery_v  tension batterie (V)            fix   "OK" ou "NO"      lat, lon, sats, hdop : GPS
 *   db         niveau sonore moyen sur la période (dBFS)              pk    pic sonore (dBFS)
 *   inc        inclinaison (degrés)            ch    plus fort choc depuis la trame précédente (g au-delà de 1 g)
 *   up         secondes depuis le démarrage
 *
 * Sur le câble USB (pour vérifier avant de partir) : une ligne JSON par message
 *   {"t":"info","msg":"..."}    {"t":"lora_tx","seq":12,"kind":"HEARTBEAT","len":150,"toa":246,"bat":3.98}
 *
 * Arduino IDE : carte « XIAO_ESP32S3 », USB CDC On Boot = Enabled, core esp32 >= 3.0, bibliothèque RadioLib (7.x).
 * Réglementation 868 MHz : 1 % du temps en émission. À SF7, une trame dure ~0,25 s : une toutes les 5 s fait ~5 %.
 * Pour un essai de quelques minutes c'est toléré ; pour une longue durée, passer PERIODE_MS à 25000.
 */
#include <Arduino.h>
#include <Wire.h>
#include <ESP_I2S.h>
#include <RadioLib.h>
#if __has_include(<mbedtls/gcm.h>)
#include <mbedtls/gcm.h>
#define GCM_MBEDTLS 1
#elif __has_include(<mbedtls/mbedtls/gcm.h>)
#include <mbedtls/mbedtls/gcm.h>
#define GCM_MBEDTLS 1
#else
#include <aes/esp_aes_gcm.h>
#define GCM_MBEDTLS 0
#ifndef MBEDTLS_GCM_ENCRYPT
#define MBEDTLS_GCM_ENCRYPT 1
#endif
#endif
#include <esp_system.h>
#include <math.h>

// ------------------------------------------------------------------ réglages
#define PERIODE_MS  5000        // une trame toutes les 5 s
#define BEACON_ID   1           // B1
#define PUISSANCE   14          // dBm (maximum autorisé à 868 MHz)

// ------------------------------------------------------------------ broches
#define MIC_BCLK 1     // D0
#define MIC_WS   2     // D1
#define MIC_SD   43    // D6
#define ACC_SDA  5     // D4
#define ACC_SCL  6     // D5
#define GPS_RX   44    // D7
#define BAT_PIN  D2
#define LORA_SCK  7
#define LORA_MISO 8
#define LORA_MOSI 9
#define LORA_CS   41
#define LORA_DIO1 39
#define LORA_RST  42
#define LORA_BUSY 40
#define LORA_RFSW 38
#define LORA_SYNCWORD 0x12

// ------------------------------------------------------------------ trame (identique à beacon_sim / gateway)
static const size_t HDR_LEN = 6, NONCE_LEN = 12, TAG_LEN = 16;
static const uint8_t KIND_HEARTBEAT = 1;
// SHA-256("C2-SENTINEL-54RT::DEMO-PSK::v1") : clé de démonstration, la même que beacon_sim et la page Test
static const uint8_t KEY[32] = {
    0x97, 0x84, 0x5E, 0x70, 0x1E, 0xA6, 0x75, 0x2D, 0xCC, 0x39, 0xDF, 0x43, 0x6F, 0xAF, 0x14, 0xA0,
    0xC3, 0x33, 0xDB, 0x9D, 0x28, 0x9B, 0xF3, 0x18, 0xE3, 0x3B, 0xFB, 0x02, 0x83, 0xE8, 0xAC, 0x53};

SX1262 radio = new Module(LORA_CS, LORA_DIO1, LORA_RST, LORA_BUSY);
I2SClass i2s;
static bool radioOk = false, micOk = false, accOk = false;
static uint8_t accAddr = 0x1D;
static uint32_t seq = 0;

static void info(const char *msg) { Serial.printf("{\"t\":\"info\",\"msg\":\"%s\"}\n", msg); }

// ------------------------------------------------------------------ chiffrement AES-GCM (comme beacon_sim)
static bool sceller(uint8_t *out, size_t &outLen, size_t cap, uint32_t s, uint8_t kind, const char *kindNom, const char *clair, size_t n) {
  if (cap < HDR_LEN + NONCE_LEN + n + TAG_LEN) return false;
  out[0] = BEACON_ID;
  out[1] = (s >> 24) & 0xFF; out[2] = (s >> 16) & 0xFF; out[3] = (s >> 8) & 0xFF; out[4] = s & 0xFF;
  out[5] = kind;
  uint8_t *nonce = out + HDR_LEN;
  for (size_t i = 0; i < NONCE_LEN; i += 4) { uint32_t r = esp_random(); memcpy(nonce + i, &r, 4); }
  char aad[48];
  int na = snprintf(aad, sizeof(aad), "B%d:%lu:%s", BEACON_ID, (unsigned long)s, kindNom);
  uint8_t *ct = out + HDR_LEN + NONCE_LEN, tag[TAG_LEN];
  int rc;
#if GCM_MBEDTLS
  mbedtls_gcm_context ctx; mbedtls_gcm_init(&ctx);
  rc = mbedtls_gcm_setkey(&ctx, MBEDTLS_CIPHER_ID_AES, KEY, 256);
  if (rc == 0) rc = mbedtls_gcm_crypt_and_tag(&ctx, MBEDTLS_GCM_ENCRYPT, n, nonce, NONCE_LEN, (const unsigned char *)aad, na,
                                              (const unsigned char *)clair, ct, TAG_LEN, tag);
  mbedtls_gcm_free(&ctx);
#else
  esp_gcm_context ctx; esp_aes_gcm_init(&ctx);
  rc = esp_aes_gcm_setkey(&ctx, ESP_AES_ENCRYPT, KEY, 256);
  if (rc == 0) rc = esp_aes_gcm_crypt_and_tag(&ctx, MBEDTLS_GCM_ENCRYPT, n, nonce, NONCE_LEN, (const unsigned char *)aad, na,
                                              (const unsigned char *)clair, ct, TAG_LEN, tag);
  esp_aes_gcm_free(&ctx);
#endif
  if (rc != 0) return false;
  memcpy(ct + n, tag, TAG_LEN);
  outLen = HDR_LEN + NONCE_LEN + n + TAG_LEN;
  return true;
}

// ------------------------------------------------------------------ micro : niveau moyen et pic sur la période
static int32_t brut[320];
static double sommeCarres = 0; static uint32_t nEch = 0; static int32_t picAbs = 0;
static bool micDebut() {
  Serial0.end();                                   // D6/D7 sont aussi les broches de Serial0
  pinMode(MIC_SD, INPUT);
  i2s.setPins(MIC_BCLK, MIC_WS, -1, MIC_SD);
  i2s.setTimeout(20);
  return i2s.begin(I2S_MODE_STD, 16000, I2S_DATA_BIT_WIDTH_32BIT, I2S_SLOT_MODE_MONO, I2S_STD_SLOT_LEFT);
}
static void micLire() {
  size_t n = i2s.readBytes((char *)brut, sizeof(brut)) / sizeof(int32_t);
  for (size_t i = 0; i < n; ++i) {
    int32_t s = brut[i] >> 16;                     // même échelle que test_balise (16 bits du haut)
    sommeCarres += (double)s * s;
    if (abs(s) > picAbs) picAbs = abs(s);
  }
  nEch += n;
}
static float dbfs(double rms) { return rms > 0.5 ? 20.0f * log10f(rms / 32768.0) : -120.0f; }

// ------------------------------------------------------------------ accéléromètre MMA8452Q
static bool accEcrire(uint8_t reg, uint8_t val) { Wire.beginTransmission(accAddr); Wire.write(reg); Wire.write(val); return Wire.endTransmission() == 0; }
static int accLireOctet(uint8_t reg) {
  Wire.beginTransmission(accAddr); Wire.write(reg);
  if (Wire.endTransmission(false) != 0) return -1;
  if (Wire.requestFrom(accAddr, (uint8_t)1) != 1) return -1;
  return Wire.read();
}
static bool accDebut() {
  for (uint8_t a : {(uint8_t)0x1D, (uint8_t)0x1C}) {
    accAddr = a;
    if (accLireOctet(0x0D) == 0x2A) { accEcrire(0x2A, 0x00); accEcrire(0x0E, 0x00); accEcrire(0x2A, 0x19); return true; }
  }
  return false;
}
static bool accLire(float &x, float &y, float &z) {
  Wire.beginTransmission(accAddr); Wire.write((uint8_t)0x01);
  if (Wire.endTransmission(false) != 0) return false;
  if (Wire.requestFrom(accAddr, (uint8_t)6) != 6) return false;
  float v[3];
  for (int i = 0; i < 3; ++i) { uint8_t msb = Wire.read(), lsb = Wire.read(); v[i] = (float)((int16_t)((msb << 8) | lsb) >> 4) / 1024.0f; }
  x = v[0]; y = v[1]; z = v[2];
  return true;
}
static float incl = NAN, choc = 0;

// ------------------------------------------------------------------ GPS : phrase GGA (position, satellites, HDOP)
static bool gpsFix = false; static double gpsLat = 0, gpsLon = 0; static int gpsSats = 0; static float gpsHdop = 99;
static uint32_t gpsVu = 0;
static double nmeaDeg(const char *v, const char *h) {
  if (!*v) return 0;
  double n = atof(v); int d = (int)(n / 100); double r = d + (n - d * 100) / 60.0;
  return (*h == 'S' || *h == 'W') ? -r : r;
}
static bool nmeaSomme(const char *l) {
  const char *e = strchr(l, '*'); if (!e) return false;
  uint8_t c = 0; for (const char *p = l + 1; p < e; ++p) c ^= (uint8_t)*p;
  return (uint8_t)strtol(e + 1, nullptr, 16) == c;
}
static void nmea(char *l) {
  if (strlen(l) < 10 || strncmp(l + 3, "GGA", 3) != 0 || !nmeaSomme(l)) return;
  const char *f[16] = {0}; int k = 0;
  for (char *p = l; *p && k < 16; ++p) if (*p == ',' || *p == '*') { *p = 0; f[k++] = p + 1; }
  if (k < 8) return;                               // f[0]=heure f[1]=lat f[2]=N/S f[3]=lon f[4]=E/W f[5]=qualité f[6]=sats f[7]=hdop
  gpsVu = millis();
  gpsSats = atoi(f[6]);
  gpsHdop = *f[7] ? atof(f[7]) : 99;
  gpsFix = atoi(f[5]) > 0 && *f[1] && *f[3];
  if (gpsFix) { gpsLat = nmeaDeg(f[1], f[2]); gpsLon = nmeaDeg(f[3], f[4]); }
}

// ------------------------------------------------------------------ batterie
static float batterie() {
  uint32_t mv = 0;
  for (int i = 0; i < 16; ++i) mv += analogReadMilliVolts(BAT_PIN);
  return mv / 16.0f * 2.0f / 1000.0f;              // pont diviseur 2 x 100 kOhm
}

// ------------------------------------------------------------------ trame de vie
static void emettre() {
  double rms = nEch ? sqrt(sommeCarres / nEch) : 0;
  const float bat = batterie();
  char clair[200]; int n;
  if (gpsFix && millis() - gpsVu < 5000)
    n = snprintf(clair, sizeof(clair), "{\"battery_v\":%.2f,\"fix\":\"OK\",\"lat\":%.6f,\"lon\":%.6f,\"sats\":%d,\"hdop\":%.1f,",
                 bat, gpsLat, gpsLon, gpsSats, gpsHdop);
  else
    n = snprintf(clair, sizeof(clair), "{\"battery_v\":%.2f,\"fix\":\"NO\",\"sats\":%d,", bat, gpsSats);
  if (micOk) n += snprintf(clair + n, sizeof(clair) - n, "\"db\":%.1f,\"pk\":%.1f,", dbfs(rms), dbfs(picAbs));
  if (accOk && !isnan(incl)) n += snprintf(clair + n, sizeof(clair) - n, "\"inc\":%.0f,\"ch\":%.2f,", incl, choc);
  n += snprintf(clair + n, sizeof(clair) - n, "\"up\":%lu}", (unsigned long)(millis() / 1000));
  sommeCarres = 0; nEch = 0; picAbs = 0; choc = 0;

  uint8_t trame[255]; size_t len = 0;
  ++seq;
  if (!sceller(trame, len, sizeof(trame), seq, KIND_HEARTBEAT, "HEARTBEAT", clair, n)) { info("chiffrement impossible"); return; }
  digitalWrite(LED_BUILTIN, LOW);                  // LED allumée pendant l'émission (active à l'état bas)
  int16_t st = radio.transmit(trame, len);
  digitalWrite(LED_BUILTIN, HIGH);
  uint32_t toa = radio.getTimeOnAir(len); if (toa > 10000) toa /= 1000;   // RadioLib 7 : microsecondes
  if (st == RADIOLIB_ERR_NONE)
    Serial.printf("{\"t\":\"lora_tx\",\"seq\":%lu,\"kind\":\"HEARTBEAT\",\"len\":%u,\"toa\":%lu,\"bat\":%.2f}\n", (unsigned long)seq, (unsigned)len, (unsigned long)toa, bat);
  else { char m[48]; snprintf(m, sizeof(m), "emission LoRa : erreur %d", st); info(m); }
}

// ------------------------------------------------------------------ démarrage
void setup() {
  Serial.begin(115200);
  delay(600);
  pinMode(LED_BUILTIN, OUTPUT); digitalWrite(LED_BUILTIN, HIGH);
  info("balise_lora : demarrage (balise fille, trame toutes les 5 s)");

  SPI.begin(LORA_SCK, LORA_MISO, LORA_MOSI, LORA_CS);
  int16_t st = radio.begin(868.0, 125.0, 7, 5, LORA_SYNCWORD, PUISSANCE, 8, 1.8);
  if (st == RADIOLIB_ERR_NONE) {
    radio.setRfSwitchPins(LORA_RFSW, RADIOLIB_NC);
    radio.setDio2AsRfSwitch(true);
    radioOk = true;
    info("radio LoRa OK : 868.0 MHz SF7 BW125, 14 dBm, AES-GCM 256");
  } else { char m[48]; snprintf(m, sizeof(m), "radio LoRa : echec %d", st); info(m); }

  Wire.begin(ACC_SDA, ACC_SCL, 400000);
  accOk = accDebut();
  info(accOk ? "accelerometre OK" : "accelerometre absent");
  micOk = micDebut();
  info(micOk ? "micro OK" : "micro : echec I2S");
  Serial1.setRxBufferSize(1024);                   // une émission bloque ~0,25 s : le GPS continue de parler
  Serial1.begin(9600, SERIAL_8N1, GPS_RX, -1);
  analogReadResolution(12);
  char m[64]; snprintf(m, sizeof(m), "batterie : %.2f V", batterie()); info(m);
}

// ------------------------------------------------------------------ boucle
void loop() {
  const uint32_t now = millis();
  if (micOk) micLire();                            // au plus 20 ms

  static char g[100]; static size_t ng = 0;
  while (Serial1.available() > 0) {
    char c = (char)Serial1.read();
    if (c == '\r') continue;
    if (c == '\n') { g[ng] = 0; if (ng > 6 && g[0] == '$') nmea(g); ng = 0; }
    else if (ng < sizeof(g) - 1) g[ng++] = c;
  }

  static uint32_t tAcc = 0;
  if (accOk && now - tAcc >= 50) {
    tAcc = now;
    float x, y, z;
    if (accLire(x, y, z)) {
      const float nrm = sqrtf(x * x + y * y + z * z);
      if (nrm > 0.2f) incl = acosf(fminf(1.0f, fabsf(z) / nrm)) * 57.2958f;
      choc = fmaxf(choc, fabsf(nrm - 1.0f));
    }
  }

  static uint32_t tTx = 0;
  if (radioOk && now - tTx >= PERIODE_MS) { tTx = now; emettre(); }
}

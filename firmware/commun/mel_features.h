// ============================================================================
//  mel_features.h — l'image log-mel d'1 s de son, calculée sur l'ESP32-S3
//  EXACTEMENT comme ia_v2/mel.py sur le PC (vérifié par ia_v2/04_features.py).
//
//  1. niveau ramené à RMS 0,1   2. STFT centrée, Hann, pas 256 -> 63 trames
//  3. puissance -> mel (Slaney) -> dB, plancher max-80 dB   4. (x - MU) / SIGMA
//  Code C portable (aucune dépendance Arduino/ESP-IDF) : aussi compilé et testé sur PC.
//  Tables générées : mel_tables.h (réglage choisi à l'étape 4).
// ============================================================================
#pragma once
#include <math.h>
#include <string.h>
#include "mel_tables.h"
#ifndef M_PI
#define M_PI 3.14159265358979323846
#endif

static float g_mre[MEL_N_FFT], g_mim[MEL_N_FFT];
static float g_mcos[MEL_N_FFT / 2], g_msin[MEL_N_FFT / 2];
static unsigned short g_mrev[MEL_N_FFT];
static float g_mP1[MEL_N_BINS], g_mP2[MEL_N_BINS];
static int g_minit = 0;

static void mel_init(void) {
  if (g_minit) return;
  for (int k = 0; k < MEL_N_FFT / 2; k++) {
    g_mcos[k] = cosf(2.0f * (float)M_PI * k / MEL_N_FFT);
    g_msin[k] = sinf(2.0f * (float)M_PI * k / MEL_N_FFT);
  }
  int bits = 0; while ((1 << bits) < MEL_N_FFT) bits++;
  for (int i = 0; i < MEL_N_FFT; i++) {
    int r = 0; for (int b = 0; b < bits; b++) if (i & (1 << b)) r |= 1 << (bits - 1 - b);
    g_mrev[i] = (unsigned short)r;
  }
  g_minit = 1;
}

// FFT complexe sur place (radix 2)
static void mel_fft(void) {
  for (int i = 0; i < MEL_N_FFT; i++) {
    int j = g_mrev[i];
    if (j > i) { float t = g_mre[i]; g_mre[i] = g_mre[j]; g_mre[j] = t; t = g_mim[i]; g_mim[i] = g_mim[j]; g_mim[j] = t; }
  }
  for (int len = 2; len <= MEL_N_FFT; len <<= 1) {
    int half = len >> 1, step = MEL_N_FFT / len;
    for (int i = 0; i < MEL_N_FFT; i += len) {
      for (int k = 0; k < half; k++) {
        float wr = g_mcos[k * step], wi = -g_msin[k * step];
        int a = i + k, b = a + half;
        float tr = g_mre[b] * wr - g_mim[b] * wi, ti = g_mre[b] * wi + g_mim[b] * wr;
        g_mre[b] = g_mre[a] - tr; g_mim[b] = g_mim[a] - ti;
        g_mre[a] += tr;           g_mim[a] += ti;
      }
    }
  }
}

static inline float mel_smp(const float* w, int i) { return (i < 0 || i >= MEL_WIN) ? 0.0f : w[i]; }

static void mel_trame(const float* P, float* sortie_trame /* MEL_N_MELS valeurs, pas MEL_N_FRAMES */, int t, float img[MEL_N_MELS][MEL_N_FRAMES]) {
  (void)sortie_trame;
  for (int m = 0; m < MEL_N_MELS; m++) {
    const float* wt = &MEL_W[MEL_OFF[m]];
    const float* pp = &P[MEL_START[m]];
    float s = 0; for (int i = 0; i < MEL_LEN[m]; i++) s += wt[i] * pp[i];
    img[m][t] = 10.0f * log10f(s > 1e-10f ? s : 1e-10f);
  }
}

// Entrée : w = 16 000 échantillons (±1), MODIFIÉ sur place (ramené à RMS 0,1).
// Sortie : img[MEL_N_MELS][MEL_N_FRAMES] standardisée. Retourne le niveau d'origine en dBFS (pour l'étage 1).
static float mel_image(float* w, float img[MEL_N_MELS][MEL_N_FRAMES]) {
  mel_init();
  double e = 0; for (int i = 0; i < MEL_WIN; i++) e += (double)w[i] * w[i];
  float rms0 = (float)sqrt(e / MEL_WIN);
  float g = rms0 > 1e-9f ? MEL_NORM_RMS / rms0 : 0.0f;
  for (int i = 0; i < MEL_WIN; i++) w[i] *= g;

  // deux trames réelles par FFT complexe : trame t -> partie réelle, trame t+1 -> partie imaginaire
  for (int t = 0; t < MEL_N_FRAMES; t += 2) {
    int deux = (t + 1 < MEL_N_FRAMES);
    for (int n = 0; n < MEL_N_FFT; n++) {
      g_mre[n] = mel_smp(w, t * MEL_HOP - MEL_N_FFT / 2 + n) * MEL_HANN[n];
      g_mim[n] = deux ? mel_smp(w, (t + 1) * MEL_HOP - MEL_N_FFT / 2 + n) * MEL_HANN[n] : 0.0f;
    }
    mel_fft();
    for (int k = 0; k < MEL_N_BINS; k++) {
      int nk = (MEL_N_FFT - k) & (MEL_N_FFT - 1);
      float r1 = 0.5f * (g_mre[k] + g_mre[nk]), i1 = 0.5f * (g_mim[k] - g_mim[nk]);
      float r2 = 0.5f * (g_mim[k] + g_mim[nk]), i2 = -0.5f * (g_mre[k] - g_mre[nk]);
      g_mP1[k] = r1 * r1 + i1 * i1;
      g_mP2[k] = r2 * r2 + i2 * i2;
    }
    mel_trame(g_mP1, 0, t, img);
    if (deux) mel_trame(g_mP2, 0, t + 1, img);
  }
  float mx = -1e30f;
  for (int m = 0; m < MEL_N_MELS; m++) for (int t = 0; t < MEL_N_FRAMES; t++) if (img[m][t] > mx) mx = img[m][t];
  for (int m = 0; m < MEL_N_MELS; m++)
    for (int t = 0; t < MEL_N_FRAMES; t++) {
      float v = img[m][t] < mx - MEL_TOP_DB ? mx - MEL_TOP_DB : img[m][t];
      img[m][t] = (v - MEL_MU) / MEL_SIGMA;
    }
  return 20.0f * log10f(rms0 + 1e-12f);
}

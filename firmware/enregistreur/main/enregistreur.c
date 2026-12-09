// enregistreur : lit le micro INMP441 (I2S) et envoie le son brut 24 bits au PC par USB.
#include <stdint.h>
#include <string.h>
#include "freertos/FreeRTOS.h"
#include "driver/i2s_std.h"
#include "driver/usb_serial_jtag.h"

// ---------- Bloc 1 : réglages ----------
#define PIN_SCK  GPIO_NUM_1    // D0 de la XIAO : horloge des bits
#define PIN_WS   GPIO_NUM_2    // D1 : horloge gauche/droite
#define PIN_SD   GPIO_NUM_43   // D6 : données du micro
#define FS       16000         // 16 000 échantillons par seconde
#define N_ECH    256           // échantillons par paquet (= 16 ms)

static i2s_chan_handle_t micro; // "poignée" qui représente le micro dans le programme

// ---------- Bloc 2 : démarrer le micro ----------
static void init_micro(void)
{
    i2s_chan_config_t chan = I2S_CHANNEL_DEFAULT_CONFIG(I2S_NUM_0, I2S_ROLE_MASTER);
    ESP_ERROR_CHECK(i2s_new_channel(&chan, NULL, &micro));

    i2s_std_config_t std = {
        .clk_cfg  = I2S_STD_CLK_DEFAULT_CONFIG(FS),
        .slot_cfg = I2S_STD_PHILIPS_SLOT_DEFAULT_CONFIG(I2S_DATA_BIT_WIDTH_32BIT, I2S_SLOT_MODE_MONO),
        .gpio_cfg = {
            .mclk = I2S_GPIO_UNUSED, .bclk = PIN_SCK, .ws = PIN_WS,
            .dout = I2S_GPIO_UNUSED, .din = PIN_SD,
        },
    };
    std.slot_cfg.slot_mask = I2S_STD_SLOT_LEFT;
    ESP_ERROR_CHECK(i2s_channel_init_std_mode(micro, &std));
    ESP_ERROR_CHECK(i2s_channel_enable(micro));
}

// ---------- Bloc 3 : démarrer l'USB ----------
static void init_usb(void)
{
    usb_serial_jtag_driver_config_t cfg = { .tx_buffer_size = 8192, .rx_buffer_size = 256 };
    ESP_ERROR_CHECK(usb_serial_jtag_driver_install(&cfg));
}

// ---------- Bloc 4 : la boucle ----------
void app_main(void)
{
    init_micro();
    init_usb();

    static int32_t brut[N_ECH];             // 256 échantillons bruts (32 bits)
    static uint8_t paquet[8 + 3 * N_ECH];   // repère + numéro + son 24 bits
    uint32_t numero = 0;
    memcpy(paquet, "B54A", 4);              // le repère ne change jamais

    while (1) {
        size_t lus = 0;
        i2s_channel_read(micro, brut, sizeof(brut), &lus, portMAX_DELAY);
        if (lus != sizeof(brut)) continue;  // lecture incomplète : on ignore

        memcpy(paquet + 4, &numero, 4);     // écrit le numéro du paquet
        uint8_t *p = paquet + 8;
        for (int i = 0; i < N_ECH; i++) {
            int32_t s = brut[i] >> 8;       // garde les 24 bits utiles
            p[0] = s & 0xFF;                // octet de poids faible
            p[1] = (s >> 8) & 0xFF;
            p[2] = (s >> 16) & 0xFF;        // octet de poids fort (avec le signe)
            p += 3;
        }
        usb_serial_jtag_write_bytes(paquet, sizeof(paquet), pdMS_TO_TICKS(100));
        numero++;
    }
}

#include <pebble.h>
#include <stdint.h>
#include <stdbool.h>
#include <stdio.h>
#include <string.h>

// ============================================================================
// Klick — Multi-Platform Pebble Camera Remote with Live Preview & Countdown
// Supports all 7 Pebble platforms:
//   gabbro (260x260 round color), chalk (180x180 round color),
//   emery (200x228 rect color), basalt (144x168 rect color),
//   flint / diorite / aplite (144x168 rect 1-bit B&W)
// ============================================================================

#if defined(PBL_ROUND)
  #if PBL_DISPLAY_WIDTH >= 220
    #define UI_ROUND_LARGE 1   // gabbro (260x260)
  #else
    #define UI_ROUND_SMALL 1   // chalk (180x180)
  #endif
#else
  #if PBL_DISPLAY_WIDTH >= 180
    #define UI_RECT_LARGE  1   // emery (200x228)
  #else
    #define UI_RECT_SMALL  1   // basalt, flint, diorite, aplite (144x168)
  #endif
#endif

// Frame & AppMessage sizing (kept tiny on aplite's 24 KB RAM budget)
#ifdef PBL_COLOR
  #define MAX_FRAME_BYTES   2080
  #define MAX_CHUNK_BYTES   440
  #define APP_MSG_INBOX     768
  #define APP_MSG_OUTBOX    256
#else
  #define MAX_FRAME_BYTES   656
  #define MAX_CHUNK_BYTES   256
  #define APP_MSG_INBOX     384
  #define APP_MSG_OUTBOX    192
#endif

// Persistence keys
#define PERSIST_KEY_TIMER     1
#define PERSIST_KEY_PREVIEW   2
#define PERSIST_KEY_FACING    3
#define PERSIST_KEY_LANG      4
#define PERSIST_KEY_PAIR      5

// Commands (Watch -> PKJS)
#define CMD_NONE              0
#define CMD_HELLO             1
#define CMD_COUNTDOWN         2
#define CMD_CAPTURE           3
#define CMD_CANCEL            4
#define CMD_FLIP_CAMERA       5
#define CMD_SET_PREVIEW       6
#define CMD_FRAME_ACK         7

// Status codes (PKJS -> Watch)
#define STATUS_PKJS_READY     1
#define STATUS_RELAY_ONLINE   2
#define STATUS_CAMERA_READY   3
#define STATUS_CAMERA_OFFLINE 4
#define STATUS_RELAY_ERROR    5
#define STATUS_CAPTURED       6
#define STATUS_CAPTURE_ERR    7

// Preview wire formats
#define PREVIEW_OFF           0
#define PREVIEW_BW1           1
#define PREVIEW_GRAY2         2
#define PREVIEW_PAL4          3

// Camera facing
#define FACING_BACK           0
#define FACING_FRONT          1

// Language codes
#define LANG_AUTO             0
#define LANG_EN               1
#define LANG_DE               2

// App UI states
typedef enum {
  APP_STATE_BOOT = 0,
  APP_STATE_WAITING,      // Relay connected or waiting, Safari camera not yet open
  APP_STATE_READY,        // Safari camera connected & live viewfinder active
  APP_STATE_COUNTDOWN,    // Countdown running (3..2..1)
  APP_STATE_FLASH,        // Brief shutter flash
  APP_STATE_SAVED         // Photo captured confirmation overlay
} AppState;

// Semantic palette (64-color + crisp 1-bit B&W)
#ifdef PBL_COLOR
  #define COL_BG            GColorBlack
  #define COL_PANEL         GColorOxfordBlue
  #define COL_PANEL_DARK    GColorBlack
  #define COL_ACCENT        GColorVividCerulean
  #define COL_LIVE          GColorBrightGreen
  #define COL_WARN          GColorChromeYellow
  #define COL_ERR           GColorSunsetOrange
  #define COL_SHUTTER       GColorRed
  #define COL_TEXT          GColorWhite
  #define COL_MUTED         GColorLightGray
  #define COL_RING_BG       GColorDarkGray
  #define COL_RING_FG       GColorChromeYellow
  #define COL_PILL_BG       GColorOxfordBlue
  #define COL_PILL_BORDER   GColorCobaltBlue
#else
  #define COL_BG            GColorBlack
  #define COL_PANEL         GColorBlack
  #define COL_PANEL_DARK    GColorBlack
  #define COL_ACCENT        GColorWhite
  #define COL_LIVE          GColorWhite
  #define COL_WARN          GColorWhite
  #define COL_ERR           GColorWhite
  #define COL_SHUTTER       GColorWhite
  #define COL_TEXT          GColorWhite
  #define COL_MUTED         GColorWhite
  #define COL_RING_BG       GColorBlack
  #define COL_RING_FG       GColorWhite
  #define COL_PILL_BG       GColorBlack
  #define COL_PILL_BORDER   GColorWhite
#endif

// ============================================================================
// Global State
// ============================================================================

static Window *s_window;
static Layer *s_canvas;

static AppState s_state = APP_STATE_BOOT;
static bool s_bt_connected = true;
static bool s_pkjs_ready = false;
static bool s_relay_online = false;
static bool s_camera_ready = false;
static bool s_relay_error = false;

static int s_timer_sec = 3;                 // Default 3s countdown!
#ifdef PBL_COLOR
static int s_preview_mode = PREVIEW_PAL4;   // Color preview by default on color watches
#else
static int s_preview_mode = PREVIEW_BW1;    // Fast B&W preview on monochrome watches
#endif
static int s_facing = FACING_BACK;
static int s_shot_count = 0;
static int s_lang = LANG_AUTO;
static char s_pair_code[8] = "----";

// Countdown & transient overlays
static int s_cd_total_ms = 3000;
static int s_cd_rem_ms = 0;
static int s_cd_last_sec = 0;
static AppTimer *s_cd_timer = NULL;
static AppTimer *s_flash_timer = NULL;
static AppTimer *s_toast_timer = NULL;
static char s_toast[32] = "";
static bool s_capture_err = false;

// Double-buffered live camera preview
static uint8_t s_frame_buf[2][MAX_FRAME_BYTES];
static uint8_t s_disp_idx = 0;
static bool s_has_frame = false;
static uint8_t s_disp_fmt = PREVIEW_BW1;
static uint8_t s_disp_w = 64;
static uint8_t s_disp_h = 64;
static uint8_t s_disp_frame_id = 0;

// In-flight frame assembly
static bool s_rx_active = false;
static uint8_t s_rx_frame_id = 0;
static uint8_t s_rx_fmt = PREVIEW_BW1;
static uint8_t s_rx_w = 64;
static uint8_t s_rx_h = 64;
static uint8_t s_rx_expected_chunks = 0;
static uint8_t s_rx_received_chunks = 0;
static uint16_t s_rx_write_pos = 0;

// Priority AppMessage outbox queue (Commands > Hello > Frame ACK)
static bool s_out_inflight = false;
static bool s_pending_cmd = false;
static int s_pending_cmd_type = CMD_NONE;
static int s_pending_cmd_val = 0;
static bool s_pending_hello = false;
static bool s_pending_ack = false;
static uint8_t s_pending_ack_frame_id = 0;
static int s_out_retry_count = 0;
static AppTimer *s_out_retry_timer = NULL;

// ============================================================================
// Localization (Bilingual DE / EN)
// ============================================================================

static bool prv_is_de(void) {
  if (s_lang == LANG_DE) return true;
  if (s_lang == LANG_EN) return false;
  const char *loc = i18n_get_system_locale();
  return (loc && loc[0] == 'd' && loc[1] == 'e');
}

static const char *tr(const char *en, const char *de) {
  return prv_is_de() ? de : en;
}

static const char *prv_preview_label(int mode) {
  switch (mode) {
    case PREVIEW_PAL4:  return tr("COL", "FARB");
    case PREVIEW_GRAY2: return tr("GRAY", "GRAU");
    case PREVIEW_BW1:   return tr("B&W", "S/W");
    default:            return tr("OFF", "AUS");
  }
}

static const char *prv_facing_label(int facing) {
  return (facing == FACING_FRONT) ? tr("FRONT", "FRONT") : tr("REAR", "RUECK");
}

// ============================================================================
// Forward Declarations
// ============================================================================

static void prv_flush_outbox(void);
static void prv_mark_dirty(void);
static void prv_cancel_countdown(bool notify_phone);

// ============================================================================
// Toast Helper
// ============================================================================

static void prv_toast_timeout(void *ctx) {
  s_toast_timer = NULL;
  s_toast[0] = '\0';
  prv_mark_dirty();
}

static void prv_show_toast(const char *msg, uint32_t ms) {
  snprintf(s_toast, sizeof(s_toast), "%s", msg);
  if (s_toast_timer) {
    app_timer_cancel(s_toast_timer);
    s_toast_timer = NULL;
  }
  s_toast_timer = app_timer_register(ms, prv_toast_timeout, NULL);
  prv_mark_dirty();
}

// ============================================================================
// Outbox Messaging Queue (Priority: Control Cmd > Hello > Frame ACK)
// ============================================================================

static void prv_out_retry_cb(void *ctx) {
  s_out_retry_timer = NULL;
  prv_flush_outbox();
}

static void prv_schedule_retry(uint32_t delay_ms) {
  if (s_out_retry_timer) {
    app_timer_cancel(s_out_retry_timer);
  }
  s_out_retry_timer = app_timer_register(delay_ms, prv_out_retry_cb, NULL);
}

static void prv_queue_cmd(int cmd, int val) {
  s_pending_cmd = true;
  s_pending_cmd_type = cmd;
  s_pending_cmd_val = val;
  s_out_retry_count = 0;
  prv_flush_outbox();
}

static void prv_queue_hello(void) {
  s_pending_hello = true;
  s_out_retry_count = 0;
  prv_flush_outbox();
}

static void prv_queue_frame_ack(uint8_t frame_id) {
  s_pending_ack = true;
  s_pending_ack_frame_id = frame_id;
  prv_flush_outbox();
}

static void prv_flush_outbox(void) {
  if (s_out_inflight || !s_bt_connected) return;
  if (!s_pending_cmd && !s_pending_hello && !s_pending_ack) return;

  DictionaryIterator *iter = NULL;
  AppMessageResult res = app_message_outbox_begin(&iter);
  if (res != APP_MSG_OK || !iter) {
    if (s_out_retry_count < 6) {
      s_out_retry_count++;
      prv_schedule_retry(80);
    }
    return;
  }

  if (s_pending_cmd) {
    dict_write_int32(iter, MESSAGE_KEY_CMD, s_pending_cmd_type);
    dict_write_int32(iter, MESSAGE_KEY_VALUE, s_pending_cmd_val);
    s_pending_cmd = false;
  } else if (s_pending_hello) {
    dict_write_int32(iter, MESSAGE_KEY_CMD, CMD_HELLO);
    dict_write_int32(iter, MESSAGE_KEY_WATCH_W, PBL_DISPLAY_WIDTH);
    dict_write_int32(iter, MESSAGE_KEY_WATCH_H, PBL_DISPLAY_HEIGHT);
#ifdef PBL_COLOR
    dict_write_int32(iter, MESSAGE_KEY_IS_COLOR, 1);
#else
    dict_write_int32(iter, MESSAGE_KEY_IS_COLOR, 0);
#endif
    dict_write_int32(iter, MESSAGE_KEY_MAX_CHUNK, MAX_CHUNK_BYTES);
    dict_write_int32(iter, MESSAGE_KEY_TIMER_SEC, s_timer_sec);
    dict_write_int32(iter, MESSAGE_KEY_PREVIEW_MODE, s_preview_mode);
    dict_write_int32(iter, MESSAGE_KEY_CAMERA_FACING, s_facing);
    s_pending_hello = false;
  } else if (s_pending_ack) {
    dict_write_int32(iter, MESSAGE_KEY_CMD, CMD_FRAME_ACK);
    dict_write_int32(iter, MESSAGE_KEY_FRAME_ID, s_pending_ack_frame_id);
    s_pending_ack = false;
  }

  s_out_inflight = true;
  res = app_message_outbox_send();
  if (res != APP_MSG_OK) {
    s_out_inflight = false;
    if (s_out_retry_count < 4) {
      s_out_retry_count++;
      prv_schedule_retry(100);
    }
  }
}

static void prv_outbox_sent_cb(DictionaryIterator *iter, void *ctx) {
  s_out_inflight = false;
  s_out_retry_count = 0;
  prv_flush_outbox();
}

static void prv_outbox_failed_cb(DictionaryIterator *iter, AppMessageResult reason, void *ctx) {
  s_out_inflight = false;
  if (s_pending_cmd || s_pending_hello) {
    if (s_out_retry_count < 4) {
      s_out_retry_count++;
      prv_schedule_retry(150);
    }
  }
}

// ============================================================================
// Shutter & 3-Second Countdown Engine
// ============================================================================

static void prv_saved_done_cb(void *ctx) {
  s_flash_timer = NULL;
  s_capture_err = false;
  s_state = s_camera_ready ? APP_STATE_READY : APP_STATE_WAITING;
  prv_mark_dirty();
  // Resume live preview after brief frozen confirmation
  if (s_camera_ready && s_preview_mode != PREVIEW_OFF) {
    prv_queue_frame_ack(s_disp_frame_id);
  }
}

static void prv_flash_done_cb(void *ctx) {
  s_flash_timer = NULL;
  s_state = APP_STATE_SAVED;
  s_flash_timer = app_timer_register(1400, prv_saved_done_cb, NULL);
  prv_mark_dirty();
}

static void prv_fire_shutter_now(void) {
  light_enable_interaction();
  vibes_double_pulse();
  s_capture_err = false;
  s_state = APP_STATE_FLASH;
  prv_queue_cmd(CMD_CAPTURE, 0);
  if (s_flash_timer) {
    app_timer_cancel(s_flash_timer);
  }
  s_flash_timer = app_timer_register(160, prv_flash_done_cb, NULL);
  prv_mark_dirty();
}

static void prv_cd_tick_cb(void *ctx) {
  s_cd_timer = NULL;
  if (s_state != APP_STATE_COUNTDOWN) return;

  s_cd_rem_ms -= 100;
  if (s_cd_rem_ms <= 0) {
    s_cd_rem_ms = 0;
    prv_fire_shutter_now();
    return;
  }

  int sec_ceil = (s_cd_rem_ms + 999) / 1000;
  if (sec_ceil != s_cd_last_sec && sec_ceil > 0) {
    s_cd_last_sec = sec_ceil;
    vibes_short_pulse();
    prv_queue_cmd(CMD_COUNTDOWN, sec_ceil);
  }

  s_cd_timer = app_timer_register(100, prv_cd_tick_cb, NULL);
  prv_mark_dirty();
}

static void prv_start_shutter_flow(void) {
  if (!s_bt_connected) {
    vibes_short_pulse();
    prv_show_toast(tr("No Bluetooth", "Kein Bluetooth"), 1800);
    return;
  }
  if (!s_camera_ready) {
    vibes_short_pulse();
    prv_queue_hello();
    prv_show_toast(tr("Open Safari Cam", "Safari-Cam oeffnen"), 2200);
    return;
  }

  if (s_state == APP_STATE_COUNTDOWN) {
    prv_cancel_countdown(true);
    return;
  }

  if (s_state == APP_STATE_FLASH) {
    return;
  }

  if (s_flash_timer) {
    app_timer_cancel(s_flash_timer);
    s_flash_timer = NULL;
  }

  if (s_timer_sec <= 0) {
    prv_fire_shutter_now();
    return;
  }

  light_enable_interaction();
  s_state = APP_STATE_COUNTDOWN;
  s_cd_total_ms = s_timer_sec * 1000;
  s_cd_rem_ms = s_cd_total_ms;
  s_cd_last_sec = s_timer_sec;

  vibes_short_pulse();
  prv_queue_cmd(CMD_COUNTDOWN, s_timer_sec);
  if (s_cd_timer) {
    app_timer_cancel(s_cd_timer);
  }
  s_cd_timer = app_timer_register(100, prv_cd_tick_cb, NULL);
  prv_mark_dirty();
}

static void prv_cancel_countdown(bool notify_phone) {
  if (s_cd_timer) {
    app_timer_cancel(s_cd_timer);
    s_cd_timer = NULL;
  }
  s_cd_rem_ms = 0;
  s_state = s_camera_ready ? APP_STATE_READY : APP_STATE_WAITING;
  if (notify_phone) {
    prv_queue_cmd(CMD_CANCEL, 0);
  }
  prv_show_toast(tr("Cancelled", "Abgebrochen"), 1000);
}

// ============================================================================
// Incoming AppMessages (Status + Chunked Live Camera Frames)
// ============================================================================

static uint16_t prv_expected_frame_bytes(uint8_t fmt, uint8_t w, uint8_t h) {
  uint16_t pixels = (uint16_t)w * (uint16_t)h;
  if (fmt == PREVIEW_BW1) return (pixels + 7) / 8;
  if (fmt == PREVIEW_GRAY2) return (pixels + 3) / 4;
  if (fmt == PREVIEW_PAL4) return 16 + (pixels + 1) / 2;
  return 0;
}

static void prv_handle_frame_chunk(DictionaryIterator *iter) {
  Tuple *t_id = dict_find(iter, MESSAGE_KEY_FRAME_ID);
  Tuple *t_idx = dict_find(iter, MESSAGE_KEY_CHUNK_IDX);
  Tuple *t_tot = dict_find(iter, MESSAGE_KEY_CHUNK_TOTAL);
  Tuple *t_data = dict_find(iter, MESSAGE_KEY_CHUNK_DATA);
  if (!t_id || !t_idx || !t_tot || !t_data) return;

  uint8_t fid = (uint8_t)(t_id->value->int32 & 0xFF);
  uint8_t idx = (uint8_t)(t_idx->value->int32 & 0xFF);
  uint8_t tot = (uint8_t)(t_tot->value->int32 & 0xFF);
  if (tot == 0 || idx >= tot) return;

  if (idx == 0) {
    Tuple *t_fmt = dict_find(iter, MESSAGE_KEY_FRAME_FMT);
    Tuple *t_w = dict_find(iter, MESSAGE_KEY_FRAME_W);
    Tuple *t_h = dict_find(iter, MESSAGE_KEY_FRAME_H);
    uint8_t fmt = t_fmt ? (uint8_t)t_fmt->value->int32 : PREVIEW_BW1;
    uint8_t w = t_w ? (uint8_t)t_w->value->int32 : 64;
    uint8_t h = t_h ? (uint8_t)t_h->value->int32 : 64;
    uint16_t need = prv_expected_frame_bytes(fmt, w, h);
    if (need == 0 || need > MAX_FRAME_BYTES || w == 0 || h == 0 || w > 96 || h > 96) {
      s_rx_active = false;
      return;
    }
    s_rx_active = true;
    s_rx_frame_id = fid;
    s_rx_fmt = fmt;
    s_rx_w = w;
    s_rx_h = h;
    s_rx_expected_chunks = tot;
    s_rx_received_chunks = 0;
    s_rx_write_pos = 0;
  }

  if (!s_rx_active || fid != s_rx_frame_id || idx != s_rx_received_chunks) {
    s_rx_active = false;
    return;
  }

  uint16_t len = t_data->length;
  if (s_rx_write_pos + len > MAX_FRAME_BYTES) {
    s_rx_active = false;
    return;
  }

  uint8_t rx_buf_idx = (uint8_t)(1 - s_disp_idx);
  memcpy(&s_frame_buf[rx_buf_idx][s_rx_write_pos], t_data->value->data, len);
  s_rx_write_pos += len;
  s_rx_received_chunks++;

  if (s_rx_received_chunks == s_rx_expected_chunks) {
    s_rx_active = false;
    uint16_t need = prv_expected_frame_bytes(s_rx_fmt, s_rx_w, s_rx_h);
    if (s_rx_write_pos >= need) {
      s_disp_idx = rx_buf_idx;
      s_disp_fmt = s_rx_fmt;
      s_disp_w = s_rx_w;
      s_disp_h = s_rx_h;
      s_disp_frame_id = s_rx_frame_id;
      s_has_frame = true;
      s_camera_ready = true;
      if (s_state == APP_STATE_BOOT || s_state == APP_STATE_WAITING) {
        s_state = APP_STATE_READY;
      }
      prv_mark_dirty();
      // Request next frame only when not frozen on flash/saved overlay
      if (s_state == APP_STATE_READY || s_state == APP_STATE_COUNTDOWN) {
        prv_queue_frame_ack(s_disp_frame_id);
      }
    }
  }
}

static void prv_inbox_received_cb(DictionaryIterator *iter, void *ctx) {
  Tuple *t_lang = dict_find(iter, MESSAGE_KEY_LANG);
  if (t_lang) {
    int nl = (int)t_lang->value->int32;
    if (nl == LANG_EN || nl == LANG_DE || nl == LANG_AUTO) {
      s_lang = nl;
      persist_write_int(PERSIST_KEY_LANG, s_lang);
    }
  }

  Tuple *t_pair = dict_find(iter, MESSAGE_KEY_PAIR_CODE);
  if (t_pair && t_pair->type == TUPLE_CSTRING && t_pair->length > 0) {
    const char *pair_str = t_pair->value->cstring;
    if (pair_str[0] != '\0') {
      snprintf(s_pair_code, sizeof(s_pair_code), "%.6s", pair_str);
      persist_write_string(PERSIST_KEY_PAIR, s_pair_code);
    }
  }

  Tuple *t_facing = dict_find(iter, MESSAGE_KEY_CAMERA_FACING);
  if (t_facing) {
    s_facing = (t_facing->value->int32 != 0) ? FACING_FRONT : FACING_BACK;
    persist_write_int(PERSIST_KEY_FACING, s_facing);
  }

  Tuple *t_shots = dict_find(iter, MESSAGE_KEY_SHOT_COUNT);
  if (t_shots) {
    s_shot_count = (int)t_shots->value->int32;
  }

  Tuple *t_status = dict_find(iter, MESSAGE_KEY_STATUS);
  if (t_status) {
    int st = (int)t_status->value->int32;
    switch (st) {
      case STATUS_PKJS_READY:
        s_pkjs_ready = true;
        s_relay_error = false;
        if (s_state == APP_STATE_BOOT) s_state = APP_STATE_WAITING;
        prv_queue_hello();
        break;
      case STATUS_RELAY_ONLINE:
        s_pkjs_ready = true;
        s_relay_online = true;
        s_relay_error = false;
        if (s_state == APP_STATE_BOOT) s_state = APP_STATE_WAITING;
        break;
      case STATUS_CAMERA_READY:
        s_pkjs_ready = true;
        s_relay_online = true;
        s_relay_error = false;
        if (!s_camera_ready) {
          vibes_short_pulse();
        }
        s_camera_ready = true;
        if (s_state == APP_STATE_BOOT || s_state == APP_STATE_WAITING) {
          s_state = APP_STATE_READY;
        }
        break;
      case STATUS_CAMERA_OFFLINE:
        s_camera_ready = false;
        s_has_frame = false;
        if (s_state == APP_STATE_COUNTDOWN) {
          prv_cancel_countdown(false);
        }
        s_state = APP_STATE_WAITING;
        break;
      case STATUS_RELAY_ERROR:
        s_relay_online = false;
        s_camera_ready = false;
        s_relay_error = true;
        if (s_state == APP_STATE_BOOT) s_state = APP_STATE_WAITING;
        break;
      case STATUS_CAPTURED:
        s_capture_err = false;
        if (s_state == APP_STATE_FLASH || s_state == APP_STATE_SAVED || s_state == APP_STATE_READY) {
          s_state = APP_STATE_SAVED;
          if (s_flash_timer) app_timer_cancel(s_flash_timer);
          s_flash_timer = app_timer_register(1400, prv_saved_done_cb, NULL);
        }
        break;
      case STATUS_CAPTURE_ERR:
        s_capture_err = true;
        vibes_long_pulse();
        prv_show_toast(tr("Camera error", "Kamerafehler"), 2000);
        s_state = s_camera_ready ? APP_STATE_READY : APP_STATE_WAITING;
        break;
      default:
        break;
    }
    prv_mark_dirty();
  }

  // Handle binary viewfinder chunk if present
  if (dict_find(iter, MESSAGE_KEY_CHUNK_DATA)) {
    prv_handle_frame_chunk(iter);
  }
}

static void prv_bt_handler(bool connected) {
  s_bt_connected = connected;
  if (connected) {
    prv_queue_hello();
  } else {
    s_camera_ready = false;
    s_has_frame = false;
    if (s_state == APP_STATE_COUNTDOWN) {
      prv_cancel_countdown(false);
    }
    s_state = APP_STATE_WAITING;
  }
  prv_mark_dirty();
}

// ============================================================================
// Button Handlers
// ============================================================================

static void prv_up_click_handler(ClickRecognizerRef recognizer, void *ctx) {
  if (s_state == APP_STATE_COUNTDOWN) return;
  // Cycle countdown duration: 3s -> 5s -> 10s -> 0s (Instant) -> 3s
  if (s_timer_sec == 3) s_timer_sec = 5;
  else if (s_timer_sec == 5) s_timer_sec = 10;
  else if (s_timer_sec == 10) s_timer_sec = 0;
  else s_timer_sec = 3;

  persist_write_int(PERSIST_KEY_TIMER, s_timer_sec);
  char msg[24];
  if (s_timer_sec == 0) {
    snprintf(msg, sizeof(msg), "%s", tr("Timer: Instant", "Timer: Sofort"));
  } else {
    snprintf(msg, sizeof(msg), "Timer: %ds", s_timer_sec);
  }
  prv_show_toast(msg, 1100);
}

static void prv_select_click_handler(ClickRecognizerRef recognizer, void *ctx) {
  prv_start_shutter_flow();
}

static void prv_down_click_handler(ClickRecognizerRef recognizer, void *ctx) {
  if (s_state == APP_STATE_COUNTDOWN) return;
  s_facing = (s_facing == FACING_BACK) ? FACING_FRONT : FACING_BACK;
  persist_write_int(PERSIST_KEY_FACING, s_facing);
  prv_queue_cmd(CMD_FLIP_CAMERA, s_facing);
  prv_show_toast(
    s_facing == FACING_FRONT ? tr("Front Camera", "Frontkamera") : tr("Rear Camera", "Rueckkamera"),
    1100
  );
}

static void prv_cycle_preview_mode(void) {
  if (s_state == APP_STATE_COUNTDOWN) return;
#ifdef PBL_COLOR
  if (s_preview_mode == PREVIEW_PAL4) s_preview_mode = PREVIEW_GRAY2;
  else if (s_preview_mode == PREVIEW_GRAY2) s_preview_mode = PREVIEW_BW1;
  else if (s_preview_mode == PREVIEW_BW1) s_preview_mode = PREVIEW_OFF;
  else s_preview_mode = PREVIEW_PAL4;
#else
  s_preview_mode = (s_preview_mode == PREVIEW_BW1) ? PREVIEW_OFF : PREVIEW_BW1;
#endif
  if (s_preview_mode == PREVIEW_OFF) {
    s_has_frame = false;
  }
  persist_write_int(PERSIST_KEY_PREVIEW, s_preview_mode);
  prv_queue_cmd(CMD_SET_PREVIEW, s_preview_mode);

  char msg[28];
  snprintf(msg, sizeof(msg), "%s: %s", tr("Preview", "Vorschau"), prv_preview_label(s_preview_mode));
  vibes_short_pulse();
  prv_show_toast(msg, 1200);
}

static void prv_long_select_handler(ClickRecognizerRef recognizer, void *ctx) {
  prv_cycle_preview_mode();
}

static void prv_long_down_handler(ClickRecognizerRef recognizer, void *ctx) {
  prv_cycle_preview_mode();
}

static void prv_back_click_handler(ClickRecognizerRef recognizer, void *ctx) {
  if (s_state == APP_STATE_COUNTDOWN) {
    prv_cancel_countdown(true);
    return;
  }
  window_stack_pop(true);
}

static void prv_click_config_provider(void *ctx) {
  window_single_click_subscribe(BUTTON_ID_UP, prv_up_click_handler);
  window_single_click_subscribe(BUTTON_ID_SELECT, prv_select_click_handler);
  window_single_click_subscribe(BUTTON_ID_DOWN, prv_down_click_handler);
  window_single_click_subscribe(BUTTON_ID_BACK, prv_back_click_handler);
  window_long_click_subscribe(BUTTON_ID_SELECT, 500, prv_long_select_handler, NULL);
  window_long_click_subscribe(BUTTON_ID_DOWN, 500, prv_long_down_handler, NULL);
}

// ============================================================================
// Direct Framebuffer Viewfinder Renderer (All 7 Platforms!)
// ============================================================================

static void prv_blit_preview(GContext *ctx, GRect bounds) {
  if (!s_has_frame || s_preview_mode == PREVIEW_OFF) return;

  const uint8_t *buf = s_frame_buf[s_disp_idx];
  const int16_t fw = s_disp_w;
  const int16_t fh = s_disp_h;
#ifdef PBL_COLOR
  const uint8_t fmt = s_disp_fmt;
#endif
  if (fw <= 0 || fh <= 0) return;

  const int16_t disp_w = bounds.size.w;
  const int16_t disp_h = bounds.size.h;

  int16_t scale;
#if defined(PBL_ROUND)
  scale = (disp_w + fw - 1) / fw;
  if (scale < 1) scale = 1;
  if (fw * scale > disp_w + 24 && scale > 1) scale--;
#else
  scale = disp_w / fw;
  if (scale < 1) scale = 1;
#endif

  const int16_t dst_w = fw * scale;
  const int16_t dst_h = fh * scale;
  const int16_t ox = (disp_w - dst_w) / 2;
  const int16_t oy = (disp_h - dst_h) / 2;

  GBitmap *fb = graphics_capture_frame_buffer(ctx);
  if (!fb) return;

  int16_t y0 = oy < 0 ? 0 : oy;
  int16_t y1 = oy + dst_h - 1;
  if (y1 >= disp_h) y1 = disp_h - 1;

#ifdef PBL_COLOR
  static const uint8_t k_gray4[4] = { 0xC0, 0xD5, 0xEA, 0xFF };
  const uint8_t *pal = (fmt == PREVIEW_PAL4) ? buf : NULL;
  const uint8_t *pix = (fmt == PREVIEW_PAL4) ? (buf + 16) : buf;
#endif

  for (int16_t y = y0; y <= y1; y++) {
    int16_t sy = (y - oy) / scale;
    if (sy < 0 || sy >= fh) continue;
    int32_t row_base = (int32_t)sy * fw;

    GBitmapDataRowInfo info = gbitmap_get_data_row_info(fb, (uint16_t)y);
    int16_t x0 = ox > info.min_x ? ox : info.min_x;
    int16_t x1 = (ox + dst_w - 1) < info.max_x ? (ox + dst_w - 1) : info.max_x;
    if (x0 < 0) x0 = 0;
    if (x1 >= disp_w) x1 = disp_w - 1;

    for (int16_t x = x0; x <= x1; x++) {
      int16_t sx = (x - ox) / scale;
      if (sx < 0 || sx >= fw) continue;
      int32_t idx = row_base + sx;

#ifdef PBL_COLOR
      uint8_t argb = 0xC0;
      if (fmt == PREVIEW_PAL4) {
        uint8_t packed = pix[idx >> 1];
        uint8_t nib = (idx & 1) ? (packed & 0x0F) : ((packed >> 4) & 0x0F);
        argb = (uint8_t)(pal[nib] | 0xC0);
      } else if (fmt == PREVIEW_GRAY2) {
        uint8_t packed = pix[idx >> 2];
        uint8_t shift = (uint8_t)(6 - 2 * (idx & 3));
        argb = k_gray4[(packed >> shift) & 0x03];
      } else {
        uint8_t bit = (pix[idx >> 3] >> (7 - (idx & 7))) & 1;
        argb = bit ? 0xFF : 0xC0;
      }
      info.data[x] = argb;
#else
      uint8_t bit = (buf[idx >> 3] >> (7 - (idx & 7))) & 1;
      uint8_t mask = (uint8_t)(1U << (x & 7));
      if (bit) {
        info.data[x >> 3] |= mask;
      } else {
        info.data[x >> 3] &= (uint8_t)(~mask);
      }
#endif
    }
  }

  graphics_release_frame_buffer(ctx, fb);
}

// ============================================================================
// Vector UI Helpers
// ============================================================================

static void prv_draw_pill(GContext *ctx, GRect r, GColor bg, GColor border) {
  int16_t rad = r.size.h / 2;
  if (rad > 10) rad = 10;
  graphics_context_set_fill_color(ctx, bg);
  graphics_fill_rect(ctx, r, rad, GCornersAll);
  graphics_context_set_stroke_color(ctx, border);
  graphics_context_set_stroke_width(ctx, 1);
  graphics_draw_round_rect(ctx, r, rad);
}

static void prv_draw_camera_icon(GContext *ctx, GPoint c, int16_t s, bool active) {
  // Clean geometric camera silhouette
  int16_t bw = s * 2;
  int16_t bh = (s * 13) / 10;
  GRect body = GRect(c.x - bw / 2, c.y - bh / 2 + 2, bw, bh);

  // Top viewfinder bump
  int16_t tw = (bw * 44) / 100;
  int16_t th = (s * 34) / 100;
  GRect top = GRect(c.x - tw / 2, body.origin.y - th + 2, tw, th);

  GColor stroke = active ? COL_LIVE : COL_ACCENT;
  graphics_context_set_fill_color(ctx, COL_PANEL);
  graphics_fill_rect(ctx, top, 3, GCornersTop);
  graphics_fill_rect(ctx, body, 6, GCornersAll);

  graphics_context_set_stroke_color(ctx, stroke);
  graphics_context_set_stroke_width(ctx, 2);
  graphics_draw_round_rect(ctx, body, 6);

  // Shutter button on top-left
  graphics_context_set_fill_color(ctx, COL_WARN);
  graphics_fill_rect(ctx, GRect(body.origin.x + 5, body.origin.y - 4, 8, 4), 2, GCornersTop);

  // Lens ring
  GPoint lc = GPoint(c.x, body.origin.y + bh / 2);
  int16_t lr = (bh * 36) / 100;
  graphics_context_set_fill_color(ctx, GColorBlack);
  graphics_fill_circle(ctx, lc, lr);
  graphics_context_set_stroke_color(ctx, COL_TEXT);
  graphics_context_set_stroke_width(ctx, 2);
  graphics_draw_circle(ctx, lc, lr);

  // Inner aperture glint
  graphics_context_set_fill_color(ctx, stroke);
  graphics_fill_circle(ctx, GPoint(lc.x - lr / 3, lc.y - lr / 3), lr / 4 > 1 ? lr / 4 : 2);
}

static void prv_draw_viewfinder_brackets(GContext *ctx, GRect bounds) {
  int16_t cx = bounds.size.w / 2;
  int16_t cy = bounds.size.h / 2;
#if defined(UI_ROUND_LARGE)
  int16_t half = 54;
  int16_t arm = 16;
#elif defined(UI_ROUND_SMALL)
  int16_t half = 36;
  int16_t arm = 11;
#elif defined(UI_RECT_LARGE)
  int16_t half = 48;
  int16_t arm = 14;
#else
  int16_t half = 32;
  int16_t arm = 10;
#endif

  int16_t l = cx - half, r = cx + half, t = cy - half, b = cy + half;
  graphics_context_set_stroke_color(ctx, COL_TEXT);
  graphics_context_set_stroke_width(ctx, 2);

  // Top-left
  graphics_draw_line(ctx, GPoint(l, t), GPoint(l + arm, t));
  graphics_draw_line(ctx, GPoint(l, t), GPoint(l, t + arm));
  // Top-right
  graphics_draw_line(ctx, GPoint(r, t), GPoint(r - arm, t));
  graphics_draw_line(ctx, GPoint(r, t), GPoint(r, t + arm));
  // Bottom-left
  graphics_draw_line(ctx, GPoint(l, b), GPoint(l + arm, b));
  graphics_draw_line(ctx, GPoint(l, b), GPoint(l, b - arm));
  // Bottom-right
  graphics_draw_line(ctx, GPoint(r, b), GPoint(r - arm, b));
  graphics_draw_line(ctx, GPoint(r, b), GPoint(r, b - arm));

  // Subtle center crosshair
  graphics_context_set_stroke_width(ctx, 1);
  graphics_draw_line(ctx, GPoint(cx - 5, cy), GPoint(cx + 5, cy));
  graphics_draw_line(ctx, GPoint(cx, cy - 5), GPoint(cx, cy + 5));
}

// ============================================================================
// Screen Renderers
// ============================================================================

static void prv_draw_waiting_screen(GContext *ctx, GRect b) {
  graphics_context_set_fill_color(ctx, COL_BG);
  graphics_fill_rect(ctx, b, 0, GCornerNone);

  int16_t w = b.size.w;
  int16_t cx = w / 2;

#if defined(UI_ROUND_LARGE)
  int16_t title_y = 24;
  int16_t icon_y = 92;
  int16_t icon_s = 28;
  int16_t status_y = 132;
  int16_t hint_y = 158;
  int16_t code_y = 188;
  int16_t foot_y = 220;
  GFont f_title = fonts_get_system_font(FONT_KEY_GOTHIC_24_BOLD);
  GFont f_body  = fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD);
  GFont f_small = fonts_get_system_font(FONT_KEY_GOTHIC_14);
#elif defined(UI_ROUND_SMALL)
  int16_t title_y = 14;
  int16_t icon_y = 62;
  int16_t icon_s = 19;
  int16_t status_y = 88;
  int16_t hint_y = 107;
  int16_t code_y = 128;
  int16_t foot_y = 150;
  GFont f_title = fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD);
  GFont f_body  = fonts_get_system_font(FONT_KEY_GOTHIC_14_BOLD);
  GFont f_small = fonts_get_system_font(FONT_KEY_GOTHIC_14);
#elif defined(UI_RECT_LARGE)
  int16_t title_y = 14;
  int16_t icon_y = 74;
  int16_t icon_s = 24;
  int16_t status_y = 112;
  int16_t hint_y = 138;
  int16_t code_y = 166;
  int16_t foot_y = 198;
  GFont f_title = fonts_get_system_font(FONT_KEY_GOTHIC_24_BOLD);
  GFont f_body  = fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD);
  GFont f_small = fonts_get_system_font(FONT_KEY_GOTHIC_14);
#else
  int16_t title_y = 6;
  int16_t icon_y = 52;
  int16_t icon_s = 18;
  int16_t status_y = 80;
  int16_t hint_y = 98;
  int16_t code_y = 120;
  int16_t foot_y = 144;
  GFont f_title = fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD);
  GFont f_body  = fonts_get_system_font(FONT_KEY_GOTHIC_14_BOLD);
  GFont f_small = fonts_get_system_font(FONT_KEY_GOTHIC_14);
#endif

  // App Title
  graphics_context_set_text_color(ctx, COL_TEXT);
  graphics_draw_text(ctx, "Klick", f_title,
                     GRect(12, title_y, w - 24, 30),
                     GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter, NULL);

  // Camera illustration
  prv_draw_camera_icon(ctx, GPoint(cx, icon_y), icon_s, s_relay_online);

  // Connection state text
  const char *st_line;
  const char *sub_line;
  if (!s_bt_connected) {
    st_line = tr("No Phone Link", "Kein Bluetooth");
    sub_line = tr("Check Bluetooth", "Verbindung pruefen");
  } else if (s_relay_error) {
    st_line = tr("Relay Offline", "Relay offline");
    sub_line = tr("Check Internet/Perm", "Internet pruefen");
  } else if (s_relay_online) {
    st_line = tr("Open Safari Cam", "Safari-Cam oeffnen");
    sub_line = tr("via Pebble Settings", "in Pebble-Settings");
  } else {
    st_line = tr("Connecting...", "Verbinde...");
    sub_line = tr("Starting relay", "Starte Relay");
  }

  graphics_context_set_text_color(ctx, s_relay_error ? COL_ERR : (s_relay_online ? COL_WARN : COL_ACCENT));
  graphics_draw_text(ctx, st_line, f_body,
                     GRect(10, status_y, w - 20, 24),
                     GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter, NULL);

  graphics_context_set_text_color(ctx, COL_MUTED);
  graphics_draw_text(ctx, sub_line, f_small,
                     GRect(10, hint_y, w - 20, 20),
                     GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter, NULL);

  // Pairing code pill
  char code_buf[20];
  snprintf(code_buf, sizeof(code_buf), "ID %s", s_pair_code);
  int16_t pw = (w >= 200) ? 108 : 88;
  int16_t ph = (w >= 200) ? 24 : 20;
  prv_draw_pill(ctx, GRect(cx - pw / 2, code_y, pw, ph), COL_PILL_BG, COL_PILL_BORDER);
  graphics_context_set_text_color(ctx, COL_TEXT);
  graphics_draw_text(ctx, code_buf, f_small,
                     GRect(cx - pw / 2, code_y + (ph - 16) / 2 - 1, pw, 18),
                     GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter, NULL);

  // Footer: Timer setting still visible & changeable!
  char foot_buf[32];
  if (s_timer_sec == 0) {
    snprintf(foot_buf, sizeof(foot_buf), "%s · %s", tr("Instant", "Sofort"), prv_preview_label(s_preview_mode));
  } else {
    snprintf(foot_buf, sizeof(foot_buf), "Timer %ds · %s", s_timer_sec, prv_preview_label(s_preview_mode));
  }
  graphics_context_set_text_color(ctx, COL_MUTED);
  graphics_draw_text(ctx, foot_buf, f_small,
                     GRect(12, foot_y, w - 24, 20),
                     GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter, NULL);
}

static void prv_draw_hud(GContext *ctx, GRect b) {
  int16_t w = b.size.w;
  int16_t h = b.size.h;
  int16_t cx = w / 2;

#if defined(UI_ROUND_LARGE)
  int16_t top_y = 16;
  int16_t top_w = 120;
  int16_t top_h = 24;
  int16_t bot_y = h - 42;
  int16_t bot_w = 120;
  int16_t bot_h = 24;
  GFont f_hud = fonts_get_system_font(FONT_KEY_GOTHIC_14_BOLD);
#elif defined(UI_ROUND_SMALL)
  int16_t top_y = 14;
  int16_t top_w = 94;
  int16_t top_h = 20;
  int16_t bot_y = h - 34;
  int16_t bot_w = 94;
  int16_t bot_h = 20;
  GFont f_hud = fonts_get_system_font(FONT_KEY_GOTHIC_14);
#elif defined(UI_RECT_LARGE)
  int16_t top_y = 4;
  int16_t top_w = w - 16;
  int16_t top_h = 22;
  int16_t bot_y = h - 28;
  int16_t bot_w = w - 16;
  int16_t bot_h = 24;
  GFont f_hud = fonts_get_system_font(FONT_KEY_GOTHIC_14_BOLD);
#else
  int16_t top_y = 2;
  int16_t top_w = w - 8;
  int16_t top_h = 18;
  int16_t bot_y = h - 21;
  int16_t bot_w = w - 8;
  int16_t bot_h = 19;
  GFont f_hud = fonts_get_system_font(FONT_KEY_GOTHIC_14);
#endif

  // Top status pill: ● REAR · #N
  GRect top_r = GRect(cx - top_w / 2, top_y, top_w, top_h);
  prv_draw_pill(ctx, top_r, COL_PILL_BG, COL_PILL_BORDER);

  // Live green dot on left inside top pill
  graphics_context_set_fill_color(ctx, COL_LIVE);
  graphics_fill_circle(ctx, GPoint(top_r.origin.x + 11, top_r.origin.y + top_h / 2), 3);

  char top_txt[32];
  if (s_shot_count > 0) {
    snprintf(top_txt, sizeof(top_txt), "%s  #%d", prv_facing_label(s_facing), s_shot_count);
  } else {
    snprintf(top_txt, sizeof(top_txt), "%s · LIVE", prv_facing_label(s_facing));
  }
  graphics_context_set_text_color(ctx, COL_TEXT);
  graphics_draw_text(ctx, top_txt, f_hud,
                     GRect(top_r.origin.x + 16, top_r.origin.y + (top_h - 16) / 2 - 2, top_w - 20, 18),
                     GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter, NULL);

  // Bottom control pill: Timer | Preview mode
  GRect bot_r = GRect(cx - bot_w / 2, bot_y, bot_w, bot_h);
  prv_draw_pill(ctx, bot_r, COL_PILL_BG, COL_PILL_BORDER);

  char bot_txt[32];
  if (s_timer_sec == 0) {
    snprintf(bot_txt, sizeof(bot_txt), "%s · %s", tr("0s", "Sofort"), prv_preview_label(s_preview_mode));
  } else {
    snprintf(bot_txt, sizeof(bot_txt), "%ds · %s", s_timer_sec, prv_preview_label(s_preview_mode));
  }
  graphics_context_set_text_color(ctx, COL_TEXT);
  graphics_draw_text(ctx, bot_txt, f_hud,
                     GRect(bot_r.origin.x + 4, bot_r.origin.y + (bot_h - 16) / 2 - 2, bot_w - 8, 18),
                     GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter, NULL);

  // Right-edge tactile shutter indicator pip (aligns with physical SELECT button!)
  int16_t pip_r = (w >= 200) ? 7 : 5;
  int16_t pip_x = w - pip_r - 4;
  graphics_context_set_fill_color(ctx, GColorBlack);
  graphics_fill_circle(ctx, GPoint(pip_x, h / 2), pip_r + 2);
  graphics_context_set_fill_color(ctx, COL_SHUTTER);
  graphics_fill_circle(ctx, GPoint(pip_x, h / 2), pip_r);
  graphics_context_set_stroke_color(ctx, COL_TEXT);
  graphics_context_set_stroke_width(ctx, 1);
  graphics_draw_circle(ctx, GPoint(pip_x, h / 2), pip_r);
}

static void prv_draw_countdown_overlay(GContext *ctx, GRect b) {
  int16_t w = b.size.w;
  int16_t h = b.size.h;
  int16_t cx = w / 2;
  int16_t cy = h / 2;
  int16_t rad = (w >= 220) ? 62 : ((w >= 180) ? 48 : 40);

  // High-contrast circular badge behind countdown digit
  graphics_context_set_fill_color(ctx, GColorBlack);
  graphics_fill_circle(ctx, GPoint(cx, cy), rad);

  // Progress sweep arc
  int32_t frac = (s_cd_total_ms > 0) ? ((s_cd_rem_ms * TRIG_MAX_ANGLE) / s_cd_total_ms) : 0;
  if (frac < 0) frac = 0;
  if (frac > TRIG_MAX_ANGLE) frac = TRIG_MAX_ANGLE;

  GRect ring = GRect(cx - rad, cy - rad, rad * 2, rad * 2);
  graphics_context_set_fill_color(ctx, COL_RING_BG);
  graphics_fill_radial(ctx, ring, GOvalScaleModeFitCircle, 6, 0, TRIG_MAX_ANGLE);
  graphics_context_set_fill_color(ctx, COL_RING_FG);
  graphics_fill_radial(ctx, ring, GOvalScaleModeFitCircle, 6, 0, frac);

  // Giant countdown number
  int sec_disp = (s_cd_rem_ms + 999) / 1000;
  if (sec_disp < 1) sec_disp = 1;
  char num[8];
  snprintf(num, sizeof(num), "%d", sec_disp);

  GFont f_num = (w >= 180)
    ? fonts_get_system_font(FONT_KEY_BITHAM_42_BOLD)
    : fonts_get_system_font(FONT_KEY_BITHAM_34_MEDIUM_NUMBERS);
  int16_t fh = (w >= 180) ? 46 : 38;

  graphics_context_set_text_color(ctx, COL_TEXT);
  graphics_draw_text(ctx, num, f_num,
                     GRect(cx - rad, cy - fh / 2 - 4, rad * 2, fh + 4),
                     GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter, NULL);
}

static void prv_draw_saved_overlay(GContext *ctx, GRect b) {
  int16_t w = b.size.w;
  int16_t h = b.size.h;
  int16_t cx = w / 2;
  int16_t cy = h / 2;
  int16_t pw = (w >= 200) ? 156 : 120;
  int16_t ph = (w >= 200) ? 54 : 44;

  GRect box = GRect(cx - pw / 2, cy - ph / 2, pw, ph);
  prv_draw_pill(ctx, box, COL_PANEL, COL_LIVE);

  char line1[24];
  if (s_shot_count > 0) {
    snprintf(line1, sizeof(line1), "%s #%d", tr("Saved", "Foto"), s_shot_count);
  } else {
    snprintf(line1, sizeof(line1), "%s!", tr("Captured", "Ausgeloest"));
  }

  GFont f_big = (w >= 200)
    ? fonts_get_system_font(FONT_KEY_GOTHIC_24_BOLD)
    : fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD);
  graphics_context_set_text_color(ctx, COL_LIVE);
  graphics_draw_text(ctx, line1, f_big,
                     GRect(box.origin.x + 6, box.origin.y + (ph - 26) / 2 - 2, pw - 12, 28),
                     GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter, NULL);
}

static void prv_draw_toast_overlay(GContext *ctx, GRect b) {
  if (s_toast[0] == '\0') return;
  int16_t w = b.size.w;
  int16_t h = b.size.h;
  int16_t cx = w / 2;
  int16_t pw = (w >= 200) ? 168 : (w - 16);
  int16_t ph = 24;
  int16_t ty = (h / 2) - ph / 2;

  GRect r = GRect(cx - pw / 2, ty, pw, ph);
  prv_draw_pill(ctx, r, GColorBlack, COL_WARN);
  graphics_context_set_text_color(ctx, COL_WARN);
  graphics_draw_text(ctx, s_toast, fonts_get_system_font(FONT_KEY_GOTHIC_14_BOLD),
                     GRect(r.origin.x + 6, r.origin.y + 3, pw - 12, 18),
                     GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter, NULL);
}

static void prv_canvas_update_proc(Layer *layer, GContext *ctx) {
  GRect b = layer_get_bounds(layer);

  if (s_state == APP_STATE_FLASH) {
    graphics_context_set_fill_color(ctx, GColorWhite);
    graphics_fill_rect(ctx, b, 0, GCornerNone);
    return;
  }

  if (s_state == APP_STATE_BOOT || s_state == APP_STATE_WAITING) {
    prv_draw_waiting_screen(ctx, b);
    prv_draw_toast_overlay(ctx, b);
    return;
  }

  // Camera Ready / Countdown / Saved: draw backdrop + live preview (if enabled & received)
  graphics_context_set_fill_color(ctx, COL_BG);
  graphics_fill_rect(ctx, b, 0, GCornerNone);

  if (s_has_frame && s_preview_mode != PREVIEW_OFF) {
    prv_blit_preview(ctx, b);
  } else {
    // Sleek no-preview shutter viewfinder
    prv_draw_viewfinder_brackets(ctx, b);
    if (s_state == APP_STATE_READY) {
      int16_t cy = b.size.h / 2;
      const char *center_msg = (s_preview_mode == PREVIEW_OFF)
        ? tr("Press MID", "Mitte = Foto")
        : tr("Loading...", "Lade Bild...");
      graphics_context_set_text_color(ctx, COL_MUTED);
      graphics_draw_text(ctx, center_msg, fonts_get_system_font(FONT_KEY_GOTHIC_14),
                         GRect(12, cy + 12, b.size.w - 24, 18),
                         GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter, NULL);
    }
  }

  // Subtle brackets on live viewfinder too
  if (s_state == APP_STATE_READY && s_has_frame && s_preview_mode != PREVIEW_OFF) {
    prv_draw_viewfinder_brackets(ctx, b);
  }

  prv_draw_hud(ctx, b);

  if (s_state == APP_STATE_COUNTDOWN) {
    prv_draw_countdown_overlay(ctx, b);
  } else if (s_state == APP_STATE_SAVED) {
    prv_draw_saved_overlay(ctx, b);
  }

  prv_draw_toast_overlay(ctx, b);
}

static void prv_mark_dirty(void) {
  if (s_canvas) {
    layer_mark_dirty(s_canvas);
  }
}

// ============================================================================
// Lifecycle
// ============================================================================

static void prv_window_load(Window *window) {
  Layer *root = window_get_root_layer(window);
  GRect bounds = layer_get_bounds(root);

  s_canvas = layer_create(bounds);
  layer_set_update_proc(s_canvas, prv_canvas_update_proc);
  layer_add_child(root, s_canvas);
}

static void prv_window_unload(Window *window) {
  if (s_canvas) {
    layer_destroy(s_canvas);
    s_canvas = NULL;
  }
}

static void prv_load_prefs(void) {
  if (persist_exists(PERSIST_KEY_TIMER)) {
    int t = persist_read_int(PERSIST_KEY_TIMER);
    if (t == 0 || t == 3 || t == 5 || t == 10) s_timer_sec = t;
  }
  if (persist_exists(PERSIST_KEY_PREVIEW)) {
    int p = persist_read_int(PERSIST_KEY_PREVIEW);
#ifdef PBL_COLOR
    if (p >= PREVIEW_OFF && p <= PREVIEW_PAL4) s_preview_mode = p;
#else
    if (p == PREVIEW_OFF || p == PREVIEW_BW1) s_preview_mode = p;
#endif
  }
  if (persist_exists(PERSIST_KEY_FACING)) {
    s_facing = persist_read_int(PERSIST_KEY_FACING) ? FACING_FRONT : FACING_BACK;
  }
  if (persist_exists(PERSIST_KEY_LANG)) {
    int l = persist_read_int(PERSIST_KEY_LANG);
    if (l == LANG_AUTO || l == LANG_EN || l == LANG_DE) s_lang = l;
  }
  if (persist_exists(PERSIST_KEY_PAIR)) {
    persist_read_string(PERSIST_KEY_PAIR, s_pair_code, sizeof(s_pair_code));
  }
}

static void prv_init(void) {
  prv_load_prefs();

  s_bt_connected = connection_service_peek_pebble_app_connection();
  connection_service_subscribe((ConnectionHandlers){
    .pebble_app_connection_handler = prv_bt_handler
  });

  app_message_register_inbox_received(prv_inbox_received_cb);
  app_message_register_outbox_sent(prv_outbox_sent_cb);
  app_message_register_outbox_failed(prv_outbox_failed_cb);
  app_message_open(APP_MSG_INBOX, APP_MSG_OUTBOX);

  s_window = window_create();
  window_set_background_color(s_window, COL_BG);
  window_set_click_config_provider(s_window, prv_click_config_provider);
  window_set_window_handlers(s_window, (WindowHandlers){
    .load = prv_window_load,
    .unload = prv_window_unload
  });
  window_stack_push(s_window, true);

  s_state = APP_STATE_WAITING;
  if (s_bt_connected) {
    prv_queue_hello();
  }
}

static void prv_deinit(void) {
  if (s_cd_timer) app_timer_cancel(s_cd_timer);
  if (s_flash_timer) app_timer_cancel(s_flash_timer);
  if (s_toast_timer) app_timer_cancel(s_toast_timer);
  if (s_out_retry_timer) app_timer_cancel(s_out_retry_timer);
  connection_service_unsubscribe();
  window_destroy(s_window);
}

int main(void) {
  prv_init();
  app_event_loop();
  prv_deinit();
  return 0;
}

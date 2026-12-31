// Klick — PebbleKit JS Bridge (runs inside Pebble Core iOS / Android app)
// Bridges Watch AppMessages <-> End-to-End Encrypted MQTT over WSS <-> Safari Camera PWA.
// Features credit-based frame chunking with priority preemption for shutter & control commands.

var E2EE = require('./e2ee');
var MQTT = require('./mqtt');

var STORE_KEY = 'klick_cfg_v1';
var DEFAULT_COMPANION_URL = 'https://rbklnsk.github.io/klick/';
var DEFAULT_BROKERS = [
  'wss://broker.emqx.io:8084/mqtt',
  'wss://broker.hivemq.com:8884/mqtt'
];

// Watch -> PKJS command IDs
var CMD_HELLO       = 1;
var CMD_COUNTDOWN   = 2;
var CMD_CAPTURE     = 3;
var CMD_CANCEL      = 4;
var CMD_FLIP_CAMERA = 5;
var CMD_SET_PREVIEW = 6;
var CMD_FRAME_ACK   = 7;

// PKJS -> Watch status IDs
var STATUS_PKJS_READY     = 1;
var STATUS_RELAY_ONLINE   = 2;
var STATUS_CAMERA_READY   = 3;
var STATUS_CAMERA_OFFLINE = 4;
var STATUS_RELAY_ERROR    = 5;
var STATUS_CAPTURED       = 6;
var STATUS_CAPTURE_ERR    = 7;

// Encrypted wire packet types
var PKT_CTRL  = 0x01;
var PKT_FRAME = 0x02;

var LANG_EN = 1;
var LANG_DE = 2;

var cfg = loadConfig();
var channel = E2EE.deriveChannel(cfg.secret);
var mqttClient = null;

var watchInfo = {
  w: 260,
  h: 260,
  isColor: true,
  maxChunk: 440,
  timerSec: 3,
  previewMode: 3,
  facing: 0
};

var relayOnline = false;
var cameraReady = false;
var cameraFacing = 0;
var shotCount = 0;
var lastCameraSeenMs = 0;
var presenceTimer = null;

// Watch AppMessage sending pipeline:
// - statusQueue holds high-priority status/control updates
// - activeFrame holds the current frame being chunked (immediately preempted if newer frame arrives)
var sendingToWatch = false;
var statusQueue = [];
var activeFrame = null; // { frameId, fmt, w, h, data: Uint8Array, chunkIdx, chunkTotal, chunkSize }
var pendingFrame = null;

function detectPhoneLang() {
  try {
    var nav = (typeof navigator !== 'undefined' && (navigator.language || navigator.userLanguage)) || '';
    if (String(nav).toLowerCase().indexOf('de') === 0) return 'de';
  } catch (e) {}
  return 'en';
}

function effectiveLangCode() {
  var pref = cfg.lang;
  var resolved = (pref === 'de' || pref === 'en') ? pref : detectPhoneLang();
  return resolved === 'de' ? LANG_DE : LANG_EN;
}

function loadConfig() {
  var def = {
    secret: '',
    companionUrl: DEFAULT_COMPANION_URL,
    brokerMode: 'auto', // 'auto' | 'emqx' | 'hivemq'
    lang: 'auto'
  };
  try {
    var raw = localStorage.getItem(STORE_KEY);
    if (raw) {
      var parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        if (typeof parsed.secret === 'string' && parsed.secret.length >= 16) def.secret = parsed.secret;
        if (typeof parsed.companionUrl === 'string' && /^https?:\/\//i.test(parsed.companionUrl)) {
          def.companionUrl = parsed.companionUrl;
        }
        if (parsed.brokerMode === 'emqx' || parsed.brokerMode === 'hivemq' || parsed.brokerMode === 'auto') {
          def.brokerMode = parsed.brokerMode;
        }
        if (parsed.lang === 'de' || parsed.lang === 'en' || parsed.lang === 'auto') {
          def.lang = parsed.lang;
        }
      }
    }
  } catch (e) {}
  if (!def.secret) {
    def.secret = E2EE.generateSecret();
    saveConfig(def);
  }
  return def;
}

function saveConfig(next) {
  cfg = next;
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(cfg));
  } catch (e) {}
}

function selectedBrokers() {
  if (cfg.brokerMode === 'emqx') return [DEFAULT_BROKERS[0]];
  if (cfg.brokerMode === 'hivemq') return [DEFAULT_BROKERS[1]];
  return DEFAULT_BROKERS.slice();
}

function buildPairingUrl() {
  var base = (cfg.companionUrl || DEFAULT_COMPANION_URL).split('#')[0];
  var frag = 'k=' + encodeURIComponent(cfg.secret);
  if (cfg.brokerMode && cfg.brokerMode !== 'auto') {
    frag += '&b=' + encodeURIComponent(cfg.brokerMode);
  }
  return base + '#' + frag;
}

function pushConfigStatus() {
  if (typeof Pebble.sendConfigMessage === 'function') {
    try {
      Pebble.sendConfigMessage({
        type: 'statusUpdate',
        status: buildStatusPayload()
      });
    } catch (e) {}
  }
}

function buildStatusPayload() {
  return {
    ok: true,
    pairCode: channel.pairCode,
    secret: cfg.secret,
    pairingUrl: buildPairingUrl(),
    companionUrl: cfg.companionUrl,
    brokerMode: cfg.brokerMode,
    activeBroker: mqttClient ? mqttClient.currentBroker() : '',
    lang: cfg.lang,
    resolvedLang: effectiveLangCode() === LANG_DE ? 'de' : 'en',
    relayOnline: relayOnline,
    cameraReady: cameraReady,
    cameraFacing: cameraFacing,
    shotCount: shotCount
  };
}

// ============================================================================
// Watch AppMessage Pump (Status prioritized over Frame Chunks)
// ============================================================================

function enqueueWatchStatus(payload) {
  statusQueue.push(payload);
  pumpWatchQueue();
}

function abortActiveFrame() {
  activeFrame = null;
  pendingFrame = null;
}

function queuePreviewFrame(frameId, fmt, w, h, dataBytes) {
  // Always keep only the latest preview frame; drop older stale frames immediately
  var chunkSize = Math.max(128, Math.min(440, watchInfo.maxChunk || 256));
  var total = Math.ceil(dataBytes.length / chunkSize);
  if (total <= 0 || total > 24) return;
  var job = {
    frameId: frameId & 0xff,
    fmt: fmt & 0xff,
    w: w & 0xff,
    h: h & 0xff,
    data: dataBytes,
    chunkIdx: 0,
    chunkTotal: total,
    chunkSize: chunkSize
  };
  if (!activeFrame) {
    activeFrame = job;
  } else {
    pendingFrame = job;
  }
  pumpWatchQueue();
}

function pumpWatchQueue() {
  if (sendingToWatch) return;

  var msg = null;
  var isFrameChunk = false;
  var completedFrameId = -1;

  if (statusQueue.length > 0) {
    msg = statusQueue.shift();
  } else if (activeFrame) {
    var f = activeFrame;
    var start = f.chunkIdx * f.chunkSize;
    var end = Math.min(f.data.length, start + f.chunkSize);
    var arr = [];
    for (var i = start; i < end; i++) arr.push(f.data[i]);

    msg = {
      FRAME_ID: f.frameId,
      CHUNK_IDX: f.chunkIdx,
      CHUNK_TOTAL: f.chunkTotal,
      CHUNK_DATA: arr
    };
    if (f.chunkIdx === 0) {
      msg.FRAME_FMT = f.fmt;
      msg.FRAME_W = f.w;
      msg.FRAME_H = f.h;
    }
    isFrameChunk = true;
    f.chunkIdx++;
    if (f.chunkIdx >= f.chunkTotal) {
      completedFrameId = f.frameId;
      activeFrame = pendingFrame;
      pendingFrame = null;
    }
  } else {
    return;
  }

  sendingToWatch = true;
  Pebble.sendAppMessage(
    msg,
    function () {
      sendingToWatch = false;
      if (isFrameChunk && completedFrameId >= 0) {
        // Watch will also send CMD_FRAME_ACK when rendered, and PKJS immediately paces next
      }
      pumpWatchQueue();
    },
    function (err) {
      sendingToWatch = false;
      console.log('Klick PKJS: AppMessage failed: ' + JSON.stringify(err));
      if (isFrameChunk) {
        // Drop failed preview frame cleanly so control channel stays snappy
        activeFrame = pendingFrame;
        pendingFrame = null;
      }
      setTimeout(pumpWatchQueue, 120);
    }
  );
}

// ============================================================================
// Encrypted MQTT Control & Frame Transport
// ============================================================================

function sendCtrlToPhone(obj) {
  if (!mqttClient || !mqttClient.isConnected()) return false;
  var jsonBytes = E2EE.utf8Encode(JSON.stringify(obj));
  var plain = new Uint8Array(1 + jsonBytes.length);
  plain[0] = PKT_CTRL;
  plain.set(jsonBytes, 1);
  var sealed = channel.seal(plain);
  return mqttClient.publish(channel.topicW2P, sealed);
}

function sendHelloToPhone() {
  sendCtrlToPhone({
    t: 'watch_hello',
    w: watchInfo.w,
    h: watchInfo.h,
    color: watchInfo.isColor ? 1 : 0,
    maxChunk: watchInfo.maxChunk,
    previewMode: watchInfo.previewMode,
    facing: watchInfo.facing,
    timerSec: watchInfo.timerSec,
    ts: Date.now()
  });
}

function handlePhonePacket(topic, payload) {
  var plain = channel.open(payload);
  if (!plain || plain.length < 2) {
    return; // Ignore unauthenticated / wrong-key packets
  }

  var pktType = plain[0];
  lastCameraSeenMs = Date.now();

  if (pktType === PKT_CTRL) {
    var obj;
    try {
      obj = JSON.parse(E2EE.utf8Decode(plain.subarray(1)));
    } catch (e) {
      return;
    }
    if (!obj || typeof obj.t !== 'string') return;

    if (obj.t === 'cam_hello' || obj.t === 'cam_pong') {
      var wasReady = cameraReady;
      cameraReady = true;
      if (typeof obj.facing === 'number') cameraFacing = obj.facing ? 1 : 0;
      if (typeof obj.shots === 'number') shotCount = obj.shots;
      if (!wasReady || obj.t === 'cam_hello') {
        enqueueWatchStatus({
          STATUS: STATUS_CAMERA_READY,
          CAMERA_FACING: cameraFacing,
          SHOT_COUNT: shotCount
        });
        sendHelloToPhone();
        pushConfigStatus();
      }
    } else if (obj.t === 'cam_bye') {
      cameraReady = false;
      abortActiveFrame();
      enqueueWatchStatus({ STATUS: STATUS_CAMERA_OFFLINE });
      pushConfigStatus();
    } else if (obj.t === 'captured') {
      cameraReady = true;
      if (typeof obj.shots === 'number') shotCount = obj.shots;
      enqueueWatchStatus({
        STATUS: STATUS_CAPTURED,
        SHOT_COUNT: shotCount
      });
      pushConfigStatus();
    } else if (obj.t === 'capture_err') {
      enqueueWatchStatus({ STATUS: STATUS_CAPTURE_ERR });
    } else if (obj.t === 'facing') {
      cameraFacing = obj.facing ? 1 : 0;
      enqueueWatchStatus({
        STATUS: STATUS_CAMERA_READY,
        CAMERA_FACING: cameraFacing,
        SHOT_COUNT: shotCount
      });
    }
  } else if (pktType === PKT_FRAME) {
    if (plain.length < 6) return;
    var frameId = plain[1];
    var fmt = plain[2];
    var w = plain[3];
    var h = plain[4];
    var frameData = plain.subarray(5);
    if (!cameraReady) {
      cameraReady = true;
      enqueueWatchStatus({
        STATUS: STATUS_CAMERA_READY,
        CAMERA_FACING: cameraFacing,
        SHOT_COUNT: shotCount
      });
      pushConfigStatus();
    }
    queuePreviewFrame(frameId, fmt, w, h, frameData);
  }
}

function startRelay() {
  if (mqttClient) {
    mqttClient.stop();
    mqttClient = null;
  }
  relayOnline = false;
  cameraReady = false;

  mqttClient = MQTT.createMqttClient({
    brokers: selectedBrokers(),
    clientIdPrefix: 'klick-w',
    rxTopic: channel.topicP2W,
    keepAliveSec: 25,
    onConnect: function (brokerUrl) {
      console.log('Klick PKJS: MQTT connected to ' + brokerUrl + ' (ID ' + channel.pairCode + ')');
      relayOnline = true;
      enqueueWatchStatus({
        STATUS: STATUS_RELAY_ONLINE,
        PAIR_CODE: channel.pairCode
      });
      sendHelloToPhone();
      pushConfigStatus();
    },
    onDisconnect: function () {
      console.log('Klick PKJS: MQTT disconnected');
      relayOnline = false;
      cameraReady = false;
      abortActiveFrame();
      enqueueWatchStatus({ STATUS: STATUS_RELAY_ERROR });
      pushConfigStatus();
    },
    onMessage: handlePhonePacket,
    onError: function (err) {
      console.log('Klick PKJS: MQTT error: ' + err);
      if (!relayOnline) {
        enqueueWatchStatus({ STATUS: STATUS_RELAY_ERROR });
        pushConfigStatus();
      }
    }
  });
  mqttClient.start();

  if (presenceTimer) clearInterval(presenceTimer);
  presenceTimer = setInterval(function () {
    if (!relayOnline) return;
    if (cameraReady && Date.now() - lastCameraSeenMs > 12000) {
      cameraReady = false;
      abortActiveFrame();
      enqueueWatchStatus({ STATUS: STATUS_CAMERA_OFFLINE });
      pushConfigStatus();
    }
    // Keep discovery active while waiting for Safari camera
    sendCtrlToPhone({ t: 'watch_ping', ts: Date.now() });
  }, 5000);
}

// ============================================================================
// Watch Events & Config Page Bridge
// ============================================================================

Pebble.addEventListener('ready', function () {
  console.log('Klick PKJS ready (ID ' + channel.pairCode + ')');
  enqueueWatchStatus({
    STATUS: STATUS_PKJS_READY,
    PAIR_CODE: channel.pairCode,
    LANG: effectiveLangCode()
  });
  startRelay();
});

Pebble.addEventListener('appmessage', function (e) {
  var p = (e && e.payload) || {};
  var cmd = Number(p.CMD || 0);

  if (cmd === CMD_HELLO) {
    if (p.WATCH_W !== undefined) watchInfo.w = Number(p.WATCH_W);
    if (p.WATCH_H !== undefined) watchInfo.h = Number(p.WATCH_H);
    if (p.IS_COLOR !== undefined) watchInfo.isColor = Number(p.IS_COLOR) !== 0;
    if (p.MAX_CHUNK !== undefined) watchInfo.maxChunk = Number(p.MAX_CHUNK);
    if (p.TIMER_SEC !== undefined) watchInfo.timerSec = Number(p.TIMER_SEC);
    if (p.PREVIEW_MODE !== undefined) watchInfo.previewMode = Number(p.PREVIEW_MODE);
    if (p.CAMERA_FACING !== undefined) watchInfo.facing = Number(p.CAMERA_FACING);
    if (relayOnline) {
      enqueueWatchStatus({
        STATUS: cameraReady ? STATUS_CAMERA_READY : STATUS_RELAY_ONLINE,
        PAIR_CODE: channel.pairCode,
        CAMERA_FACING: cameraFacing,
        SHOT_COUNT: shotCount
      });
      sendHelloToPhone();
    }
  } else if (cmd === CMD_COUNTDOWN) {
    abortActiveFrame(); // Preempt preview so countdown & shutter have zero latency
    sendCtrlToPhone({ t: 'countdown', sec: Number(p.VALUE || 0), ts: Date.now() });
  } else if (cmd === CMD_CAPTURE) {
    abortActiveFrame();
    sendCtrlToPhone({ t: 'capture', ts: Date.now() });
  } else if (cmd === CMD_CANCEL) {
    sendCtrlToPhone({ t: 'cancel', ts: Date.now() });
  } else if (cmd === CMD_FLIP_CAMERA) {
    abortActiveFrame();
    watchInfo.facing = Number(p.VALUE || 0) ? 1 : 0;
    cameraFacing = watchInfo.facing;
    sendCtrlToPhone({ t: 'flip', facing: watchInfo.facing });
  } else if (cmd === CMD_SET_PREVIEW) {
    abortActiveFrame();
    watchInfo.previewMode = Number(p.VALUE || 0);
    sendCtrlToPhone({ t: 'preview_mode', mode: watchInfo.previewMode });
  } else if (cmd === CMD_FRAME_ACK) {
    sendCtrlToPhone({ t: 'frame_ack', id: Number(p.FRAME_ID || 0) });
  }
});

// Pebble 2.0 Config Page Bridge (src/config.html <-> PKJS)
function handleConfigRequest(msg, respond) {
  var type = msg && msg.type;
  if (!type || type === 'status') {
    respond(buildStatusPayload());
    return;
  }

  if (type === 'setLanguage') {
    var nl = (msg.lang === 'de' || msg.lang === 'en') ? msg.lang : 'auto';
    cfg.lang = nl;
    saveConfig(cfg);
    enqueueWatchStatus({ LANG: effectiveLangCode() });
    respond(buildStatusPayload());
    return;
  }

  if (type === 'saveSettings') {
    var changedRelay = false;
    if (typeof msg.companionUrl === 'string' && /^https?:\/\//i.test(msg.companionUrl.trim())) {
      cfg.companionUrl = msg.companionUrl.trim();
    }
    if (msg.brokerMode === 'auto' || msg.brokerMode === 'emqx' || msg.brokerMode === 'hivemq') {
      if (cfg.brokerMode !== msg.brokerMode) changedRelay = true;
      cfg.brokerMode = msg.brokerMode;
    }
    if (typeof msg.secret === 'string' && msg.secret.trim().length >= 16) {
      if (cfg.secret !== msg.secret.trim()) changedRelay = true;
      cfg.secret = msg.secret.trim();
    }
    saveConfig(cfg);
    if (changedRelay) {
      channel = E2EE.deriveChannel(cfg.secret);
      enqueueWatchStatus({ PAIR_CODE: channel.pairCode });
      startRelay();
    }
    respond(buildStatusPayload());
    return;
  }

  if (type === 'rotateKey') {
    cfg.secret = E2EE.generateSecret();
    saveConfig(cfg);
    channel = E2EE.deriveChannel(cfg.secret);
    enqueueWatchStatus({ PAIR_CODE: channel.pairCode, STATUS: STATUS_CAMERA_OFFLINE });
    startRelay();
    respond(buildStatusPayload());
    return;
  }

  if (type === 'testTrigger') {
    var sent = sendCtrlToPhone({ t: 'capture', ts: Date.now() });
    respond({ ok: sent, cameraReady: cameraReady });
    return;
  }

  respond({ ok: false, error: 'unknown_request' });
}

Pebble.addEventListener('configmessage', function (e) {
  var msg = (e && (e.data || e.message || e.payload)) || {};
  var respond = (e && typeof e.respond === 'function') ? e.respond : function () {};
  handleConfigRequest(msg, respond);
});

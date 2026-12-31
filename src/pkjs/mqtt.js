// Klick — Tiny zero-dependency MQTT 3.1.1 over WebSocket client
// Works in Pebble iOS/Android PKJS (WebSocketManager) and iOS Safari.

(function (exports) {
  'use strict';

  var e2eeRef = (typeof require === 'function') ? require('./e2ee') : (typeof KlickE2EE !== 'undefined' ? KlickE2EE : null);

  function encodeUtf8(str) {
    if (e2eeRef && typeof e2eeRef.utf8Encode === 'function') {
      return e2eeRef.utf8Encode(str);
    }
    var out = [];
    for (var i = 0; i < str.length; i++) out.push(str.charCodeAt(i) & 0xff);
    return new Uint8Array(out);
  }

  function decodeUtf8(bytes) {
    if (e2eeRef && typeof e2eeRef.utf8Decode === 'function') {
      return e2eeRef.utf8Decode(bytes);
    }
    var s = '';
    for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return s;
  }

  function encodeVarInt(len) {
    var out = [];
    var x = len;
    do {
      var d = x % 128;
      x = Math.floor(x / 128);
      if (x > 0) d |= 0x80;
      out.push(d);
    } while (x > 0);
    return out;
  }

  function writeMqttString(arr, str) {
    var b = encodeUtf8(str);
    arr.push((b.length >> 8) & 0xff, b.length & 0xff);
    for (var i = 0; i < b.length; i++) arr.push(b[i]);
  }

  function buildConnectPacket(clientId, keepAliveSec) {
    var vh = [];
    writeMqttString(vh, 'MQTT');
    vh.push(0x04); // Protocol level 4 (MQTT 3.1.1)
    vh.push(0x02); // Clean Session
    vh.push((keepAliveSec >> 8) & 0xff, keepAliveSec & 0xff);
    var pl = [];
    writeMqttString(pl, clientId);
    var bodyLen = vh.length + pl.length;
    var rem = encodeVarInt(bodyLen);
    var pkt = new Uint8Array(1 + rem.length + bodyLen);
    pkt[0] = 0x10; // CONNECT
    pkt.set(rem, 1);
    pkt.set(vh, 1 + rem.length);
    pkt.set(pl, 1 + rem.length + vh.length);
    return pkt;
  }

  function buildSubscribePacket(packetId, topic) {
    var body = [(packetId >> 8) & 0xff, packetId & 0xff];
    writeMqttString(body, topic);
    body.push(0x00); // QoS 0
    var rem = encodeVarInt(body.length);
    var pkt = new Uint8Array(1 + rem.length + body.length);
    pkt[0] = 0x82; // SUBSCRIBE (flags = 0010)
    pkt.set(rem, 1);
    pkt.set(body, 1 + rem.length);
    return pkt;
  }

  function buildPublishPacket(topic, payloadBytes) {
    var tBytes = encodeUtf8(topic);
    var pl = payloadBytes instanceof Uint8Array ? payloadBytes : new Uint8Array(payloadBytes);
    var bodyLen = 2 + tBytes.length + pl.length;
    var rem = encodeVarInt(bodyLen);
    var pkt = new Uint8Array(1 + rem.length + bodyLen);
    var off = 0;
    pkt[off++] = 0x30; // PUBLISH QoS 0, retain 0
    for (var i = 0; i < rem.length; i++) pkt[off++] = rem[i];
    pkt[off++] = (tBytes.length >> 8) & 0xff;
    pkt[off++] = tBytes.length & 0xff;
    pkt.set(tBytes, off);
    off += tBytes.length;
    pkt.set(pl, off);
    return pkt;
  }

  function buildPingReqPacket() {
    return new Uint8Array([0xc0, 0x00]);
  }

  function buildDisconnectPacket() {
    return new Uint8Array([0xe0, 0x00]);
  }

  function createMqttClient(opts) {
    var brokers = (opts && Array.isArray(opts.brokers) && opts.brokers.length > 0)
      ? opts.brokers.slice()
      : ['wss://broker.emqx.io:8084/mqtt', 'wss://broker.hivemq.com:8884/mqtt'];
    var clientIdPrefix = (opts && opts.clientIdPrefix) || 'klick';
    var keepAliveSec = (opts && opts.keepAliveSec) || 25;
    var rxTopic = (opts && opts.rxTopic) || '';
    var onConnect = (opts && opts.onConnect) || function () {};
    var onDisconnect = (opts && opts.onDisconnect) || function () {};
    var onMessage = (opts && opts.onMessage) || function () {};
    var onError = (opts && opts.onError) || function () {};

    var ws = null;
    var brokerIdx = 0;
    var connected = false;
    var stopped = false;
    var pingTimer = null;
    var reconnectTimer = null;
    var backoffMs = 1000;
    var rxBuf = new Uint8Array(0);
    var nextPid = 1;

    function appendRx(chunk) {
      var merged = new Uint8Array(rxBuf.length + chunk.length);
      merged.set(rxBuf, 0);
      merged.set(chunk, rxBuf.length);
      rxBuf = merged;
    }

    function clearTimers() {
      if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    }

    function parseIncoming() {
      while (rxBuf.length >= 2) {
        var header = rxBuf[0];
        var type = (header >> 4) & 0x0f;
        var mult = 1;
        var remLen = 0;
        var pos = 1;
        var complete = false;
        while (pos < rxBuf.length) {
          var digit = rxBuf[pos++];
          remLen += (digit & 0x7f) * mult;
          if ((digit & 0x80) === 0) {
            complete = true;
            break;
          }
          mult *= 128;
          if (pos > 5) {
            // Malformed remaining length
            rxBuf = new Uint8Array(0);
            return;
          }
        }
        if (!complete || rxBuf.length < pos + remLen) {
          return; // Wait for more bytes
        }

        var body = rxBuf.subarray(pos, pos + remLen);
        rxBuf = rxBuf.subarray(pos + remLen);

        if (type === 2) { // CONNACK
          if (body.length >= 2 && body[1] === 0) {
            connected = true;
            backoffMs = 1000;
            if (rxTopic && ws && ws.readyState === 1) {
              ws.send(buildSubscribePacket(nextPid++, rxTopic));
            }
            if (pingTimer) clearInterval(pingTimer);
            pingTimer = setInterval(function () {
              if (ws && ws.readyState === 1 && connected) {
                try { ws.send(buildPingReqPacket()); } catch (e) {}
              }
            }, Math.max(10, keepAliveSec - 7) * 1000);
            onConnect(brokers[brokerIdx]);
          } else {
            onError('CONNACK_REFUSED_' + (body.length >= 2 ? body[1] : 'X'));
            try { ws.close(); } catch (e) {}
          }
        } else if (type === 3) { // PUBLISH
          if (body.length < 2) continue;
          var tLen = (body[0] << 8) | body[1];
          if (2 + tLen > body.length) continue;
          var topic = decodeUtf8(body.subarray(2, 2 + tLen));
          var qos = (header >> 1) & 0x03;
          var payloadStart = 2 + tLen + (qos > 0 ? 2 : 0);
          if (payloadStart <= body.length) {
            var payload = new Uint8Array(body.subarray(payloadStart));
            onMessage(topic, payload);
          }
        }
        // SUBACK (9) & PINGRESP (13) require no action
      }
    }

    function scheduleReconnect() {
      if (stopped) return;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      var delay = backoffMs;
      backoffMs = Math.min(10000, backoffMs * 2);
      brokerIdx = (brokerIdx + 1) % brokers.length;
      reconnectTimer = setTimeout(connectNow, delay);
    }

    function connectNow() {
      if (stopped) return;
      clearTimers();
      connected = false;
      rxBuf = new Uint8Array(0);
      var url = brokers[brokerIdx];
      var cid = clientIdPrefix + '-' + Math.floor(Math.random() * 1e9).toString(36);

      try {
        ws = new WebSocket(url, ['mqtt']);
        ws.binaryType = 'arraybuffer';
      } catch (err) {
        onError(String(err));
        scheduleReconnect();
        return;
      }

      ws.onopen = function () {
        if (stopped || !ws || ws.readyState !== 1) return;
        try {
          ws.send(buildConnectPacket(cid, keepAliveSec));
        } catch (err) {
          onError(String(err));
        }
      };

      ws.onmessage = function (ev) {
        if (stopped) return;
        var data = ev && ev.data;
        if (data instanceof ArrayBuffer) {
          appendRx(new Uint8Array(data));
          parseIncoming();
        } else if (ArrayBuffer.isView(data)) {
          appendRx(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
          parseIncoming();
        }
      };

      ws.onerror = function () {
        onError('WS_ERROR:' + url);
      };

      ws.onclose = function () {
        var wasConn = connected;
        connected = false;
        clearTimers();
        if (wasConn) onDisconnect();
        scheduleReconnect();
      };
    }

    return {
      start: function () {
        stopped = false;
        backoffMs = 1000;
        connectNow();
      },
      stop: function () {
        stopped = true;
        connected = false;
        clearTimers();
        if (ws) {
          try {
            if (ws.readyState === 1) ws.send(buildDisconnectPacket());
            ws.close();
          } catch (e) {}
          ws = null;
        }
      },
      setTopic: function (newTopic) {
        rxTopic = newTopic;
        if (connected && ws && ws.readyState === 1 && rxTopic) {
          try { ws.send(buildSubscribePacket(nextPid++, rxTopic)); } catch (e) {}
        }
      },
      setBrokers: function (newBrokers) {
        if (Array.isArray(newBrokers) && newBrokers.length > 0) {
          brokers = newBrokers.slice();
          brokerIdx = 0;
        }
      },
      isConnected: function () {
        return connected && !!ws && ws.readyState === 1;
      },
      currentBroker: function () {
        return brokers[brokerIdx] || '';
      },
      publish: function (topic, payloadBytes) {
        if (!connected || !ws || ws.readyState !== 1) return false;
        try {
          ws.send(buildPublishPacket(topic, payloadBytes));
          return true;
        } catch (err) {
          onError(String(err));
          return false;
        }
      }
    };
  }

  exports.createMqttClient = createMqttClient;
  exports.buildConnectPacket = buildConnectPacket;
  exports.buildSubscribePacket = buildSubscribePacket;
  exports.buildPublishPacket = buildPublishPacket;
})(typeof module !== 'undefined' && module.exports ? module.exports : (this.KlickMQTT = {}));

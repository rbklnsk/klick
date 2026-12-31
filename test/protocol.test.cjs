'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const E2EE = require('../src/pkjs/e2ee');
const MQTT = require('../src/pkjs/mqtt');
const Dither = require('../web/dither');

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log('  PASS:', name);
  } catch (err) {
    console.error('  FAIL:', name);
    console.error(err);
    process.exitCode = 1;
  }
}

(async () => {
  console.log('Running Klick protocol, PKJS bridge, and live E2EE MQTT tests...');

  await test('SHA-256 matches Node crypto across empty, ASCII, UTF-8, and multi-block inputs', () => {
    const inputs = ['', 'abc', 'Klick Kamera Auslöser 📷', 'a'.repeat(55), 'a'.repeat(56), 'a'.repeat(130)];
    for (const str of inputs) {
      const got = E2EE.bytesToHex(E2EE.sha256(str));
      const exp = crypto.createHash('sha256').update(str, 'utf8').digest('hex');
      assert.strictEqual(got, exp, `SHA-256 mismatch for length ${str.length}`);
    }
  });

  await test('HMAC-SHA256 matches Node crypto', () => {
    const key = Buffer.from('super-secret-key-for-klick-e2ee-test');
    const data = Buffer.from('hello pebble viewfinder frame payload');
    const got = E2EE.bytesToHex(E2EE.hmacSha256(key, data));
    const exp = crypto.createHmac('sha256', key).update(data).digest('hex');
    assert.strictEqual(got, exp);
  });

  await test('E2EE seal/open roundtrip, tamper detection, and wrong-key rejection', () => {
    const secret = E2EE.generateSecret();
    assert.ok(secret.length === 32, 'Expected 32-char base64url secret');
    const ch1 = E2EE.deriveChannel(secret);
    const ch2 = E2EE.deriveChannel(secret);
    const wrong = E2EE.deriveChannel(E2EE.generateSecret());

    assert.strictEqual(ch1.pairCode, ch2.pairCode);
    assert.strictEqual(ch1.pairCode.length, 4);
    assert.strictEqual(ch1.topicW2P, ch2.topicW2P);

    const frame = new Uint8Array(2069);
    frame[0] = 0x02;
    for (let i = 1; i < frame.length; i++) frame[i] = (i * 37) & 0xff;

    const sealed = ch1.seal(frame);
    assert.strictEqual(sealed.length, frame.length + 20);
    const opened = ch2.open(sealed);
    assert.ok(opened, 'Decryption failed with matching key');
    assert.strictEqual(Buffer.compare(Buffer.from(opened), Buffer.from(frame)), 0);

    const tampered = new Uint8Array(sealed);
    tampered[50] ^= 0x01;
    assert.strictEqual(ch2.open(tampered), null, 'Tampered packet should be rejected');
    assert.strictEqual(wrong.open(sealed), null, 'Wrong key should fail authentication');
  });

  await test('Dither encoder produces exact Pebble wire sizes & valid GColor8 palettes', () => {
    const w = 64, h = 64;
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        rgba[i] = Math.round((x / (w - 1)) * 255);
        rgba[i + 1] = Math.round((y / (h - 1)) * 255);
        rgba[i + 2] = ((x - 32) ** 2 + (y - 32) ** 2 < 400) ? 240 : 40;
        rgba[i + 3] = 255;
      }
    }

    const pal4 = Dither.encodeFrame(rgba, w, h, Dither.PREVIEW_PAL4);
    assert.strictEqual(pal4.length, 16 + (w * h) / 2);
    for (let p = 0; p < 16; p++) {
      assert.strictEqual(pal4[p] & 0xc0, 0xc0, `Palette entry ${p} missing alpha bits 0xC0`);
    }
    const decPal = Dither.decodeToRgba(pal4, Dither.PREVIEW_PAL4, w, h);
    assert.strictEqual(decPal.length, w * h * 4);

    const gray2 = Dither.encodeFrame(rgba, w, h, Dither.PREVIEW_GRAY2);
    assert.strictEqual(gray2.length, (w * h) / 4);

    const bw1 = Dither.encodeFrame(rgba, w, h, Dither.PREVIEW_BW1);
    assert.strictEqual(bw1.length, (w * h) / 8);

    const rgba72 = new Uint8ClampedArray(72 * 72 * 4).fill(180);
    const bw72 = Dither.encodeFrame(rgba72, 72, 72, Dither.PREVIEW_BW1);
    assert.strictEqual(bw72.length, 648);
  });

  await test('PKJS bridge chunks 2064B PAL4 frames, prioritizes shutter, and serves configmessage', async () => {
    const store = {};
    const listeners = {};
    const sentToWatch = [];
    const sentOverMqtt = [];
    let mockMqttCallbacks = null;

    const fakeMqttModule = {
      createMqttClient: (opts) => {
        mockMqttCallbacks = opts;
        return {
          start: () => opts.onConnect('wss://mock.broker/mqtt'),
          stop: () => {},
          isConnected: () => true,
          currentBroker: () => 'wss://mock.broker/mqtt',
          publish: (topic, payload) => {
            sentOverMqtt.push({ topic, payload });
            return true;
          }
        };
      }
    };

    const sandbox = {
      console: { log: () => {}, error: console.error },
      setTimeout, clearTimeout, setInterval, clearInterval,
      Uint8Array, DataView, ArrayBuffer, JSON, Date, Math,
      navigator: { language: 'de-DE' },
      localStorage: {
        getItem: (k) => (k in store ? store[k] : null),
        setItem: (k, v) => { store[k] = String(v); }
      },
      Pebble: {
        addEventListener: (ev, fn) => { listeners[ev] = fn; },
        sendAppMessage: (msg, ok) => {
          sentToWatch.push(msg);
          if (ok) ok();
        },
        sendConfigMessage: () => {}
      },
      require: (id) => {
        if (id === './e2ee') return E2EE;
        if (id === './mqtt') return fakeMqttModule;
        throw new Error('Unexpected require: ' + id);
      }
    };

    const code = fs.readFileSync(path.join(__dirname, '../src/pkjs/index.js'), 'utf8');
    vm.runInNewContext(code, sandbox);

    // Trigger PKJS ready
    listeners.ready();
    assert.ok(sentToWatch.some((m) => m.STATUS === 1 && m.LANG === 2 && m.PAIR_CODE.length === 4));
    assert.ok(sentToWatch.some((m) => m.STATUS === 2));

    // Query configmessage status
    let cfgReply = null;
    listeners.configmessage({ data: { type: 'status' }, respond: (r) => { cfgReply = r; } });
    assert.ok(cfgReply && cfgReply.ok && cfgReply.pairingUrl.includes('#k='));
    assert.strictEqual(cfgReply.resolvedLang, 'de');

    // Simulate watch HELLO (gabbro 260x260 color, maxChunk 440)
    listeners.appmessage({
      payload: { CMD: 1, WATCH_W: 260, WATCH_H: 260, IS_COLOR: 1, MAX_CHUNK: 440, TIMER_SEC: 3, PREVIEW_MODE: 3, CAMERA_FACING: 0 }
    });

    // Simulate Safari sending encrypted 2064-byte PAL4 frame
    const ch = E2EE.deriveChannel(cfgReply.secret);
    const framePkt = new Uint8Array(5 + 2064);
    framePkt[0] = 0x02; framePkt[1] = 42; framePkt[2] = 3; framePkt[3] = 64; framePkt[4] = 64;
    for (let i = 5; i < framePkt.length; i++) framePkt[i] = i & 0xff;
    sentToWatch.length = 0;
    mockMqttCallbacks.onMessage(ch.topicP2W, ch.seal(framePkt));

    const chunkMsgs = sentToWatch.filter((m) => Array.isArray(m.CHUNK_DATA));
    assert.strictEqual(chunkMsgs.length, Math.ceil(2064 / 440)); // 5 chunks
    assert.strictEqual(chunkMsgs[0].FRAME_ID, 42);
    assert.strictEqual(chunkMsgs[0].FRAME_FMT, 3);
    assert.strictEqual(chunkMsgs[0].CHUNK_TOTAL, 5);
    const reassembled = [];
    for (const c of chunkMsgs) reassembled.push(...c.CHUNK_DATA);
    assert.strictEqual(reassembled.length, 2064);

    // Simulate watch sending CMD_CAPTURE -> must publish encrypted { t: 'capture' } over MQTT
    sentOverMqtt.length = 0;
    listeners.appmessage({ payload: { CMD: 3, VALUE: 0 } });
    assert.strictEqual(sentOverMqtt.length, 1);
    const dec = ch.open(sentOverMqtt[0].payload);
    assert.strictEqual(dec[0], 0x01);
    assert.strictEqual(JSON.parse(E2EE.utf8Decode(dec.subarray(1))).t, 'capture');
  });

  await test('Live E2EE MQTT over WSS roundtrip (Watch PKJS <-> Safari PWA on broker.emqx.io)', async () => {
    const secret = E2EE.generateSecret();
    const ch = E2EE.deriveChannel(secret);

    let watchConn = false;
    let phoneConn = false;
    const receivedAtWatch = [];
    const receivedAtPhone = [];

    const watchMqtt = MQTT.createMqttClient({
      brokers: ['wss://broker.emqx.io:8084/mqtt'],
      clientIdPrefix: 'klick-test-w',
      rxTopic: ch.topicP2W,
      onConnect: () => { watchConn = true; },
      onMessage: (_topic, payload) => {
        const plain = ch.open(payload);
        if (plain) receivedAtWatch.push(plain);
      }
    });

    const phoneMqtt = MQTT.createMqttClient({
      brokers: ['wss://broker.emqx.io:8084/mqtt'],
      clientIdPrefix: 'klick-test-p',
      rxTopic: ch.topicW2P,
      onConnect: () => { phoneConn = true; },
      onMessage: (_topic, payload) => {
        const plain = ch.open(payload);
        if (plain) receivedAtPhone.push(plain);
      }
    });

    watchMqtt.start();
    phoneMqtt.start();

    const deadline = Date.now() + 8000;
    while ((!watchConn || !phoneConn) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(watchConn && phoneConn, 'Both MQTT clients should connect over WSS');
    await new Promise((r) => setTimeout(r, 350));

    const ctrlBytes = E2EE.utf8Encode(JSON.stringify({ t: 'capture', ts: 12345 }));
    const ctrlPlain = new Uint8Array(1 + ctrlBytes.length);
    ctrlPlain[0] = 0x01;
    ctrlPlain.set(ctrlBytes, 1);
    assert.ok(watchMqtt.publish(ch.topicW2P, ch.seal(ctrlPlain)));

    const fakePal4 = new Uint8Array(2069);
    fakePal4[0] = 0x02; fakePal4[1] = 7; fakePal4[2] = 3; fakePal4[3] = 64; fakePal4[4] = 64;
    for (let i = 5; i < 21; i++) fakePal4[i] = 0xff;
    for (let i = 21; i < fakePal4.length; i++) fakePal4[i] = i & 0xff;
    assert.ok(phoneMqtt.publish(ch.topicP2W, ch.seal(fakePal4)));

    const msgDeadline = Date.now() + 5000;
    while ((receivedAtPhone.length < 1 || receivedAtWatch.length < 1) && Date.now() < msgDeadline) {
      await new Promise((r) => setTimeout(r, 80));
    }

    watchMqtt.stop();
    phoneMqtt.stop();

    assert.strictEqual(receivedAtPhone.length, 1, 'Phone should receive encrypted capture command');
    assert.strictEqual(receivedAtPhone[0][0], 0x01);
    const decodedCtrl = JSON.parse(E2EE.utf8Decode(receivedAtPhone[0].subarray(1)));
    assert.strictEqual(decodedCtrl.t, 'capture');

    assert.strictEqual(receivedAtWatch.length, 1, 'Watch should receive encrypted 2KB preview frame');
    assert.strictEqual(receivedAtWatch[0].length, 2069);
    assert.strictEqual(receivedAtWatch[0][0], 0x02);
    assert.strictEqual(receivedAtWatch[0][1], 7);
    assert.strictEqual(Buffer.compare(Buffer.from(receivedAtWatch[0]), Buffer.from(fakePal4)), 0);
  });

  if (!process.exitCode) {
    console.log(`All ${passed} tests passed!`);
    process.exit(0);
  } else {
    process.exit(1);
  }
})();

// Klick — Zero-dependency E2EE primitives (SHA-256, HMAC-SHA256, ChaCha20)
// Works identically in Pebble iOS JavaScriptCore, Android PKJS, Node.js, and iOS Safari.

(function (exports) {
  'use strict';

  var SHA256_K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ];

  var PAIR_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  var B64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

  function utf8Encode(str) {
    var out = [];
    for (var i = 0; i < str.length; i++) {
      var c = str.charCodeAt(i);
      if (c < 0x80) {
        out.push(c);
      } else if (c < 0x800) {
        out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
      } else if ((c & 0xfc00) === 0xd800 && i + 1 < str.length && (str.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
        var cp = 0x10000 + (((c & 0x3ff) << 10) | (str.charCodeAt(++i) & 0x3ff));
        out.push(
          0xf0 | (cp >> 18),
          0x80 | ((cp >> 12) & 0x3f),
          0x80 | ((cp >> 6) & 0x3f),
          0x80 | (cp & 0x3f)
        );
      } else {
        out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
      }
    }
    return new Uint8Array(out);
  }

  function utf8Decode(bytes) {
    var out = '';
    var i = 0;
    while (i < bytes.length) {
      var b0 = bytes[i++];
      if (b0 < 0x80) {
        out += String.fromCharCode(b0);
      } else if ((b0 & 0xe0) === 0xc0 && i < bytes.length) {
        out += String.fromCharCode(((b0 & 0x1f) << 6) | (bytes[i++] & 0x3f));
      } else if ((b0 & 0xf0) === 0xe0 && i + 1 < bytes.length) {
        out += String.fromCharCode(((b0 & 0x0f) << 12) | ((bytes[i++] & 0x3f) << 6) | (bytes[i++] & 0x3f));
      } else if ((b0 & 0xf8) === 0xf0 && i + 2 < bytes.length) {
        var cp = ((b0 & 0x07) << 18) | ((bytes[i++] & 0x3f) << 12) | ((bytes[i++] & 0x3f) << 6) | (bytes[i++] & 0x3f);
        cp -= 0x10000;
        out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
      }
    }
    return out;
  }

  function rotr(x, n) {
    return (x >>> n) | (x << (32 - n));
  }

  function rotl(x, n) {
    return (x << n) | (x >>> (32 - n));
  }

  function sha256(input) {
    var msg = typeof input === 'string' ? utf8Encode(input) : new Uint8Array(input);
    var msgLen = msg.length;
    var bitLenHi = Math.floor((msgLen * 8) / 0x100000000);
    var bitLenLo = (msgLen * 8) >>> 0;

    var paddedLen = ((msgLen + 9 + 63) >> 6) << 6;
    var padded = new Uint8Array(paddedLen);
    padded.set(msg);
    padded[msgLen] = 0x80;
    var dv = new DataView(padded.buffer);
    dv.setUint32(paddedLen - 8, bitLenHi, false);
    dv.setUint32(paddedLen - 4, bitLenLo, false);

    var h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
    var h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
    var w = new Uint32Array(64);

    for (var offset = 0; offset < paddedLen; offset += 64) {
      for (var i = 0; i < 16; i++) {
        w[i] = dv.getUint32(offset + i * 4, false);
      }
      for (var j = 16; j < 64; j++) {
        var s0 = rotr(w[j - 15], 7) ^ rotr(w[j - 15], 18) ^ (w[j - 15] >>> 3);
        var s1 = rotr(w[j - 2], 17) ^ rotr(w[j - 2], 19) ^ (w[j - 2] >>> 10);
        w[j] = (w[j - 16] + s0 + w[j - 7] + s1) >>> 0;
      }

      var a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
      for (var k = 0; k < 64; k++) {
        var S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
        var ch = (e & f) ^ ((~e) & g);
        var t1 = (h + S1 + ch + SHA256_K[k] + w[k]) >>> 0;
        var S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
        var maj = (a & b) ^ (a & c) ^ (b & c);
        var t2 = (S0 + maj) >>> 0;

        h = g; g = f; f = e; e = (d + t1) >>> 0;
        d = c; c = b; b = a; a = (t1 + t2) >>> 0;
      }

      h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
      h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
    }

    var out = new Uint8Array(32);
    var odv = new DataView(out.buffer);
    odv.setUint32(0, h0, false); odv.setUint32(4, h1, false);
    odv.setUint32(8, h2, false); odv.setUint32(12, h3, false);
    odv.setUint32(16, h4, false); odv.setUint32(20, h5, false);
    odv.setUint32(24, h6, false); odv.setUint32(28, h7, false);
    return out;
  }

  function hmacSha256(keyBytes, dataBytes) {
    var k = keyBytes.length > 64 ? sha256(keyBytes) : keyBytes;
    var ipad = new Uint8Array(64 + dataBytes.length);
    var opad = new Uint8Array(64 + 32);
    for (var i = 0; i < 64; i++) {
      var kb = i < k.length ? k[i] : 0;
      ipad[i] = kb ^ 0x36;
      opad[i] = kb ^ 0x5c;
    }
    ipad.set(dataBytes, 64);
    var inner = sha256(ipad);
    opad.set(inner, 64);
    return sha256(opad);
  }

  function readU32LE(b, o) {
    return ((b[o]) | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
  }

  function chacha20Block(key, counter, nonce) {
    var state = new Uint32Array(16);
    state[0] = 0x61707865; state[1] = 0x3320646e; state[2] = 0x79622d32; state[3] = 0x6b206574;
    for (var i = 0; i < 8; i++) state[4 + i] = readU32LE(key, i * 4);
    state[12] = counter >>> 0;
    state[13] = readU32LE(nonce, 0);
    state[14] = readU32LE(nonce, 4);
    state[15] = readU32LE(nonce, 8);

    var x = new Uint32Array(state);
    function qr(a, b, c, d) {
      x[a] = (x[a] + x[b]) >>> 0; x[d] = rotl(x[d] ^ x[a], 16);
      x[c] = (x[c] + x[d]) >>> 0; x[b] = rotl(x[b] ^ x[c], 12);
      x[a] = (x[a] + x[b]) >>> 0; x[d] = rotl(x[d] ^ x[a], 8);
      x[c] = (x[c] + x[d]) >>> 0; x[b] = rotl(x[b] ^ x[c], 7);
    }

    for (var r = 0; r < 10; r++) {
      qr(0, 4, 8, 12); qr(1, 5, 9, 13); qr(2, 6, 10, 14); qr(3, 7, 11, 15);
      qr(0, 5, 10, 15); qr(1, 6, 11, 12); qr(2, 7, 8, 13); qr(3, 4, 9, 14);
    }

    var out = new Uint8Array(64);
    for (var k = 0; k < 16; k++) {
      var v = (x[k] + state[k]) >>> 0;
      out[k * 4]     = v & 0xff;
      out[k * 4 + 1] = (v >>> 8) & 0xff;
      out[k * 4 + 2] = (v >>> 16) & 0xff;
      out[k * 4 + 3] = (v >>> 24) & 0xff;
    }
    return out;
  }

  function chacha20Xor(key, nonce, counter, data) {
    var out = new Uint8Array(data.length);
    var blk = null;
    for (var i = 0; i < data.length; i++) {
      if ((i & 63) === 0) {
        blk = chacha20Block(key, (counter + (i >> 6)) >>> 0, nonce);
      }
      out[i] = data[i] ^ blk[i & 63];
    }
    return out;
  }

  function randomBytes(n) {
    var out = new Uint8Array(n);
    if (typeof crypto !== 'undefined' && crypto && typeof crypto.getRandomValues === 'function') {
      crypto.getRandomValues(out);
      return out;
    }
    // Deterministic-fallback entropy mixer for environments without WebCrypto (e.g. JSC)
    var seed = String(Date.now()) + ':' + String(Math.random()) + ':' + String(Math.random());
    var pool = sha256(seed);
    for (var i = 0; i < n; i++) {
      if (i > 0 && (i % 32) === 0) {
        pool = sha256(String(Date.now()) + ':' + String(Math.random()) + ':' + bytesToHex(pool));
      }
      out[i] = pool[i % 32] ^ ((Math.random() * 256) & 0xff);
    }
    return out;
  }

  function bytesToHex(bytes) {
    var hex = '';
    for (var i = 0; i < bytes.length; i++) {
      var h = bytes[i].toString(16);
      hex += h.length === 1 ? '0' + h : h;
    }
    return hex;
  }

  function generateSecret() {
    var raw = randomBytes(24);
    var out = '';
    for (var i = 0; i < raw.length; i += 3) {
      var n = (raw[i] << 16) | (raw[i + 1] << 8) | raw[i + 2];
      out += B64URL_ALPHABET[(n >>> 18) & 63];
      out += B64URL_ALPHABET[(n >>> 12) & 63];
      out += B64URL_ALPHABET[(n >>> 6) & 63];
      out += B64URL_ALPHABET[n & 63];
    }
    return out;
  }

  function deriveChannel(secret) {
    var s = String(secret || '').trim();
    var topicBytes = sha256('klick:topic:v1:' + s);
    var pairBytes  = sha256('klick:pair:v1:' + s);
    var encKey     = sha256('klick:enc:v1:' + s);
    var macKey     = sha256('klick:mac:v1:' + s);

    var pairCode = '';
    for (var i = 0; i < 4; i++) {
      pairCode += PAIR_ALPHABET[pairBytes[i] % PAIR_ALPHABET.length];
    }
    var topicId = bytesToHex(topicBytes).slice(0, 24);

    return {
      secret: s,
      topicId: topicId,
      pairCode: pairCode,
      topicW2P: 'klick/v1/' + topicId + '/w2p',
      topicP2W: 'klick/v1/' + topicId + '/p2w',
      seal: function (plainBytes) {
        var pt = plainBytes instanceof Uint8Array ? plainBytes : new Uint8Array(plainBytes);
        var nonce = randomBytes(12);
        var ct = chacha20Xor(encKey, nonce, 1, pt);
        var body = new Uint8Array(12 + ct.length);
        body.set(nonce, 0);
        body.set(ct, 12);
        var tag = hmacSha256(macKey, body);
        var packet = new Uint8Array(body.length + 8);
        packet.set(body, 0);
        packet.set(tag.subarray(0, 8), body.length);
        return packet;
      },
      open: function (packetBytes) {
        var pkt = packetBytes instanceof Uint8Array ? packetBytes : new Uint8Array(packetBytes);
        if (pkt.length < 20) return null;
        var body = pkt.subarray(0, pkt.length - 8);
        var tag = pkt.subarray(pkt.length - 8);
        var expected = hmacSha256(macKey, body);
        var diff = 0;
        for (var j = 0; j < 8; j++) {
          diff |= (tag[j] ^ expected[j]);
        }
        if (diff !== 0) return null;
        var nonce = body.subarray(0, 12);
        var ct = body.subarray(12);
        return chacha20Xor(encKey, nonce, 1, ct);
      }
    };
  }

  exports.utf8Encode = utf8Encode;
  exports.utf8Decode = utf8Decode;
  exports.sha256 = sha256;
  exports.hmacSha256 = hmacSha256;
  exports.chacha20Xor = chacha20Xor;
  exports.bytesToHex = bytesToHex;
  exports.generateSecret = generateSecret;
  exports.deriveChannel = deriveChannel;
})(typeof module !== 'undefined' && module.exports ? module.exports : (this.KlickE2EE = {}));

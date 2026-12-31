// Klick — Real-time Pebble viewfinder dithering & wire encoder
// Encodes RGBA ImageData into compact Pebble 64-color PAL4 (16-color adaptive),
// 4-shade GRAY2, or 1-bit BW1 bitmaps with Floyd-Steinberg error diffusion.

(function (exports) {
  'use strict';

  var PREVIEW_BW1   = 1;
  var PREVIEW_GRAY2 = 2;
  var PREVIEW_PAL4  = 3;

  // Map 0..255 channel to Pebble 2-bit level (0, 85, 170, 255)
  function q2(v) {
    if (v < 43) return 0;
    if (v < 128) return 1;
    if (v < 213) return 2;
    return 3;
  }

  var LEVEL_RGB = [0, 85, 170, 255];

  function gcolor8ToRgb(c) {
    return [
      LEVEL_RGB[(c >> 4) & 3],
      LEVEL_RGB[(c >> 2) & 3],
      LEVEL_RGB[c & 3]
    ];
  }

  function encodeBW1(rgba, w, h) {
    var n = w * h;
    var lum = new Float32Array(n);
    for (var i = 0; i < n; i++) {
      var o = i * 4;
      lum[i] = 0.299 * rgba[o] + 0.587 * rgba[o + 1] + 0.114 * rgba[o + 2];
    }

    var out = new Uint8Array(Math.ceil(n / 8));
    for (var y = 0; y < h; y++) {
      var row = y * w;
      for (var x = 0; x < w; x++) {
        var idx = row + x;
        var oldV = lum[idx];
        var newV = oldV >= 128 ? 255 : 0;
        var err = oldV - newV;
        if (newV === 255) {
          out[idx >> 3] |= (1 << (7 - (idx & 7)));
        }
        if (x + 1 < w) lum[idx + 1] += err * (7 / 16);
        if (y + 1 < h) {
          if (x > 0) lum[idx + w - 1] += err * (3 / 16);
          lum[idx + w] += err * (5 / 16);
          if (x + 1 < w) lum[idx + w + 1] += err * (1 / 16);
        }
      }
    }
    return out;
  }

  function encodeGray2(rgba, w, h) {
    var n = w * h;
    var lum = new Float32Array(n);
    for (var i = 0; i < n; i++) {
      var o = i * 4;
      lum[i] = 0.299 * rgba[o] + 0.587 * rgba[o + 1] + 0.114 * rgba[o + 2];
    }

    var out = new Uint8Array(Math.ceil(n / 4));
    for (var y = 0; y < h; y++) {
      var row = y * w;
      for (var x = 0; x < w; x++) {
        var idx = row + x;
        var oldV = lum[idx];
        var lvl = q2(oldV < 0 ? 0 : (oldV > 255 ? 255 : oldV));
        var newV = LEVEL_RGB[lvl];
        var err = oldV - newV;
        var shift = 6 - 2 * (idx & 3);
        out[idx >> 2] |= (lvl << shift);

        if (x + 1 < w) lum[idx + 1] += err * (7 / 16);
        if (y + 1 < h) {
          if (x > 0) lum[idx + w - 1] += err * (3 / 16);
          lum[idx + w] += err * (5 / 16);
          if (x + 1 < w) lum[idx + w + 1] += err * (1 / 16);
        }
      }
    }
    return out;
  }

  function encodePal4(rgba, w, h) {
    var n = w * h;
    var hist = new Uint32Array(64);
    for (var i = 0; i < n; i++) {
      var o = i * 4;
      var c6 = (q2(rgba[o]) << 4) | (q2(rgba[o + 1]) << 2) | q2(rgba[o + 2]);
      hist[c6]++;
    }

    // Pick 16 best Pebble 64-color entries: seed with black/white if present,
    // then greedily balance frequency and perceptual diversity.
    var entries = [];
    for (var c = 0; c < 64; c++) {
      if (hist[c] > 0) entries.push({ c: c, count: hist[c] });
    }
    entries.sort(function (a, b) { return b.count - a.count; });

    var palette = new Uint8Array(16);
    var palRgb = new Int16Array(16 * 3);
    var pLen = 0;
    var used = new Uint8Array(64);

    function addColor(c6) {
      if (pLen >= 16 || used[c6]) return;
      used[c6] = 1;
      palette[pLen] = 0xc0 | c6;
      palRgb[pLen * 3]     = LEVEL_RGB[(c6 >> 4) & 3];
      palRgb[pLen * 3 + 1] = LEVEL_RGB[(c6 >> 2) & 3];
      palRgb[pLen * 3 + 2] = LEVEL_RGB[c6 & 3];
      pLen++;
    }

    // Always include top 6 most frequent colors first
    for (var k = 0; k < entries.length && pLen < 6; k++) {
      addColor(entries[k].c);
    }
    // Fill remaining slots using diversity-weighted popularity so highlights/shadows aren't lost
    while (pLen < 16 && pLen < entries.length) {
      var bestC = -1;
      var bestScore = -1;
      for (var eIdx = 0; eIdx < entries.length; eIdx++) {
        var cand = entries[eIdx].c;
        if (used[cand]) continue;
        var cr = LEVEL_RGB[(cand >> 4) & 3];
        var cg = LEVEL_RGB[(cand >> 2) & 3];
        var cb = LEVEL_RGB[cand & 3];
        var minDist = 1e9;
        for (var j = 0; j < pLen; j++) {
          var dr = cr - palRgb[j * 3];
          var dg = cg - palRgb[j * 3 + 1];
          var db = cb - palRgb[j * 3 + 2];
          var d = dr * dr * 2 + dg * dg * 4 + db * db * 3;
          if (d < minDist) minDist = d;
        }
        var score = Math.sqrt(entries[eIdx].count) * Math.sqrt(minDist);
        if (score > bestScore) {
          bestScore = score;
          bestC = cand;
        }
      }
      if (bestC < 0) break;
      addColor(bestC);
    }
    // Pad unused palette slots with black/white/grays
    var padColors = [0x00, 0x3f, 0x15, 0x2a];
    for (var p = 0; p < padColors.length && pLen < 16; p++) addColor(padColors[p]);
    while (pLen < 16) {
      palette[pLen] = 0xc0;
      palRgb[pLen * 3] = 0; palRgb[pLen * 3 + 1] = 0; palRgb[pLen * 3 + 2] = 0;
      pLen++;
    }

    // Working float RGB buffer for Floyd-Steinberg dithering
    var rf = new Float32Array(n);
    var gf = new Float32Array(n);
    var bf = new Float32Array(n);
    for (var q = 0; q < n; q++) {
      rf[q] = rgba[q * 4];
      gf[q] = rgba[q * 4 + 1];
      bf[q] = rgba[q * 4 + 2];
    }

    var out = new Uint8Array(16 + Math.ceil(n / 2));
    out.set(palette, 0);

    for (var y = 0; y < h; y++) {
      var row = y * w;
      for (var x = 0; x < w; x++) {
        var idx = row + x;
        var r = rf[idx] < 0 ? 0 : (rf[idx] > 255 ? 255 : rf[idx]);
        var g = gf[idx] < 0 ? 0 : (gf[idx] > 255 ? 255 : gf[idx]);
        var b = bf[idx] < 0 ? 0 : (bf[idx] > 255 ? 255 : bf[idx]);

        var bestIdx = 0;
        var bestD = 1e9;
        for (var pi = 0; pi < 16; pi++) {
          var dr2 = r - palRgb[pi * 3];
          var dg2 = g - palRgb[pi * 3 + 1];
          var db2 = b - palRgb[pi * 3 + 2];
          var d2 = dr2 * dr2 * 2 + dg2 * dg2 * 4 + db2 * db2 * 3;
          if (d2 < bestD) {
            bestD = d2;
            bestIdx = pi;
            if (d2 === 0) break;
          }
        }

        if ((idx & 1) === 0) {
          out[16 + (idx >> 1)] = (bestIdx << 4);
        } else {
          out[16 + (idx >> 1)] |= (bestIdx & 0x0f);
        }

        // Diffuse 75% of error (damped slightly to keep e-paper faces clean & noise-free)
        var er = (r - palRgb[bestIdx * 3]) * 0.75;
        var eg = (g - palRgb[bestIdx * 3 + 1]) * 0.75;
        var eb = (b - palRgb[bestIdx * 3 + 2]) * 0.75;

        if (x + 1 < w) {
          rf[idx + 1] += er * (7 / 16);
          gf[idx + 1] += eg * (7 / 16);
          bf[idx + 1] += eb * (7 / 16);
        }
        if (y + 1 < h) {
          if (x > 0) {
            rf[idx + w - 1] += er * (3 / 16);
            gf[idx + w - 1] += eg * (3 / 16);
            bf[idx + w - 1] += eb * (3 / 16);
          }
          rf[idx + w] += er * (5 / 16);
          gf[idx + w] += eg * (5 / 16);
          bf[idx + w] += eb * (5 / 16);
          if (x + 1 < w) {
            rf[idx + w + 1] += er * (1 / 16);
            gf[idx + w + 1] += eg * (1 / 16);
            bf[idx + w + 1] += eb * (1 / 16);
          }
        }
      }
    }

    return out;
  }

  function decodeToRgba(encoded, fmt, w, h) {
    var n = w * h;
    var rgba = new Uint8ClampedArray(n * 4);
    for (var i = 0; i < n; i++) {
      var rgb;
      if (fmt === PREVIEW_PAL4) {
        var packed = encoded[16 + (i >> 1)];
        var nib = (i & 1) ? (packed & 0x0f) : ((packed >> 4) & 0x0f);
        rgb = gcolor8ToRgb(encoded[nib]);
      } else if (fmt === PREVIEW_GRAY2) {
        var gp = encoded[i >> 2];
        var lvl = (gp >> (6 - 2 * (i & 3))) & 0x03;
        var g = LEVEL_RGB[lvl];
        rgb = [g, g, g];
      } else {
        var bit = (encoded[i >> 3] >> (7 - (i & 7))) & 1;
        var v = bit ? 255 : 0;
        rgb = [v, v, v];
      }
      rgba[i * 4] = rgb[0];
      rgba[i * 4 + 1] = rgb[1];
      rgba[i * 4 + 2] = rgb[2];
      rgba[i * 4 + 3] = 255;
    }
    return rgba;
  }

  function encodeFrame(rgba, w, h, fmt) {
    if (fmt === PREVIEW_PAL4) return encodePal4(rgba, w, h);
    if (fmt === PREVIEW_GRAY2) return encodeGray2(rgba, w, h);
    return encodeBW1(rgba, w, h);
  }

  exports.PREVIEW_BW1 = PREVIEW_BW1;
  exports.PREVIEW_GRAY2 = PREVIEW_GRAY2;
  exports.PREVIEW_PAL4 = PREVIEW_PAL4;
  exports.encodeBW1 = encodeBW1;
  exports.encodeGray2 = encodeGray2;
  exports.encodePal4 = encodePal4;
  exports.encodeFrame = encodeFrame;
  exports.decodeToRgba = decodeToRgba;
})(typeof module !== 'undefined' && module.exports ? module.exports : (this.KlickDither = {}));

/* Copilot wake word: hears "Hey Jarvis" on the device itself. No audio leaves the iPad for this.
   Models: openWakeWord by David Scripka (see NOTICE.md). Runtime: ONNX Runtime Web. */
(function () {
  "use strict";

  var BASE = "wake/";
  var FRAME = 1280;            /* 80 ms at 16 kHz */
  var TAIL = 480;              /* overlap the spectrogram model needs between frames */
  var MEL_ROWS = 76, MEL_BINS = 32, EMB = 96, WINDOW = 16;
  var WARMUP = 20;             /* frames to ignore after a reset while the buffers fill */

  var ready = null;
  var S = { mel: null, emb: null, kw: null };
  var tail, melRows, feats, seen;

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement("script");
      s.src = src;
      s.onload = function () { resolve(); };
      s.onerror = function () { reject(new Error("Could not download " + src)); };
      document.head.appendChild(s);
    });
  }

  function reset() {
    tail = new Float32Array(0);
    melRows = [];
    for (var i = 0; i < MEL_ROWS; i++) {
      var row = new Float32Array(MEL_BINS);
      row.fill(1);
      melRows.push(row);
    }
    feats = [];
    for (var j = 0; j < WINDOW; j++) { feats.push(new Float32Array(EMB)); }
    seen = 0;
  }

  function load() {
    if (ready) { return ready; }
    ready = loadScript(BASE + "ort.wasm.min.js").then(function () {
      var ort = window.ort;
      if (!ort) { throw new Error("The wake word runtime did not start."); }
      ort.env.wasm.numThreads = 1;
      ort.env.wasm.proxy = false;
      ort.env.wasm.wasmPaths = new URL(BASE, document.baseURI).href;
      var opt = { executionProviders: ["wasm"], graphOptimizationLevel: "all" };
      var make = function (file) { return ort.InferenceSession.create(BASE + file, opt); };
      return make("melspectrogram.onnx").then(function (a) {
        S.mel = a;
        return make("embedding_model.onnx");
      }).then(function (b) {
        S.emb = b;
        return make("hey_jarvis_v0.1.onnx");
      }).then(function (c) {
        S.kw = c;
        reset();
      });
    }).catch(function (e) { ready = null; throw e; });
    return ready;
  }

  /* Takes one frame of 1280 samples in 16-bit scale. Resolves to a score from 0 to 1. */
  function feed(frame) {
    var ort = window.ort;
    var seg = new Float32Array(tail.length + frame.length);
    seg.set(tail, 0);
    seg.set(frame, tail.length);
    tail = seg.slice(Math.max(0, seg.length - TAIL));
    var feedsMel = {};
    feedsMel[S.mel.inputNames[0]] = new ort.Tensor("float32", seg, [1, seg.length]);
    return S.mel.run(feedsMel).then(function (out) {
      var m = out[S.mel.outputNames[0]].data;
      for (var r = 0; r + MEL_BINS <= m.length; r += MEL_BINS) {
        var row = new Float32Array(MEL_BINS);
        for (var b = 0; b < MEL_BINS; b++) { row[b] = m[r + b] / 10 + 2; }
        melRows.push(row);
      }
      if (melRows.length > MEL_ROWS) { melRows = melRows.slice(melRows.length - MEL_ROWS); }
      var flat = new Float32Array(MEL_ROWS * MEL_BINS);
      for (var i = 0; i < MEL_ROWS; i++) { flat.set(melRows[i], i * MEL_BINS); }
      var feedsEmb = {};
      feedsEmb[S.emb.inputNames[0]] = new ort.Tensor("float32", flat, [1, MEL_ROWS, MEL_BINS, 1]);
      return S.emb.run(feedsEmb);
    }).then(function (out) {
      feats.push(new Float32Array(out[S.emb.outputNames[0]].data));
      if (feats.length > WINDOW) { feats.shift(); }
      var flat = new Float32Array(WINDOW * EMB);
      for (var i = 0; i < WINDOW; i++) { flat.set(feats[i], i * EMB); }
      var feedsKw = {};
      feedsKw[S.kw.inputNames[0]] = new ort.Tensor("float32", flat, [1, WINDOW, EMB]);
      return S.kw.run(feedsKw);
    }).then(function (out) {
      seen++;
      var score = Number(out[S.kw.outputNames[0]].data[0]) || 0;
      return seen <= WARMUP ? 0 : score;
    });
  }

  window.CopilotWake = { load: load, feed: feed, reset: reset, FRAME: FRAME, WARMUP: WARMUP };
})();

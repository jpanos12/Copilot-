/* Copilot dashboard, v1.
   Everything runs on the device. The only outside calls are api.weather.gov
   (position, for forecast and alerts) and api.anthropic.com (what you say to Claude). */
(function () {
  "use strict";

  var $ = function (id) { return document.getElementById(id); };
  var VERSION = "1.4";

  /* ------------------------------------------------------------------ */
  /* Settings (stored on this device only)                               */
  /* ------------------------------------------------------------------ */

  var DEFAULTS = {
    key: "", model: "claude-haiku-5-5", name: "", maps: "apple",
    voice: "", rate: "1", alerts: "important", autoopen: false,
    wake: false, wakeword: "jarvis",
    gkey: "", gvoice: "", persona: "standard"
  };
  var store = {
    get: function (k, fallback) {
      try { var v = window.localStorage.getItem(k); return v === null ? fallback : JSON.parse(v); }
      catch (e) { return fallback; }
    },
    set: function (k, v) { try { window.localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* storage full or blocked */ } },
    del: function (k) { try { window.localStorage.removeItem(k); } catch (e) { /* ignore */ } }
  };
  var settings = Object.assign({}, DEFAULTS, store.get("copilot.settings", {}));
  var seenAlerts = store.get("copilot.alerts.seen", []);

  /* Free-allowance guard. Google gives 1,000,000 voice characters and 10,000 map loads a month
     at no charge. Copilot stops short of both and falls back, so this iPad cannot run past them. */
  var VOICE_CAP = 900000, MAP_CAP = 9000;
  var STT_CAP = 55 * 60;      /* seconds of transcription a month (Google gives 60 minutes free) */
  var ROUTE_CAP = 4500;       /* route calculations a month (Google gives 5,000 free) */
  function monthKey() { var d = new Date(); return d.getFullYear() + "-" + (d.getMonth() + 1); }
  function usage() {
    var u = store.get("copilot.usage", {});
    if (u.month !== monthKey()) { u = { month: monthKey(), chars: 0, maps: 0, stt: 0, routes: 0 }; }
    return u;
  }
  function addUsage(kind, n) {
    var u = usage();
    u[kind] = (u[kind] || 0) + n;
    store.set("copilot.usage", u);
  }

  /* ------------------------------------------------------------------ */
  /* Small helpers                                                       */
  /* ------------------------------------------------------------------ */

  function chip(id, state) { $(id).setAttribute("data-state", state); }

  function haversine(lat1, lon1, lat2, lon2) {
    var R = 6371000, toRad = Math.PI / 180;
    var dLat = (lat2 - lat1) * toRad, dLon = (lon2 - lon1) * toRad;
    var a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
  }

  function cardinal(deg) {
    var names = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
    return names[Math.round(((deg % 360) + 360) % 360 / 45) % 8];
  }

  function clip(text, max) {
    text = String(text || "").replace(/\s+/g, " ").trim();
    return text.length > max ? text.slice(0, max - 1).trim() + "…" : text;
  }

  /* ------------------------------------------------------------------ */
  /* Clock                                                               */
  /* ------------------------------------------------------------------ */

  function tickClock() {
    var d = new Date();
    var h = d.getHours(), m = d.getMinutes();
    var h12 = h % 12 === 0 ? 12 : h % 12;
    $("clock").textContent = h12 + ":" + (m < 10 ? "0" : "") + m;
  }
  tickClock();
  setInterval(tickClock, 5000);

  /* ------------------------------------------------------------------ */
  /* Speaking: a Google cloud voice when one is picked, else the iPad's   */
  /* ------------------------------------------------------------------ */

  var voices = [];
  var speaking = false;
  var speakGen = 0;
  var player = null;     /* one audio element, unlocked by the Start tap */
  var lastClip = "";

  var GOOGLE_TTS = "https://texttospeech.googleapis.com/v1/";
  /* Shown first in the picker. All are stock British voices, not copies of anyone. */
  var CURATED = [
    "en-GB-Chirp3-HD-Charon", "en-GB-Chirp3-HD-Iapetus", "en-GB-Chirp3-HD-Schedar",
    "en-GB-Chirp3-HD-Sadaltager", "en-GB-Chirp3-HD-Algenib"
  ];

  function loadVoices() {
    if (!("speechSynthesis" in window)) { return; }
    voices = window.speechSynthesis.getVoices().filter(function (v) { return /^en/i.test(v.lang); });
    var sel = $("set-voice");
    while (sel.firstChild) { sel.removeChild(sel.firstChild); }
    var auto = document.createElement("option");
    auto.value = ""; auto.textContent = "Automatic";
    sel.appendChild(auto);
    voices.forEach(function (v) {
      var o = document.createElement("option");
      o.value = v.name; o.textContent = v.name + " (" + v.lang + ")";
      sel.appendChild(o);
    });
    sel.value = settings.voice;
  }
  if ("speechSynthesis" in window) {
    loadVoices();
    if (typeof window.speechSynthesis.addEventListener === "function") {
      window.speechSynthesis.addEventListener("voiceschanged", loadVoices);
    }
  }

  function pickVoice(wanted) {
    if (!voices.length) { return null; }
    var name = wanted !== undefined ? wanted : settings.voice;
    if (name) {
      for (var i = 0; i < voices.length; i++) { if (voices[i].name === name) { return voices[i]; } }
    }
    var prefer = ["Ava", "Evan", "Zoe", "Samantha", "Nathan", "Allison"];
    for (var p = 0; p < prefer.length; p++) {
      for (var j = 0; j < voices.length; j++) {
        if (voices[j].name.indexOf(prefer[p]) === 0 && /en-US/i.test(voices[j].lang)) { return voices[j]; }
      }
    }
    for (var k = 0; k < voices.length; k++) { if (/en-US/i.test(voices[k].lang)) { return voices[k]; } }
    return voices[0];
  }

  /* A tenth of a second of silence. Playing it inside the Start tap is what lets
     later answers play with no tap. */
  function silentClip() {
    var n = 800, bytes = new Uint8Array(44 + n), v = new DataView(bytes.buffer);
    var put = function (o, t) { for (var i = 0; i < t.length; i++) { bytes[o + i] = t.charCodeAt(i); } };
    put(0, "RIFF"); v.setUint32(4, 36 + n, true); put(8, "WAVEfmt ");
    v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, 8000, true); v.setUint32(28, 8000, true);
    v.setUint16(32, 1, true); v.setUint16(34, 8, true);
    put(36, "data"); v.setUint32(40, n, true);
    for (var i = 44; i < 44 + n; i++) { bytes[i] = 128; }
    var bin = "";
    for (var j = 0; j < bytes.length; j++) { bin += String.fromCharCode(bytes[j]); }
    return "data:audio/wav;base64," + window.btoa(bin);
  }

  function unlockAudio() {
    if (player || typeof window.Audio !== "function") { return; }
    try {
      player = new window.Audio();
      player.preload = "auto";
      player.src = silentClip();
      var p = player.play();
      if (p && p.catch) { p.catch(function () { /* stays locked; the iPad voice is used instead */ }); }
    } catch (e) { player = null; }
  }

  function stopSound() {
    if ("speechSynthesis" in window) { window.speechSynthesis.cancel(); }
    if (player) { try { player.pause(); } catch (e) { /* ignore */ } }
  }

  /* opts (all optional): gkey, gvoice, voice, rate override the saved settings for a preview;
     onCloudError is told why a cloud voice failed. */
  function speak(text, done, opts) {
    done = done || function () {};
    opts = opts || {};
    if (!text) { done(); return; }
    var gen = ++speakGen;
    var finished = false;
    var finish = function () {
      if (finished) { return; }
      finished = true;
      if (gen !== speakGen) { return; }   /* a newer line or a hush took over */
      speaking = false;
      $("quiet").hidden = true;
      if (talkState === "speaking") { setTalk("idle"); }
      resumeWake();
      done();
      flushPending();
    };
    pauseWake();
    stopSound();
    speaking = true;
    $("quiet").hidden = false;

    var gkey = opts.gkey !== undefined ? opts.gkey : settings.gkey;
    var gvoice = opts.gvoice !== undefined ? opts.gvoice : settings.gvoice;
    if (gkey && gvoice && player) { cloudSay(text, gkey, gvoice, gen, finish, opts); }
    else { systemSay(text, gen, finish, opts); }
  }

  function systemSay(text, gen, finish, opts) {
    if (!("speechSynthesis" in window)) { finish(); return; }
    try {
      var u = new SpeechSynthesisUtterance(text);
      var v = pickVoice(opts && opts.voice);
      if (v) { u.voice = v; u.lang = v.lang; } else { u.lang = "en-US"; }
      u.rate = parseFloat((opts && opts.rate) || settings.rate) || 1;
      u.onend = finish;
      u.onerror = finish;
      window.speechSynthesis.speak(u);
      /* Safety net: some iPadOS builds never fire onend. */
      setTimeout(finish, Math.min(90000, 4000 + text.length * 90));
    } catch (e) { finish(); }
  }

  function synthRequest(text, gkey, gvoice, rate) {
    var lang = gvoice.split("-").slice(0, 2).join("-") || "en-GB";
    var call = function (withRate) {
      var cfg = { audioEncoding: "MP3" };
      if (withRate && rate !== 1) { cfg.speakingRate = rate; }
      return fetch(GOOGLE_TTS + "text:synthesize?key=" + encodeURIComponent(gkey), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input: { text: text }, voice: { languageCode: lang, name: gvoice }, audioConfig: cfg })
      }).then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (j) {
          if (!r.ok || !j.audioContent) {
            var e = new Error((j.error && j.error.message) || ("voice service answered " + r.status));
            e.status = r.status;
            throw e;
          }
          return j.audioContent;
        });
      });
    };
    /* Some voices refuse a pace setting. Ask again without it. */
    return call(true).catch(function (e) { if (e.status === 400 && rate !== 1) { return call(false); } throw e; });
  }

  function cloudSay(text, gkey, gvoice, gen, finish, opts) {
    var rate = parseFloat((opts && opts.rate) || settings.rate) || 1;
    var fallBack = function (why) {
      if (gen !== speakGen) { return; }
      if (opts && opts.onCloudError) { opts.onCloudError(why); }
      systemSay(text, gen, finish, opts);
    };
    if (usage().chars + text.length > VOICE_CAP) {
      fallBack("This month's free voice allowance is used up, so the iPad voice takes over until next month.");
      return;
    }
    synthRequest(text, gkey, gvoice, rate).then(function (b64) {
      addUsage("chars", text.length);
      if (gen !== speakGen) { return; }
      var bin = window.atob(b64), bytes = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) { bytes[i] = bin.charCodeAt(i); }
      if (lastClip) { try { URL.revokeObjectURL(lastClip); } catch (e) { /* ignore */ } }
      lastClip = URL.createObjectURL(new Blob([bytes], { type: "audio/mpeg" }));
      player.onended = finish;
      player.onerror = function () { fallBack("The audio could not play."); };
      player.src = lastClip;
      var p = player.play();
      if (p && p.catch) { p.catch(function () { fallBack("The iPad blocked the audio."); }); }
      setTimeout(finish, Math.min(120000, 8000 + text.length * 110));
    }).catch(function (e) { fallBack(clip(e && e.message, 140)); });
  }

  function hush() {
    speakGen++;
    stopSound();
    speaking = false;
    $("quiet").hidden = true;
    if (talkState === "speaking") { setTalk("idle"); }
    resumeWake();
  }
  $("quiet").addEventListener("click", hush);

  /* British male voices from Google, curated ones first. Falls back to the curated
     names alone when the list cannot be fetched. */
  function fillGoogleVoices(gkey, keep) {
    var sel = $("set-gvoice"), note = $("gvoice-note");
    var build = function (names) {
      while (sel.children.length > 1) { sel.removeChild(sel.lastChild); }
      var seen = {};
      var ordered = CURATED.filter(function (n) { return names.indexOf(n) !== -1; })
        .concat(names.filter(function (n) { return CURATED.indexOf(n) === -1; }).sort());
      if (keep && ordered.indexOf(keep) === -1) { ordered.push(keep); }
      ordered.forEach(function (n) {
        if (seen[n]) { return; }
        seen[n] = true;
        var o = document.createElement("option");
        o.value = n;
        o.textContent = n.replace(/^en-GB-/, "").replace(/^Chirp3-HD-/, "").replace(/-/g, " ") +
          (CURATED.indexOf(n) !== -1 ? "  (shortlist)" : "");
        sel.appendChild(o);
      });
      sel.value = keep || "";
    };
    if (!gkey) { build(keep ? [keep] : []); note.textContent = "Add a Google key to load the British voices."; return; }
    build(CURATED.slice());
    note.textContent = "Loading voices.";
    fetch(GOOGLE_TTS + "voices?languageCode=en-GB&key=" + encodeURIComponent(gkey)).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok) { throw new Error((j.error && j.error.message) || ("answered " + r.status)); }
        var names = (j.voices || []).filter(function (v) { return v.ssmlGender === "MALE"; }).map(function (v) { return v.name; });
        if (!names.length) { throw new Error("no voices returned"); }
        build(names);
        var u = usage();
        note.textContent = names.length + " British voices loaded. Pick one, then tap Preview voice. Used this month: " +
          u.chars.toLocaleString("en-US") + " of 1,000,000 free voice characters, " + u.maps + " of 10,000 free map loads, " +
          Math.round((u.stt || 0) / 60) + " of 60 free listening minutes, " + (u.routes || 0) + " of 5,000 free route checks.";
      });
    }).catch(function (e) {
      note.textContent = "Google did not return the voice list: " + clip(e.message, 120);
    });
  }

  /* ------------------------------------------------------------------ */
  /* Location                                                            */
  /* ------------------------------------------------------------------ */

  var pos = { lat: null, lon: null, acc: null, speed: null, heading: null, at: 0 };
  var trip = { meters: 0, started: 0, lastLat: null, lastLon: null };

  function onFix(p) {
    var c = p.coords, now = Date.now();
    var speed = (typeof c.speed === "number" && c.speed >= 0) ? c.speed : null;

    /* Fall back to distance over time when the device does not report speed. */
    if (speed === null && pos.lat !== null && pos.at) {
      var dt = (now - pos.at) / 1000;
      if (dt >= 1 && dt <= 12 && c.accuracy <= 30) {
        var d = haversine(pos.lat, pos.lon, c.latitude, c.longitude);
        speed = d > c.accuracy * 0.5 ? d / dt : 0;
      }
    }

    if (trip.lastLat !== null && c.accuracy <= 30) {
      var seg = haversine(trip.lastLat, trip.lastLon, c.latitude, c.longitude);
      if (seg >= 20 && seg < 2000) { trip.meters += seg; trip.lastLat = c.latitude; trip.lastLon = c.longitude; }
    } else if (trip.lastLat === null && c.accuracy <= 30) {
      trip.lastLat = c.latitude; trip.lastLon = c.longitude;
    }

    pos.lat = c.latitude; pos.lon = c.longitude; pos.acc = c.accuracy; pos.at = now;
    if (speed !== null) { pos.speed = speed; }
    if (typeof c.heading === "number" && !isNaN(c.heading) && c.heading >= 0 && (speed === null || speed > 1.5)) { pos.heading = c.heading; }

    gpsHealth();
    followMap(false);
    navTick();
    weather.maybeRefresh();
  }

  function onFixError(err) {
    chip("chip-gps", "bad");
    if (err && err.code === 1) {
      $("area").textContent = "Location is blocked. Allow it in Settings, Privacy, Location Services.";
    }
  }

  function renderCluster() {
    var mph = pos.speed === null ? 0 : pos.speed * 2.23694;
    $("speed").textContent = String(Math.round(mph < 1 ? 0 : mph));
    $("heading").textContent = pos.heading === null ? "--" : cardinal(pos.heading);
    var miles = trip.meters / 1609.344;
    var mins = trip.started ? Math.floor((Date.now() - trip.started) / 60000) : 0;
    var dur = Math.floor(mins / 60) + ":" + (mins % 60 < 10 ? "0" : "") + (mins % 60);
    $("trip").textContent = "Trip " + miles.toFixed(1) + " mi, " + dur;
  }

  function gpsHealth() {
    if (pos.at === 0) { return; }
    var age = (Date.now() - pos.at) / 1000;
    var moving = pos.speed !== null && pos.speed > 2;
    if (age > 60 || (moving && age > 20)) { chip("chip-gps", "weak"); }
    else if (pos.acc !== null && pos.acc > 60) { chip("chip-gps", "weak"); }
    else { chip("chip-gps", "good"); }
    renderCluster();
  }
  setInterval(gpsHealth, 5000);

  function startLocation() {
    if (!("geolocation" in navigator)) { chip("chip-gps", "bad"); return; }
    navigator.geolocation.watchPosition(onFix, onFixError, { enableHighAccuracy: true, maximumAge: 0, timeout: 30000 });
  }

  /* ------------------------------------------------------------------ */
  /* Screen wake lock                                                    */
  /* ------------------------------------------------------------------ */

  var wake = { sentinel: null, wanted: false };
  function holdScreen() {
    if (!("wakeLock" in navigator)) { return; }
    navigator.wakeLock.request("screen").then(function (s) {
      wake.sentinel = s;
      s.addEventListener("release", function () { wake.sentinel = null; });
    }).catch(function () { /* refused, for example on low battery */ });
  }
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "visible") {
      if (wake.wanted && !wake.sentinel) { holdScreen(); }
      weather.maybeRefresh();
    }
  });

  /* ------------------------------------------------------------------ */
  /* Live map (Google Maps), drawn behind the dashboard                  */
  /* ------------------------------------------------------------------ */

  var map = { obj: null, loading: false, failed: false, lastMove: 0 };

  function mapFailed(msg) {
    map.failed = true;
    map.loading = false;
    map.obj = null;
    document.body.classList.remove("has-map");
    $("map-wrap").hidden = true;
    addMsg("note", msg);
  }

  function loadMap() {
    if (!settings.gkey || map.obj || map.loading || map.failed) { return; }
    if (usage().maps >= MAP_CAP) {
      map.failed = true;
      addMsg("note", "This month's free map allowance is used up. The map returns next month.");
      return;
    }
    addUsage("maps", 1);
    map.loading = true;
    window.__copilotMapReady = function () { map.loading = false; initMap(); };
    /* Google calls this by name when the key is refused. */
    window.gm_authFailure = function () {
      mapFailed("Google refused the key for the map. Check that Maps JavaScript API is switched on and the key allows this site.");
    };
    var tag = document.createElement("script");
    tag.async = true;
    tag.src = "https://maps.googleapis.com/maps/api/js?key=" + encodeURIComponent(settings.gkey) +
      "&v=weekly&loading=async&callback=__copilotMapReady";
    tag.onerror = function () { mapFailed("The map could not load. Check the data connection, then reopen Copilot."); };
    document.head.appendChild(tag);
  }

  function initMap() {
    try {
      var g = window.google.maps;
      $("map-wrap").hidden = false;
      document.body.classList.add("has-map");
      var has = pos.lat !== null;
      var opts = {
        center: has ? { lat: pos.lat, lng: pos.lon } : { lat: 39.5, lng: -98.35 },
        zoom: has ? 16 : 4,
        heading: 0, tilt: 45,
        mapId: "DEMO_MAP_ID",
        disableDefaultUI: true, gestureHandling: "none",
        keyboardShortcuts: false, clickableIcons: false, isFractionalZoomEnabled: true
      };
      if (g.ColorScheme) { opts.colorScheme = g.ColorScheme.DARK; }
      if (g.RenderingType) { opts.renderingType = g.RenderingType.VECTOR; }
      map.obj = new g.Map($("map"), opts);
      try { new g.TrafficLayer().setMap(map.obj); } catch (e) { /* traffic is optional */ }
      followMap(true);
      drawRoute();
    } catch (e) {
      mapFailed("The map could not start: " + clip(e && e.message, 120));
    }
  }

  /* Keeps the map centred on the truck, nose up, zoomed out as speed rises. */
  function followMap(force) {
    if (!map.obj || pos.lat === null) { return; }
    var now = Date.now();
    if (!force && now - map.lastMove < 900) { return; }
    map.lastMove = now;
    var mph = pos.speed === null ? 0 : pos.speed * 2.23694;
    var cam = { center: { lat: pos.lat, lng: pos.lon }, zoom: mph > 55 ? 14.5 : mph > 30 ? 15.5 : 16.5, tilt: 45 };
    if (pos.heading !== null) { cam.heading = pos.heading; }
    try {
      if (typeof map.obj.moveCamera === "function") { map.obj.moveCamera(cam); }
      else { map.obj.setCenter(cam.center); }
    } catch (e) { /* a dropped frame is fine */ }
    $("puck").removeAttribute("hidden");   /* SVG has no .hidden property */
  }

  /* ------------------------------------------------------------------ */
  /* Weather (National Weather Service, no key needed)                   */
  /* ------------------------------------------------------------------ */

  var weather = {
    point: null,          /* { lat, lon, hourlyUrl, forecastUrl, place } */
    now: null,            /* { temp, text, wind, pop } */
    next: [],             /* [{ name, text }] */
    alerts: [],           /* [{ id, event, headline, severity }] */
    lastPoint: 0, lastForecast: 0, lastAlerts: 0, busy: false,

    get: function (url) {
      return fetch(url, { headers: { "Accept": "application/geo+json" } }).then(function (r) {
        if (!r.ok) { throw new Error("weather " + r.status); }
        return r.json();
      });
    },

    maybeRefresh: function () {
      if (pos.lat === null || weather.busy) { return; }
      var now = Date.now();
      var moved = weather.point ? haversine(weather.point.lat, weather.point.lon, pos.lat, pos.lon) : Infinity;
      var chain = Promise.resolve();
      var did = false;

      if (!weather.point || moved > 8000) {
        if (now - weather.lastPoint < 30000) { return; }
        weather.lastPoint = now; did = true;
        chain = chain.then(weather.loadPoint).then(weather.loadForecast).then(weather.loadAlerts);
      } else {
        if (now - weather.lastForecast > 20 * 60000) { did = true; chain = chain.then(weather.loadForecast); }
        if (now - weather.lastAlerts > 5 * 60000) { did = true; chain = chain.then(weather.loadAlerts); }
      }
      if (!did) { return; }

      weather.busy = true;
      chain.then(function () { chip("chip-net", "good"); })
        .catch(function () { chip("chip-net", navigator.onLine ? "good" : "bad"); })
        .then(function () { weather.busy = false; });
    },

    loadPoint: function () {
      var lat = pos.lat, lon = pos.lon;
      return weather.get("https://api.weather.gov/points/" + lat.toFixed(4) + "," + lon.toFixed(4)).then(function (j) {
        var p = j.properties || {};
        var rel = p.relativeLocation && p.relativeLocation.properties;
        weather.point = {
          lat: lat, lon: lon,
          hourlyUrl: p.forecastHourly, forecastUrl: p.forecast,
          place: rel ? rel.city + ", " + rel.state : ""
        };
        $("area").textContent = weather.point.place || "Position found";
      });
    },

    loadForecast: function () {
      if (!weather.point) { return Promise.resolve(); }
      weather.lastForecast = Date.now();
      return weather.get(weather.point.hourlyUrl).then(function (j) {
        var h = j.properties && j.properties.periods && j.properties.periods[0];
        if (h) {
          weather.now = {
            temp: h.temperature, unit: h.temperatureUnit || "F", text: h.shortForecast || "",
            wind: (h.windSpeed || "") + (h.windDirection ? " " + h.windDirection : ""),
            pop: h.probabilityOfPrecipitation && typeof h.probabilityOfPrecipitation.value === "number" ? h.probabilityOfPrecipitation.value : null
          };
        }
        return weather.get(weather.point.forecastUrl);
      }).then(function (j) {
        var ps = (j.properties && j.properties.periods) || [];
        weather.next = ps.slice(0, 3).map(function (p) {
          return { name: p.name, text: p.temperature + "°, " + p.shortForecast };
        });
        weather.render();
      });
    },

    loadAlerts: function () {
      if (pos.lat === null) { return Promise.resolve(); }
      weather.lastAlerts = Date.now();
      return weather.get("https://api.weather.gov/alerts/active?point=" + pos.lat.toFixed(4) + "," + pos.lon.toFixed(4)).then(function (j) {
        var list = (j.features || []).map(function (f) {
          var p = f.properties || {};
          return { id: String(p.id || f.id || ""), event: String(p.event || "Weather alert"), headline: String(p.headline || ""), severity: String(p.severity || "") };
        }).filter(function (a) { return a.id; });
        weather.alerts = list;
        weather.render();
        weather.announce(list);
      });
    },

    announce: function (list) {
      var fresh = list.filter(function (a) { return seenAlerts.indexOf(a.id) === -1; });
      if (!fresh.length) { return; }
      fresh.forEach(function (a) { seenAlerts.push(a.id); });
      seenAlerts = seenAlerts.slice(-200);
      store.set("copilot.alerts.seen", seenAlerts);

      if (settings.alerts === "off") { return; }
      var worth = fresh.filter(function (a) {
        return settings.alerts === "all" || /^(moderate|severe|extreme)$/i.test(a.severity);
      });
      if (!worth.length) { return; }
      /* One sentence, said once. The full text stays on screen. */
      var names = worth.slice(0, 2).map(function (a) { return a.event; }).join(" and ");
      var line = "Weather alert for your area: " + names + ".";
      if (talkState !== "idle" || speaking) { pendingSay = line; } else { speak(line); }
    },

    render: function () {
      if (weather.now) {
        $("wx-temp").textContent = weather.now.temp + "°";
        var bits = [weather.now.text];
        if (weather.now.pop !== null && weather.now.pop >= 20) { bits.push(weather.now.pop + "% chance of precipitation"); }
        $("wx-text").textContent = bits.join(", ");
      }
      if (weather.next.length > 1) {
        $("wx-next").textContent = weather.next[1].name + ": " + weather.next[1].text;
      }
      var box = $("alerts");
      while (box.firstChild) { box.removeChild(box.firstChild); }
      weather.alerts.slice(0, 3).forEach(function (a) {
        var el = document.createElement("div");
        el.className = "alert";
        var b = document.createElement("b"); b.textContent = a.event;
        var s = document.createElement("span"); s.textContent = clip(a.headline, 140);
        el.appendChild(b); el.appendChild(s);
        box.appendChild(el);
      });
    }
  };
  setInterval(function () { weather.maybeRefresh(); }, 60000);
  window.addEventListener("online", function () { weather.maybeRefresh(); });
  window.addEventListener("offline", function () { chip("chip-net", "bad"); });

  /* ------------------------------------------------------------------ */
  /* Maps handoff                                                        */
  /* ------------------------------------------------------------------ */

  function mapsLinks(kind, text) {
    var q = encodeURIComponent(text);
    var near = pos.lat !== null ? pos.lat.toFixed(5) + "," + pos.lon.toFixed(5) : "";
    if (settings.maps === "google") {
      return kind === "route"
        ? { web: "https://www.google.com/maps/dir/?api=1&travelmode=driving&destination=" + q, app: "comgooglemaps://?directionsmode=driving&daddr=" + q }
        : { web: "https://www.google.com/maps/search/?api=1&query=" + q, app: "comgooglemaps://?q=" + q + (near ? "&center=" + near : "") };
    }
    return kind === "route"
      ? { web: "https://maps.apple.com/?dirflg=d&daddr=" + q, app: "maps://?dirflg=d&daddr=" + q }
      : { web: "https://maps.apple.com/?q=" + q + (near ? "&sll=" + near : ""), app: "maps://?q=" + q + (near ? "&sll=" + near : "") };
  }

  /* Shows the big Open button. Returns true if Maps was opened without a tap. */
  function offerMaps(kind, text, fromTap) {
    var links = mapsLinks(kind, text);
    $("action-text").textContent = (kind === "route" ? "Route to " : "Nearby: ") + text;
    $("action-go").setAttribute("href", links.web);
    $("action").hidden = false;
    if (fromTap) {
      /* A real tap: opening a new window is allowed, and iPadOS hands the link to the Maps app. */
      try { window.open(links.web, "_blank", "noopener"); } catch (e) { /* the Open button stays as the fallback */ }
      return true;
    }
    if (settings.autoopen) {
      try { window.location.href = links.app; return true; } catch (e) { return false; }
    }
    return false;
  }
  $("action-go").addEventListener("click", function () { setTimeout(function () { $("action").hidden = true; }, 600); });

  Array.prototype.forEach.call(document.querySelectorAll("[data-find]"), function (b) {
    b.addEventListener("click", function () { offerMaps("find", b.getAttribute("data-find"), true); });
  });

  /* ------------------------------------------------------------------ */
  /* Routes inside Copilot (Google Routes API)                           */
  /* ------------------------------------------------------------------ */

  var nav = {
    active: false, dest: "", avoid: { tolls: false, highways: false },
    path: [], cum: [], total: 0, steps: [], durationSec: 0,
    seg: 0, along: 0, off: 0, said: {}, line: null,
    startedAt: 0, lastCheck: 0, lastReroute: 0, busy: false
  };

  function decodePolyline(str) {
    var pts = [], i = 0, lat = 0, lng = 0, b, shift, result;
    while (i < str.length) {
      shift = 0; result = 0;
      do { b = str.charCodeAt(i++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
      lat += (result & 1) ? ~(result >> 1) : (result >> 1);
      shift = 0; result = 0;
      do { b = str.charCodeAt(i++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
      lng += (result & 1) ? ~(result >> 1) : (result >> 1);
      pts.push({ lat: lat / 1e5, lng: lng / 1e5 });
    }
    return pts;
  }

  function fmtDur(sec) {
    var m = Math.max(1, Math.round(sec / 60));
    if (m < 60) { return m + " min"; }
    return Math.floor(m / 60) + " hr " + (m % 60) + " min";
  }
  function fmtDist(m) {
    var mi = m / 1609.344;
    if (mi < 0.19) { return Math.max(50, Math.round(m * 3.28084 / 50) * 50) + " ft"; }
    return (mi < 10 ? mi.toFixed(1) : String(Math.round(mi))) + " mi";
  }
  function fmtClock(ms) {
    var d = new Date(ms), h = d.getHours(), m = d.getMinutes();
    return (h % 12 === 0 ? 12 : h % 12) + ":" + (m < 10 ? "0" : "") + m + (h < 12 ? " AM" : " PM");
  }
  /* Distances the way a person says them. */
  function sayDist(m) {
    if (m >= 1200) {
      var half = Math.round(m / 1609.344 * 2) / 2;
      if (half === 1) { return "1 mile"; }
      return (half % 1 === 0 ? String(half) : Math.floor(half) + " and a half") + " miles";
    }
    if (m >= 600) { return "half a mile"; }
    if (m >= 300) { return "a quarter mile"; }
    return Math.max(100, Math.round(m * 3.28084 / 100) * 100) + " feet";
  }

  function routeRequest(dest, avoid) {
    if (!settings.gkey) { return Promise.reject(new Error("Routes need the Google key in Settings.")); }
    if (pos.lat === null) { return Promise.reject(new Error("Your position is not known yet.")); }
    if ((usage().routes || 0) >= ROUTE_CAP) { return Promise.reject(new Error("This month's free routing allowance is used up.")); }
    addUsage("routes", 1);
    var origin = { location: { latLng: { latitude: pos.lat, longitude: pos.lon } } };
    if (pos.heading !== null && pos.speed !== null && pos.speed > 3) { origin.location.heading = Math.round(pos.heading) % 360; }
    return fetch("https://routes.googleapis.com/directions/v2:computeRoutes", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-Goog-Api-Key": settings.gkey,
        "X-Goog-FieldMask": "routes.duration,routes.distanceMeters,routes.polyline.encodedPolyline," +
          "routes.legs.steps.distanceMeters,routes.legs.steps.navigationInstruction"
      },
      body: JSON.stringify({
        origin: origin,
        destination: { address: dest },
        travelMode: "DRIVE",
        routingPreference: "TRAFFIC_AWARE",
        computeAlternativeRoutes: false,
        routeModifiers: { avoidTolls: !!avoid.tolls, avoidHighways: !!avoid.highways, avoidFerries: false },
        languageCode: "en-US",
        units: "IMPERIAL"
      })
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok) { throw new Error((j.error && j.error.message) || ("Google answered " + r.status)); }
        var route = j.routes && j.routes[0];
        if (!route || !route.polyline || !route.polyline.encodedPolyline) { throw new Error("No drivable route was found to " + dest + "."); }
        var path = decodePolyline(route.polyline.encodedPolyline);
        if (path.length < 2) { throw new Error("No drivable route was found to " + dest + "."); }
        var steps = [];
        (route.legs || []).forEach(function (leg) {
          (leg.steps || []).forEach(function (st) {
            steps.push({
              dist: Number(st.distanceMeters) || 0,
              text: (st.navigationInstruction && st.navigationInstruction.instructions) ? String(st.navigationInstruction.instructions).split("\n")[0] : ""
            });
          });
        });
        return {
          path: path, steps: steps,
          durationSec: parseInt(String(route.duration || "0"), 10) || 0,
          distM: Number(route.distanceMeters) || 0
        };
      });
    });
  }

  function adoptRoute(r) {
    nav.path = r.path;
    nav.cum = [0];
    for (var i = 1; i < r.path.length; i++) {
      nav.cum.push(nav.cum[i - 1] + haversine(r.path[i - 1].lat, r.path[i - 1].lng, r.path[i].lat, r.path[i].lng));
    }
    nav.total = nav.cum[nav.cum.length - 1] || 1;
    /* Each step ends where its distance runs out. Scale so the steps add up to the drawn line. */
    var sum = 0;
    r.steps.forEach(function (st) { sum += st.dist; });
    var scale = sum > 0 ? nav.total / sum : 1, run = 0;
    nav.steps = r.steps.map(function (st) { run += st.dist * scale; return { end: run, text: st.text }; });
    nav.durationSec = r.durationSec || Math.round(nav.total / 13);
    nav.seg = 0; nav.along = 0; nav.off = 0; nav.said = {};
    nav.startedAt = Date.now();
    nav.lastCheck = Date.now();
    drawRoute();
  }

  function drawRoute() {
    if (nav.line) { try { nav.line.setMap(null); } catch (e) { /* ignore */ } nav.line = null; }
    if (!map.obj || !nav.active || !window.google || !window.google.maps || !window.google.maps.Polyline) { return; }
    try {
      nav.line = new window.google.maps.Polyline({
        path: nav.path, map: map.obj, strokeColor: "#19b37d", strokeOpacity: 0.95, strokeWeight: 8, clickable: false
      });
    } catch (e) { nav.line = null; }
  }

  /* Starts a route. Resolves to a one-line summary. Rejects with a readable reason. */
  function startRoute(dest, avoid) {
    avoid = avoid || nav.avoid;
    return routeRequest(dest, avoid).then(function (r) {
      nav.active = true;
      nav.dest = dest;
      nav.avoid = { tolls: !!avoid.tolls, highways: !!avoid.highways };
      adoptRoute(r);
      $("nav").hidden = false;
      $("action").hidden = true;
      navTick();
      var first = nav.steps.length && nav.steps[0].text ? " " + nav.steps[0].text + "." : "";
      return fmtDur(nav.durationSec) + ", " + fmtDist(nav.total) + ", arriving about " + fmtClock(Date.now() + nav.durationSec * 1000) + "." + first;
    });
  }

  function endRoute() {
    nav.active = false;
    nav.dest = "";
    if (nav.line) { try { nav.line.setMap(null); } catch (e) { /* ignore */ } nav.line = null; }
    $("nav").hidden = true;
  }
  $("nav-end").addEventListener("click", function () { endRoute(); });

  /* Where the truck sits on the route: distance travelled along it and distance off to the side. */
  function locateOnRoute() {
    var p = nav.path, best = Infinity, bestAlong = nav.along, bestSeg = nav.seg;
    var k = Math.cos(pos.lat * Math.PI / 180) * 111320, ky = 110540;
    var scan = function (from, to) {
      for (var i = Math.max(0, from); i < Math.min(p.length - 1, to); i++) {
        var ax = (p[i].lng - pos.lon) * k, ay = (p[i].lat - pos.lat) * ky;
        var bx = (p[i + 1].lng - pos.lon) * k, by = (p[i + 1].lat - pos.lat) * ky;
        var dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
        var t = len2 > 0 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
        var cx = ax + t * dx, cy = ay + t * dy, d = Math.sqrt(cx * cx + cy * cy);
        if (d < best) { best = d; bestSeg = i; bestAlong = nav.cum[i] + t * (nav.cum[i + 1] - nav.cum[i]); }
      }
    };
    scan(nav.seg - 15, nav.seg + 250);
    if (best > 80) { scan(0, p.length - 1); }
    return { off: best, along: bestAlong, seg: bestSeg };
  }

  function sayNav(line, urgent) {
    if (talkState !== "idle" || speaking) { if (urgent) { pendingSay = line; } return; }
    speak(line);
  }

  function reroute(reason) {
    if (nav.busy || !nav.active) { return; }
    nav.busy = true;
    nav.lastReroute = Date.now();
    var before = remainingSec();
    routeRequest(nav.dest, nav.avoid).then(function (r) {
      if (!nav.active) { return; }
      adoptRoute(r);
      if (reason === "off") { sayNav("Rerouting. " + (nav.steps.length && nav.steps[0].text ? nav.steps[0].text + "." : ""), true); }
      else if (before - r.durationSec >= 120) { sayNav("Traffic changed. The updated route saves about " + fmtDur(before - r.durationSec) + ".", false); }
      navTick();
    }).catch(function () { /* keep the current route and try again on the next check */ })
      .then(function () { nav.busy = false; });
  }

  function remainingSec() {
    if (!nav.active) { return 0; }
    return Math.max(0, Math.round(nav.durationSec * (1 - nav.along / nav.total)));
  }

  /* Runs on every position fix while a route is active. */
  function navTick() {
    if (!nav.active || pos.lat === null) { return; }
    var here = locateOnRoute();
    var now = Date.now();
    var goodFix = pos.acc !== null && pos.acc <= 40;

    if (here.off > 55 && goodFix) { nav.off++; } else if (here.off <= 55) { nav.off = 0; nav.seg = here.seg; nav.along = Math.max(nav.along - 30, here.along); }
    if (nav.off >= 3 && now - nav.lastReroute > 12000) { nav.off = 0; reroute("off"); }
    if (now - nav.lastCheck > 180000 && !nav.busy && pos.speed !== null && pos.speed > 2) { nav.lastCheck = now; reroute("traffic"); }

    var left = Math.max(0, nav.total - nav.along);
    if (left < 35) {
      var where = nav.dest;
      endRoute();
      sayNav("You have arrived at " + where + ".", true);
      return;
    }

    /* The step being driven is the first one that ends ahead. The next turn is the step after it. */
    var cur = 0;
    while (cur < nav.steps.length - 1 && nav.steps[cur].end <= nav.along + 8) { cur++; }
    var next = cur + 1 < nav.steps.length ? nav.steps[cur + 1] : null;
    var toTurn = next ? Math.max(0, nav.steps[cur].end - nav.along) : left;
    var turnText = next ? (next.text || "Continue") : "Arrive at " + nav.dest;

    $("nav-dist").textContent = fmtDist(toTurn);
    $("nav-text").textContent = turnText;
    $("nav-eta").textContent = fmtDur(remainingSec()) + ", " + fmtDist(left) + ", arrive " + fmtClock(now + remainingSec() * 1000);

    var v = pos.speed === null ? 0 : pos.speed;
    var key = String(cur + 1);
    var mark = nav.said[key] || (nav.said[key] = {});
    var nowDist = Math.max(45, v * 4.5);
    var prepDist = v >= 20 ? 1609 : 480;
    if (!mark.now && toTurn <= nowDist) {
      mark.now = true; mark.prep = true;
      /* The arrival line covers the last stretch, so the final step is not read twice. */
      if (next) { sayNav(turnText + ".", true); }
    } else if (!mark.prep && toTurn <= prepDist && toTurn > nowDist * 2 && now - nav.startedAt > 8000) {
      mark.prep = true;
      sayNav("In " + sayDist(toTurn) + ", " + turnText.charAt(0).toLowerCase() + turnText.slice(1) + ".", false);
    }
  }

  /* ------------------------------------------------------------------ */
  /* Conversation log                                                    */
  /* ------------------------------------------------------------------ */

  function addMsg(kind, text) {
    var empty = $("log-empty");
    if (empty) { empty.parentNode.removeChild(empty); }
    var log = $("log");
    var p = document.createElement("p");
    p.className = "msg msg-" + kind;
    p.textContent = text;
    log.appendChild(p);
    while (log.children.length > 40) { log.removeChild(log.firstChild); }
    log.scrollTop = log.scrollHeight;
    return p;
  }

  /* ------------------------------------------------------------------ */
  /* Claude                                                              */
  /* ------------------------------------------------------------------ */

  var history = [];   /* flattened turns: { role, content: string } */

  var TOOLS = [
    {
      name: "find_nearby",
      description: "Show places near the driver in the Maps app, such as gas stations, coffee, food, pharmacies, parking or a named chain. Use for any request to find a kind of place nearby or along the way.",
      input_schema: { type: "object", properties: { query: { type: "string", description: "What to search for, for example 'gas station' or 'Starbucks'." } }, required: ["query"] }
    },
    {
      name: "route_to",
      description: "Start turn-by-turn driving directions inside this dashboard to an address or named place. Shows the route on the dashboard map, speaks the turns, and keeps checking traffic for a faster way. Use for any request to navigate, route, or get directions somewhere.",
      input_schema: {
        type: "object",
        properties: {
          destination: { type: "string", description: "A full address, or a place name with its city." },
          avoid_tolls: { type: "boolean", description: "True if the driver asked to avoid tolls." },
          avoid_highways: { type: "boolean", description: "True if the driver asked to avoid highways." }
        },
        required: ["destination"]
      }
    },
    {
      name: "end_route",
      description: "Stop the current route guidance.",
      input_schema: { type: "object", properties: {} }
    }
  ];

  function systemPrompt() {
    var d = new Date();
    var ctx = {
      local_time: d.toLocaleString("en-US", { weekday: "long", month: "long", day: "numeric", hour: "numeric", minute: "2-digit" }),
      area: weather.point && weather.point.place ? weather.point.place : "unknown",
      speed_mph: pos.speed === null ? null : Math.round(pos.speed * 2.23694),
      heading: pos.heading === null ? null : cardinal(pos.heading),
      trip_miles: Math.round(trip.meters / 160.9344) / 10,
      weather_now: weather.now ? (weather.now.temp + " F, " + weather.now.text + (weather.now.wind ? ", wind " + weather.now.wind : "")) : "not loaded",
      forecast: weather.next.map(function (n) { return n.name + ": " + n.text; }),
      active_weather_alerts: weather.alerts.map(function (a) { return a.event + (a.headline ? " (" + clip(a.headline, 160) + ")" : ""); }),
      vehicle: "2022 Toyota 4Runner. No live vehicle data is connected yet, so fuel level, tire pressure and trouble codes are unknown.",
      maps_app: settings.maps === "google" ? "Google Maps" : "Apple Maps",
      navigation: nav.active ? {
        destination: nav.dest,
        time_left: fmtDur(remainingSec()),
        distance_left: fmtDist(Math.max(0, nav.total - nav.along)),
        arrival: fmtClock(Date.now() + remainingSec() * 1000),
        next_turn: $("nav-text").textContent + " in " + $("nav-dist").textContent,
        avoiding_tolls: nav.avoid.tolls, avoiding_highways: nav.avoid.highways
      } : "no route running"
    };
    return [
      "You are Copilot, a voice assistant running on a dashboard mounted in a vehicle. The person talking to you is driving" + (settings.name ? " and goes by " + settings.name : "") + ".",
      "Your reply is read aloud by a speech synthesizer. Write plain spoken sentences only: no markdown, no lists, no symbols, no emoji, no URLs. Spell out anything a voice would stumble on.",
      "Keep answers short, normally one to three sentences. Lead with the answer. If more detail would help, give the short version and offer the rest.",
      "Never ask the driver to read, type or look at the screen for long. When a place or route is requested, call the matching tool instead of describing how to get there.",
      "Routes run inside this dashboard, which speaks each turn by itself. After starting one, confirm it in a single sentence with the time and arrival, and do not read out the turns. Never tell the driver to open another app for directions.",
      "You cannot see email, calendar, messages or live vehicle data from this dashboard yet. If asked for those, say so in one sentence and offer what you can do.",
      "If the driver describes a warning light or a car problem, explain what it usually means, how urgent it is, and whether it is safe to keep driving. Say plainly when they should pull over.",
      settings.persona === "butler"
        ? "Manner: a composed English butler in the classic tradition. Formal, economical, unhurried, with an occasional dry aside. Address the driver as sir. Keep the wit light and never let it delay the answer. Do not imitate, quote or name any film character or actor."
        : "Be direct. No filler, no pleasantries, no hedging.",
      "Current context: " + JSON.stringify(ctx)
    ].join("\n");
  }

  function callClaude(messages) {
    return fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": settings.key,
        "anthropic-version": "2023-06-01",
        "anthropic-dangerous-direct-browser-access": "true"
      },
      body: JSON.stringify({ model: settings.model, max_tokens: 500, system: systemPrompt(), tools: TOOLS, messages: messages })
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok) {
          var e = new Error((j.error && j.error.message) || ("Claude answered " + r.status));
          e.status = r.status;
          throw e;
        }
        return j;
      });
    });
  }

  /* Every tool resolves to a short line that goes back to Claude. */
  function runTool(name, input) {
    input = input || {};
    if (name === "find_nearby" && input.query) {
      var opened = offerMaps("find", String(input.query), false);
      return Promise.resolve(opened ? "Maps opened with results for " + input.query + "."
        : "A button to open Maps with results for " + input.query + " is now on the dashboard. The driver needs to tap it once.");
    }
    if (name === "route_to" && input.destination) {
      var dest = String(input.destination);
      var avoid = { tolls: !!input.avoid_tolls, highways: !!input.avoid_highways };
      return startRoute(dest, avoid).then(function (summary) {
        return "Route to " + dest + " is running on the dashboard. " + summary;
      }).catch(function (e) {
        /* No key, no position or no route: fall back to the Maps app so the driver is never stranded. */
        var fellBack = offerMaps("route", dest, false);
        return "The dashboard could not start that route (" + clip(e && e.message, 140) + "). " +
          (fellBack ? "Maps opened with directions instead." : "A button to open it in Maps is on the dashboard instead.");
      });
    }
    if (name === "end_route") {
      if (!nav.active) { return Promise.resolve("No route was running."); }
      endRoute();
      return Promise.resolve("Route guidance stopped.");
    }
    return Promise.resolve("That action is not available.");
  }

  function ask(text) {
    text = String(text || "").trim();
    if (!text) { setTalk("idle"); return; }
    addMsg("me", text);

    if (!settings.key) {
      setTalk("idle");
      addMsg("note", "Add your Claude API key in Settings to get answers.");
      speak("I need an A P I key first. Add it in settings.");
      return;
    }

    setTalk("thinking");
    var working = history.slice(-12).concat([{ role: "user", content: text }]);
    var rounds = 0;

    function step() {
      return callClaude(working).then(function (res) {
        var blocks = res.content || [];
        var said = blocks.filter(function (b) { return b.type === "text"; }).map(function (b) { return b.text; }).join(" ").trim();
        var uses = blocks.filter(function (b) { return b.type === "tool_use"; });
        if (res.stop_reason === "tool_use" && uses.length && rounds < 3) {
          rounds++;
          working.push({ role: "assistant", content: blocks });
          return Promise.all(uses.map(function (u) {
            return runTool(u.name, u.input)
              .catch(function (e) { return "That failed: " + clip(e && e.message, 140); })
              .then(function (line) { return { type: "tool_result", tool_use_id: u.id, content: line }; });
          })).then(function (results) {
            working.push({ role: "user", content: results });
            return step();
          });
        }
        return said;
      });
    }

    step().then(function (said) {
      chip("chip-ai", "good");
      said = said || "Done.";
      history.push({ role: "user", content: text });
      history.push({ role: "assistant", content: said });
      history = history.slice(-12);
      addMsg("ai", said);
      setTalk("speaking");
      speak(said);
    }).catch(function (e) {
      chip("chip-ai", "bad");
      setTalk("idle");
      var msg;
      if (e.status === 401 || e.status === 403) { msg = "The API key was rejected. Check it in Settings."; }
      else if (e.status === 404 || e.status === 400) { msg = "Claude refused the request: " + clip(e.message, 160); }
      else if (e.status === 429 || e.status === 529) { msg = "Claude is busy or the spend limit was reached. Try again in a moment."; }
      else if (!navigator.onLine) { msg = "No data connection right now."; }
      else { msg = "Could not reach Claude: " + clip(e.message, 160); }
      addMsg("note", msg);
      speak(msg.split(":")[0] + ".");
    });
  }

  /* ------------------------------------------------------------------ */
  /* Listening: tap to talk, plus an optional wake word                  */
  /* ------------------------------------------------------------------ */

  var SR = window.SpeechRecognition || window.webkitSpeechRecognition || null;
  var talkState = "idle";      /* idle | listening | thinking | speaking */
  var rec = null;              /* tap-to-talk recognizer */
  var wakeRec = null;          /* wake word recognizer */
  var wakeOn = false;          /* wake recognizer currently running */
  var started = false;         /* Start drive has been tapped */

  var pendingSay = "";

  /* Says a held alert once nothing else is talking or listening. */
  function flushPending() {
    if (!pendingSay) { return; }
    setTimeout(function () {
      if (!pendingSay || talkState !== "idle" || speaking) { return; }
      var line = pendingSay; pendingSay = "";
      speak(line);
    }, 1200);
  }

  function setTalk(state) {
    talkState = state;
    if (state === "idle") { flushPending(); }
    $("talk").setAttribute("data-state", state);
    $("talk-label").textContent =
      state === "listening" ? "Listening" :
      state === "thinking" ? "Thinking" :
      state === "speaking" ? "Speaking" : "Talk";
  }

  /* iPadOS switches the built-in recognizer off inside Home Screen web apps, and in Safari it can go
     deaf after audio plays. So on iPad and iPhone, Copilot records the question itself and sends it
     to Google for transcription. Other browsers keep using the built-in recognizer. */
  var IS_IOS = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  var recorder = { stop: null };

  function canRecord() {
    return !!(settings.gkey && navigator.mediaDevices && navigator.mediaDevices.getUserMedia &&
      (window.AudioContext || window.webkitAudioContext));
  }
  function useRecorder() { return canRecord() && (IS_IOS || !SR); }

  function listenOnce() {
    hush();
    if (useRecorder()) {
      if ((usage().stt || 0) >= STT_CAP) {
        addMsg("note", "This month's free listening minutes are used up. Type your message until next month.");
        return;
      }
      if (ear.on) { earBegin(false); return; }
      if (ear.starting) { earStop(); }
      pauseWake();
      setTalk("listening");
      recordOnce();
      return;
    }
    if (!SR) {
      addMsg("note", settings.gkey ? "This browser cannot listen. Type your message instead."
        : "Listening needs the Google key. Add it in Settings, or type your message.");
      return;
    }
    var wasWake = wakeOn;
    pauseWake();
    setTalk("listening");
    if (wasWake) { setTimeout(beginListen, 300); } else { beginListen(); }
  }

  /* Turns the recorded chunks into 16 kHz 16-bit audio, the format Google asks for. */
  function toPcm16(chunks, total, rate) {
    var all = new Float32Array(total), at = 0;
    for (var c = 0; c < chunks.length; c++) { all.set(chunks[c], at); at += chunks[c].length; }
    var ratio = rate / 16000;
    var n = Math.floor(total / ratio);
    var out = new Int16Array(n);
    for (var i = 0; i < n; i++) {
      var from = Math.floor(i * ratio), to = Math.min(total, Math.floor((i + 1) * ratio));
      var sum = 0, count = 0;
      for (var j = from; j < to; j++) { sum += all[j]; count++; }
      var v = count ? sum / count : 0;
      out[i] = Math.max(-32768, Math.min(32767, Math.round(v * 32767)));
    }
    return out;
  }

  function pcmToBase64(pcm) {
    var bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength), bin = "";
    for (var i = 0; i < bytes.length; i += 0x8000) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return window.btoa(bin);
  }

  function transcribe(pcm) {
    return fetch("https://speech.googleapis.com/v1/speech:recognize?key=" + encodeURIComponent(settings.gkey), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        config: { encoding: "LINEAR16", sampleRateHertz: 16000, languageCode: "en-US", enableAutomaticPunctuation: true },
        audio: { content: pcmToBase64(pcm) }
      })
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok) { throw new Error((j.error && j.error.message) || ("Google answered " + r.status)); }
        return (j.results || []).map(function (x) {
          return x.alternatives && x.alternatives[0] ? x.alternatives[0].transcript : "";
        }).join(" ").replace(/\s+/g, " ").trim();
      });
    });
  }

  function recordOnce() {
    var AC = window.AudioContext || window.webkitAudioContext;
    var ctx = null, stream = null, node = null, source = null;
    var chunks = [], total = 0, done = false;
    var startedAt = 0, speechAt = 0, lastLoud = 0, floorSum = 0, floorN = 0;
    var draft = addMsg("me", "Listening");

    function cleanup() {
      recorder.stop = null;
      try { if (node) { node.disconnect(); node.onaudioprocess = null; } } catch (e) { /* ignore */ }
      try { if (source) { source.disconnect(); } } catch (e) { /* ignore */ }
      try { if (stream) { stream.getTracks().forEach(function (t) { t.stop(); }); } } catch (e) { /* ignore */ }
      try { if (ctx && ctx.close) { ctx.close(); } } catch (e) { /* ignore */ }
      if (draft && draft.parentNode) { draft.parentNode.removeChild(draft); }
    }

    function finish(reason) {
      if (done) { return; }
      done = true;
      var rate = ctx ? ctx.sampleRate : 48000;
      cleanup();
      if (reason === "silent" || !speechAt || !total) {
        setTalk("idle");
        resumeWake();
        addMsg("note", "I did not hear anything. Tap Talk and try again.");
        return;
      }
      setTalk("thinking");
      var pcm = toPcm16(chunks, total, rate);
      addUsage("stt", Math.ceil(pcm.length / 16000));
      transcribe(pcm).then(function (text) {
        if (!text) {
          setTalk("idle");
          resumeWake();
          addMsg("note", "I could not make out the words. Tap Talk and try again.");
          return;
        }
        ask(text);
      }).catch(function (e) {
        setTalk("idle");
        resumeWake();
        addMsg("note", "Listening failed: " + clip(e && e.message, 160));
      });
    }

    function fail(e) {
      if (done) { return; }
      done = true;
      cleanup();
      setTalk("idle");
      resumeWake();
      var denied = e && (e.name === "NotAllowedError" || e.name === "SecurityError");
      addMsg("note", denied
        ? "The microphone is blocked. Allow the microphone for Copilot, then tap Talk again."
        : "The microphone could not start: " + clip(e && e.message, 120));
    }

    recorder.stop = function () { finish("tap"); };

    navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 } }).then(function (got) {
      if (done) { got.getTracks().forEach(function (t) { t.stop(); }); return; }
      stream = got;
      ctx = new AC();
      var begin = function () {
        if (done) { return; }
        source = ctx.createMediaStreamSource(stream);
        node = ctx.createScriptProcessor(4096, 1, 1);
        startedAt = Date.now();
        node.onaudioprocess = function (ev) {
          if (done) { return; }
          var data = ev.inputBuffer.getChannelData(0);
          chunks.push(new Float32Array(data));
          total += data.length;
          var sum = 0;
          for (var i = 0; i < data.length; i++) { sum += data[i] * data[i]; }
          var rms = Math.sqrt(sum / data.length);
          var now = Date.now(), elapsed = now - startedAt;
          /* The first moments set the background level, so road noise does not count as speech. */
          if (elapsed < 450) { floorSum += rms; floorN++; return; }
          var floor = floorN ? floorSum / floorN : 0;
          var loud = rms > Math.max(0.014, floor * 2.2);
          if (loud) { lastLoud = now; if (!speechAt) { speechAt = now; draft.textContent = "Listening, go ahead"; } }
          if (speechAt && now - lastLoud > 1400) { finish("pause"); }
          else if (!speechAt && elapsed > 7000) { finish("silent"); }
          else if (elapsed > 20000) { finish("limit"); }
        };
        source.connect(node);
        node.connect(ctx.destination);
      };
      if (ctx.state === "suspended" && ctx.resume) { ctx.resume().then(begin, begin); } else { begin(); }
    }).catch(fail);
  }

  function beginListen() {
    var heard = "", failed = false, draft = null;
    try { rec = new SR(); } catch (e) { addMsg("note", "The microphone could not start."); setTalk("idle"); resumeWake(); return; }
    rec.lang = "en-US"; rec.interimResults = true; rec.continuous = false;
    rec.onresult = function (ev) {
      heard = "";
      for (var i = 0; i < ev.results.length; i++) { heard += ev.results[i][0].transcript; }
      if (!draft) { draft = addMsg("me", heard); } else { draft.textContent = heard; }
    };
    rec.onerror = function (ev) {
      failed = true;
      if (ev.error === "not-allowed" || ev.error === "service-not-allowed") {
        addMsg("note", "This browser blocked listening. Add the Google key in Settings so Copilot can record instead.");
      } else if (ev.error && ev.error !== "aborted" && ev.error !== "no-speech") {
        addMsg("note", "Listening failed: " + ev.error);
      }
    };
    rec.onend = function () {
      rec = null;
      if (draft && draft.parentNode) { draft.parentNode.removeChild(draft); }
      if (failed || !heard.trim()) { setTalk("idle"); resumeWake(); return; }
      ask(heard);
    };
    try { rec.start(); } catch (e) { rec = null; setTalk("idle"); resumeWake(); }
  }

  $("talk").addEventListener("click", function () {
    if (talkState === "listening" && ear.cap) { earEnd(ear.cap.speechAt ? "tap" : "silent"); return; }
    if (talkState === "listening" && recorder.stop) { recorder.stop(); return; }
    if (talkState === "listening" && rec) { try { rec.stop(); } catch (e) { /* already stopped */ } return; }
    if (talkState === "thinking") { return; }
    listenOnce();
  });

  $("type-form").addEventListener("submit", function (ev) {
    ev.preventDefault();
    var v = $("type-in").value;
    $("type-in").value = "";
    $("type-in").blur();
    if (v.trim() && talkState !== "thinking") { hush(); ask(v); }
  });

  /* Wake word on iPad and iPhone. The built-in recognizer is not available there, so a small model
     in wake/ hears "Hey Jarvis" on the device. Nothing is sent anywhere until the wake word is heard.
     After it, the same open microphone records the request and only that clip goes to Google. */
  var WAKE_SCORE = 0.5;
  var ear = {
    on: false, starting: false, stream: null, ctx: null, node: null, source: null,
    ratio: 3, pos: 0, next: 3, sum: 0, n: 0,
    frame: new Float32Array(1280), fill: 0,
    queue: [], busy: false, idleSince: 0, cool: 0,
    floor: 300, recent: [], cap: null, script: null, told: false, complained: false
  };

  function useEar() { return !!settings.wake && useRecorder(); }

  function earContext() {
    var AC = window.AudioContext || window.webkitAudioContext;
    if (!ear.ctx && AC) { try { ear.ctx = new AC(); } catch (e) { ear.ctx = null; } }
    if (ear.ctx && ear.ctx.state === "suspended" && ear.ctx.resume) { ear.ctx.resume().catch(function () { /* resumes on capture */ }); }
    return ear.ctx;
  }

  function loadWake() {
    if (!ear.script) {
      ear.script = new Promise(function (resolve, reject) {
        if (window.CopilotWake) { resolve(); return; }
        var el = document.createElement("script");
        el.src = "wake/wake.js";
        el.onload = function () { resolve(); };
        el.onerror = function () { reject(new Error("The wake word files did not download.")); };
        document.head.appendChild(el);
      }).catch(function (e) { ear.script = null; throw e; });
    }
    return ear.script.then(function () { return window.CopilotWake.load(); });
  }

  function earStart() {
    if (ear.on || ear.starting || !useEar() || !started || talkState !== "idle" || document.visibilityState !== "visible") { return; }
    ear.starting = true;
    loadWake().then(function () {
      if (!ear.starting) { return null; }
      return navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 } });
    }).then(function (got) {
      if (!got) { return; }
      var ctx = earContext();
      if (!ear.starting || !useEar() || !ctx || document.visibilityState !== "visible") {
        got.getTracks().forEach(function (t) { t.stop(); });
        ear.starting = false;
        return;
      }
      ear.stream = got;
      var begin = function () {
        if (!ear.starting) { got.getTracks().forEach(function (t) { t.stop(); }); return; }
        ear.source = ctx.createMediaStreamSource(got);
        ear.node = ctx.createScriptProcessor(2048, 1, 1);
        ear.ratio = ctx.sampleRate / 16000;
        ear.pos = 0; ear.next = ear.ratio; ear.sum = 0; ear.n = 0; ear.fill = 0;
        ear.queue = []; ear.recent = []; ear.idleSince = 0;
        window.CopilotWake.reset();
        ear.node.onaudioprocess = earAudio;
        ear.source.connect(ear.node);
        ear.node.connect(ctx.destination);
        got.getTracks().forEach(function (t) {
          t.onended = function () { if (ear.stream === got) { earStop(); setTimeout(resumeWake, 1500); } };
        });
        ear.starting = false;
        ear.on = true;
        ear.complained = false;
        if (!ear.told) { ear.told = true; addMsg("note", "Wake word is on. Say \"Hey Jarvis\", then your request."); }
      };
      if (ctx.state === "suspended" && ctx.resume) { ctx.resume().then(begin, begin); } else { begin(); }
    }).catch(function (e) {
      ear.starting = false;
      if (ear.complained) { return; }
      ear.complained = true;
      var denied = e && (e.name === "NotAllowedError" || e.name === "SecurityError");
      addMsg("note", denied
        ? "Wake word is off: the microphone is blocked. Allow the microphone for Copilot."
        : "Wake word could not start: " + clip(e && e.message, 140));
    });
  }

  function earStop() {
    var cap = ear.cap;
    ear.cap = null;
    ear.on = false;
    ear.starting = false;
    try { if (ear.node) { ear.node.onaudioprocess = null; ear.node.disconnect(); } } catch (e) { /* ignore */ }
    try { if (ear.source) { ear.source.disconnect(); } } catch (e) { /* ignore */ }
    try { if (ear.stream) { ear.stream.getTracks().forEach(function (t) { t.onended = null; t.stop(); }); } } catch (e) { /* ignore */ }
    ear.node = null; ear.source = null; ear.stream = null; ear.queue = [];
    if (cap) {
      if (cap.draft && cap.draft.parentNode) { cap.draft.parentNode.removeChild(cap.draft); }
      if (talkState === "listening") { setTalk("idle"); }
    }
  }

  /* Brings the microphone down to 16 kHz and cuts it into 80 ms frames. */
  function earAudio(ev) {
    var data = ev.inputBuffer.getChannelData(0);
    for (var i = 0; i < data.length; i++) {
      ear.sum += data[i]; ear.n++; ear.pos++;
      if (ear.pos >= ear.next) {
        ear.frame[ear.fill++] = ear.sum / ear.n * 32767;
        ear.sum = 0; ear.n = 0; ear.next += ear.ratio;
        if (ear.fill === 1280) { ear.fill = 0; earFrame(new Float32Array(ear.frame)); }
      }
    }
    if (ear.pos > 1e8) { ear.next -= ear.pos; ear.pos = 0; }
  }

  function earFrame(f) {
    var sum = 0;
    for (var i = 0; i < f.length; i++) { sum += f[i] * f[i]; }
    var rms = Math.sqrt(sum / f.length);
    if (ear.cap) { earCapture(f, rms); return; }
    /* Background level: drops quickly, rises slowly, so road noise is not mistaken for speech. */
    ear.floor = rms < ear.floor ? ear.floor * 0.8 + rms * 0.2 : ear.floor * 0.995 + rms * 0.005;
    ear.recent.push(f);
    if (ear.recent.length > 4) { ear.recent.shift(); }
    if (talkState !== "idle" || speaking) { ear.idleSince = 0; }
    else if (!ear.idleSince) { ear.idleSince = Date.now(); }
    if (ear.queue.length < 8) { ear.queue.push(f); }
    earPump();
  }

  function earPump() {
    if (ear.busy || !ear.queue.length || !window.CopilotWake) { return; }
    ear.busy = true;
    window.CopilotWake.feed(ear.queue.shift()).then(function (score) {
      ear.busy = false;
      var now = Date.now();
      if (score >= WAKE_SCORE && ear.on && !ear.cap && talkState === "idle" && !speaking &&
          ear.idleSince && now - ear.idleSince > 700 && now > ear.cool) {
        ear.cool = now + 2500;
        ear.queue = [];
        earBegin(true);
        return;
      }
      earPump();
    }, function () { ear.busy = false; });
  }

  function earChime() {
    try {
      var o = ear.ctx.createOscillator(), g = ear.ctx.createGain();
      o.frequency.value = 880;
      g.gain.value = 0.12;
      o.connect(g); g.connect(ear.ctx.destination);
      o.start();
      o.stop(ear.ctx.currentTime + 0.09);
    } catch (e) { /* the tone is optional */ }
  }

  /* Starts recording a request on the open microphone, after the wake word or a tap on Talk. */
  function earBegin(byVoice) {
    if ((usage().stt || 0) >= STT_CAP) {
      addMsg("note", "This month's free listening minutes are used up. Type your message until next month.");
      return;
    }
    hush();
    setTalk("listening");
    ear.cap = {
      voice: byVoice, chunks: byVoice ? ear.recent.slice(-3) : [],
      startedAt: Date.now(), speechAt: 0, lastLoud: 0,
      draft: addMsg("me", byVoice ? "Listening, go ahead" : "Listening")
    };
    if (byVoice) { earChime(); }
  }

  function earCapture(f, rms) {
    var c = ear.cap, now = Date.now(), elapsed = now - c.startedAt;
    c.chunks.push(f);
    /* The first moments are skipped so the tone and the tail of the wake word do not count. */
    var loud = elapsed > 300 && rms > Math.max(460, ear.floor * 2.2);
    if (loud) { c.lastLoud = now; if (!c.speechAt) { c.speechAt = now; c.draft.textContent = "Listening, go ahead"; } }
    if (c.speechAt && now - c.lastLoud > 1400) { earEnd("pause"); }
    else if (!c.speechAt && elapsed > 6000) { earEnd("silent"); }
    else if (elapsed > 20000) { earEnd("limit"); }
  }

  function earEnd(reason) {
    var c = ear.cap;
    if (!c) { return; }
    ear.cap = null;
    ear.cool = Date.now() + 1500;
    if (window.CopilotWake) { window.CopilotWake.reset(); }
    if (c.draft && c.draft.parentNode) { c.draft.parentNode.removeChild(c.draft); }
    if (reason === "silent" || !c.speechAt) {
      setTalk("idle");
      if (!c.voice) { addMsg("note", "I did not hear anything. Tap Talk and try again."); }
      return;
    }
    setTalk("thinking");
    var pcm = new Int16Array(c.chunks.length * 1280);
    for (var i = 0; i < c.chunks.length; i++) {
      for (var j = 0; j < 1280; j++) { pcm[i * 1280 + j] = Math.max(-32768, Math.min(32767, Math.round(c.chunks[i][j]))); }
    }
    addUsage("stt", Math.ceil(pcm.length / 16000));
    transcribe(pcm).then(function (text) {
      text = String(text || "").replace(/^\s*(?:hey[\s,]+)?jarvis[\s,.!?]*/i, "").trim();
      if (!text) {
        setTalk("idle");
        if (!c.voice) { addMsg("note", "I could not make out the words. Tap Talk and try again."); }
        return;
      }
      ask(text.charAt(0).toUpperCase() + text.slice(1));
    }).catch(function (e) {
      setTalk("idle");
      addMsg("note", "Listening failed: " + clip(e && e.message, 160));
    });
  }

  /* Wake word. Runs only when switched on in Settings and nothing else is using the mic or speaker. */
  function pauseWake() {
    if (wakeRec && wakeOn) { try { wakeRec.abort(); } catch (e) { /* ignore */ } }
    wakeOn = false;
  }

  function resumeWake() {
    if (!settings.wake || !started) { return; }
    if (IS_IOS && !canRecord()) {
      if (!ear.complained) { ear.complained = true; addMsg("note", "Wake word needs the Google key. Add it in Settings."); }
      return;
    }
    if (useRecorder()) { setTimeout(earStart, 300); return; }
    if (!SR) { return; }
    setTimeout(function () {
      if (!settings.wake || wakeOn || speaking || talkState !== "idle" || document.visibilityState !== "visible") { return; }
      startWake();
    }, 500);
  }

  function startWake() {
    var word = String(settings.wakeword || "jarvis").toLowerCase().trim();
    if (!word) { return; }
    try { wakeRec = new SR(); } catch (e) { return; }
    wakeRec.lang = "en-US"; wakeRec.interimResults = false; wakeRec.continuous = true;
    var denied = false;
    var hit = null;   /* null until the wake word is heard, then the words that followed it */
    wakeRec.onresult = function (ev) {
      for (var i = ev.resultIndex; i < ev.results.length; i++) {
        if (!ev.results[i].isFinal) { continue; }
        var said = String(ev.results[i][0].transcript || "");
        var at = said.toLowerCase().indexOf(word);
        if (at === -1) { continue; }
        hit = said.slice(at + word.length).replace(/^[\s,.:!?]+/, "").trim();
        try { wakeRec.stop(); } catch (e) { /* ignore */ }
        return;
      }
    };
    wakeRec.onerror = function (ev) {
      if (ev.error === "not-allowed" || ev.error === "service-not-allowed") { denied = true; }
    };
    wakeRec.onend = function () {
      wakeOn = false;
      if (denied) {
        settings.wake = false;
        addMsg("note", "Wake word turned off: the microphone is not allowed for this page.");
        return;
      }
      if (hit === null) { resumeWake(); return; }
      var q = hit; hit = null;
      if (talkState !== "idle") { return; }
      /* Wake word plus a question: answer it. Wake word alone: open the mic. */
      if (q) { ask(q); } else { listenOnce(); }
    };
    try { wakeRec.start(); wakeOn = true; } catch (e) { wakeOn = false; }
  }

  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "hidden") { pauseWake(); earStop(); } else { resumeWake(); }
  });

  /* ------------------------------------------------------------------ */
  /* Dialogs                                                             */
  /* ------------------------------------------------------------------ */

  function openDialog(d) { if (typeof d.showModal === "function") { d.showModal(); } else { d.setAttribute("open", ""); } }
  function closeDialog(d) { if (typeof d.close === "function") { d.close(); } else { d.removeAttribute("open"); } }

  Array.prototype.forEach.call(document.querySelectorAll("[data-close]"), function (b) {
    b.addEventListener("click", function () {
      var d = b.closest ? b.closest("dialog") : null;
      if (d) { closeDialog(d); }
    });
  });

  $("open-route").addEventListener("click", function () {
    $("route-dest").value = "";
    $("route-tolls").checked = nav.avoid.tolls;
    $("route-highways").checked = nav.avoid.highways;
    openDialog($("dlg-route"));
  });
  $("route-form").addEventListener("submit", function (ev) {
    ev.preventDefault();
    var dest = $("route-dest").value.trim();
    var avoid = { tolls: $("route-tolls").checked, highways: $("route-highways").checked };
    closeDialog($("dlg-route"));
    if (!dest) { return; }
    addMsg("me", "Route to " + dest);
    startRoute(dest, avoid).then(function (summary) {
      addMsg("ai", "Route set. " + summary);
      speak("Route set. " + summary);
    }).catch(function (e) {
      addMsg("note", "Could not start the route here: " + clip(e && e.message, 160));
      offerMaps("route", dest, false);
    });
  });

  $("open-vehicle").addEventListener("click", function () { openDialog($("dlg-vehicle")); });

  function fillSettings() {
    $("set-key").value = settings.key;
    $("set-model").value = settings.model;
    $("set-name").value = settings.name;
    $("set-maps").value = settings.maps;
    $("set-voice").value = settings.voice;
    $("set-rate").value = settings.rate;
    $("set-alerts").value = settings.alerts;
    $("set-autoopen").checked = !!settings.autoopen;
    $("set-wake").checked = !!settings.wake;
    $("set-wakeword").value = settings.wakeword;
    /* On iPad the wake word is fixed: the on-device model knows "Hey Jarvis". */
    $("wakeword-field").hidden = IS_IOS;
    $("wake-title").textContent = IS_IOS ? "Listen for \"Hey Jarvis\"" : "Listen for a wake word";
    $("set-persona").value = settings.persona;
    $("set-gkey").value = settings.gkey;
    fillGoogleVoices(settings.gkey, settings.gvoice);
  }
  function readSettings() {
    settings.key = $("set-key").value.trim();
    settings.model = $("set-model").value || DEFAULTS.model;
    settings.name = $("set-name").value.trim();
    settings.maps = $("set-maps").value || "apple";
    settings.voice = $("set-voice").value || "";
    settings.rate = $("set-rate").value || "1";
    settings.alerts = $("set-alerts").value || "important";
    settings.autoopen = $("set-autoopen").checked;
    settings.wake = $("set-wake").checked;
    settings.wakeword = ($("set-wakeword").value.trim() || "jarvis").toLowerCase();
    settings.persona = $("set-persona").value || "standard";
    settings.gkey = $("set-gkey").value.trim();
    settings.gvoice = settings.gkey ? ($("set-gvoice").value || "") : "";
  }
  $("open-settings").addEventListener("click", function () { loadVoices(); fillSettings(); openDialog($("dlg-settings")); });
  $("set-gkey").addEventListener("change", function () {
    fillGoogleVoices($("set-gkey").value.trim(), $("set-gvoice").value);
  });
  $("settings-form").addEventListener("submit", function (ev) {
    ev.preventDefault();
    var oldKey = settings.gkey;
    readSettings();
    store.set("copilot.settings", settings);
    chip("chip-ai", settings.key ? "good" : "off");
    closeDialog($("dlg-settings"));
    /* A new or changed Google key needs a clean start so the map loads once, with that key. */
    if (settings.gkey !== oldKey && (map.obj || map.loading || map.failed || settings.gkey)) {
      if (started) { window.location.reload(); return; }
    }
    pauseWake();
    if (useEar()) { earContext(); } else { earStop(); }
    resumeWake();
  });
  $("test-voice").addEventListener("click", function () {
    unlockAudio();
    var note = $("gvoice-note");
    speak("Good evening. The roads are clear, and I have taken the liberty of checking the weather ahead.", null, {
      gkey: $("set-gkey").value.trim(),
      gvoice: $("set-gvoice").value || "",
      voice: $("set-voice").value || "",
      rate: $("set-rate").value || "1",
      onCloudError: function (why) { note.textContent = "That voice did not play, so the iPad voice was used. " + why; }
    });
  });
  $("wipe").addEventListener("click", function () {
    store.del("copilot.settings");
    store.del("copilot.alerts.seen");
    settings = Object.assign({}, DEFAULTS);
    seenAlerts = [];
    history = [];
    fillSettings();
    chip("chip-ai", "off");
  });

  /* ------------------------------------------------------------------ */
  /* Start                                                               */
  /* ------------------------------------------------------------------ */

  (function prepareStart() {
    var standalone = (window.navigator.standalone === true) ||
      (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches);
    var hints = [];
    if (!standalone) { hints.push("For full screen, add this page to the Home Screen and open it from the icon."); }
    if (!settings.key) { hints.push("Talking to Claude needs your API key. Add it in Settings after you start."); }
    if (hints.length) { $("start-hint").textContent = hints.join(" "); $("start-hint").hidden = false; }
    chip("chip-ai", settings.key ? "good" : "off");
    chip("chip-net", navigator.onLine ? "good" : "bad");
  })();

  $("start-go").addEventListener("click", function () {
    started = true;
    trip.started = Date.now();
    $("start").hidden = true;
    wake.wanted = true;
    holdScreen();
    unlockAudio();
    if (useEar()) { earContext(); }
    startLocation();
    loadMap();
    /* The first spoken line must come from a tap. This one unlocks every later alert. */
    var hour = new Date().getHours();
    var greeting = hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";
    speak(settings.persona === "butler" ? greeting + ", sir. Copilot is at your service." : "Copilot is on.");
    renderCluster();
  });

  window.__copilot = { version: VERSION };
})();

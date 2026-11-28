/* Copilot dashboard, v1.
   Everything runs on the device. The only outside calls are api.weather.gov
   (position, for forecast and alerts) and api.anthropic.com (what you say to Claude). */
(function () {
  "use strict";

  var $ = function (id) { return document.getElementById(id); };
  var VERSION = "1.2";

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
  function monthKey() { var d = new Date(); return d.getFullYear() + "-" + (d.getMonth() + 1); }
  function usage() {
    var u = store.get("copilot.usage", {});
    if (u.month !== monthKey()) { u = { month: monthKey(), chars: 0, maps: 0 }; }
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
          u.chars.toLocaleString("en-US") + " of 1,000,000 free voice characters, " + u.maps + " of 10,000 free map loads.";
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
      description: "Start driving directions in the Maps app to a specific address or named place.",
      input_schema: { type: "object", properties: { destination: { type: "string", description: "A full address or a place name with its city." } }, required: ["destination"] }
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
      maps_app: settings.maps === "google" ? "Google Maps" : "Apple Maps"
    };
    return [
      "You are Copilot, a voice assistant running on a dashboard mounted in a vehicle. The person talking to you is driving" + (settings.name ? " and goes by " + settings.name : "") + ".",
      "Your reply is read aloud by a speech synthesizer. Write plain spoken sentences only: no markdown, no lists, no symbols, no emoji, no URLs. Spell out anything a voice would stumble on.",
      "Keep answers short, normally one to three sentences. Lead with the answer. If more detail would help, give the short version and offer the rest.",
      "Never ask the driver to read, type or look at the screen for long. When a place or route is requested, call the matching tool instead of describing how to get there.",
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

  function runTool(name, input) {
    if (name === "find_nearby" && input && input.query) {
      var openedA = offerMaps("find", String(input.query), false);
      return openedA ? "Maps opened with results for " + input.query + "." : "A button to open Maps with results for " + input.query + " is now on the dashboard. The driver needs to tap it once.";
    }
    if (name === "route_to" && input && input.destination) {
      var openedB = offerMaps("route", String(input.destination), false);
      return openedB ? "Maps opened with directions to " + input.destination + "." : "A button to start directions to " + input.destination + " is now on the dashboard. The driver needs to tap it once.";
    }
    return "That action is not available.";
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
          working.push({
            role: "user",
            content: uses.map(function (u) { return { type: "tool_result", tool_use_id: u.id, content: runTool(u.name, u.input) }; })
          });
          return step();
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

  function listenOnce() {
    if (!SR) { addMsg("note", "This browser cannot listen. Type your message instead."); return; }
    hush();
    var wasWake = wakeOn;
    pauseWake();
    setTalk("listening");
    if (wasWake) { setTimeout(beginListen, 300); } else { beginListen(); }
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
        addMsg("note", "Microphone access is off. Allow it for this page in Settings, then try again.");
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

  /* Wake word. Runs only when switched on in Settings and nothing else is using the mic or speaker. */
  function pauseWake() {
    if (wakeRec && wakeOn) { try { wakeRec.abort(); } catch (e) { /* ignore */ } }
    wakeOn = false;
  }

  function resumeWake() {
    if (!settings.wake || !SR || !started) { return; }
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
    if (document.visibilityState === "hidden") { pauseWake(); } else { resumeWake(); }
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

  $("open-route").addEventListener("click", function () { $("route-dest").value = ""; openDialog($("dlg-route")); });
  $("route-form").addEventListener("submit", function (ev) {
    ev.preventDefault();
    var dest = $("route-dest").value.trim();
    closeDialog($("dlg-route"));
    if (dest) { offerMaps("route", dest, true); }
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

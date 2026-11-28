/**
 * Copilot calendar bridge.
 *
 * Runs inside your own Google account as an Apps Script web app.
 *   - Lets the Copilot dashboard read your upcoming calendar events. It only reads the calendar.
 *   - Every 5 minutes it checks events that have an address. If the car is parked, it works out the
 *     drive from where the car is and sends you a message when it is nearly time to leave and again
 *     when it is time. While the car is moving it stays quiet, because Copilot speaks instead.
 *
 * Set up once:
 *   1. script.google.com, New project, paste this file over the sample code, Save.
 *   2. Choose the function "setup" and press Run. Approve the permissions.
 *   3. Deploy, New deployment, type Web app. Execute as: Me. Who has access: Anyone. Deploy.
 *      Copy the Web app URL (it ends in /exec).
 *   4. On the iPad, open Copilot Settings and paste the URL under Calendar link. Copilot pairs
 *      with the bridge by itself. After that the bridge answers only that iPad.
 *
 * Moving to a new iPad, or the link leaked: run "unpair", then save Copilot Settings again.
 * To check messages reach you: run "testAlert".
 */

var MAX_DAYS = 31;
var MAX_EVENTS = 250;
var WINDOW_MIN = 180;        /* look this far ahead for events to time */
var HEADS_UP_MIN = 15;       /* first message this long before it is time to leave */
var BUFFER_MIN = 5;          /* parking and walking in */
var MOVING_FRESH_MIN = 4;    /* a moving report newer than this means you are driving */

function props_() { return PropertiesService.getScriptProperties(); }

function setup() {
  var p = props_();
  var name = CalendarApp.getDefaultCalendar().getName();
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === "watch") { ScriptApp.deleteTrigger(t); }
  });
  ScriptApp.newTrigger("watch").timeBased().everyMinutes(5).create();
  if (!p.getProperty("NOTIFY_TO")) { p.setProperty("NOTIFY_TO", Session.getEffectiveUser().getEmail()); }
  Logger.log("Ready. Calendar found: " + name);
  Logger.log("Leave alerts go to: " + p.getProperty("NOTIFY_TO"));
  Logger.log("Messages left today: " + MailApp.getRemainingDailyQuota());
  Logger.log(p.getProperty("PASSCODE") ? "Paired with a Copilot." : "Not paired yet. Deploy as a Web app, then paste the URL into Copilot Settings.");
}

function unpair() {
  props_().deleteProperty("PASSCODE");
  Logger.log("Unpaired. Save Copilot Settings again to pair.");
}

function testAlert() {
  notify_("Copilot test: leave alerts will arrive like this.");
  Logger.log("Sent to: " + props_().getProperty("NOTIFY_TO"));
}

function doGet() {
  return ContentService.createTextOutput("Copilot calendar bridge is running.");
}

function doPost(e) {
  var out;
  try {
    var req = JSON.parse((e && e.postData && e.postData.contents) || "{}");
    out = handle_(req);
  } catch (err) {
    out = { ok: false, error: String((err && err.message) || err) };
  }
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}

function handle_(req) {
  var p = props_();
  var pass = p.getProperty("PASSCODE");
  var given = String(req.pass || "");

  if (req.action === "pair") {
    if (!pass) {
      if (given.length < 32) { return { ok: false, error: "The pairing code is too short." }; }
      p.setProperty("PASSCODE", given);
      return { ok: true, paired: "new" };
    }
    return given === pass ? { ok: true, paired: "already" }
      : { ok: false, error: "This bridge is already paired with another device. Run unpair in the script, then save Settings again." };
  }
  if (!pass) { return { ok: false, error: "Not paired yet." }; }
  if (given !== pass) { return { ok: false, error: "Wrong pairing code." }; }

  if (req.action === "events") {
    return { ok: true, events: listEvents_(new Date(req.from), new Date(req.to)) };
  }
  if (req.action === "ping") {
    return { ok: true, calendars: shownCalendars_().map(function (c) { return c.getName(); }), notify: p.getProperty("NOTIFY_TO") || "" };
  }
  if (req.action === "here") {
    var lat = Number(req.lat), lon = Number(req.lon);
    if (!isFinite(lat) || !isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) { return { ok: false, error: "Bad position." }; }
    var prev = JSON.parse(p.getProperty("CAR") || "null");
    var moved = prev ? meters_(prev.lat, prev.lon, lat, lon) : 0;
    var moving = Number(req.speed) > 2 || (prev && Date.now() - prev.at < 5 * 60000 && moved > 150);
    p.setProperty("CAR", JSON.stringify({ lat: lat, lon: lon, at: Date.now(), moving: !!moving }));
    return { ok: true };
  }
  if (req.action === "config") {
    var to = String(req.notify || "").trim();
    if (to === "") { to = Session.getEffectiveUser().getEmail(); }
    if (to !== "off" && !/^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(to)) { return { ok: false, error: "That is not an address messages can be sent to." }; }
    p.setProperty("NOTIFY_TO", to);
    return { ok: true, notify: to };
  }
  if (req.action === "test") {
    notify_("Copilot test: leave alerts will arrive like this.");
    return { ok: true, notify: p.getProperty("NOTIFY_TO") || "" };
  }
  return { ok: false, error: "Unknown request." };
}

/* The calendars ticked in the left column of Google Calendar. */
function shownCalendars_() {
  return CalendarApp.getAllCalendars().filter(function (c) { return c.isSelected() && !c.isHidden(); });
}

function listEvents_(from, to) {
  if (isNaN(from.getTime()) || isNaN(to.getTime()) || to <= from) { throw new Error("Bad date range."); }
  var limit = new Date(from.getTime() + MAX_DAYS * 86400000);
  if (to > limit) { to = limit; }
  var seen = {}, list = [];
  shownCalendars_().forEach(function (cal) {
    cal.getEvents(from, to).forEach(function (ev) {
      if (ev.getMyStatus() === CalendarApp.GuestStatus.NO) { return; }
      var start = ev.getStartTime().getTime();
      var key = ev.getId() + ":" + start;
      if (seen[key]) { return; }
      seen[key] = true;
      list.push({
        id: key,
        title: ev.getTitle() || "Busy",
        start: start,
        end: ev.getEndTime().getTime(),
        allDay: ev.isAllDayEvent(),
        location: ev.getLocation() || "",
        calendar: cal.getName()
      });
    });
  });
  list.sort(function (a, b) { return a.start - b.start; });
  return list.slice(0, MAX_EVENTS);
}

/* ---------- Leave alerts while the car is parked ---------- */

function watch() {
  var p = props_();
  var to = p.getProperty("NOTIFY_TO");
  if (!to || to === "off") { return; }
  var car = JSON.parse(p.getProperty("CAR") || "null");
  if (!car) { return; }
  var now = Date.now();
  if (car.moving && now - car.at < MOVING_FRESH_MIN * 60000) { return; }

  var sent = JSON.parse(p.getProperty("SENT") || "{}");
  Object.keys(sent).forEach(function (k) { if (now - (sent[k].seen || 0) > 86400000) { delete sent[k]; } });

  listEvents_(new Date(now), new Date(now + WINDOW_MIN * 60000)).forEach(function (e) {
    if (e.allDay || e.start <= now || !drivable_(e.location)) { return; }
    var s = sent[e.id] || (sent[e.id] = {});
    s.seen = now;
    if (s.leave || s.dead) { return; }
    if (!s.sec || now >= (s.next || 0)) {
      var d = drive_(car, e.location);
      if (!d) { s.miss = (s.miss || 0) + 1; if (s.miss >= 3) { s.dead = true; } return; }
      s.sec = d.sec;
      s.there = d.m < 400;
      var slack = e.start - BUFFER_MIN * 60000 - d.sec * 1000 - now;
      s.next = now + Math.max(5 * 60000, Math.min(30 * 60000, slack / 2));
    }
    if (s.there) { return; }
    var mins = Math.round((e.start - BUFFER_MIN * 60000 - s.sec * 1000 - now) / 60000);
    var what = e.title + " at " + clock_(e.start);
    var drive = Math.max(1, Math.round(s.sec / 60)) + " min";
    if (mins <= 2) {
      s.leave = s.heads = true;
      var late = Math.round((now + s.sec * 1000 - e.start) / 60000);
      notify_(late > 0
        ? "Copilot: You are running late for " + what + ". The drive is " + drive + " from where the 4Runner is parked, so you would arrive about " + late + " min late. " + e.location
        : "Copilot: Time to leave for " + what + ". The drive is " + drive + " right now from where the 4Runner is parked. " + e.location);
    } else if (!s.heads && mins <= HEADS_UP_MIN + 2) {
      s.heads = true;
      notify_("Copilot: Leave in " + mins + " min for " + what + ". The drive is " + drive + " right now from where the 4Runner is parked. Leave by " +
        clock_(e.start - BUFFER_MIN * 60000 - s.sec * 1000) + ".");
    }
  });
  p.setProperty("SENT", JSON.stringify(sent));
}

function drive_(car, dest) {
  try {
    var d = Maps.newDirectionFinder()
      .setOrigin(car.lat, car.lon)
      .setDestination(dest)
      .setMode(Maps.DirectionFinder.Mode.DRIVING)
      .setDepart(new Date(Date.now() + 60000))
      .getDirections();
    var leg = d && d.routes && d.routes[0] && d.routes[0].legs && d.routes[0].legs[0];
    if (!leg) { return null; }
    return { sec: (leg.duration_in_traffic || leg.duration).value, m: leg.distance.value };
  } catch (err) {
    return null;
  }
}

function drivable_(where) {
  where = String(where || "").trim();
  if (where.length < 4) { return false; }
  return !/^https?:|zoom\.us|meet\.google|teams\.microsoft|webex|^(tbd|n\/a|online|virtual|phone|call)\b/i.test(where);
}

function clock_(ms) {
  return Utilities.formatDate(new Date(ms), CalendarApp.getDefaultCalendar().getTimeZone(), "h:mm a");
}

function meters_(lat1, lon1, lat2, lon2) {
  var r = Math.PI / 180, a = Math.sin((lat2 - lat1) * r / 2), b = Math.sin((lon2 - lon1) * r / 2);
  var h = a * a + Math.cos(lat1 * r) * Math.cos(lat2 * r) * b * b;
  return 2 * 6371000 * Math.asin(Math.sqrt(h));
}

function notify_(text) {
  var to = props_().getProperty("NOTIFY_TO");
  if (!to || to === "off") { return; }
  MailApp.sendEmail(to, "Copilot", text);
}

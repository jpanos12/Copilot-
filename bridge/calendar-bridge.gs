/**
 * Copilot calendar bridge.
 *
 * Runs inside your own Google account as an Apps Script web app.
 *   - Lets the Copilot dashboard read your upcoming calendar events, and add one when you ask it to.
 *   - Keeps Copilot's memory in a private sheet in your Drive called "Copilot Memory". Add rows
 *     yourself any time: places, people, notes and vehicle facts. Column A is the name, B the
 *     detail (the address for a place), C any notes.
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
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === "digest") { ScriptApp.deleteTrigger(t); }
  });
  ScriptApp.newTrigger("digest").timeBased().everyDays(1).atHour(18).create();
  Logger.log("Unread mail visible: " + GmailApp.getInboxUnreadCount());
  if (!p.getProperty("NOTIFY_TO")) { p.setProperty("NOTIFY_TO", Session.getEffectiveUser().getEmail()); }
  var book = memoryBook_();
  Logger.log("Ready. Calendar found: " + name);
  Logger.log("Memory sheet: " + book.getUrl());
  Logger.log("Leave alerts go to: " + p.getProperty("NOTIFY_TO"));
  Logger.log("Messages left today: " + MailApp.getRemainingDailyQuota());
  Logger.log(p.getProperty("PASSCODE") ? "Paired with a Copilot." : "Not paired yet. Deploy as a Web app, then paste the URL into Copilot Settings.");
}

function unpair() {
  props_().deleteProperty("PASSCODE");
  Logger.log("Unpaired. Save Copilot Settings again to pair.");
}

/* Run this to disconnect the relay on the Mac, for example before moving it to another computer. */
function unrelay() {
  var p = props_();
  ["RELAY_KEY", "JOBS", "FEED", "RELAY_SEEN"].forEach(function (k) { p.deleteProperty(k); });
  Logger.log("Relay disconnected.");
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

  /* The relay on the Mac. It pairs itself once with a key it makes up, and that key can only
     add texts and calls to the feed, pick up what Copilot asked it to do, and answer. */
  if (req.action === "relay_pair") {
    var nk = String(req.key || "");
    if (nk.length < 32) { return { ok: false, error: "The relay key is too short." }; }
    if (p.getProperty("RELAY_KEY") && p.getProperty("RELAY_KEY") !== nk) { return { ok: false, error: "A relay is already paired. Run unrelay in the script editor first." }; }
    p.setProperty("RELAY_KEY", nk);
    return { ok: true };
  }
  if (req.action === "relay_sync") {
    var rk = p.getProperty("RELAY_KEY");
    if (!rk || String(req.key || "") !== rk) { return { ok: false, error: "Wrong relay key." }; }
    var lock = LockService.getScriptLock();
    lock.waitLock(8000);
    try {
      var feed = JSON.parse(p.getProperty("FEED") || "[]");
      (Array.isArray(req.items) ? req.items : []).slice(0, 10).forEach(function (it) {
        feed.push({ id: Date.now() + ":" + Math.floor(Math.random() * 100000), at: Date.now(), kind: it.kind === "call" ? "call" : "text",
          from: String(it.from || "").slice(0, 60), text: String(it.text || "").slice(0, 400) });
      });
      p.setProperty("FEED", JSON.stringify(feed.slice(-20)));
      var jobs = JSON.parse(p.getProperty("JOBS") || "[]");
      (Array.isArray(req.answers) ? req.answers : []).slice(0, 5).forEach(function (a) {
        var id = String(a.id || "");
        if (!jobs.some(function (j) { return j.id === id; })) { return; }
        jobs = jobs.filter(function (j) { return j.id !== id; });
        p.setProperty("ANS_" + id, JSON.stringify(a.data === undefined ? null : a.data).slice(0, 8500));
      });
      jobs = jobs.filter(function (j) { return Date.now() - j.at < 120000; });
      p.setProperty("JOBS", JSON.stringify(jobs));
      p.setProperty("RELAY_SEEN", String(Date.now()));
      var out = { ok: true, jobs: jobs, active: Date.now() - Number(p.getProperty("COPILOT_SEEN") || 0) < 150000 };
      if (req.people) {   /* asked for now and then, because opening the sheet is slow */
        var ppl = memoryBook_().getSheetByName(MEMORY_TABS.people[0]), lastP = ppl.getLastRow();
        out.people = lastP > 1 ? ppl.getRange(2, 1, lastP - 1, 1).getDisplayValues().map(function (r) { return String(r[0]).trim(); }).filter(String) : [];
      }
      return out;
    } finally { lock.releaseLock(); }
  }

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
  if (req.action === "memory") {
    var book = memoryBook_(), tabs = {};
    Object.keys(MEMORY_TABS).forEach(function (key) {
      var sh = book.getSheetByName(MEMORY_TABS[key][0]);
      var last = sh ? sh.getLastRow() : 0;
      var from = last > 1 ? Math.max(2, last - MAX_MEMORY_ROWS + 1) : 2;
      /* Recorder rows are for reviewing a drive, not for the assistant's memory. */
      tabs[key] = last > 1 ? sh.getRange(from, 1, last - from + 1, key === "notes" ? 5 : 3).getDisplayValues()
        .filter(function (r) { return String(r[0]).trim() !== "" && !(key === "notes" && r[3] === "talk"); }) : [];
    });
    return { ok: true, tabs: tabs, url: book.getUrl() };
  }
  if (req.action === "remember" || req.action === "forget") {
    if (!MEMORY_TABS[req.tab]) { return { ok: false, error: "Unknown memory tab." }; }
    var name = String(req.name || "").trim();
    if (!name) { return { ok: false, error: "A name is needed." }; }
    var sheet = memoryBook_().getSheetByName(MEMORY_TABS[req.tab][0]);
    var rows = sheet.getLastRow() > 1 ? sheet.getRange(2, 1, sheet.getLastRow() - 1, 1).getDisplayValues() : [];
    var at = -1;
    rows.forEach(function (r, i) { if (String(r[0]).trim().toLowerCase() === name.toLowerCase()) { at = i + 2; } });
    if (req.action === "forget") {
      if (at === -1) { return { ok: false, error: "Nothing is saved under that name." }; }
      sheet.deleteRow(at);
      return { ok: true };
    }
    var values = [[safeCell_(name), safeCell_(req.detail), safeCell_(req.notes)]];
    if (at === -1) { sheet.appendRow(values[0]); } else { sheet.getRange(at, 1, 1, 3).setValues(values); }
    return { ok: true };
  }
  if (req.action === "add_event") {
    var start = new Date(Number(req.start)), end = new Date(Number(req.end));
    if (isNaN(start.getTime()) || isNaN(end.getTime()) || end <= start) { return { ok: false, error: "Bad event time." }; }
    var title = String(req.title || "").trim();
    if (!title) { return { ok: false, error: "A title is needed." }; }
    var made = CalendarApp.getDefaultCalendar().createEvent(title, start, end, req.location ? { location: String(req.location) } : {});
    return { ok: true, id: made.getId() };
  }
  if (req.action === "log") {
    var kind = String(req.type || "note").toLowerCase();
    if (LOG_TYPES.indexOf(kind) === -1) { return { ok: false, error: "Unknown log type." }; }
    var what = String(req.title || "").trim();
    if (!what) { return { ok: false, error: "A title is needed." }; }
    logSheet_().appendRow([safeCell_(what), safeCell_(req.text), safeCell_(req.extra), kind, stamp_(new Date())]);
    return { ok: true };
  }
  if (req.action === "log_done") {
    var sh2 = logSheet_(), last2 = sh2.getLastRow(), want = String(req.title || "").trim().toLowerCase();
    var rows2 = last2 > 1 ? sh2.getRange(2, 1, last2 - 1, 4).getDisplayValues() : [];
    for (var i2 = rows2.length - 1; i2 >= 0; i2--) {
      if (rows2[i2][3] === String(req.type) && String(rows2[i2][0]).trim().toLowerCase() === want) {
        sh2.getRange(i2 + 2, 4).setValue("done");
        return { ok: true };
      }
    }
    return { ok: false, error: "Nothing open under that name." };
  }
  if (req.action === "feed") {
    var since = Number(req.since) || 0;
    p.setProperty("COPILOT_SEEN", String(Date.now()));
    return { ok: true, relay: Number(p.getProperty("RELAY_SEEN") || 0),
      items: JSON.parse(p.getProperty("FEED") || "[]").filter(function (f) { return f.at > since; }) };
  }
  /* Something for the Mac to do: read a thread, send a text, fetch a page. Copilot asks, then collects the answer. */
  if (req.action === "job") {
    var kinds = ["thread", "send", "web", "find"], jk = String(req.kind || "");
    if (kinds.indexOf(jk) === -1) { return { ok: false, error: "Unknown job." }; }
    if (!p.getProperty("RELAY_KEY")) { return { ok: false, error: "The Mac relay is not connected." }; }
    var lock2 = LockService.getScriptLock();
    lock2.waitLock(8000);
    try {
      var list = JSON.parse(p.getProperty("JOBS") || "[]").filter(function (j) { return Date.now() - j.at < 120000; });
      var jid = Utilities.getUuid().slice(0, 8);
      list.push({ id: jid, at: Date.now(), kind: jk, who: String(req.who || "").slice(0, 80), text: String(req.text || "").slice(0, 1000), url: String(req.url || "").slice(0, 500) });
      p.setProperty("JOBS", JSON.stringify(list.slice(-8)));
      p.setProperty("COPILOT_SEEN", String(Date.now()));
      return { ok: true, id: jid };
    } finally { lock2.releaseLock(); }
  }
  if (req.action === "job_result") {
    var key3 = "ANS_" + String(req.id || "").replace(/[^\w-]/g, "");
    var got = p.getProperty(key3);
    if (got === null) { return { ok: true, ready: false }; }
    p.deleteProperty(key3);
    return { ok: true, ready: true, data: JSON.parse(got) };
  }
  if (req.action === "send_note") {
    /* Only to an address that is already written in the People tab. */
    var addr = String(req.to || "").trim().toLowerCase(), note = String(req.text || "").trim();
    if (!/^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(addr)) { return { ok: false, error: "That is not an email address." }; }
    if (!note) { return { ok: false, error: "There is nothing to send." }; }
    var ppl = memoryBook_().getSheetByName(MEMORY_TABS.people[0]), lastP = ppl.getLastRow();
    var known = lastP > 1 && ppl.getRange(2, 1, lastP - 1, 3).getDisplayValues().some(function (r) { return r.join(" ").toLowerCase().indexOf(addr) !== -1; });
    if (!known) { return { ok: false, error: "That address is not in the People tab." }; }
    var subj = String(req.subject || "A note from the road").slice(0, 120), opts = {};
    var rws = (Array.isArray(req.rows) ? req.rows : []).slice(0, 8).filter(function (r) { return Array.isArray(r) && r.length === 2; })
      .map(function (r) { return [String(r[0]).slice(0, 40), String(r[1]).slice(0, 200)]; });
    if (rws.length) { opts.htmlBody = mailHtml_(subj, note.slice(0, 1000), rws, null, String(req.footer || "").slice(0, 160)); }
    GmailApp.sendEmail(addr, subj, note.slice(0, 1000) + (rws.length ? "\n\n" + rws.map(function (r) { return r[0] + ": " + r[1]; }).join("\n") : ""), opts);
    return { ok: true };
  }
  if (req.action === "rsvp") {
    var found = findEvent_(String(req.id || ""));
    if (!found) { return { ok: false, error: "That event was not found." }; }
    var map = { yes: CalendarApp.GuestStatus.YES, no: CalendarApp.GuestStatus.NO, maybe: CalendarApp.GuestStatus.MAYBE };
    if (!map[req.answer]) { return { ok: false, error: "Answer yes, no or maybe." }; }
    found.setMyStatus(map[req.answer]);
    return { ok: true };
  }
  if (req.action === "mail") {
    return { ok: true, mail: listMail_() };
  }
  /* A search of the mailbox for one fact, such as an address someone sent. Street addresses found in a thread are pulled out. */
  if (req.action === "mail_find") {
    var mq = String(req.q || "").replace(/[\r\n]+/g, " ").trim().slice(0, 200);
    if (!mq) { return { ok: false, error: "Nothing to search for." }; }
    var addrRe = /\b\d{1,6}\s+(?!(?:min|minute|hour|hr|day|week|month|year|time|people|more|of|to|in|at|on|the|a|an|for|and|or|is|was|are|way|pm|am|percent|dollar|buck|mile|block|star|other|different|new|big|little|good|bad|point|lb|pound|oz|ft|feet|inch|piece|kid|guy|girl|car|game|thing|second|sec|night|bed|bedroom|bath|unit|floor|door)s?\b)(?:[NSEW]\.?\s+)?(?:[A-Za-z0-9'.-]+\s+){1,3}(?:st|street|ave|avenue|rd|road|blvd|boulevard|dr|drive|ln|lane|ct|court|pl|place|pkwy|parkway|hwy|highway|ter|terrace|cir|circle|trl|trail)\b\.?(?:[,\s]+[A-Za-z .]{2,30},?\s+[A-Z]{2}(?:\s+\d{5})?)?/gi;
    return { ok: true, mail: GmailApp.search(mq, 0, 6).map(function (t) {
      var ms = t.getMessages(), last = ms[ms.length - 1], hits = [];
      ms.slice(-6).forEach(function (m) {
        (String(m.getPlainBody() || "").replace(/\s+/g, " ").match(addrRe) || []).forEach(function (h) { h = h.trim(); if (hits.length < 4 && hits.indexOf(h) === -1) { hits.push(h); } });
      });
      return { id: t.getId(), from: last.getFrom(), subject: t.getFirstMessageSubject() || "(no subject)", when: last.getDate().getTime(),
        hits: hits, snippet: String(last.getPlainBody() || "").replace(/\s+/g, " ").slice(0, 400) };
    }) };
  }
  if (req.action === "mail_read") {
    var th = GmailApp.getThreadById(String(req.id || ""));
    if (!th) { return { ok: false, error: "That email was not found." }; }
    var msgs = th.getMessages(), m = msgs[msgs.length - 1];
    if (req.mark) { th.markRead(); }
    return { ok: true, from: m.getFrom(), subject: th.getFirstMessageSubject(), when: m.getDate().getTime(),
      body: String(m.getPlainBody() || "").replace(/\n{3,}/g, "\n\n").slice(0, 3500), count: msgs.length };
  }
  if (req.action === "mail_reply" || req.action === "mail_draft") {
    var th2 = GmailApp.getThreadById(String(req.id || ""));
    var text = String(req.text || "").trim();
    if (!th2) { return { ok: false, error: "That email was not found." }; }
    if (!text) { return { ok: false, error: "There is nothing to send." }; }
    if (req.action === "mail_draft") { th2.createDraftReply(text.slice(0, 5000)); return { ok: true, draft: true }; }
    th2.reply(text.slice(0, 5000));
    th2.markRead();
    return { ok: true, sent: true };
  }
  if (req.action === "tell_guests") {
    var ev2 = findEvent_(String(req.id || "")), msg = String(req.text || "").trim();
    if (!ev2) { return { ok: false, error: "That event was not found." }; }
    if (!msg) { return { ok: false, error: "There is nothing to send." }; }
    var me = Session.getEffectiveUser().getEmail().toLowerCase();
    var to2 = guests_(ev2).map(function (g) { return g.email; }).filter(function (a) { return a.toLowerCase() !== me; });
    if (!to2.length) { return { ok: false, error: "That event has no other guests to tell." }; }
    GmailApp.sendEmail(to2.slice(0, 20).join(","), ev2.getTitle() || "Our meeting", msg.slice(0, 2000), { htmlBody: mailHtml_(ev2.getTitle() || "Our meeting", msg.slice(0, 2000), null, null, "") });
    return { ok: true, told: to2.length };
  }
  if (req.action === "brief") {
    var ev3 = findEvent_(String(req.id || ""));
    if (!ev3) { return { ok: false, error: "That event was not found." }; }
    var me3 = Session.getEffectiveUser().getEmail().toLowerCase();
    var who = guests_(ev3).filter(function (g) { return g.email.toLowerCase() !== me3; }).slice(0, 4);
    return { ok: true, title: ev3.getTitle(), desc: plain_(ev3.getDescription(), 1500), guests: who.map(function (g) {
      var threads = [];
      try {
        threads = GmailApp.search("from:" + g.email + " newer_than:45d", 0, 3).map(function (t) {
          var ms = t.getMessages(), lastMsg = ms[ms.length - 1];
          return { subject: t.getFirstMessageSubject(), when: lastMsg.getDate().getTime(), snippet: String(lastMsg.getPlainBody() || "").replace(/\s+/g, " ").slice(0, 260) };
        });
      } catch (err) { threads = []; }
      return { name: g.name, email: g.email, recent: threads };
    }) };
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

/* ---------- Memory sheet ---------- */

var MAX_MEMORY_ROWS = 1000;
var MEMORY_TABS = {
  places: ["Places", ["Name", "Address", "Notes"]],
  people: ["People", ["Name", "Who they are", "Notes"]],
  notes: ["Notes", ["Topic", "Detail", "Notes"]],
  vehicle: ["Vehicle", ["Fact", "Value", "Notes"]]
};

function memoryBook_() {
  var p = props_(), book = null, id = p.getProperty("MEMORY_ID");
  if (id) { try { book = SpreadsheetApp.openById(id); } catch (err) { book = null; } }
  if (!book) {
    book = SpreadsheetApp.create("Copilot Memory");
    p.setProperty("MEMORY_ID", book.getId());
  }
  Object.keys(MEMORY_TABS).forEach(function (key) {
    var def = MEMORY_TABS[key];
    if (book.getSheetByName(def[0])) { return; }
    var sh = book.insertSheet(def[0]);
    sh.getRange(1, 1, 1, 3).setValues([def[1]]).setFontWeight("bold");
    sh.setFrozenRows(1);
    sh.setColumnWidths(1, 3, 280);
    if (key === "vehicle") {
      sh.getRange(2, 1, 4, 3).setValues([
        ["Model", "2022 Toyota 4Runner", ""],
        ["Fuel tank", "23 gallons", "Edit if yours differs"],
        ["Fuel economy", "About 17 mpg combined, 16 city, 19 highway", "EPA figures. Edit to your real number"],
        ["Fuel type", "Regular 87", ""]
      ]);
    }
  });
  var blank = book.getSheetByName("Sheet1");
  if (blank && book.getSheets().length > 1) { book.deleteSheet(blank); }
  return book;
}

/* Text only: nothing typed by voice is ever run as a formula. */
function safeCell_(v) {
  v = String(v == null ? "" : v).slice(0, 500);
  return /^[=+\-@]/.test(v) ? "'" + v : v;
}

/* The calendars ticked in the left column of Google Calendar. */
function shownCalendars_() {
  return CalendarApp.getAllCalendars().filter(function (c) { return c.isSelected() && !c.isHidden(); });
}

function listEvents_(from, to) {
  if (isNaN(from.getTime()) || isNaN(to.getTime()) || to <= from) { throw new Error("Bad date range."); }
  var limit = new Date(from.getTime() + MAX_DAYS * 86400000);
  if (to > limit) { to = limit; }
  var seen = {}, list = [], meet = meetLinks_(from, to);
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
        calendar: cal.getName(),
        desc: plain_(ev.getDescription(), 1500),
        status: String(ev.getMyStatus() || ""),
        guests: guests_(ev).slice(0, 10),
        link: meet[String(ev.getId())] || ""
      });
    });
  });
  list.sort(function (a, b) { return a.start - b.start; });
  return list.slice(0, MAX_EVENTS);
}

function plain_(html, max) {
  return String(html || "").replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|li)>/gi, "\n").replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/[ \t]+/g, " ").trim().slice(0, max);
}

function guests_(ev) {
  var list = [];
  try {
    ev.getGuestList(true).forEach(function (g) { list.push({ name: g.getName() || "", email: g.getEmail() || "" }); });
  } catch (err) { /* some calendars hide guests */ }
  return list.filter(function (g) { return g.email; });
}

/* Google Meet links are not in the event text, so they are read from the calendar service.
   Best effort: if it is refused, events simply come back without one. */
function meetLinks_(from, to) {
  var out = {};
  try {
    var cache = CacheService.getScriptCache(), key = "meet:" + Math.floor(from.getTime() / 300000) + ":" + Math.floor(to.getTime() / 300000);
    var hit = cache.get(key);
    if (hit) { return JSON.parse(hit); }
    var url = "https://www.googleapis.com/calendar/v3/calendars/primary/events?singleEvents=true&maxResults=100" +
      "&fields=items(iCalUID,hangoutLink)&timeMin=" + encodeURIComponent(from.toISOString()) + "&timeMax=" + encodeURIComponent(to.toISOString());
    var res = UrlFetchApp.fetch(url, { headers: { Authorization: "Bearer " + ScriptApp.getOAuthToken() }, muteHttpExceptions: true });
    if (res.getResponseCode() === 200) {
      (JSON.parse(res.getContentText()).items || []).forEach(function (it) { if (it.hangoutLink) { out[it.iCalUID] = it.hangoutLink; } });
      cache.put(key, JSON.stringify(out), 300);
    }
  } catch (err) { /* no Meet links this time */ }
  return out;
}

/* Finds one event again from the id Copilot was given: the calendar's id, a colon, the start time. */
function findEvent_(key) {
  var cut = key.lastIndexOf(":"), start = Number(key.slice(cut + 1)), id = key.slice(0, cut), hit = null;
  if (cut < 1 || !isFinite(start)) { return null; }
  shownCalendars_().forEach(function (cal) {
    if (hit) { return; }
    cal.getEvents(new Date(start - 60000), new Date(start + 60000)).forEach(function (ev) {
      if (!hit && ev.getId() === id && ev.getStartTime().getTime() === start) { hit = ev; }
    });
  });
  return hit;
}

/* ---------- The log: one hidden tab for everything Copilot captures ---------- */

var LOG_TYPES = ["note", "call", "task", "reminder", "trip", "parking", "talk", "routine"];

function stamp_(d) { return Utilities.formatDate(d, Session.getScriptTimeZone(), "yyyy-MM-dd HH:mm"); }

function logSheet_() {
  var sh = memoryBook_().getSheetByName(MEMORY_TABS.notes[0]);
  if (String(sh.getRange(1, 4).getValue()) !== "Type") {
    sh.getRange(1, 4, 1, 2).setValues([["Type", "When"]]).setFontWeight("bold");
  }
  if (!props_().getProperty("LOG_HIDDEN")) {
    try { sh.hideSheet(); } catch (err) { /* stays visible */ }
    props_().setProperty("LOG_HIDDEN", "1");
  }
  return sh;
}

/* ---------- Mail ---------- */

function listMail_() {
  return GmailApp.search("in:inbox is:unread newer_than:1d", 0, 15).map(function (t) {
    var ms = t.getMessages(), m = ms[ms.length - 1];
    return {
      id: t.getId(), from: m.getFrom(), subject: t.getFirstMessageSubject() || "(no subject)", when: m.getDate().getTime(),
      important: t.isImportant(), snippet: String(m.getPlainBody() || "").replace(/\s+/g, " ").slice(0, 200)
    };
  });
}

/* ---------- The evening email: everything captured today ---------- */

/* One clean layout for every email Copilot sends. Plain tables and inline styles, so it reads the same in any mail app. */
function esc_(v) { return String(v == null ? "" : v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }
function mailHtml_(title, intro, rows, sections, footer) {
  var h = '<div style="font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Helvetica,Arial,sans-serif;max-width:560px;margin:0 auto;font-size:15px;line-height:1.5">';
  h += '<h1 style="font-size:20px;font-weight:600;margin:0 0 12px">' + esc_(title) + '</h1>';
  if (intro) { h += '<p style="margin:0 0 14px">' + esc_(intro) + '</p>'; }
  if (rows && rows.length) {
    h += '<table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;margin:0 0 16px">' + rows.map(function (r) {
      return '<tr><td style="padding:7px 12px 7px 0;color:#6b6b6b;width:34%;vertical-align:top;border-bottom:1px solid #e6e6e6">' + esc_(r[0]) +
        '</td><td style="padding:7px 0;vertical-align:top;border-bottom:1px solid #e6e6e6">' + esc_(r[1]) + '</td></tr>';
    }).join("") + '</table>';
  }
  (sections || []).forEach(function (sec) {
    h += '<h2 style="font-size:15px;font-weight:600;margin:18px 0 6px">' + esc_(sec.name) + '</h2><ul style="margin:0;padding-left:20px">' + sec.items.map(function (it) {
      return '<li style="margin:0 0 7px">' + esc_(it.main) + (it.sub ? '<br><span style="color:#6b6b6b">' + esc_(it.sub) + '</span>' : '') + '</li>';
    }).join("") + '</ul>';
  });
  if (footer) { h += '<p style="margin:18px 0 0;padding-top:10px;border-top:1px solid #e6e6e6;color:#8a8a8a;font-size:13px">' + esc_(footer) + '</p>'; }
  return h + '</div>';
}

function digest() {
  if (props_().getProperty("NOTIFY_TO") === "off") { return; }
  var sh = logSheet_(), last = sh.getLastRow();
  if (last < 2) { return; }
  var now = new Date(), today = stamp_(now).slice(0, 10);
  var names = { trip: "Drives", call: "Calls", task: "To do", note: "Notes", reminder: "Reminders still open", parking: "Parked" };
  var groups = {}, tot = { mi: 0, min: 0, gal: 0, n: 0 };
  sh.getRange(2, 1, last - 1, 5).getDisplayValues().forEach(function (r) {
    var open = r[3] === "reminder";
    if (!names[r[3]] || (!open && String(r[4]).slice(0, 10) !== today)) { return; }
    var item = { main: r[0] + (r[1] ? (r[3] === "trip" ? " · " : ": ") + r[1] : ""), sub: r[2] };
    if (r[3] === "trip") {
      var m = String(r[1]).match(/([\d.]+)\s*mi,\s*(\d+)\s*min/), g = String(r[2]).match(/About ([\d.]+) gal/);
      if (m) { tot.mi += Number(m[1]); tot.min += Number(m[2]); tot.n++; }
      if (g) { tot.gal += Number(g[1]); }
    }
    (groups[r[3]] = groups[r[3]] || []).push(item);
  });
  var sections = Object.keys(names).filter(function (k) { return groups[k]; }).map(function (k) { return { name: names[k], items: groups[k] }; });
  if (!sections.length) { return; }
  var rows = [], price = 0, mpg = 0;
  try {
    var veh = memoryBook_().getSheetByName(MEMORY_TABS.vehicle[0]), lastV = veh ? veh.getLastRow() : 0;
    (lastV > 1 ? veh.getRange(2, 1, lastV - 1, 2).getDisplayValues() : []).forEach(function (r) {
      var n = String(r[1]).replace(/,/g, "").match(/(\d+(?:\.\d+)?)/);
      if (n && /gas price|fuel price|price per gallon/i.test(r[0])) { price = Number(n[1]); }
      if (n && /economy|mpg/i.test(r[0])) { mpg = Number(n[1]); }
    });
  } catch (err) { /* the summary still goes out without a price */ }
  if (tot.n) {
    rows.push(["Driven", tot.mi.toFixed(1) + " miles in " + tot.n + (tot.n === 1 ? " drive" : " drives")]);
    rows.push(["Time on the road", tot.min + " minutes"]);
    if (tot.gal) { rows.push(["Fuel, estimated", tot.gal.toFixed(2) + " gallons" + (price ? ", about $" + (tot.gal * price).toFixed(2) : "")]); }
  }
  var foot = tot.gal ? "Fuel is estimated from miles driven at " + (mpg || 17) + " mpg" + (price ? " and $" + price.toFixed(2) + " a gallon." : ". Add a Gas price row to the Vehicle tab to see the cost.") : "";
  var title = "Copilot daily summary: " + Utilities.formatDate(now, Session.getScriptTimeZone(), "EEEE, MMMM d");
  var plain = rows.map(function (r) { return r[0] + ": " + r[1]; }).join("\n") + (rows.length ? "\n\n" : "") + sections.map(function (sec) {
    return sec.name + "\n" + sec.items.map(function (it) { return "- " + it.main + (it.sub ? " (" + it.sub + ")" : ""); }).join("\n");
  }).join("\n\n") + (foot ? "\n\n" + foot : "");
  /* Always to your own inbox: it is too long for a text message address. */
  MailApp.sendEmail(Session.getEffectiveUser().getEmail(), title, plain, { htmlBody: mailHtml_(title, "", rows, sections, foot) });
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

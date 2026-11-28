/**
 * Copilot calendar bridge.
 *
 * Runs inside your own Google account as an Apps Script web app. It lets the Copilot dashboard
 * read your upcoming calendar events. It only reads. It answers nobody without the passcode.
 *
 * Set up once:
 *   1. script.google.com, New project, paste this file over the sample code, Save.
 *   2. Choose the function "setup" and press Run. Approve the calendar permission.
 *      The passcode shows in the Execution log. Copy it.
 *   3. Deploy, New deployment, type Web app. Execute as: Me. Who has access: Anyone. Deploy.
 *      Copy the Web app URL (it ends in /exec).
 *   4. On the iPad, open Copilot Settings and paste the URL and the passcode under Calendar.
 *
 * To lock out a lost passcode: run "newPasscode", then update Copilot Settings.
 */

var MAX_DAYS = 31;
var MAX_EVENTS = 250;

function setup() {
  var props = PropertiesService.getScriptProperties();
  var pass = props.getProperty("PASSCODE");
  if (!pass) {
    pass = (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, "").slice(0, 40);
    props.setProperty("PASSCODE", pass);
  }
  var name = CalendarApp.getDefaultCalendar().getName();
  Logger.log("Calendar found: " + name);
  Logger.log("Copilot passcode: " + pass);
}

function newPasscode() {
  PropertiesService.getScriptProperties().deleteProperty("PASSCODE");
  setup();
}

function doGet() {
  return ContentService.createTextOutput("Copilot calendar bridge is running.");
}

function doPost(e) {
  var out;
  try {
    var req = JSON.parse((e && e.postData && e.postData.contents) || "{}");
    var pass = PropertiesService.getScriptProperties().getProperty("PASSCODE");
    if (!pass || String(req.pass || "") !== pass) {
      out = { ok: false, error: "Wrong passcode." };
    } else if (req.action === "events") {
      out = { ok: true, events: listEvents_(new Date(req.from), new Date(req.to)) };
    } else if (req.action === "ping") {
      out = { ok: true, calendars: shownCalendars_().map(function (c) { return c.getName(); }) };
    } else {
      out = { ok: false, error: "Unknown request." };
    }
  } catch (err) {
    out = { ok: false, error: String((err && err.message) || err) };
  }
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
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

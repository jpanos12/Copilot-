# Copilot

In-car dashboard for a dash-mounted iPad: speed and heading, local weather with spoken alerts, one-tap handoff to Maps, and a voice line to Claude.

- `index.html`, `app.css`, `app.js`: the dashboard
- `check.html`: device readiness check

No keys, sign-ins, or personal data are stored in this repository. The API key is entered on the device and kept in that browser only.

## Wake word

On iPad, "Hey Jarvis" is heard on the device by the files in `wake/`. See `wake/NOTICE.md` for their licenses (personal, non-commercial use).

## Calendar

`bridge/calendar-bridge.gs` is a small Google Apps Script you run in your own Google account. It lets Copilot read your upcoming events for the agenda and time-to-leave alerts. Setup steps are at the top of that file. The link and passcode are stored on the iPad only.

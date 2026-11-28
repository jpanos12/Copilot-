# Copilot

In-car dashboard for a dash-mounted iPad: speed and heading, local weather with spoken alerts, one-tap handoff to Maps, and a voice line to Claude.

- `index.html`, `app.css`, `app.js`: the dashboard
- `check.html`: device readiness check

No keys, sign-ins, or personal data are stored in this repository. The API key is entered on the device and kept in that browser only.

## Screen

The map fills the screen. A strip along the top and one along the bottom carry the time, weather, next event, speed and the buttons. Parked, cards for weather, calendar and the truck sit on the left; once moving they tuck away. Places, stops, the day, the conversation and settings open in a panel on the right, which leaves the turn card and the route in view. The look is cyan by day and dim amber at night, switched by the sun, the button in the top strip, or by voice.

Fonts in `fonts/` are Barlow and Chakra Petch, under the SIL Open Font License. See `fonts/NOTICE.md`.

## The day

Three minutes before anything on today's calendar, Copilot gives a heads-up and drops a card with a Join, Dial in or Call button. After a call it asks what to keep. Unread email is announced by sender and read on request. Replies and messages to event guests are read back and need a spoken yes before they go, and that check is done in code. Everything captured goes to the Notes tab of the memory sheet, which the bridge hides, and is emailed each evening.

## The truck's books

Drives are logged by themselves when the truck parks. Copilot also remembers the parked spot, counts fuel range and the odometer by miles driven, warns of Chicago speed and red-light cameras from the city's public lists, and learns how long regular drives usually take. Texts and finished calls can be sent in by a Shortcut on the phone using a relay key that can add to the feed and read nothing. Split screen runs through Shortcuts named "Copilot Split Messages" (and Mail, Zoom, Chrome, Safari, Calendar) and "Copilot Full".

## Wake word

On iPad, "Hey Jarvis" is heard on the device by the files in `wake/`. See `wake/NOTICE.md` for their licenses (personal, non-commercial use).

## Calendar

`bridge/calendar-bridge.gs` is a small Google Apps Script you run in your own Google account. It lets Copilot read your upcoming events for the agenda and time-to-leave alerts. Setup steps are at the top of that file. The link and passcode are stored on the iPad only.

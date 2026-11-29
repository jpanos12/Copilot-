# Copilot

In-car dashboard for a dash-mounted iPad: speed and heading, local weather with spoken alerts, one-tap handoff to Maps, and a voice line to Claude.

- `index.html`, `app.css`, `app.js`: the dashboard
- `check.html`: device readiness check

No keys, sign-ins, or personal data are stored in this repository. The API key is entered on the device and kept in that browser only.

## Screen

The map fills the screen. A strip along the top and one along the bottom carry the time, weather, next event, speed and the buttons. Parked, cards for weather, calendar and the truck sit on the left; once moving they tuck away. Places, stops, the day, the conversation and settings open in a panel on the right, which leaves the turn card and the route in view. The look is cyan by day and dim amber at night, switched by the sun, the button in the top strip, or by voice. While following the truck, the camera is redrawn every frame from a position predicted between GPS fixes, and on a route the truck is held to the road. If the iPad drops frames, the color wash lifts while moving and returns when parked.

Fonts in `fonts/` are Barlow and Chakra Petch, under the SIL Open Font License. See `fonts/NOTICE.md`.

## The day

Three minutes before anything on today's calendar, Copilot gives a heads-up and drops a card with a Join, Dial in or Call button. After a call it asks what to keep. Unread email is announced by sender and read on request. Replies and messages to event guests are read back and need a spoken yes before they go, and that check is done in code. Everything captured goes to the Notes tab of the memory sheet, which the bridge hides, and is emailed each evening.

## The truck's books

A drive is logged by itself once the truck has sat for five minutes, the route's destination is reached, or the iPad is closed after parking. Shorter stops stay inside the same drive, the drive in progress is saved as it goes, and a finished drive waits on the iPad until the sheet has it. Copilot also remembers the parked spot, counts fuel range and the odometer by miles driven, warns of Chicago speed and red-light cameras from the city's public lists, and learns how long regular drives usually take. A drive recorder files how the system behaved in the hidden log (type `talk`): the microphone in use, frame rate, how long each step of a turn took, what was heard, and each line spoken without being asked. A small relay on the Mac (`relay/relay.py`, standard library only) reports texts from people in the People tab and finished calls, and carries out three requests from Copilot: read a conversation, send a text after a spoken yes, and fetch a web page for the side panel. A fourth request, find, searches contact cards and messages for one fact such as an address, and the bridge does the same in Gmail; Copilot's `lookup` tool uses both before asking the driver. `parking_check` reads Chicago's open records for the block the truck is on (permit zone, winter overnight ban, two-inch snow route). It pairs itself with a key it makes up, and that key can only add to the feed and answer requests.

## Wake word

On iPad, "Hey Jarvis" is heard on the device by the files in `wake/`. See `wake/NOTICE.md` for their licenses (personal, non-commercial use).

## Calendar

`bridge/calendar-bridge.gs` is a small Google Apps Script you run in your own Google account. It lets Copilot read your upcoming events for the agenda and time-to-leave alerts. Setup steps are at the top of that file. The link and passcode are stored on the iPad only.

## Music and apps row

Spotify plays inside Copilot through the Web Playback SDK, because the Spotify app silences a web app's microphone on iPadOS. While music plays the microphone runs with the voice filter off and a fixed gain, and the music lowers (never pauses) whenever Copilot listens or speaks. The `music` tool lets Jarvis play, pause, skip, or play something by name. Sign-in is done once on `spotify-test.html`; the token stays in this device's storage. The app buttons are plain links that open the real apps, which iPadOS places beside Copilot once each window has been placed there by hand.

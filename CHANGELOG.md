# Changelog

## 1.3.1 and plugin 1.0.6 (2026-12-25)
- **Fix: a face using the CGM plugin stayed at NO_APP / OPEN APP until it was restarted.** With a NO_APP answer the plugin left out `next_wake`, the face forgot the rhythm and then dropped every request of the watch, because the (empty) answers were recent. At night those requests are the only thing that wakes the suspended phone app. Now every request of the watch runs the plugin and is passed on to the source once (property `ask_<time>`), and `next_wake` also comes without a reading.
- **Fix: no way out without a known rhythm** (plugin and direct iPump-mini source): a watch that never got a wake schedule only asked every 3 min and could miss every window. The phone now sends a made-up wake, which starts the search of the watch.
- A schedule or reading that got lost on the way to the watch is sent again with its next request.
- Log lines for the developer connection (`pebble logs`).
- `test/night.test.js`: library and plugin together, with a suspended phone app, outages, shifted rhythm and lost messages.

## 1.3.0 (2026-12-24)
- **Any plugin value in a complication:** `js/fields.js` subscribes to the chosen sources and cuts the text to the slot (segment fonts, numbers with as many digits as fit, times, on/off, series at the current time), `c/fields.{h,c}` keeps it on the watch (gone after an hour without confirmation), `web/plugin-fields.js` is the picker for the settings page.
- **Glucose from other plugins:** source `plugin` falls back to `glucose/reading` (Pebblescout) when nothing serves `health/glucose`: `reading_time`, its trend words and a delta in mmol/L are understood. The face needs the `ReadGlucose` permission for it.
- Tests: `test/fields.test.js`, `test/foreign-plugin/` with `scripts/fields_suite.sh` (emulator).

## Plugin 1.0.4 (2026-12-24)
- **Fix: iPump-mini readings missing for hours.** The Pebble app polls a plugin at a fixed interval and ignores `validUntilMs`. With 60 s, a divisor of the 5 min between pump updates, all polls could fall outside the ~25 s in which iPump-mini is reachable; after 15 min the plugin reported *Open iPump-mini* and dropped the value. It now polls every 20 s, and only makes a request when a reading can be there.
- **Same fetch planning as the watch faces** (`js/cgm.js`): wake schedule, search after a missed window, fallback and NO_APP rules, learned Nightscout upload lag; 1-minute sensors are detected.
- New property `next_wake`, so a face can have the plugin asked right at the wake.
- `test/plugin.poll.test.js`: hours of polling against a sleeping app for every phase of the two rhythms.

## 1.2.0 (unreleased)
- **Plugin 1.0.3 – it never got a reading in the Pebble app:** the app gives plugins no timers (`setTimeout is not available to plugins`), and the request timeout used `setTimeout`. Timers are now only used where they exist; otherwise the app's own limits apply (20 s per request). The PC tests now run the plugin under the app's lockdown (the blocked globals from its `JsEngine`), which the emulator does not have.
- **Local Nightscout servers (Juggluco, xDrip+) – [#1](https://github.com/sgitaize/pebble-cgm/issues/1):** a URL without a scheme now gets `http://` for local addresses (`127.0.0.1:17580`, `localhost`, LAN, `.local`) instead of `https://`, which Juggluco's plain-HTTP server can't answer. A pasted API path (`/api/v1/entries.json`, `/sgv.json`) is cut back to the base. Requests ask for `units=mg`.
- **Fix delta from Juggluco:** its `bgdelta` is mg/dL with two decimals (`"3.00"`) even in mmol mode; it was taken for mmol/L and multiplied by 18. The delta's unit now follows the reading's unit. Plugin and `js/cgm.js`.
- **Plugin 1.0.2:** the settings page checks the permission each server needs (*Local network* for the phone/LAN, *Internet* for a site) and explains HTTP 401/403 (token/API secret). The source is now called *Nightscout / Other*, with a hint for Juggluco/xDrip+ on the phone. Tests against `test/juggluco_mock.js`, a server reproducing Juggluco's `/pebble` from its source; emulator run with `MOCK=juggluco scripts/plugin_suite.sh`.
- **CGM plugin** (`plugin/`): serves `health/glucose` (Nightscout / iPump-mini, fallback) to every plugin-ready watch face or app. Settings page in the Pebble app. PC tests `test/plugin.test.js`, emulator test `scripts/plugin_suite.sh`.
- **Source `plugin`** in `js/cgm.js`: reads `health/glucose` from any installed plugin via `Pebble.subscribeToSource` (optional `pluginUuid`). Watch faces then need `manifestVersion` 2 with `usesPermissions` (Internet, LocalNetwork, Location for weather) – the default with SDK 4.44.
- **Fix NO_APP after a pause:** time without requests (watch disconnected, Pebble app or JS suspended) no longer counts towards the 15 min; NO_APP also needs 3 misses in a row. Before, the first normal miss after such a pause showed OPEN APP and cleared the value. Same fix in the plugin.

## 1.1.0 (2026-10-18)
Fixes the watch occasionally stopping to update or drifting out of the iPump-mini rhythm until the face was restarted.
- **AppMessage queue** `require('./cgm').outbox(name)`: an unanswered `sendAppMessage` (phone app suspended mid-send) counts as failed after 10 s instead of blocking the queue for good; checked by a timer and on every send, since JS timers may be throttled. Retries, coalescing by key (`bg`, `wake`), max. 16 queued. Use it for all messages of the face.
- **Search after a missed wake window** (JS and watch): when the app's rhythm has shifted, one request every 15 s for one interval + 1 min until a response brings the new schedule; repeated after 30 min while the app stays unreachable. Before, every request kept hitting the old window and the schedule was never re-learned.
- **One request at a time**: watch requests while one is pending (< 20 s) are skipped; answers of requests superseded by a newer success are ignored.
- `start()` re-sends the stored wake schedule, so a restarted face has its wake timer right away.
- `cgm_send_request(key)` (C): the "request BG" message retries while the outbox is busy instead of being dropped.
- PC tests: `test/run.sh` (JS simulation with fake clock, C wake timer simulation).

## 1.0.0 (2026-10-15)
- First release: Nightscout and iPump-mini sources, wake schedule, fallback with flag, watch-driven wake timer, last value storage, status codes incl. NO_APP, cloud icon. Extracted from CasioCGM 2.4.5.
- With a known wake schedule the Nightscout fallback starts 45 s after a missed iPump-mini window (instead of 6 min).
- `scripts/cgm_suite.sh`: emulator regression suite (Nightscout, sleeping iPump-mini, restart, fallback); used by CasioCGM 2.5.0, Nightscout-supercgm 2.7 and 91 Dub CGM 1.2.0.

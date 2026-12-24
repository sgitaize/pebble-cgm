# CGM plugin

A Pebble plugin (Pebble app 2.0+, SDK 4.44+): your current glucose from Nightscout or the iPump-mini iPhone app, for **every** watch face or app that reads `health/glucose`.

- Set it up once on its settings page (data source, Nightscout URL/token, iPump-mini server, fallback, unit).
- **Local Nightscout servers** on the phone work too, e.g. **Juggluco** (Settings → Web server) or **xDrip+**: enter `127.0.0.1:17580` as Nightscout URL (the API secret, if set, as token) and allow **Local network** for the plugin in the Pebble app. Addresses on the phone or LAN need the *Local network* permission, Nightscout sites *Internet*; the settings page says which one is missing.
- Runs only on the phone; the Pebble app polls it every 60 s while something is subscribed. `validUntilMs` says when the next reading is due.

## Reading it from a watch face (PebbleKit JS)
```js
Pebble.subscribeToSource({
  category: 'health', item: 'glucose',
  onData: function (env) { var p = env.instances[0].properties; /* p.glucose.numericValue.value … */ },
  onError: function (err) { /* PLUGIN_UNAVAILABLE: not installed */ }
});
```
Or use `js/cgm.js` with `source: 'plugin'` – it maps the reading to the same `onReading` as the built-in sources.

| Property | Shapes | Content |
|---|---|---|
| `glucose` | numericValue (mg/dL, 40–400), shortText, longText | value; texts in the chosen unit |
| `delta` | numericValue (mg/dL), shortText | change since the last reading |
| `trend` | shortText (`^^ ^ / -> \ v vv`), longText (Nightscout direction) | |
| `summary` | shortText, longText | e.g. `142 / +3` – for complication faces |
| `time` | timestamp (Unix s), shortText (`HH:MM`) | reading time |
| `status` | shortText | `OK`, `OLD`, `NO_DATA`, `NO_CONN`, `NO_APP`, `NO_URL` |
| `fallback` | boolean | value came from the Nightscout fallback |
| `next_wake` | timestamp, numericValue (interval, s) | iPump-mini only: when the next reading can be fetched |

Without a reading only `name`, `status`, `glucose.shortText` (`---`) and `summary` are set.

## Build, test, publish
```sh
cd plugin && pebble build                 # build/plugin.pbw (script + settings page, no watch binary)
node ../test/plugin.test.js               # PC tests with a fake host (incl. a Juggluco-format server)
../scripts/plugin_suite.sh <face-repo> …  # emulator: plugin + a face using source "plugin"
MOCK=juggluco ../scripts/plugin_suite.sh …  # same against test/juggluco_mock.js on 127.0.0.1:17580
pebble login && pebble publish            # first run creates the store listing (category, description)
```

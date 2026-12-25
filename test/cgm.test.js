// Simulation tests for js/cgm.js with a fake clock: node test/cgm.test.js
'use strict';
var path = require('path');
var assert = require('assert');

// ── Fake clock, timers, localStorage, Pebble, XMLHttpRequest ─────────────────
var now = Date.UTC(2026, 9, 18, 12, 0, 0), timers = [], timerSeq = 0;
function setup() {
  timers = []; timerSeq = 0;
  global.Date.now = function () { return now; };
  global.setTimeout = function (fn, ms) { var id = ++timerSeq; timers.push({ id: id, at: now + (ms || 0), fn: fn }); return id; };
  global.clearTimeout = function (id) { timers = timers.filter(function (t) { return t.id !== id; }); };
  var store = {};
  global.localStorage = { getItem: function (k) { return k in store ? store[k] : null; }, setItem: function (k, v) { store[k] = String(v); } };
  global.console = { log: function () { if (process.env.VERBOSE) process.stdout.write(new Date(now).toISOString().slice(11, 19) + ' ' + [].join.call(arguments, ' ') + '\n'); } };
}
function advance(ms) {
  var end = now + ms;
  for (;;) {
    timers.sort(function (a, b) { return a.at - b.at || a.id - b.id; });
    var t = timers[0];
    if (!t || t.at > end) break;
    timers.shift();
    now = Math.max(now, t.at);
    t.fn();
  }
  now = end;
}

// Mock iPump-mini server: awake for `window` s after each wake (every `interval` s from
// `phase`); requests while asleep are refused immediately. `announced` shifts the
// nextWake it reports (simulates a schedule that no longer matches).
function ompServer(o) {
  var srv = { hits: 0, okHits: 0 };
  srv.awake = function () { var t = (now / 1000 - o.phase) % o.interval; if (t < 0) t += o.interval; return t < o.window; };
  srv.handle = function (req) {
    srv.hits++;
    if (!srv.awake()) { setTimeout(function () { req.onerror && req.onerror(); }, 50); return; }
    srv.okHits++;
    var lastWake = Math.floor((now / 1000 - o.phase) / o.interval) * o.interval + o.phase;
    var body = { status: [{ now: now }], bgs: [{ sgv: '120', bgdelta: '1', direction: 'Flat', datetime: lastWake * 1000 }],
                 ompSync: { lastWake: lastWake * 1000, nextWake: (lastWake + o.interval + (o.shift || 0)) * 1000, intervalSec: o.interval, windowSec: o.window } };
    setTimeout(function () { req.status = 200; req.responseText = JSON.stringify(body); req.onload(); }, 100);
  };
  return srv;
}
var server = null;
global.XMLHttpRequest = function () {};
XMLHttpRequest.prototype.open = function (m, url) { this.url = url; };
XMLHttpRequest.prototype.abort = function () {};
XMLHttpRequest.prototype.send = function () { server.handle(this); };

function load() {
  var p = path.join(__dirname, '..', 'js', 'cgm.js');
  delete require.cache[p];
  return require(p);
}

// ── Tests ────────────────────────────────────────────────────────────────────
var tests = {};

tests['outbox: lost callback does not block the queue'] = function () {
  setup();
  var sent = [], mode = 'lose';
  global.Pebble = { sendAppMessage: function (msg, ok, fail) {
    sent.push(msg.n);
    if (mode === 'lose') { mode = 'ack'; return; }   // first send never calls back
    setTimeout(ok, 200);
  } };
  var box = load().outbox('t');
  var acked = [];
  box.send({ n: 1 }, 'one', { ok: function () { acked.push(1); } });
  box.send({ n: 2 }, 'two', { ok: function () { acked.push(2); } });
  advance(15000);
  assert.deepStrictEqual(acked, [1, 2], 'both delivered after the ack timeout');
  assert.strictEqual(box.size(), 0);
};

tests['outbox: lost callback with throttled timers, next send() recovers'] = function () {
  setup();
  var sent = [], first = true;
  global.Pebble = { sendAppMessage: function (msg, ok) { sent.push(msg.n); if (first) { first = false; return; } ok(); } };
  var box = load().outbox('t');
  box.send({ n: 1 }, 'one');
  timers = [];            // timers never fire (throttled JS)
  now += 30000;
  box.send({ n: 2 }, 'two');
  assert.deepStrictEqual(sent, [1, 1, 2]);
  assert.strictEqual(box.size(), 0);
};

tests['outbox: same key replaces queued message'] = function () {
  setup();
  var sent = [];
  global.Pebble = { sendAppMessage: function (msg, ok) { sent.push(msg.n); setTimeout(ok, 500); } };
  var box = load().outbox('t');
  box.send({ n: 1 }, 'bg', { key: 'bg' });   // in flight
  box.send({ n: 2 }, 'bg', { key: 'bg' });   // queued
  box.send({ n: 3 }, 'bg', { key: 'bg' });   // replaces 2
  box.send({ n: 9 }, 'wake', { key: 'wake' });
  advance(5000);
  assert.deepStrictEqual(sent, [1, 3, 9]);
};

tests['outbox: NACK retried, then dropped after 3 tries'] = function () {
  setup();
  var sent = [];
  global.Pebble = { sendAppMessage: function (msg, ok, fail) { sent.push(msg.n); setTimeout(msg.n === 1 ? fail : ok, 100); } };
  var box = load().outbox('t');
  box.send({ n: 1 }, 'bad');
  box.send({ n: 2 }, 'good');
  advance(10000);
  assert.deepStrictEqual(sent, [1, 1, 1, 2]);
};

function ompCgm(readings, schedules) {
  global.Pebble = { sendAppMessage: function () {} };
  return load()({
    name: 't',
    settings: function () { return { source: 'ipumpmini', ompUrl: 'http://127.0.0.1:17580', sensorMin: 5, sync: true, manualMin: 5 }; },
    onReading: function (r) { readings.push(now); },
    onStatus: function () {},
    onWakeSchedule: function (n, i) { schedules.push(n); }
  });
}

tests['ipump-mini: follows the wake schedule'] = function () {
  setup();
  server = ompServer({ phase: 7, interval: 300, window: 25 });
  var readings = [], schedules = [];
  var cgm = ompCgm(readings, schedules);
  now = (Math.floor(now / 300000) * 300 + 7 + 5) * 1000;   // inside a window
  cgm.start();
  advance(30 * 60000);
  assert.ok(readings.length >= 6, 'one reading per wake, got ' + readings.length);
  assert.ok(server.hits <= readings.length * 2 + 2, 'no polling between wakes: ' + server.hits + ' hits');
};

tests['ipump-mini: shifted rhythm is found again by the search'] = function () {
  setup();
  // The stored schedule says wakes at :07, the app actually wakes 120 s later.
  server = ompServer({ phase: 127, interval: 300, window: 25 });
  var readings = [], schedules = [];
  var base = Math.floor(now / 300000) * 300;
  localStorage.setItem('t_ompsync', JSON.stringify({ next: (base + 307) * 1000, interval: 300000, window: 25000 }));
  var cgm = ompCgm(readings, schedules);
  now = (base + 200) * 1000;   // app asleep
  cgm.start();
  advance(12 * 60000);
  assert.ok(readings.length >= 1, 'search finds the shifted window');
  var first = readings[0];
  advance(20 * 60000);
  assert.ok(readings.length >= 5, 'back in rhythm, got ' + readings.length);
  assert.ok(first - (base + 200) * 1000 <= 7 * 60000, 'found within one interval + 1 min');
};

tests['ipump-mini: duplicate watch requests while pending are skipped'] = function () {
  setup();
  var pending = [];
  server = { handle: function (req) { pending.push(req); } };   // never answers
  var cgm = ompCgm([], []);
  cgm.start();
  cgm.fetchNow(); cgm.fetchNow();
  assert.strictEqual(pending.length, 1);
  now += 21000;
  cgm.fetchNow();
  assert.strictEqual(pending.length, 2, 'a request older than 20 s does not block');
};

tests['ipump-mini: start() re-sends the stored schedule'] = function () {
  setup();
  server = { handle: function () {} };
  var base = Math.floor(now / 300000) * 300;
  localStorage.setItem('t_ompsync', JSON.stringify({ next: (base - 900) * 1000, interval: 300000, window: 25000 }));
  var schedules = [];
  ompCgm([], schedules).start();
  assert.strictEqual(schedules.length, 1);
  assert.ok(schedules[0] * 1000 + 25000 >= now, 'extrapolated to the current/next wake');
};

function statusCgm(statuses) {
  global.Pebble = { sendAppMessage: function () {} };
  return load()({
    name: 't',
    settings: function () { return { source: 'ipumpmini', ompUrl: 'http://127.0.0.1:17580', sensorMin: 5, sync: true, manualMin: 5 }; },
    onReading: function () { statuses.push('OK'); },
    onStatus: function (c) { statuses.push(c); }
  });
}

tests['ipump-mini: no NO_APP after a pause without requests (disconnect, suspended JS)'] = function () {
  setup();
  var srv = ompServer({ phase: Math.floor(now / 1000) + 10, interval: 300, window: 25 });
  server = srv;
  var statuses = [], cgm = statusCgm(statuses);
  cgm.start();
  advance(10 * 60000);
  assert.ok(statuses.indexOf('OK') >= 0);
  srv.awake = function () { return false; };   // a window is missed (normal now and then) …
  advance(5 * 60000);
  timers = [];                 // … then JS suspended / watch disconnected: nothing runs for 25 min
  advance(25 * 60000);         // the first request after the pause misses too (app asleep)
  cgm.fetchNow();
  advance(2 * 60000);
  assert.strictEqual(statuses.indexOf('NO_APP'), -1, statuses.join(','));
};

tests['ipump-mini: NO_APP after 15 min of real misses'] = function () {
  setup();
  var srv = ompServer({ phase: Math.floor(now / 1000) + 10, interval: 300, window: 25 });
  server = srv;
  var statuses = [], cgm = statusCgm(statuses);
  cgm.start();
  advance(6 * 60000);
  srv.awake = function () { return false; };   // app closed
  advance(14 * 60000);
  assert.strictEqual(statuses.indexOf('NO_APP'), -1, 'not before 15 min');
  advance(8 * 60000);   // the first miss is at the next wake window, ~4 min after it closed
  assert.ok(statuses.indexOf('NO_APP') >= 0, statuses.slice(-5).join(','));
};

function pluginCgm(seen, settings) {
  var subs = [];
  global.Pebble = { sendAppMessage: function () {},
    subscribeToSource: function (cfg) { subs.push(cfg); return { unsubscribe: function () { cfg.gone = true; } }; } };
  var cgm = load()({
    name: 't',
    settings: function () { return settings || { source: 'plugin', sensorMin: 5 }; },
    onReading: function (r) { seen.push(r); },
    onStatus: function (c) { seen.push(c); }
  });
  cgm.subs = subs;
  return cgm;
}

tests['plugin: health/glucose readings reach onReading'] = function () {
  setup();
  var seen = [], cgm = pluginCgm(seen);
  cgm.start();
  assert.strictEqual(cgm.subs.length, 1);
  assert.strictEqual(cgm.subs[0].category + '/' + cgm.subs[0].item, 'health/glucose');
  var ts = Math.floor(now / 1000) - 120;
  cgm.subs[0].onData({ instances: [{ instanceId: 'current', properties: {
    glucose: { numericValue: { value: 142, unit: 'mg/dL' }, shortText: { text: '142' } },
    delta: { numericValue: { value: -4 } }, trend: { longText: { text: 'FortyFiveDown' } },
    time: { timestamp: { value: ts } }, status: { shortText: { text: 'OK' } }, fallback: { boolean: { value: true } } } }] });
  var r = seen[0];
  assert.strictEqual(r.sgvMgdl, 142); assert.strictEqual(r.deltaMgdl, -4);
  assert.strictEqual(r.direction, 'FortyFiveDown'); assert.strictEqual(r.ageMin, 2);
  assert.strictEqual(r.fallback, true); assert.strictEqual(r.stale, false);
  cgm.subs[0].onData({ instances: [{ instanceId: 'current', properties: { status: { shortText: { text: 'NO_APP' } } } }] });
  assert.strictEqual(seen[1], 'NO_APP');
};

tests['plugin: missing plugin = NO_URL, subscribes again after 5 min'] = function () {
  setup();
  var seen = [], cgm = pluginCgm(seen);
  cgm.start();
  cgm.subs[0].onError({ code: 'PLUGIN_UNAVAILABLE', message: 'No plugin' });
  assert.deepStrictEqual(seen, [], 'other glucose source is tried first');
  assert.strictEqual(cgm.subs[1].category + '/' + cgm.subs[1].item, 'glucose/reading');
  cgm.subs[1].onError({ code: 'PLUGIN_UNAVAILABLE', message: 'No plugin' });
  assert.deepStrictEqual(seen, ['NO_URL']);
  advance(5 * 60000 + 1000);
  assert.strictEqual(cgm.subs.length, 3);
  assert.strictEqual(cgm.subs[2].category, 'health');
  assert.ok(cgm.subs[0].gone, 'old subscription ended');
};

tests['plugin: Pebblescout format (glucose/reading, mmol, reading_time, trend words)'] = function () {
  setup();
  var seen = [], cgm = pluginCgm(seen);
  cgm.start();
  cgm.subs[0].onError({ code: 'PLUGIN_UNAVAILABLE' });
  var ts = Math.floor(now / 1000) - 180;
  cgm.subs[1].onData({ instances: [{ instanceId: 'x', properties: {
    glucose: { numericValue: { value: 7.9, unit: 'mmol/L' } }, delta: { numericValue: { value: -0.2, unit: 'mmol/L' } },
    trend: { shortText: { text: 'Down' }, longText: { text: 'Falling slowly' } }, reading_time: { timestamp: { value: ts } } } }] });
  var r = seen[0];
  assert.strictEqual(r.sgvMgdl, 142); assert.ok(Math.abs(r.deltaMgdl + 3.6) < 0.01);
  assert.strictEqual(r.direction, 'FortyFiveDown'); assert.strictEqual(r.ageMin, 3);
  cgm.subs[1].onData({ instances: [{ instanceId: 'x', properties: { reading_time: { timestamp: { value: ts } } } }] });
  assert.strictEqual(seen[1], 'NO_DATA');
};

tests['plugin: every request of the watch asks the plugin at once'] = function () {
  setup();
  var cgm = pluginCgm([]);
  cgm.start();
  cgm.fetchNow();
  assert.strictEqual(cgm.subs.length, 2);
  assert.ok(cgm.subs[0].gone);
  assert.ok(cgm.subs[1].properties.some(function (p) { return /^ask_\d+$/.test(p); }), 'marked for the CGM plugin');
  advance(1000); cgm.fetchNow();
  assert.strictEqual(cgm.subs.length, 2, 'not twice within 4 s');
};

tests['plugin: iPump-mini wake times reach the watch, same reading is sent once'] = function () {
  setup();
  var seen = [], wakes = [], subs = [];
  global.Pebble = { subscribeToSource: function (c) { subs.push(c); return { unsubscribe: function () { c.gone = true; } }; } };
  var cgm = load()({ name: 't', settings: function () { return { source: 'plugin', sensorMin: 5 }; },
    onReading: function (r) { seen.push(r); }, onStatus: function (c) { seen.push(c); },
    onWakeSchedule: function (n, i) { wakes.push([n, i]); } });
  cgm.start();
  var ts = Math.floor(now / 1000) - 10, next = ts + 300;
  function data() { subs[subs.length - 1].onData({ instances: [{ properties: { glucose: { numericValue: { value: 142, unit: 'mg/dL' } },
    time: { timestamp: { value: ts } }, next_wake: { timestamp: { value: next }, numericValue: { value: 300, unit: 's' } } } }] }); }
  data();
  assert.deepStrictEqual(wakes, [[next, 300]]);
  for (var i = 0; i < 10; i++) { advance(20000); data(); }
  assert.strictEqual(seen.length, 1, 'no repeated messages'); assert.strictEqual(wakes.length, 1);
  advance(95000);                                   // past the wake: own timer
  assert.strictEqual(subs.length, 2); assert.ok(subs[0].gone);
  advance(6000); cgm.fetchNow();                    // request of the watch
  assert.strictEqual(subs.length, 3);
  ts += 300; next += 300; data();
  assert.strictEqual(seen.length, 2); assert.strictEqual(wakes.length, 2);
  cgm.stop();
};

tests['plugin: other sources do not subscribe'] = function () {
  setup();
  server = { handle: function () {} };
  var cgm = pluginCgm([], { source: 'nightscout', nsUrl: 'https://ns.example', sensorMin: 5 });
  cgm.start();
  assert.strictEqual(cgm.subs.length, 0);
};

// ── Issue #1: Juggluco / local Nightscout-compatible servers ─────────────────
var juggluco = require('./juggluco_mock.js');
function nsCgm(seen, nsUrl, nsToken) {
  return load()({
    name: 't',
    settings: function () { return { source: 'nightscout', nsUrl: nsUrl, nsToken: nsToken || '', sensorMin: 5 }; },
    onReading: function (r) { seen.push(r); },
    onStatus: function (c) { seen.push(c); }
  });
}
function jugglucoServer(o) {
  var srv = { urls: [] };
  srv.handle = function (req) {
    srv.urls.push(req.url);
    var mmol = /units=mmol/.test(req.url) || (o.mmol && !/units=/.test(req.url));
    var body = juggluco.pebbleBody({ mmol: mmol, now: now, readings: o.readings });
    setTimeout(function () { req.status = 200; req.responseText = body; req.onload(); }, 50);
  };
  return srv;
}

tests['nightscout: Juggluco at 127.0.0.1:17580 without http:// (issue #1)'] = function () {
  setup();
  server = jugglucoServer({ readings: [{ mgdl: 142, perMin: 0.6, agoSec: 120 }] });
  var seen = [], cgm = nsCgm(seen, '127.0.0.1:17580');
  cgm.start();
  advance(1000);
  cgm.stop && cgm.stop();
  assert.strictEqual(server.urls[0], 'http://127.0.0.1:17580/pebble?units=mg');
  assert.strictEqual(seen[0].sgvMgdl, 142);
  assert.strictEqual(seen[0].deltaMgdl, 3);                 // "3.00" mg/dL, was read as mmol (54)
  assert.strictEqual(seen[0].direction, 'Flat');
  assert.strictEqual(seen[0].ageMin, 2);
};

tests['nightscout: Juggluco set to mmol/L still gives mg/dL and the right delta'] = function () {
  setup();
  server = jugglucoServer({ mmol: true, readings: [{ mgdl: 180, perMin: -2.4, agoSec: 60 }] });
  var seen = [], cgm = nsCgm(seen, 'localhost:17580', 'secret');
  cgm.start();
  advance(1000);
  cgm.stop && cgm.stop();
  assert.strictEqual(server.urls[0], 'http://localhost:17580/pebble?units=mg&token=secret');
  assert.strictEqual(seen[0].sgvMgdl, 180);
  assert.strictEqual(seen[0].deltaMgdl, -12);
  assert.strictEqual(seen[0].direction, 'DoubleDown');
};

tests['pebbleUrl: schemes, pasted API paths, token'] = function () {
  var u = load().pebbleUrl;
  assert.strictEqual(u('my.ns.site', 't k'), 'https://my.ns.site/pebble?units=mg&token=t%20k');
  assert.strictEqual(u('http://127.0.0.1:17580/api/v1/entries/sgv.json?count=1'), 'http://127.0.0.1:17580/pebble?units=mg&count=1');
  assert.strictEqual(u('https://ns.example/pebble/'), 'https://ns.example/pebble?units=mg');
  assert.strictEqual(u('10.0.0.2:17580'), 'http://10.0.0.2:17580/pebble?units=mg');
  assert.strictEqual(u('172.32.0.1'), 'https://172.32.0.1/pebble?units=mg');
  assert.strictEqual(u('abc'), null);
  var local = load().isLocalHost;
  ['localhost', '127.0.0.1', '192.168.1.2', '172.16.0.1', '169.254.1.1', '100.64.0.1', 'pi.local', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1']
    .forEach(function (h) { assert.ok(local(h), h); });
  ['example.com', '8.8.8.8', '172.32.0.1', '2001:db8::1', '127.1'].forEach(function (h) { assert.ok(!local(h), h); });
};

var failed = 0;
Object.keys(tests).forEach(function (name) {
  try { tests[name](); process.stdout.write('ok   ' + name + '\n'); }
  catch (e) { failed++; process.stdout.write('FAIL ' + name + '\n     ' + e.message + '\n'); }
});
process.exit(failed ? 1 : 0);

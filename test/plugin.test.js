// Tests for the CGM plugin script (plugin/src/plugin/index.js) with a fake host: node test/plugin.test.js
'use strict';
var fs = require('fs');
var path = require('path');
var vm = require('vm');
var assert = require('assert');

var SCRIPT = fs.readFileSync(path.join(__dirname, '..', 'plugin', 'src', 'plugin', 'index.js'), 'utf8');
var NOW = Date.now();

// One host per test: a fresh script run per request, as the Pebble app does, sharing localStorage.
function host(routes) {
  var store = {}, refreshed = [];
  var h = { store: store, refreshed: refreshed, logs: [] };
  function run() {
    var handlers = {};
    var ctx = {
      console: { log: function (m) { h.logs.push(m); } },
      setTimeout: setTimeout, clearTimeout: clearTimeout, Promise: Promise, Date: Date,
      localStorage: { getItem: function (k) { return k in store ? store[k] : null; },
                      setItem: function (k, v) { store[k] = String(v); }, removeItem: function (k) { delete store[k]; } },
      fetch: function (url) {
        h.lastUrl = url;
        var route = Object.keys(routes).filter(function (k) { return url.indexOf(k) === 0; })[0];
        if (!route) return Promise.reject(new TypeError('fetch failed'));
        var body = routes[route];
        if (body === 'hang') return new Promise(function () {});
        return Promise.resolve({ ok: true, status: 200, json: function () { return Promise.resolve(body); } });
      },
      Pebble: {
        registerSourceHandler: function (fn) { handlers.source = fn; },
        registerConfigHandler: function (fn) { handlers.config = fn; },
        refreshSources: function (keys) { refreshed.push(keys.join(',')); }
      }
    };
    vm.runInNewContext(SCRIPT, ctx);
    return handlers;
  }
  h.read = function () {
    return new Promise(function (resolve) {
      run().source({ category: 'health', item: 'glucose' }, { data: resolve, error: function (c) { resolve({ error: c }); } });
    });
  };
  h.config = function (message) {
    return new Promise(function (resolve) { run().config(message, resolve); });
  };
  return h;
}

function ns(sgv, delta, direction, agoSec) {
  return { status: [{ now: NOW }], bgs: [{ sgv: String(sgv), bgdelta: String(delta), direction: direction,
                                         datetime: NOW - agoSec * 1000 }] };
}
function props(envelope) { return envelope.instances[0].properties; }

var tests = {};

tests['Nightscout reading becomes health/glucose'] = async function () {
  var h = host({ 'https://ns.example/pebble': ns(142, 3, 'FortyFiveUp', 120) });
  await h.config({ type: 'save', settings: { nsUrl: 'ns.example', nsToken: 'abc' } });
  assert.ok(h.lastUrl.indexOf('https://ns.example/pebble?token=abc') === 0, h.lastUrl);
  var env = await h.read(), p = props(env);
  assert.strictEqual(p.glucose.shortText.text, '142');
  assert.strictEqual(p.glucose.numericValue.value, 142);
  assert.strictEqual(p.delta.shortText.text, '+3');
  assert.strictEqual(p.trend.longText.text, 'FortyFiveUp');
  assert.strictEqual(p.summary.shortText.text, '142 / +3');
  assert.strictEqual(p.status.shortText.text, 'OK');
  assert.strictEqual(p.time.timestamp.value, Math.floor((NOW - 120000) / 1000));
  // next reading due ~3 min 45 s from now
  assert.ok(env.validUntilMs > Date.now() + 200000 && env.validUntilMs < Date.now() + 240000, env.validUntilMs - Date.now());
  assert.deepStrictEqual(h.refreshed, ['health/glucose']);
};

tests['mmol texts, mg/dL numbers'] = async function () {
  var h = host({ 'https://ns.example/pebble': ns(144, -9, 'SingleDown', 60) });
  await h.config({ type: 'save', settings: { nsUrl: 'https://ns.example/', units: 'mmol' } });
  var p = props(await h.read());
  assert.strictEqual(p.glucose.shortText.text, '8.0');
  assert.strictEqual(p.glucose.longText.text, '8.0 mmol/L');
  assert.strictEqual(p.glucose.numericValue.value, 144);
  assert.strictEqual(p.delta.shortText.text, '-0.5');
};

tests['no URL: NO_URL without a value'] = async function () {
  var p = props(await host({}).read());
  assert.strictEqual(p.status.shortText.text, 'NO_URL');
  assert.strictEqual(p.glucose.numericValue, undefined);
};

tests['iPump-mini asleep: last value stays, NO_APP after 15 min'] = async function () {
  var routes = { 'http://127.0.0.1:17580/pebble': ns(120, 1, 'Flat', 30) };
  var h = host(routes);
  await h.config({ type: 'save', settings: { source: 'ipumpmini' } });
  assert.strictEqual(props(await h.read()).glucose.shortText.text, '120');
  delete routes['http://127.0.0.1:17580/pebble'];
  var p = props(await h.read());
  assert.strictEqual(p.glucose.shortText.text, '120');
  assert.strictEqual(p.status.shortText.text, 'OK');
  // failing while polled for 15 min (3+ tries): NO_APP
  var fail = JSON.parse(h.store['cgm.fail.v1']);
  fail.since -= 16 * 60000; fail.count = 5;
  h.store['cgm.fail.v1'] = JSON.stringify(fail);
  assert.strictEqual(props(await h.read()).status.shortText.text, 'NO_APP');
};

tests['iPump-mini: no NO_APP after a pause without polls (disconnect)'] = async function () {
  var routes = { 'http://127.0.0.1:17580/pebble': ns(120, 1, 'Flat', 30) };
  var h = host(routes);
  await h.config({ type: 'save', settings: { source: 'ipumpmini' } });
  await h.read();
  delete routes['http://127.0.0.1:17580/pebble'];
  await h.read();                                   // a normal miss …
  var shift = function (key, field, ms) { var o = JSON.parse(h.store[key]); o[field] -= ms; h.store[key] = JSON.stringify(o); };
  shift('cgm.fail.v1', 'since', 40 * 60000); shift('cgm.fail.v1', 'lastAt', 40 * 60000);   // … 40 min ago,
  shift('cgm.last.v1', 'fetchedAt', 40 * 60000); shift('cgm.last.v1', 'ts', 40 * 60);      // no polls since
  var p = props(await h.read());
  assert.strictEqual(p.status.shortText.text, 'OLD');
  assert.strictEqual(p.glucose.shortText.text, '120');
};

tests['iPump-mini unreachable: Nightscout fallback, flagged'] = async function () {
  var h = host({ 'https://ns.example/pebble': ns(99, 2, 'Flat', 60) });
  await h.config({ type: 'save', settings: { source: 'ipumpmini', ompFallback: true, nsUrl: 'https://ns.example' } });
  var p = props(await h.read());
  assert.strictEqual(p.glucose.shortText.text, '99');
  assert.strictEqual(p.fallback.boolean.value, true);
};

tests['iPump-mini wake schedule sets validUntilMs'] = async function () {
  var body = ns(120, 1, 'Flat', 10);
  body.ompSync = { nextWake: NOW + 290000, intervalSec: 300, windowSec: 25 };
  var h = host({ 'http://127.0.0.1:17580/pebble': body });
  await h.config({ type: 'save', settings: { source: 'ipumpmini' } });
  var env = await h.read();
  var due = env.validUntilMs - Date.now();
  assert.ok(due > 280000 && due < 300000, due);
};

tests['config page: get returns settings, test reports the reading'] = async function () {
  var h = host({ 'https://ns.example/pebble': ns(180, 12, 'SingleUp', 60) });
  assert.strictEqual((await h.config({ type: 'get' })).settings.source, 'nightscout');
  var r = await h.config({ type: 'save', settings: { nsUrl: 'https://ns.example' } });
  assert.strictEqual(r.status, 'OK');
  assert.strictEqual(r.text, '180 ^ +12 mg/dL');
};

tests['end to end: plugin envelope read by js/cgm.js'] = async function () {
  var h = host({ 'https://ns.example/pebble': ns(142, 3, 'FortyFiveUp', 120) });
  await h.config({ type: 'save', settings: { nsUrl: 'https://ns.example' } });
  var env = await h.read(), sub = null, seen = [];
  global.localStorage = { getItem: function () { return null; }, setItem: function () {} };
  global.Pebble = { subscribeToSource: function (cfg) { sub = cfg; return { unsubscribe: function () {} }; } };
  var cgm = require('../js/cgm.js')({ name: 'e2e', settings: function () { return { source: 'plugin', sensorMin: 5 }; },
    onReading: function (r) { seen.push(r); }, onStatus: function (c) { seen.push(c); } });
  cgm.start();
  sub.onData(env);
  cgm.stop();
  assert.strictEqual(seen[0].sgvMgdl, 142);
  assert.strictEqual(seen[0].deltaMgdl, 3);
  assert.strictEqual(seen[0].direction, 'FortyFiveUp');
  assert.strictEqual(seen[0].ageMin, 2);
};

tests['settings page: says which source failed'] = async function () {
  var h = host({});
  var r = await h.config({ type: 'save', settings: { source: 'ipumpmini', ompFallback: true, nsUrl: 'https://ns.example' } });
  assert.strictEqual(r.status, 'NO_CONN');
  assert.ok(/UNREACHABLE/.test(r.errors.ipumpmini), JSON.stringify(r.errors));
  assert.ok(/UNREACHABLE/.test(r.errors.nightscout), JSON.stringify(r.errors));
};

(async function () {
  var failed = 0;
  for (var name of Object.keys(tests)) {
    try { await tests[name](); process.stdout.write('ok   ' + name + '\n'); }
    catch (e) { failed++; process.stdout.write('FAIL ' + name + '\n     ' + e.message + '\n'); }
  }
  process.exit(failed ? 1 : 0);
})();

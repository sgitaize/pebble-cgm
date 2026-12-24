// Tests for the CGM plugin script (plugin/src/plugin/index.js) with a fake host: node test/plugin.test.js
'use strict';
var fs = require('fs');
var path = require('path');
var vm = require('vm');
var assert = require('assert');

var SCRIPT = fs.readFileSync(path.join(__dirname, '..', 'plugin', 'src', 'plugin', 'index.js'), 'utf8');
var NOW = Date.now();

var juggluco = require('./juggluco_mock.js');

// What the Pebble app's plugin engine takes away (JsEngine.android.kt LOCKDOWN_JS, coredevices
// mobileapp d35158c): reading any of these throws "<name> is not available to plugins".
// fetch and localStorage are put back by the host. opts.timers: true = a host with timers (emulator).
var BLOCKED = ['XMLHttpRequest', 'WebSocket', 'EventSource', 'Worker', 'SharedWorker', 'ServiceWorker',
  'importScripts', 'postMessage', 'BroadcastChannel', 'RTCPeerConnection', 'webkitRTCPeerConnection', 'Audio',
  'AudioContext', 'webkitAudioContext', 'Image', 'Notification', 'navigator', 'document', 'indexedDB',
  'openDatabase', 'caches', 'sessionStorage', 'alert', 'confirm', 'prompt', 'open', 'print',
  'requestAnimationFrame', 'MutationObserver', 'FileReader', 'Bluetooth', 'setTimeout', 'setInterval',
  'clearTimeout', 'clearInterval', 'geolocation', 'speechSynthesis', 'getComputedStyle', 'matchMedia', 'screen',
  'history', 'location', 'frames', 'parent', 'top', 'opener', 'self', 'window'];

// One host per test: a fresh script run per request, as the Pebble app does, sharing localStorage.
// routes: { urlPrefix: body } or, for a real HTTP server, { net: true }. opts.permissions:
// granted permission keys; set = the network gate of the Pebble app (PluginNetworkPolicy):
// a local host needs LocalNetwork, anything else Internet (or Internet/<host>).
function host(routes, opts) {
  opts = opts || {};
  var store = {}, refreshed = [];
  var h = { store: store, refreshed: refreshed, logs: [] };
  function run() {
    var handlers = {};
    var ctx = {
      console: { log: function (m) { h.logs.push(m); } },
      Promise: Promise, Date: Date,
      localStorage: { getItem: function (k) { return k in store ? store[k] : null; },
                      setItem: function (k, v) { store[k] = String(v); }, removeItem: function (k) { delete store[k]; } },
      fetch: function (url) {
        h.lastUrl = url;
        h.urls = (h.urls || []).concat(url);
        if (opts.permissions) {
          var hostName = new URL(url).hostname.replace(/^\[|\]$/g, '');
          var local = /^(localhost|127\.|10\.|192\.168\.|::1$)/.test(hostName);
          var need = local ? ['LocalNetwork'] : ['Internet', 'Internet/' + hostName];
          if (!need.some(function (k) { return opts.permissions.indexOf(k) >= 0; })) {
            var denied = new Error('fetch not allowed: ' + url); denied.name = 'NotAllowedError';
            return Promise.reject(denied);
          }
        }
        if (routes.net) {
          return global.fetch(url).then(function (r) {
            return { ok: r.ok, status: r.status, json: function () { return r.json(); } };
          }, function () { throw new TypeError('fetch failed: ' + url); });
        }
        var route = Object.keys(routes).filter(function (k) { return url.indexOf(k) === 0; })[0];
        if (!route) return Promise.reject(new TypeError('fetch failed'));
        var body = routes[route];
        if (body === 'hang') return new Promise(function () {});
        return Promise.resolve({ ok: true, status: 200, json: function () { return Promise.resolve(body); } });
      },
      Pebble: {
        registerSourceHandler: function (fn) { handlers.source = fn; },
        registerConfigHandler: function (fn) { handlers.config = fn; },
        refreshSources: function (keys) { refreshed.push(keys.join(',')); },
        permissions: opts.permissions && { query: function (key) {
          h.queried = (h.queried || []).concat(key);
          var granted = opts.permissions.indexOf(key) >= 0 ||
            (/^Internet\//.test(key) && opts.permissions.indexOf('Internet') >= 0);
          return Promise.resolve(granted ? 'granted' : 'prompt');
        } }
      }
    };
    if (opts.timers) { ctx.setTimeout = setTimeout; ctx.clearTimeout = clearTimeout; }
    vm.createContext(ctx);
    BLOCKED.forEach(function (key) {
      if (opts.timers && (key === 'setTimeout' || key === 'clearTimeout')) return;
      Object.defineProperty(ctx, key, { get: function () { throw new Error(key + ' is not available to plugins'); },
                                        configurable: true });
    });
    vm.runInContext(SCRIPT, ctx);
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

/** Makes the next poll ask the server and moves other times of the fetch planning into the past. */
function dueNow(h, back) {
  var st = JSON.parse(h.store['cgm.state.v2'] || '{}');
  Object.keys(back || {}).forEach(function (k) { st[k] -= back[k]; });
  st.due = 0;
  h.store['cgm.state.v2'] = JSON.stringify(st);
}
var tests = {};

tests['Nightscout reading becomes health/glucose'] = async function () {
  var h = host({ 'https://ns.example/pebble': ns(142, 3, 'FortyFiveUp', 120) });
  await h.config({ type: 'save', settings: { nsUrl: 'ns.example', nsToken: 'abc' } });
  assert.strictEqual(h.lastUrl, 'https://ns.example/pebble?units=mg&token=abc');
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
  dueNow(h);
  var p = props(await h.read());
  assert.strictEqual(p.glucose.shortText.text, '120');
  assert.strictEqual(p.status.shortText.text, 'OK');
  // failing while polled for 15 min (3+ tries): NO_APP
  dueNow(h, { failSince: 16 * 60000, failCount: -4 });
  assert.strictEqual(props(await h.read()).status.shortText.text, 'NO_APP');
};

tests['iPump-mini: no NO_APP after a pause without polls (disconnect)'] = async function () {
  var routes = { 'http://127.0.0.1:17580/pebble': ns(120, 1, 'Flat', 30) };
  var h = host(routes);
  await h.config({ type: 'save', settings: { source: 'ipumpmini' } });
  await h.read();
  delete routes['http://127.0.0.1:17580/pebble'];
  dueNow(h);
  await h.read();                                   // a normal miss …
  var shift = function (key, field, ms) { var o = JSON.parse(h.store[key]); o[field] -= ms; h.store[key] = JSON.stringify(o); };
  dueNow(h, { failSince: 40 * 60000, failAt: 40 * 60000 });   // … 40 min ago,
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

// ── Issue #1: Juggluco (local Nightscout server on the phone) ────────────────
// The server is test/juggluco_mock.js: /pebble exactly as Juggluco's watchserver.cpp builds it.
async function withJuggluco(o, fn) {
  var m = await juggluco.start(o);
  try { return await fn(m, m.server.address().port); } finally { m.server.close(); }
}

tests['Juggluco: 127.0.0.1:<port> without http:// works (issue #1)'] = async function () {
  await withJuggluco({ readings: [{ mgdl: 142, perMin: 0.6, agoSec: 120 }] }, async function (m, port) {
    var h = host({ net: true }, { permissions: ['LocalNetwork'] });
    var r = await h.config({ type: 'save', settings: { nsUrl: '127.0.0.1:' + port } });
    assert.strictEqual(r.status, 'OK', JSON.stringify(r));
    assert.strictEqual(h.lastUrl, 'http://127.0.0.1:' + port + '/pebble?units=mg');
    var p = props(await h.read());
    assert.strictEqual(p.glucose.numericValue.value, 142);
    assert.strictEqual(p.delta.shortText.text, '+3');          // Juggluco "3.00" is mg/dL, not mmol
    assert.strictEqual(p.delta.numericValue.value, 3);
    assert.strictEqual(p.trend.longText.text, 'Flat');
    assert.strictEqual(p.status.shortText.text, 'OK');
    assert.ok(m.hits.every(function (x) { return x.status === 200; }), JSON.stringify(m.hits));
  });
};

tests['Juggluco: localhost and http://…/api/v1/entries.json are accepted too'] = async function () {
  await withJuggluco({ readings: [{ mgdl: 98, perMin: -1.2, agoSec: 60 }] }, async function (m, port) {
    var urls = ['localhost:' + port, 'http://127.0.0.1:' + port + '/', 'http://127.0.0.1:' + port + '/api/v1/entries.json?count=1',
                'http://localhost:' + port + '/sgv.json', 'http://127.0.0.1:' + port + '/pebble'];
    for (var i = 0; i < urls.length; i++) {
      var h = host({ net: true }, { permissions: ['LocalNetwork'] });
      var r = await h.config({ type: 'save', settings: { nsUrl: urls[i] } });
      assert.strictEqual(r.status, 'OK', urls[i] + ' → ' + h.lastUrl + ' ' + JSON.stringify(r));
      var p = props(await h.read());
      assert.strictEqual(p.glucose.shortText.text, '98', urls[i]);
      assert.strictEqual(p.delta.shortText.text, '-6', urls[i]);
      assert.strictEqual(p.trend.longText.text, 'FortyFiveDown', urls[i]);
    }
  });
};

tests['Juggluco in mmol/L mode: mg/dL numbers, mmol texts, right delta'] = async function () {
  await withJuggluco({ mmol: true, readings: [{ mgdl: 180, perMin: 2.2, agoSec: 30 }] }, async function (m, port) {
    var h = host({ net: true }, { permissions: ['LocalNetwork'] });
    await h.config({ type: 'save', settings: { nsUrl: '127.0.0.1:' + port, units: 'mmol' } });
    var p = props(await h.read());
    assert.strictEqual(p.glucose.numericValue.value, 180);
    assert.strictEqual(p.glucose.shortText.text, '10.0');
    assert.strictEqual(p.delta.numericValue.value, 11);        // 2.2 mg/dL/min × 5
    assert.strictEqual(p.delta.shortText.text, '+0.6');
    assert.strictEqual(p.trend.longText.text, 'SingleUp');
  });
};

tests['Juggluco: a URL that asks for units=mmol is still read right'] = async function () {
  await withJuggluco({ readings: [{ mgdl: 144, perMin: 0, agoSec: 30 }] }, async function (m, port) {
    var h = host({ net: true }, { permissions: ['LocalNetwork'] });
    await h.config({ type: 'save', settings: { nsUrl: 'http://127.0.0.1:' + port + '/pebble?units=mmol' } });
    assert.ok(/units=mmol/.test(h.lastUrl) && !/units=mg/.test(h.lastUrl), h.lastUrl);
    var p = props(await h.read());
    assert.strictEqual(p.glucose.numericValue.value, 144);    // "8.0" mmol/L → 144
    assert.strictEqual(p.delta.numericValue.value, 0);
  });
};

tests['Juggluco with API secret: token works, missing token says HTTP 403'] = async function () {
  await withJuggluco({ secret: 'pebble-secret-1', readings: [{ mgdl: 120, perMin: 0.2, agoSec: 60 }] }, async function (m, port) {
    var h = host({ net: true }, { permissions: ['LocalNetwork'] });
    var r = await h.config({ type: 'save', settings: { nsUrl: '127.0.0.1:' + port, nsToken: 'pebble-secret-1' } });
    assert.strictEqual(r.status, 'OK', JSON.stringify(r));
    assert.strictEqual(props(await h.read()).glucose.shortText.text, '120');
    var h2 = host({ net: true }, { permissions: ['LocalNetwork'] });
    var r2 = await h2.config({ type: 'save', settings: { nsUrl: '127.0.0.1:' + port } });
    assert.strictEqual(r2.status, 'NO_CONN');
    assert.strictEqual(r2.errors.nightscout, 'HTTP 403');
  });
};

tests['Juggluco without readings yet: NO_DATA'] = async function () {
  await withJuggluco({ readings: [] }, async function (m, port) {
    var h = host({ net: true }, { permissions: ['LocalNetwork'] });
    var r = await h.config({ type: 'save', settings: { nsUrl: '127.0.0.1:' + port } });
    assert.strictEqual(r.status, 'NO_DATA');
  });
};

tests['local server without LocalNetwork: settings page names that permission'] = async function () {
  await withJuggluco({ readings: [{ mgdl: 142, perMin: 0.6, agoSec: 120 }] }, async function (m, port) {
    var h = host({ net: true }, { permissions: ['Internet'] });
    var r = await h.config({ type: 'save', settings: { nsUrl: '127.0.0.1:' + port } });
    assert.strictEqual(r.status, 'NO_CONN');
    assert.strictEqual(r.errors.nightscout, 'PERMISSION');
    assert.strictEqual(r.permissions.localNetwork, 'prompt');
    assert.strictEqual(r.permissions.internet, undefined);
    assert.deepStrictEqual(h.queried, ['LocalNetwork']);
    assert.strictEqual(m.hits.length, 0);                     // blocked before reaching the server
  });
};

tests['Nightscout site: permission check asks Internet/<host>'] = async function () {
  var h = host({ 'https://ns.example/pebble': ns(110, 2, 'Flat', 60) }, { permissions: ['Internet/ns.example'] });
  var r = await h.config({ type: 'save', settings: { nsUrl: 'ns.example' } });
  assert.strictEqual(r.status, 'OK');
  assert.deepStrictEqual(h.queried, ['Internet/ns.example']);
  assert.strictEqual(r.permissions.internet, 'granted');
};

tests['iPump-mini + local Nightscout fallback: both checked as LocalNetwork'] = async function () {
  var h = host({}, { permissions: [] });
  var r = await h.config({ type: 'save', settings: { source: 'ipumpmini', ompFallback: true, nsUrl: '192.168.1.20:17580' } });
  assert.deepStrictEqual(h.queried, ['LocalNetwork', 'LocalNetwork']);
  assert.strictEqual(r.permissions.localNetwork, 'prompt');
  assert.strictEqual(r.errors.ipumpmini, 'PERMISSION');
};

tests['delta units: xDrip+ mmol "0.1" stays mmol, Nightscout mg/dL "2.5" stays mg/dL'] = async function () {
  var h = host({ 'http://127.0.0.1:17580/pebble': { status: [{ now: NOW }], bgs: [{ sgv: '5.6', bgdelta: '0.1', direction: 'Flat', datetime: NOW - 60000 }] } });
  await h.config({ type: 'save', settings: { nsUrl: 'http://127.0.0.1:17580' } });
  var p = props(await h.read());
  assert.strictEqual(p.glucose.numericValue.value, 101);
  assert.strictEqual(p.delta.numericValue.value, 1.8);
  var h2 = host({ 'https://ns.example/pebble': ns(150, '2.5', 'Flat', 60) });
  await h2.config({ type: 'save', settings: { nsUrl: 'https://ns.example' } });
  assert.strictEqual(props(await h2.read()).delta.numericValue.value, 2.5);
};

tests['URLs: scheme only added when missing, token appended once'] = async function () {
  var cases = [
    ['my.ns.site', 'tok', 'https://my.ns.site/pebble?units=mg&token=tok'],
    ['http://my.ns.site/', '', 'http://my.ns.site/pebble?units=mg'],
    ['https://my.ns.site/pebble?token=x', 'tok', 'https://my.ns.site/pebble?units=mg&token=x'],
    ['192.168.178.5:1337', '', 'http://192.168.178.5:1337/pebble?units=mg'],
    ['phone.local:17580', '', 'http://phone.local:17580/pebble?units=mg'],
    ['[::1]:17580', '', 'http://[::1]:17580/pebble?units=mg'],
    ['8.8.8.8', '', 'https://8.8.8.8/pebble?units=mg']
  ];
  for (var i = 0; i < cases.length; i++) {
    var h = host({});
    await h.config({ type: 'save', settings: { nsUrl: cases[i][0], nsToken: cases[i][1] } });
    assert.strictEqual(h.lastUrl, cases[i][2], cases[i][0]);
  }
};

tests['Pebble app lockdown: no timers, reading still works (user report 1.0.2)'] = async function () {
  var h = host({ 'https://ns.example/pebble': ns(131, -2, 'Flat', 60) });   // default host = lockdown
  var r = await h.config({ type: 'save', settings: { nsUrl: 'ns.example' } });
  assert.strictEqual(r.status, 'OK', JSON.stringify(r));
  assert.ok(!/not available/.test(JSON.stringify(r)), JSON.stringify(r));
  assert.strictEqual(props(await h.read()).glucose.shortText.text, '131');
};

tests['with timers (emulator): a hanging server times out instead of blocking'] = async function () {
  var h = host({ 'https://ns.example/pebble': 'hang' }, { timers: true });
  var t0 = Date.now();
  var r = await h.config({ type: 'save', settings: { nsUrl: 'ns.example' } });
  assert.strictEqual(r.errors.nightscout, 'timeout');
  assert.ok(Date.now() - t0 < 20000);
};

(async function () {
  var failed = 0;
  for (var name of Object.keys(tests)) {
    try { await tests[name](); process.stdout.write('ok   ' + name + '\n'); }
    catch (e) { failed++; process.stdout.write('FAIL ' + name + '\n     ' + e.message + '\n'); }
  }
  process.exit(failed ? 1 : 0);
})();

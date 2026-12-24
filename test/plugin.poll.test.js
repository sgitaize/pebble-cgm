// The Pebble app polls a plugin at a fixed interval (suggestedRefreshIntervalSec, validUntilMs is
// ignored) while iPump-mini only answers ~25 s after each pump update. Simulates hours of that
// for every phase between the two rhythms: node test/plugin.poll.test.js
'use strict';
var fs = require('fs'), path = require('path'), vm = require('vm'), assert = require('assert');
var DIR = path.join(__dirname, '..', 'plugin');
var SCRIPT = fs.readFileSync(path.join(DIR, 'src', 'plugin', 'index.js'), 'utf8');
var CODE = new vm.Script(SCRIPT);
var POLL = JSON.parse(fs.readFileSync(path.join(DIR, 'package.json'), 'utf8')).pebble.plugin.sources[0].suggestedRefreshIntervalSec * 1000;
var T0 = 1800000000000, INTERVAL = 300000;

/** opts: phase, minutes, down(t) = app gone, shift(t) = rhythm offset, ns = Nightscout too, source, overhead */
async function simulate(opts) {
  var now = T0, store = {}, stats = { omp: 0, ns: 0, bad: 0, maxAge: 0, statuses: {}, fallback: 0, polls: 0 };
  class FakeDate extends Date {
    constructor() { if (arguments.length) super(...arguments); else super(now); }
    static now() { return now; }
  }
  function wakeAt(t) {
    var off = opts.phase + (opts.shift ? opts.shift(t) : 0), n = Math.floor((t - T0 - off) / INTERVAL);
    var late = opts.jitter ? function (k) { return (((k * 7919) % 11) + 11) % 11 * opts.jitter / 10; } : function () { return 0; };
    var w = T0 + off + n * INTERVAL;
    return w + late(n) <= t ? w + late(n) : w - INTERVAL + late(n - 1);
  }
  function body(ts, sync) {
    var b = { status: [{ now: now }], bgs: [{ sgv: '120', bgdelta: '1', direction: 'Flat', datetime: ts }] };
    if (sync) b.ompSync = { lastWake: sync, nextWake: sync + INTERVAL, intervalSec: 300, windowSec: 25 };
    return { ok: true, status: 200, json: function () { return Promise.resolve(b); } };
  }
  function handlers() {
    var h = {}, ctx = { console: { log: function () {} }, Promise: Promise, Date: FakeDate,
      localStorage: { getItem: function (k) { return k in store ? store[k] : null; }, setItem: function (k, v) { store[k] = String(v); },
                      removeItem: function (k) { delete store[k]; } },
      fetch: function (url) {
        if (url.indexOf('ns.example') >= 0) { stats.ns++; return Promise.resolve(body(Math.floor((now - (opts.lag || 20000)) / (opts.every || INTERVAL)) * (opts.every || INTERVAL))); }
        stats.omp++;
        var w = wakeAt(now);
        if (opts.hang && now - w > 25000) {         // iOS: accepted, answered on wake; the app gives up after 20 s
          if (w + INTERVAL - now > 20000) { hung = true; return new Promise(function () {}); }
          now = w = w + INTERVAL;
        }
        if (now - w > 25000 || (opts.down && opts.down(now - T0))) return Promise.reject(new TypeError('refused'));
        return Promise.resolve(body(w, w));
      },
      Pebble: { registerSourceHandler: function (f) { h.source = f; }, registerConfigHandler: function (f) { h.config = f; }, refreshSources: function () {} } };
    vm.createContext(ctx); CODE.runInContext(ctx);
    return h;
  }
  var hung = false;
  store['cgm.settings.v1'] = JSON.stringify({ source: opts.source || 'ipumpmini', ompFallback: !!opts.ns, nsUrl: 'https://ns.example' });
  while (now - T0 < opts.minutes * 60000) {
    hung = false;
    var env = null;
    handlers().source({}, { data: function (e) { env = e; }, error: function () {} });
    await new Promise(setImmediate);                // all promises of the run are settled now
    if (!env && !hung) throw new Error('no answer');
    if (!env) { now += 20000 + POLL; stats.hung = (stats.hung || 0) + 1; continue; }
    var p = env.instances[0].properties, st = p.status.shortText.text;
    stats.polls++;
    if (now - T0 > (opts.settle || 6) * 60000) {
      stats.statuses[st] = (stats.statuses[st] || 0) + 1;
      if (!p.glucose.numericValue) stats.bad++;
      else stats.maxAge = Math.max(stats.maxAge, (now / 1000 - p.time.timestamp.value) / 60);
      if (p.fallback && p.fallback.boolean.value) stats.fallback++;
    }
    now += POLL + (opts.overhead === undefined ? 700 : opts.overhead);
  }
  return stats;
}

var tests = {};
tests['every phase: a value all the time, never older than 6 min'] = async function () {
  for (var o of [0, 700, 2000]) for (var phase = 0; phase < INTERVAL; phase += 15000) {
    var s = await simulate({ phase: phase, minutes: 60, overhead: o });
    assert.strictEqual(s.bad, 0, 'phase ' + phase / 1000 + ' s, overhead ' + o + ': ' + s.bad + ' of ' + s.polls + ' polls without a value ' + JSON.stringify(s.statuses));
    assert.ok(s.maxAge < 6, 'phase ' + phase / 1000 + ' s: value up to ' + s.maxAge.toFixed(1) + ' min old');
  }
};
tests['requests hang while asleep (iOS): still every reading'] = async function () {
  for (var phase = 0; phase < INTERVAL; phase += 15000) {
    var s = await simulate({ phase: phase, minutes: 60, hang: true });
    assert.strictEqual(s.bad, 0, 'phase ' + phase / 1000 + JSON.stringify(s)); assert.ok(s.maxAge < 6, phase / 1000 + ' ' + s.maxAge);
  }
};
tests['asleep: known schedule, no pointless requests'] = async function () {
  var s = await simulate({ phase: 100000, minutes: 300 });
  assert.ok(s.omp <= 60 * 3, s.omp + ' requests in 60 wake intervals');
};
tests['rhythm shifts by 2 min: found again within one interval'] = async function () {
  var s = await simulate({ phase: 50000, minutes: 180, shift: function (t) { return t - T0 > 90 * 60000 ? 120000 : 0; } });
  assert.strictEqual(s.bad, 0); assert.ok(s.maxAge < 11, s.maxAge);
};
tests['app gone for an hour: NO_APP, then back'] = async function () {
  var s = await simulate({ phase: 50000, minutes: 180, down: function (t) { return t > 60 * 60000 && t < 120 * 60000; } });
  assert.ok(s.statuses.NO_APP > 0 && s.statuses.OK > 0, JSON.stringify(s.statuses));
};
tests['fallback: only while iPump-mini is gone, at most once a minute'] = async function () {
  var s = await simulate({ phase: 50000, minutes: 180, ns: true });
  assert.strictEqual(s.fallback, 0, 'no cloud while the app answers');
  assert.ok(s.ns <= 8, s.ns + ' Nightscout requests');
  s = await simulate({ phase: 50000, minutes: 180, ns: true, down: function (t) { return t > 60 * 60000 && t < 120 * 60000; } });
  assert.strictEqual(s.bad, 0); assert.ok(s.fallback > 0); assert.ok(s.ns <= 75, s.ns);
};
tests['wakes up to 12 s late: every reading, few requests'] = async function () {
  for (var phase = 0; phase < INTERVAL; phase += 30000) {
    var s = await simulate({ phase: phase, minutes: 120, jitter: 12000 });
    assert.strictEqual(s.bad, 0); assert.ok(s.maxAge < 6.5, s.maxAge);
  }
};
tests['Nightscout: late uploads are learned, 1 min sensors every minute'] = async function () {
  var s = await simulate({ phase: 0, minutes: 180, source: 'nightscout', lag: 100000 });
  assert.strictEqual(s.bad, 0); assert.ok(s.maxAge < 7.6, s.maxAge); assert.ok(s.ns < 100, s.ns);
  s = await simulate({ phase: 0, minutes: 120, source: 'nightscout', every: 60000, lag: 5000 });
  assert.strictEqual(s.bad, 0); assert.ok(s.maxAge < 2.5, s.maxAge); assert.ok(s.ns > 100 && s.ns < 135, s.ns);
};
tests['Nightscout: still at most one request a minute'] = async function () {
  var s = await simulate({ phase: 0, minutes: 120, source: 'nightscout' });
  assert.strictEqual(s.bad, 0); assert.ok(s.ns <= 125, s.ns); assert.ok(s.maxAge < 7, s.maxAge);
};

(async function () {
  var failed = 0;
  for (var name of Object.keys(tests)) {
    try { await tests[name](); console.log('ok   ' + name); }
    catch (e) { failed++; console.log('FAIL ' + name + '\n     ' + e.message); }
  }
  process.exit(failed ? 1 : 0);
})();

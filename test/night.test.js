// A night with the real js/cgm.js and the real plugin script together: iOS suspends the phone
// app (it only runs a few seconds after a message of the watch), iPump-mini answers ~25 s per
// pump update and is gone for a while. The watch is a port of c/cgm.c + the faces' watchdog.
// node test/night.test.js [cgm.js] [plugin index.js]
'use strict';
var fs = require('fs'), path = require('path'), vm = require('vm'), assert = require('assert');
var FACE = new vm.Script('(function (module, exports) {' + fs.readFileSync(process.argv[2] || path.join(__dirname, '../js/cgm.js'), 'utf8') + '\n})');
var PLUGIN = new vm.Script(fs.readFileSync(process.argv[3] || path.join(__dirname, '../plugin/src/plugin/index.js'), 'utf8'));
var POLL = 20000, T0 = 1800000000000, MIN = 60000;

/** opts: hours, gone(min) = iPump-mini unreachable, run = ms the phone app runs after a watch message
 *  (Infinity: never suspended), shift(min) = rhythm offset, phase, hang, lose(n) = nth message to the watch is lost */
async function night(opts) {
  var now = T0, jobs = [], seq = 0, awakeUntil = T0 + (opts.run || 10000), store = {}, sent = 0, requests = 0;
  function at(t, fn, phone) { var j = { t: t, fn: fn, phone: phone, id: ++seq }; jobs.push(j); return j; }
  function drop(j) { var i = jobs.indexOf(j); if (i >= 0) jobs.splice(i, 1); }
  class FakeDate extends Date {
    constructor() { if (arguments.length) super(...arguments); else super(now); }
    static now() { return now; }
  }
  function storage(prefix) {
    return { getItem: function (k) { return prefix + k in store ? store[prefix + k] : null; },
             setItem: function (k, v) { store[prefix + k] = String(v); }, removeItem: function (k) { delete store[prefix + k]; } };
  }
  var phase = opts.phase === undefined ? 70000 : opts.phase;
  function wakeAt(t) { var off = phase + (opts.shift ? opts.shift((t - T0) / MIN) : 0); return T0 + off + Math.floor((t - T0 - off) / 300000) * 300000; }

  // ── iPump-mini ──
  function fetchOmp() {
    requests++;
    var w = wakeAt(now);
    if (now - w > 25000 || (opts.gone && opts.gone((now - T0) / MIN))) return opts.hang ? new Promise(function () {}) : Promise.reject(new TypeError('refused'));
    return Promise.resolve({ ok: true, status: 200, json: function () { return Promise.resolve({
      status: [{ now: now }], bgs: [{ sgv: '120', bgdelta: '1', direction: 'Flat', datetime: w }],
      ompSync: { lastWake: w, nextWake: w + 300000, intervalSec: 300, windowSec: 25 } }); } });
  }
  // ── Pebble app: plugin host (one run at a time, first run at once, then every POLL) ──
  store['p:cgm.settings.v1'] = JSON.stringify({ source: 'ipumpmini' });
  function subscribe(cfg) {
    var sub = { live: true, job: null };
    function run() {
      if (!sub.live) return;
      var h = {}, answered = false;
      var ctx = { console: { log: function () {} }, Promise: Promise, Date: FakeDate, localStorage: storage('p:'), fetch: fetchOmp,
        Pebble: { registerSourceHandler: function (f) { h.source = f; }, registerConfigHandler: function () {}, refreshSources: function () {} } };
      vm.createContext(ctx); PLUGIN.runInContext(ctx);
      function finish(env) {
        if (answered || !sub.live) return;
        answered = true; drop(timeout);
        if (env) cfg.onData(env); else cfg.onError({ code: 'TIMEOUT', message: 'plugin did not respond' });
        if (sub.live) sub.job = at(now + POLL, run, true);
      }
      var timeout = at(now + 20000, function () { finish(null); }, true);
      h.source({ category: cfg.category, item: cfg.item, properties: cfg.properties }, { data: finish, error: function () { finish(null); } });
    }
    sub.job = at(now, run, true);
    return { unsubscribe: function () { sub.live = false; if (sub.job) drop(sub.job); } };
  }
  // ── Watch: c/cgm.c wake timer and the face's watchdog ──
  var w = { ts: 0, status: '-', next: 0, interval: 0, tries: 0, timer: null, rx: 0, wakeStart: 0, until: 0, start: 0, lastReq: 0 }, history = [];
  function ask() { awakeUntil = Math.max(awakeUntil, now + (opts.run || 10000)); at(now + 200, function () { cgm.fetchNow(); }, true); }
  function timer(ms, fn) { if (w.timer) drop(w.timer); w.timer = at(now + ms, fn); }
  function wakeSchedule() {
    if (!w.next || w.interval < 60000) return;
    while (w.next + 30000 < now) w.next += w.interval;
    w.tries = 0; timer(Math.max(500, w.next - now + 3000), wakeFire);
  }
  function wakeFire() {
    if (w.tries === 0) w.wakeStart = now;
    ask();
    if (++w.tries < 3) { timer(8000, wakeFire); return; }
    w.tries = 0; w.next += w.interval;
    timer(10000, function () {
      if (w.rx < w.wakeStart && (!w.start || now - w.start > 30 * MIN)) { w.start = now; w.until = now + w.interval + 60000; timer(15000, search); }
      else wakeSchedule();
    });
  }
  function search() { if (now >= w.until) { wakeSchedule(); return; } ask(); timer(15000, search); }
  (function minute() {
    if (now - w.ts > 8 * MIN && now - w.lastReq >= 3 * MIN) { w.lastReq = now; ask(); }
    history.push({ min: Math.round((now - T0) / MIN), status: w.status, age: (now - w.ts) / MIN });
    at(now + MIN, minute);
  })();
  function toWatch(fn) { if (opts.lose && opts.lose(++sent)) return; at(now + 100, fn); }

  // ── Watch face JS ──
  var mod = { exports: {} };
  var g = { console: { log: opts.log ? function (m) { console.log(((now - T0) / MIN).toFixed(2), m); } : function () {} }, Date: FakeDate, localStorage: storage('f:'), XMLHttpRequest: function () {},
    setTimeout: function (fn, ms) { return at(now + (ms || 0), fn, true); }, clearTimeout: drop,
    setInterval: function () {}, clearInterval: function () {}, Pebble: { subscribeToSource: subscribe } };
  vm.createContext(g); FACE.runInContext(g)(mod, mod.exports);
  var cgm = mod.exports({ name: 'n', settings: function () { return { source: 'plugin', sensorMin: 5 }; },
    onReading: function (r) { toWatch(function () { w.ts = r.tsSec * 1000; w.status = r.stale ? 'OLD' : 'OK'; }); },
    onStatus: function (c) { toWatch(function () { w.status = c; w.ts = c === 'NO_APP' || c === 'NO_CONN' ? w.ts : w.ts; }); },
    onWakeSchedule: function (n, i) { toWatch(function () { w.next = n * 1000; w.interval = i * 1000; w.rx = now; w.until = 0; w.start = 0; wakeSchedule(); }); } });
  cgm.start();

  var end = T0 + opts.hours * 60 * MIN;
  while (now < end) {
    // Phone jobs wait while the app is suspended and run late once it is awake again
    var best = null, bt = Infinity;
    jobs.forEach(function (j) {
      var t = Math.max(j.t, now);
      if (j.phone && t > awakeUntil) return;
      if (t < bt || (t === bt && j.id < best.id)) { best = j; bt = t; }
    });
    drop(best); now = bt; best.fn();
    await new Promise(setImmediate);
  }
  return { history: history, requests: requests };
}
function bad(h, from, to) { return h.filter(function (x) { return x.min >= from && x.min < to && (x.status !== 'OK' || x.age > 6.5); }); }
function show(list) { return list.length + ' min bad: ' + JSON.stringify(list.slice(0, 3)) + (list.length ? ' … ' + JSON.stringify(list[list.length - 1]) : ''); }

var tests = {};
tests['quiet night, app suspended: every reading'] = async function () {
  for (var phase = 0; phase < 300000; phase += 50000) {
    var b = bad((await night({ hours: 4, phase: phase })).history, 12, 999);
    assert.strictEqual(b.length, 0, 'phase ' + phase + ' ' + show(b));
  }
};
tests['iPump-mini gone for 40 min at night: comes back by itself (deadlock 2026-12-25)'] = async function () {
  for (var phase = 0; phase < 300000; phase += 50000) for (var run of [5000, 10000, Infinity]) {
    var r = await night({ hours: 5, phase: phase, run: run, gone: function (m) { return m > 60 && m < 100; } });
    assert.ok(r.history.some(function (x) { return x.status === 'NO_APP'; }), 'NO_APP while gone');
    var b = bad(r.history, 112, 999);
    assert.strictEqual(b.length, 0, 'phase ' + phase + ', runs ' + run + ' ms: ' + show(b));
  }
};
tests['gone for 3 h, back in another rhythm'] = async function () {
  for (var phase = 0; phase < 300000; phase += 50000) {
    var r = await night({ hours: 8, phase: phase, gone: function (m) { return m > 60 && m < 240; }, shift: function (m) { return m > 200 ? 130000 : 0; } });
    var b = bad(r.history, 280, 999);
    assert.strictEqual(b.length, 0, 'phase ' + phase + ' ' + show(b));
  }
};
tests['requests hang instead of being refused'] = async function () {
  for (var phase = 0; phase < 300000; phase += 50000) {
    var r = await night({ hours: 5, phase: phase, hang: true, gone: function (m) { return m > 60 && m < 100; } });
    var b = bad(r.history, 140, 999);
    assert.strictEqual(b.length, 0, 'phase ' + phase + ' ' + show(b));
  }
};
tests['every 7th message to the watch is lost'] = async function () {
  var r = await night({ hours: 6, lose: function (n) { return n % 7 === 0; }, gone: function (m) { return m > 60 && m < 100; } });
  var b = bad(r.history, 112, 999).filter(function (x) { return x.age > 11 || x.status === 'NO_APP'; });
  assert.strictEqual(b.length, 0, show(b));
};

(async function () {
  var failed = 0;
  for (var name of Object.keys(tests)) {
    try { await tests[name](); console.log('ok   ' + name); }
    catch (e) { failed++; console.log('FAIL ' + name + '\n     ' + e.message.split('\n')[0]); }
  }
  process.exit(failed ? 1 : 0);
})();

/*
 * CGM plugin (pebble-cgm, MIT) – serves health/glucose to every watch face or app that
 * reads plugins (Pebble.subscribeToSource({category: 'health', item: 'glucose'})).
 *
 * Runs on the phone inside the Pebble app, started fresh for every request: no timers,
 * no state in variables. Settings, the last reading and the iPump-mini wake schedule live
 * in localStorage. While something is subscribed the host polls at a fixed interval,
 * suggestedRefreshIntervalSec; it ignores validUntilMs. That interval has to be shorter than
 * the ~25 s iPump-mini is reachable after a pump update: with 60 s, a divisor of the 5 min
 * between updates, the polls could miss every window for hours. Polls that can't bring
 * anything new are answered from storage.
 *
 * Sources (same as js/cgm.js): Nightscout GET <url>/pebble?units=mg[&token=…] – a
 * Nightscout site or a Nightscout-compatible server on the phone (Juggluco, xDrip+:
 * http://127.0.0.1:17580, permission LocalNetwork) –, or the local server of the
 * iPump-mini iPhone app (http://127.0.0.1:17580), optionally with Nightscout as fallback.
 * Values are mg/dL in numericValue; texts use the unit set on the settings page.
 */

var SETTINGS_KEY = 'cgm.settings.v1';
var LAST_KEY = 'cgm.last.v1';
var SYNC_KEY = 'cgm.ompsync.v1';
var SOURCE = 'health/glucose';
var SENSOR_SEC = 300;
var KEEP_LAST_MS = 15 * 60000;   // Nightscout: show the last value this long when it fails
var STATE_KEY = 'cgm.state.v2';  // fetch planning, see planOmp/planNightscout
var GONE_MS = 15 * 60000;        // iPump-mini: NO_APP after failing this long, at least 3 tries
var OMP_KEEP_MS = 6 * 3600000;   // until then the last value stays (status OLD by its age)
var DEFAULTS = { source: 'nightscout', nsUrl: '', nsToken: '', ompUrl: 'http://127.0.0.1:17580',
                 ompFallback: false, units: 'mgdl' };

function load(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) || fallback; } catch (e) { return fallback; }
}
function save(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) {}
}
function settings() {
  var s = load(SETTINGS_KEY, {}), out = {};
  Object.keys(DEFAULTS).forEach(function (k) { out[k] = s[k] === undefined ? DEFAULTS[k] : s[k]; });
  return out;
}

// ── Fetching ─────────────────────────────────────────────────────────────────
/**
 * The Pebble app gives plugins no timers: setTimeout/clearTimeout are getters that throw
 * ("setTimeout is not available to plugins"). There the app's own limits apply (20 s per
 * source request, its HTTP client's timeout); timers are only used where they exist.
 */
function timers() {
  try {
    if (typeof setTimeout === 'function' && typeof clearTimeout === 'function') return { set: setTimeout, clear: clearTimeout };
  } catch (e) {}
  return null;
}
function withTimeout(promise, ms) {
  var t = timers();
  if (!t) return promise;
  return new Promise(function (resolve, reject) {
    var timer = t.set(function () { reject(new Error('timeout')); }, ms);
    promise.then(function (v) { t.clear(timer); resolve(v); },
                 function (e) { t.clear(timer); reject(e); });
  });
}

/**
 * True for hosts the Pebble app counts as local network (permission LocalNetwork, not
 * Internet): localhost, private and link-local IPv4/IPv6, .local/.home.arpa/.internal.
 * Same rules as the app's PluginNetworkPolicy.
 */
function isLocalHost(host) {
  host = String(host || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host) return false;
  if (host === 'localhost' || /\.(localhost|local|home\.arpa|internal)$/.test(host)) return true;
  if (host.indexOf(':') >= 0) {
    var v4 = /::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(host);
    if (v4) return isLocalHost(v4[1]);
    return host === '::1' || host === '::' || /^f[cd][0-9a-f]{2}:/.test(host) || /^fe[89ab][0-9a-f]:/.test(host);
  }
  var b = host.split('.').map(Number);
  if (b.length !== 4 || b.some(function (x) { return !(x >= 0 && x <= 255); })) return false;
  return b[0] === 10 || b[0] === 127 || b[0] === 0 || (b[0] === 192 && b[1] === 168) ||
         (b[0] === 172 && b[1] >= 16 && b[1] <= 31) || (b[0] === 169 && b[1] === 254) ||
         (b[0] === 100 && b[1] >= 64 && b[1] <= 127);
}
function hostOf(url) {
  var m = /^[a-z]+:\/\/(\[[^\]]*\]|[^\/?#:]*)/i.exec(url || '');
  return m ? m[1] : '';
}

/**
 * <base>/pebble?units=mg[&token=…]. Without a scheme: http:// for a local server (Juggluco,
 * xDrip+, iPump-mini serve plain HTTP on 127.0.0.1:17580), https:// otherwise. A pasted API
 * path (/api/v1/…, /sgv.json) is cut back to the base. units=mg: Juggluco and Nightscout
 * then send mg/dL (Juggluco's bgdelta is mg/dL even in mmol mode).
 */
function pebbleUrl(base, token) {
  var url = String(base || '').trim();
  if (url.length < 4) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
    var host = url.replace(/^\/\//, '').split(/[\/?#]/)[0].replace(/:\d+$/, '');
    url = (isLocalHost(host) ? 'http://' : 'https://') + url.replace(/^\/\//, '');
  }
  url = url.replace(/#.*$/, '');
  var q = url.indexOf('?'), query = q >= 0 ? url.slice(q + 1) : '';
  url = (q >= 0 ? url.slice(0, q) : url).replace(/\/(api\/v\d+\/.*|sgv\.json|pebble\/?)$/i, '').replace(/\/+$/, '') + '/pebble';
  var params = query ? query.split('&').filter(Boolean) : [];
  if (!params.some(function (p) { return /^units=/i.test(p); })) params.unshift('units=mg');
  if (token && !params.some(function (p) { return /^token=/i.test(p); })) params.push('token=' + encodeURIComponent(token));
  return url + '?' + params.join('&');
}

function parseSgvMgdl(raw) {
  var f = parseFloat(raw);
  if (!isFinite(f) || f <= 0) return NaN;
  return f < 40 ? Math.round(f * 18) : Math.round(f);   // auto-detect mmol
}
/**
 * The delta is in the reading's unit: mg/dL with an mg/dL reading (Juggluco sends "1.00",
 * Nightscout "2.5"), mmol/L only with an mmol/L reading (xDrip+ "0.1").
 */
function parseDeltaMgdl(raw, sgvRaw) {
  var f = parseFloat(raw);
  if (!isFinite(f)) return NaN;
  var mmol = parseFloat(sgvRaw) < 40;
  return mmol ? Math.round(f * 18 * 10) / 10 : f;
}

// Why each source failed in this request (fresh per request), for the settings page.
var errors = {};
function describe(e) {
  if (e && e.name === 'NotAllowedError') return 'PERMISSION';
  if (e && e.noData) return 'NO_DATA';
  var m = String((e && e.message) || e);
  return /^HTTP|^timeout$/.test(m) ? m : 'UNREACHABLE (' + m + ')';
}

/** One reading from a Nightscout-compatible /pebble, or throws. */
async function readPebble(url, timeoutMs) {
  var response = await withTimeout(fetch(url), timeoutMs);
  if (!response.ok) throw new Error('HTTP ' + response.status);
  var data = await response.json();
  var bg = null, serverNow = 0;
  if (data && Array.isArray(data.bgs) && data.bgs.length) {
    bg = data.bgs[0];
    if (Array.isArray(data.status) && data.status[0]) serverNow = parseInt(data.status[0].now || 0, 10) || 0;
  } else if (Array.isArray(data) && data.length) {
    bg = data[0];
  } else if (data && (data.sgv || data.value || data.glucose)) {
    bg = data;
  }
  var sgv = bg ? parseSgvMgdl(bg.sgv || bg.glucose || bg.value) : NaN;
  if (!isFinite(sgv)) { var e = new Error('no reading'); e.noData = true; throw e; }
  var ts = parseInt(bg.datetime || bg.date || bg.mills || bg.timestamp || 0, 10) || 0;
  if (ts > 1000000000000) ts = Math.floor(ts / 1000);
  var offsetMs = serverNow ? serverNow - Date.now() : 0;
  if (data && data.ompSync && data.ompSync.nextWake) {
    save(SYNC_KEY, { next: parseInt(data.ompSync.nextWake, 10) - offsetMs,
                     interval: Math.max(60, parseInt(data.ompSync.intervalSec, 10) || 300) * 1000,
                     window: Math.max(10, parseInt(data.ompSync.windowSec, 10) || 25) * 1000 });
  }
  return { sgv: sgv, delta: parseDeltaMgdl(bg.bgdelta, bg.sgv || bg.glucose || bg.value), direction: String(bg.direction || bg.trend || ''),
           ts: ts || Math.floor((Date.now() + offsetMs) / 1000), fetchedAt: Date.now() };
}

/** Diagnosis over the developer connection (pebble logs). Never a URL: it can hold a token. */
function log(message) { console.log('CGM ' + clock(Date.now() / 1000) + ' ' + String(message).replace(/https?:\/\/\S+/g, '<url>')); }
function ago(ms, now) { return ms ? Math.round((now - ms) / 1000) + ' s' : '-'; }

// ── When to fetch: the same planning as js/cgm.js ────────────────────────────
// The watch faces run it on timers; here `state.due` is stored and checked on every poll.
// state: {due, failSince, failAt, failCount, searchUntil, nsTryAt, nsOkAt, pending, status,
//         lag, seenTs, fetchedAt, missed, sensor}

/** iPump-mini: in a wake window ask on every poll, else at the next wake (+2 s); while
 *  searching (missed window) on every poll. */
function planOmp(state, sync, now) {
  if (!sync || !sync.next) { state.due = now + 5000; return; }
  var next = sync.next;
  while (next + sync.window + 10000 < now) next += sync.interval;
  state.due = now >= next ? now + 3000 : Math.max(now + 1000, next + 2000);
  if (now < state.searchUntil) state.due = Math.min(state.due, now + 10000);   // polls and requests come every 15-20 s
}

/** iPump-mini did not answer. Returns true if the Nightscout fallback is to be asked now. */
function ompFailed(state, sync, now, hasFallback) {
  // Time without any attempt (watch disconnected, Pebble app suspended) is no evidence that
  // iPump-mini is gone: after a gap longer than one wake interval start counting anew.
  if (state.failSince && now - state.failAt > ((sync && sync.interval) || 300000) + 150000) state.failSince = 0;
  if (!state.failSince) { state.failSince = now; state.failCount = 0; }
  state.failAt = now; state.failCount++;
  var known = sync && sync.next, since = now - state.failSince;
  var missedWindow = known ? since > 45000 || since === 0 : since > 6 * 60000;
  // No schedule yet: a made-up wake starts the search of the watch (c/cgm.c: a missed wake is
  // followed by one request every 15 s for 6 min), again after 30 min.
  if (!known && (!state.guess || now - state.guess > 30 * 60000)) state.guess = now + 15000;
  // The app's rhythm may have shifted: search for one interval (+1 min), again after 30 min.
  if (known && (!state.searchUntil || now > state.searchUntil + 30 * 60000)) state.searchUntil = now + sync.interval + 60000;
  if (hasFallback && missedWindow && now - (state.nsTryAt || 0) > 270000) return true;
  if (since > GONE_MS && state.failCount >= 3 && now - (state.nsOkAt || 0) > GONE_MS) state.status = 'NO_APP';
  return false;
}

/** Nightscout: learned upload lag, fetch when the next reading should have arrived. */
function planNightscout(state, ts, now) {
  if (!ts) { state.due = now + 60000; return; }
  var nowSec = Math.floor(now / 1000);
  // Sensor interval: the faces have a setting, here the first change of the reading tells
  // (1 min: Libre 3, Juggluco). Until then ask once a minute.
  if (state.seenTs && ts > state.seenTs && nowSec - state.fetchedAt < 150) state.sensor = ts - state.seenTs < 150 ? 60 : 300;
  var sensor = state.sensor || 60;
  if (state.seenTs && ts > state.seenTs) {
    var sample = Math.max(0, nowSec - ts), lag = state.lag || 0;
    var lower = state.missed ? state.fetchedAt - ts : -1;
    if (state.missed && nowSec - state.fetchedAt <= 20) lag = sample > lag ? sample : Math.round((lag + sample) / 2);
    else if (lower > lag) lag = Math.round((lower + sample) / 2);
    else lag = Math.min(lag, sample);
    state.lag = Math.min(lag, sensor);
  }
  state.missed = ts === state.seenTs;
  state.seenTs = ts; state.fetchedAt = nowSec;
  if (!state.sensor) { state.due = now + 50000; return; }
  var due = ts + sensor + Math.max(30, (state.lag || 0) + 10), probe = ts + sensor + Math.max(30, Math.round((state.lag || 0) / 2));
  var delay = due - nowSec;
  if (due - probe >= 30 && probe > nowSec + 5) delay = probe - nowSec;
  if (delay < 15) delay = nowSec - due > 120 ? 60 : 15;
  if (delay > 900) delay = 300;
  state.due = now + delay * 1000;
}

/** Answer without a request (or after a failed one). */
function stored(omp, state, last, now) {
  if (state.status === 'NO_APP') return { status: 'NO_APP' };
  if (last && now - last.fetchedAt < (omp ? OMP_KEEP_MS : KEEP_LAST_MS)) return { status: ageStatus(last), reading: last };
  return { status: state.status || 'NO_CONN' };
}

/** The current reading, falling back to the stored one; never throws. `force`: settings page. */
async function current(force, ask) {
  var s = settings(), omp = s.source === 'ipumpmini';
  var ns = pebbleUrl(s.nsUrl, s.nsToken);
  if (!omp && !ns) return { status: 'NO_URL' };
  var last = load(LAST_KEY, null), sync = load(SYNC_KEY, null), state = load(STATE_KEY, {});
  var now = Date.now(), reading = null, askFallback = false;
  if (sync && !sync.window) sync.window = 25000;
  // (a due time far ahead = the phone's clock was changed)
  var gap = state.polledAt ? now - state.polledAt : 0;
  if (gap > 45000) log('PAUSE: no poll for ' + Math.round(gap / 1000) + ' s (Pebble app suspended or not subscribed)');
  state.polledAt = now;
  // A request of the watch (js/cgm.js: property ask_<time>) is passed on at once, like in the
  // faces; the same marker comes with every later poll of that subscription and counts once.
  var asked = !!(ask && ask !== state.ask);
  if (asked) { state.ask = ask; log('asked by the watch'); }
  if (!force && !asked && state.due && now < state.due && state.due - now < 16 * 60000) {
    save(STATE_KEY, state);
    var kept = stored(omp, state, last, now);
    log('wait ' + Math.round((state.due - now) / 1000) + ' s, ' + kept.status + ', reading ' + (last ? ago(last.ts * 1000, now) : '-') + ' old');
    return kept;
  }

  if (omp) {
    // iOS may leave a request unanswered until the host ends this run after 20 s: such a run
    // leaves `pending` behind and counts as failed.
    if (state.pending) log('last iPump-mini request ' + ago(state.pending, now) + ' ago was never answered');
    var guessed = state.guess;
    if (state.pending && !force) askFallback = ompFailed(state, sync, state.pending, s.ompFallback && ns);
    if (state.guess !== guessed && !askFallback) {
      // Requests hang and there is no schedule: this run would not be answered either. Answer
      // once without a request, so that the watch gets the made-up wake and starts searching.
      state.pending = 0; state.due = 0;
      save(STATE_KEY, state);
      return stored(omp, state, last, now);
    }
    state.pending = now;
    save(STATE_KEY, state);
    if (!askFallback) {
      try {
        reading = await readPebble(pebbleUrl(s.ompUrl || DEFAULTS.ompUrl), 15000);
        reading.fallback = false;
        state.failSince = state.failCount = state.searchUntil = 0;
      } catch (e) {
        errors.ipumpmini = describe(e);
        log('iPump-mini failed after ' + (Date.now() - now) + ' ms: ' + e);
        askFallback = ompFailed(state, sync, now, s.ompFallback && ns) || (force && s.ompFallback && ns);
      }
    }
    state.pending = 0;
    if (askFallback) {
      state.nsTryAt = now;
      save(STATE_KEY, state);
      try {
        reading = await readPebble(ns, 10000);
        reading.fallback = true;
        state.nsOkAt = now;
      } catch (e) { errors.nightscout = describe(e); log('Nightscout failed after ' + (Date.now() - now) + ' ms: ' + e); }
    }
    sync = load(SYNC_KEY, null);
    if (sync && !sync.window) sync.window = 25000;
    planOmp(state, sync, now);
  } else {
    state.due = now + 60000;             // in case the host ends this run
    save(STATE_KEY, state);
    try {
      reading = await readPebble(ns, 15000);
      reading.fallback = false;
      planNightscout(state, reading.ts, now);
    } catch (e) {
      errors.nightscout = describe(e);
      log('Nightscout failed after ' + (Date.now() - now) + ' ms: ' + e);
      state.status = e.noData ? 'NO_DATA' : 'NO_CONN';
      planNightscout(state, 0, now);
    }
  }
  if (reading) { state.status = null; save(LAST_KEY, reading); last = reading; }
  save(STATE_KEY, state);
  if (reading) log((reading.fallback ? 'FALLBACK ' : 'OK ') + reading.sgv + ', ' + ago(reading.ts * 1000, now) + ' old, took ' + (Date.now() - now) + ' ms');
  log('next request in ' + Math.round((state.due - now) / 1000) + ' s' + (omp && sync && sync.next ? ', wake known for ' + clock(sync.next / 1000) : '') +
      (state.failSince ? ', failing ' + ago(state.failSince, now) + ' / ' + state.failCount + 'x' : '') + (state.searchUntil > now ? ', searching' : ''));
  return reading ? { status: ageStatus(reading), reading: reading } : stored(omp, state, last, now);
}

function ageStatus(reading) { return Date.now() / 1000 - reading.ts > SENSOR_SEC * 2 ? 'OLD' : 'OK'; }

// ── Formatting ───────────────────────────────────────────────────────────────
var ARROWS = [['doubleup', '^^'], ['singleup', '^'], ['fortyfiveup', '/'], ['flat', '->'],
              ['fortyfivedown', '\\'], ['singledown', 'v'], ['doubledown', 'vv']];
function arrow(direction) {
  var d = String(direction || '').toLowerCase();
  for (var i = 0; i < ARROWS.length; i++) if (d.indexOf(ARROWS[i][0]) >= 0) return ARROWS[i][1];
  if (d === 'up') return '^';
  if (d === 'down') return 'v';
  return '';
}
function valueText(mgdl, mmol) { return mmol ? (mgdl / 18).toFixed(1) : String(Math.round(mgdl)); }
function deltaText(mgdl, mmol) {
  if (!isFinite(mgdl)) return '';
  var v = mmol ? Math.round(mgdl / 18 * 10) / 10 : Math.round(mgdl);
  return (v >= 0 ? '+' : '-') + (mmol ? Math.abs(v).toFixed(1) : String(Math.abs(v)));
}
function clock(tsSec) {
  var d = new Date(tsSec * 1000);
  return (d.getHours() < 10 ? '0' : '') + d.getHours() + ':' + (d.getMinutes() < 10 ? '0' : '') + d.getMinutes();
}
var STATUS_TEXT = { NO_URL: 'Set up CGM', NO_DATA: 'No reading', NO_CONN: 'No connection',
                    NO_APP: 'Open iPump-mini', OLD: 'Old reading' };

function text(t) { return { shortText: { text: t } }; }

function instance(result) {
  var mmol = settings().units === 'mmol';
  var unit = mmol ? 'mmol/L' : 'mg/dL';
  var r = result.reading;
  var p = { name: text('Glucose'), status: text(result.status) };
  // Next iPump-mini wake: the watch has the reading fetched right then. Also without a reading:
  // the face must not lose the rhythm while the app is gone.
  var sync = null;
  if (settings().source === 'ipumpmini') sync = load(SYNC_KEY, null) || { next: load(STATE_KEY, {}).guess, interval: SENSOR_SEC * 1000 };
  if (sync && sync.next) {
    p.next_wake = { timestamp: { value: Math.round(sync.next / 1000) }, numericValue: { value: Math.round(sync.interval / 1000), unit: 's' } };
  }
  if (!r) {
    p.glucose = { shortText: { text: '---' }, longText: { text: STATUS_TEXT[result.status] || result.status } };
    p.summary = { shortText: { text: STATUS_TEXT[result.status] || '---' },
                  longText: { text: STATUS_TEXT[result.status] || '---' } };
    return { instanceId: 'current', properties: p };
  }
  var value = valueText(r.sgv, mmol), delta = deltaText(r.delta, mmol), trend = arrow(r.direction);
  var summary = [value, trend, delta].filter(Boolean).join(' ');
  p.glucose = { shortText: { text: value }, longText: { text: value + ' ' + unit },
                numericValue: { value: r.sgv, unit: 'mg/dL', min: 40, max: 400 } };
  p.delta = { shortText: { text: delta || '?' } };
  if (isFinite(r.delta)) p.delta.numericValue = { value: Math.round(r.delta * 10) / 10, unit: 'mg/dL' };
  p.trend = { shortText: { text: trend || '-' }, longText: { text: r.direction || 'NONE' } };
  p.summary = { shortText: { text: summary },
                longText: { text: summary + ' ' + unit + (result.status === 'OK' ? '' : ' (' + STATUS_TEXT[result.status] + ')') } };
  p.time = { shortText: { text: clock(r.ts) }, timestamp: { value: r.ts } };
  p.fallback = { boolean: { value: !!r.fallback } };
  return { instanceId: 'current', properties: p };
}

/** When the next reading is due: after the next iPump-mini wake, or one sensor interval after this one. */
function validUntil(result) {
  var now = Date.now(), due = now + 60000;
  var sync = load(SYNC_KEY, null);
  if (settings().source === 'ipumpmini' && sync && sync.next) {
    due = sync.next;
    while (due < now) due += sync.interval;
    due += 5000;
  } else if (result.reading && result.status === 'OK') {
    due = (result.reading.ts + SENSOR_SEC + 45) * 1000;
  }
  return Math.max(now + 30000, Math.min(due, now + SENSOR_SEC * 1000));
}

Pebble.registerSourceHandler(async function (request, respond) {
  var ask = ((request && request.properties) || []).filter(function (p) { return /^ask_\d+$/.test(p); })[0];
  var result = await current(false, ask);
  respond.data({ validUntilMs: validUntil(result), instances: [instance(result)] });
});

// ── Settings page ────────────────────────────────────────────────────────────
/** Permission states the page can show ('granted' | 'prompt' | 'denied'); empty if unknown. */
async function permissions(s) {
  var out = {}, q = typeof Pebble !== 'undefined' && Pebble.permissions && Pebble.permissions.query;
  if (!q) return out;
  // Every server this setup talks to: a local one (Juggluco, xDrip+, iPump-mini) needs
  // LocalNetwork, anything else Internet/<host>.
  var urls = [];
  if (s.source === 'ipumpmini') urls.push(pebbleUrl(s.ompUrl || DEFAULTS.ompUrl));
  if (s.source !== 'ipumpmini' || s.ompFallback) urls.push(pebbleUrl(s.nsUrl));
  for (var i = 0; i < urls.length; i++) {
    var host = hostOf(urls[i]).replace(/^\[|\]$/g, '').toLowerCase();
    if (!host) continue;
    try {
      if (isLocalHost(host)) out.localNetwork = await Pebble.permissions.query('LocalNetwork');
      else out.internet = await Pebble.permissions.query('Internet/' + host);
    } catch (e) {}
  }
  return out;
}

Pebble.registerConfigHandler(async function (message, respond) {
  var type = message && message.type;
  if (type === 'get') {
    respond({ settings: settings() });
  } else if (type === 'save' || type === 'test') {
    if (type === 'save') {
      var s = settings(), incoming = message.settings || {};
      Object.keys(DEFAULTS).forEach(function (k) { if (incoming[k] !== undefined) s[k] = incoming[k]; });
      save(SETTINGS_KEY, s);
      try { [LAST_KEY, SYNC_KEY, STATE_KEY].forEach(function (k) { localStorage.removeItem(k); }); } catch (e) {}
    }
    var result = await current(true);
    if (type === 'save') Pebble.refreshSources([SOURCE]);
    var inst = instance(result).properties;
    respond({ status: result.status, text: inst.summary.longText.text,
              time: inst.time ? inst.time.shortText.text : '', errors: errors,
              permissions: await permissions(settings()) });
  } else {
    respond({ error: 'unknown message' });
  }
});

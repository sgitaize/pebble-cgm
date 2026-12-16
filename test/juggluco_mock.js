// A stand-in for Juggluco's local Nightscout web server, for tests (node test/juggluco_mock.js).
//
// Reproduces /pebble byte for byte as Juggluco builds it, from its source
// (github.com/j-kaltes/Juggluco, Common/src/main/cpp/net/watchserver/watchserver.cpp,
// commit 81f5968, 2026-11-15):
//   - pebbleinterpret(): {"status":[{"now":<ms>}],"bgs":[…],"cals":[]}
//   - pebbleitem(): {"sgv":"<mg/dL as %d | mmol/L as %.1f>","trend":<n>,"direction":"<name>","datetime":<ms>}
//     the newest reading also gets ,"bgdelta":"%.2f","iob":"%.2f" – bgdelta is
//     getdelta() = change per minute × 5, always mg/dL, also in mmol mode.
//   - units: the app setting, overridden by ?units=mmol / ?units=<anything else> (mg/dL).
//     count=<n> readings (default 1).
//   - Answers only 127.0.0.1 / ::ffff:127.0.0.1 unless "remote" is set (localhostonly).
//   - With an API secret: the request needs it as ?token=<secret>, the api_secret header
//     (plain or SHA-1) or as the first path segment; otherwise 403 "api_secret wrong".
//   - No readings: givenothing(), a 200 with the body {}.
// Plain HTTP on port 17580 (17581 is its TLS port, off by default).
'use strict';
var http = require('http');
var crypto = require('crypto');

// getdeltanamefromindex() and getdeltaindex() (glucose.cpp, DOUBLETHRESHOLD 3.0 without
// XDRIPARROWS), copied with their quirk: the "SingleDown" branch tests rate > 3, so every
// rate <= -2 mg/dL/min is "DoubleDown".
var TRENDS = ['', 'DoubleUp', 'SingleUp', 'FortyFiveUp', 'Flat', 'FortyFiveDown', 'SingleDown', 'DoubleDown'];
function trendIndex(rate) {
  if (rate >= 3) return 1;
  if (rate >= 2) return 2;
  if (rate >= 1) return 3;
  if (rate > -1) return 4;
  if (rate > -2) return 5;
  if (rate > 3) return 6;
  if (isNaN(rate)) return 0;
  return 7;
}

/** The /pebble body for `readings` (newest first): pebbleinterpret() + pebbleitem(). */
function pebbleBody(o) {
  var readings = o.readings || [], now = o.now || Date.now();
  if (!readings.length) return '{}\n';
  var bgs = readings.map(function (r, i) {
    var t = trendIndex(r.perMin === undefined ? NaN : r.perMin);
    var sgv = o.mmol ? (r.mgdl / 18.0182).toFixed(1) : String(Math.round(r.mgdl));   // convfactordL
    var dt = (Math.floor(now / 1000) - (r.agoSec || 0)) * 1000;
    var item = '{"sgv":"' + sgv + '","trend":' + t + ',"direction":"' + TRENDS[t] + '","datetime":' + dt;
    if (i === 0) item += ',"bgdelta":"' + (isNaN(r.perMin) ? 0 : r.perMin * 5).toFixed(2) + '","iob":"0.00"';
    return item + '}';
  });
  return '{"status":[{"now":' + Math.floor(now / 1000) * 1000 + '}],"bgs":[' + bgs.join(',') + '],"cals":[]}';
}

/**
 * start({ port, mmol, secret, remote, readings: [{ mgdl, perMin, agoSec }] }) → Promise<{ server, hits, url }>
 * readings newest first; hits records every request (url, headers, status).
 */
function start(o) {
  o = o || {};
  var hits = [];
  var server = http.createServer(function (req, res) {
    var addr = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
    var hit = { url: req.url, headers: req.headers, from: addr };
    hits.push(hit);
    function send(status, type, body) {
      hit.status = status;
      res.writeHead(status, { 'Content-Type': type, 'Access-Control-Allow-Origin': '*', 'Content-Length': Buffer.byteLength(body) });
      res.end(body);
    }
    if (!o.remote && addr !== '127.0.0.1') { req.socket.destroy(); hit.status = 'closed'; return; }
    var u = new URL(req.url, 'http://127.0.0.1');
    var path = u.pathname.replace(/^\/+/, '');
    if (o.secret) {
      var header = req.headers['api_secret'] || req.headers['api-secret'] || '';
      var sha1 = crypto.createHash('sha1').update(o.secret).digest('hex');
      var ok = u.searchParams.get('token') === o.secret || u.searchParams.get('token') === sha1 ||
               header === o.secret || header.toLowerCase() === sha1;
      if (!ok && path.indexOf(o.secret + '/') === 0) { ok = true; path = path.slice(o.secret.length + 1); }
      if (!ok) return send(403, 'text/plain', 'api_secret wrong: \n');
    }
    if (path !== 'pebble') return send(404, 'text/plain', 'Not Found\n');
    var mmol = !!o.mmol;
    var units = u.searchParams.get('units');
    if (units !== null) mmol = units.indexOf('mmol') === 0;
    var count = parseInt(u.searchParams.get('count') || '1', 10) || 1;
    send(200, 'application/json', pebbleBody({ mmol: mmol, readings: (o.readings || []).slice(0, count) }));
  });
  return new Promise(function (resolve, reject) {
    server.once('error', reject);
    server.listen(o.port || 0, o.remote ? '0.0.0.0' : '127.0.0.1', function () {
      resolve({ server: server, hits: hits, url: 'http://127.0.0.1:' + server.address().port });
    });
  });
}
module.exports = { start: start, pebbleBody: pebbleBody, TRENDS: TRENDS };

// CLI for the emulator suite: node juggluco_mock.js <port> <mg/dL> <mg/dL per min> <age s> [mmol] [secret]
if (require.main === module) {
  var a = process.argv.slice(2);
  start({ port: +a[0] || 17580, mmol: a[4] === 'mmol', secret: a[5] || '',
          readings: [{ mgdl: +a[1] || 142, perMin: a[2] === undefined ? 0.6 : +a[2], agoSec: +a[3] || 120 }] })
    .then(function (m) {
      console.log('juggluco mock on ' + m.url);
      var seen = 0;
      setInterval(function () {
        for (; seen < m.hits.length; seen++) console.log('GET ' + m.hits[seen].url + ' -> ' + m.hits[seen].status);
      }, 200);
    });
}

// js/fields.js: formatting, subscriptions, catalogue. Values as declared by plugins in the store.
var assert = require('assert');
var LCD = { max: 5, lcd: true, freeDot: true }, ROW = { max: 5, lcd: true }, EDGE = { max: 16 };
var subs, sent, plugins;
global.Pebble = {
  subscribeToSource: function (c) { subs.push(c); return { unsubscribe: function () { c.gone = true; } }; },
  enumeratePlugins: function () { return plugins; }
};
var make = require('../js/fields.js'), f = make.format;
var tests = {};
function face(perms) {
  subs = []; sent = [];
  return make({ name: 't', permissions: perms || [], send: function (t) { sent.push(t); } });
}
function text(t) { return { shortText: { text: t } }; }

tests['format: texts'] = function () {
  assert.strictEqual(f(text('72°F'), LCD), '72F');
  assert.strictEqual(f(text('84%'), LCD), '84%');
  assert.strictEqual(f(text('21,5°'), LCD), '21.5');
  assert.strictEqual(f(text('1,234'), LCD), '1234');
  assert.strictEqual(f(text('−3'), LCD), '-3');
  assert.strictEqual(f(text('Müll'), LCD), 'MUELL');
  assert.strictEqual(f(text('Zahnarzt'), LCD), 'ZAHNA');
  assert.strictEqual(f(text('Müll raus 😀'), EDGE).indexOf('Müll raus'), 0);
  assert.strictEqual(f({ shortText: { text: 'Cloudy' }, longText: { text: 'Partly cloudy' } }, EDGE), 'Partly cloudy');
  assert.strictEqual(f(text('Café Tür €5 😀'), { max: 16, latin: true }), 'Cafe Tür 5');
  assert.strictEqual(f(undefined, LCD), '');
  assert.strictEqual(f({ icon: { pixels: '' } }, LCD), '');
};
tests['format: numbers'] = function () {
  function n(v, unit) { return { numericValue: { value: v, unit: unit } }; }
  assert.strictEqual(f(n(1234.56), LCD), '1234.6');
  assert.strictEqual(f(n(1234.56), ROW), '1235');
  assert.strictEqual(f(n(84, '%'), LCD), '84%');
  assert.strictEqual(f(n(0), LCD), '0');
  assert.strictEqual(f(n(1234567), LCD), '1235K');
  assert.strictEqual(f(n(null), LCD), '');
  // a number beats a cut-off text
  assert.strictEqual(f({ shortText: { text: 'USD 98765.43' }, numericValue: { value: 98765.43 } }, LCD), '98765');
};
tests['format: time, on/off, series'] = function () {
  var d = new Date(2026, 11, 24, 7, 5);
  assert.strictEqual(f({ timestamp: { value: d.getTime() / 1000 } }, LCD), '07:05');
  assert.strictEqual(f({ boolean: { value: false } }, LCD), 'OFF');
  var start = 1000000, s = { series: { start: start, stepSec: 3600, numericValue: { values: [1, 2, null] } } };
  assert.strictEqual(f(s, LCD, start + 3700), '2');
  assert.strictEqual(f(s, LCD, start + 7300), '');
  assert.strictEqual(f(s, LCD, start + 99999), '');
};
tests['slots: one subscription per source, one line per slot'] = function () {
  var x = face();
  x.set([{ spec: 'calendar/event/name|2|', max: 5, lcd: true }, null, { spec: 'calendar/event/starts_at|1|', max: 5, lcd: true },
         { spec: 'phone/phone_state/battery_level|1|abc', max: 5, lcd: true }]);
  assert.strictEqual(subs.length, 2);
  assert.deepStrictEqual(subs[0].properties, ['name', 'starts_at']);
  assert.strictEqual(subs[1].plugin, 'abc');
  assert.strictEqual(sent[0], '--\n\n--\n--');
  subs[0].onData({ validUntilMs: Date.now() + 1000, instances: [
    { instanceId: 'a', properties: { name: text('One'), starts_at: text('9:30') } }, { instanceId: 'b', properties: { name: text('Two') } }] });
  assert.strictEqual(sent[1], 'TWO\n\n9:30\n--');
  subs[1].onError({ code: 'PERMISSION_DENIED' });
  assert.strictEqual(sent[2], 'TWO\n\n9:30\nPERM');
  var n = sent.length;
  subs[0].onData({ validUntilMs: Date.now() - 1, instances: [] });
  assert.strictEqual(sent[n], '--\n\n--\nPERM');
  x.set([null]);
  assert.ok(subs[0].gone && subs[1].gone);
  subs[0].onData({ instances: [] });
  assert.strictEqual(sent.length, n + 1, 'late data of old settings is ignored');
};
tests['slots: broken specs and old Pebble apps'] = function () {
  var x = face();
  x.set([{ spec: 'nonsense', max: 5 }, { spec: '', max: 5 }]);
  assert.strictEqual(subs.length, 0);
  var keep = Pebble.subscribeToSource;
  delete Pebble.subscribeToSource;
  x.set([{ spec: 'a/b/c|1|', max: 5 }]);
  Pebble.subscribeToSource = keep;
  assert.strictEqual(sent[0], 'APP');
  x.stop();
};
tests['catalogue: only readable, showable values'] = function () {
  plugins = [
    { uuid: 'u1', name: 'Weather', sources: [{ category: 'weather', items: ['location'], callerPermissions: [{ name: 'Location' }],
      properties: { temperature: ['shortText'], sky: ['image'], hourly: ['series.numericValue'] } }] },
    { uuid: 'u2', name: 'Secret', sources: [{ category: 'x', items: ['y'], callerPermissions: ['Other'], properties: { a: ['shortText'] } }] },
    { uuid: 'u3', name: 'Actions only', sources: [] }];
  assert.deepStrictEqual(face(['Location']).catalogue(), [['u1', 'Weather', [['weather', 'location', ['temperature', 'hourly']]]]]);
};

var failed = 0;
Object.keys(tests).forEach(function (name) {
  try { tests[name](); console.log('ok   ' + name); } catch (e) { failed++; console.log('FAIL ' + name + '\n' + e.stack); }
});
console.log(Object.keys(tests).length - failed + '/' + Object.keys(tests).length);
process.exit(failed ? 1 : 0);

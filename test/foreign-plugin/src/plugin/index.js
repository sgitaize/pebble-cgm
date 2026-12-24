// Test plugin for scripts/fields_suite.sh: fixed values, no network.
Pebble.registerSourceHandler(function (request, respond) {
  var now = Math.floor(Date.now() / 1000), until = Date.now() + 5 * 60000;
  if (request.item === 'reading') {
    respond.data({ validUntilMs: until, instances: [{ instanceId: 'site', properties: {
      glucose: { shortText: { text: '7.9' }, longText: { text: '7.9 mmol/L' }, numericValue: { value: 7.9, unit: 'mmol/L' } },
      delta: { shortText: { text: '+0.2' }, numericValue: { value: 0.2, unit: 'mmol/L' } },
      trend: { shortText: { text: 'Up' }, longText: { text: 'Rising slowly' } },
      reading_time: { timestamp: { value: now - 120 }, shortText: { text: 'now' } } } }] });
    return;
  }
  respond.data({ validUntilMs: until, instances: [
    { instanceId: 'a', properties: {
      name: { shortText: { text: 'Car' }, longText: { text: 'Elroq in the garage' } },
      temperature: { shortText: { text: '21.5°C' }, numericValue: { value: 21.5, unit: '°C' } },
      price: { numericValue: { value: 98765.43, unit: 'EUR' } },
      on: { boolean: { value: true } }, due: { timestamp: { value: now + 3600 } },
      level: { shortText: { text: '84%' }, numericValue: { value: 84, unit: '%', min: 0, max: 100 } } } },
    { instanceId: 'b', properties: {
      name: { shortText: { text: 'Müll' }, longText: { text: 'Müll rausbringen' } },
      level: { shortText: { text: '7%' }, numericValue: { value: 7, unit: '%', min: 0, max: 100 } } } }] });
});

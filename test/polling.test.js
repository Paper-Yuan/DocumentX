const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function setup(extra = {}) {
  const source = fs.readFileSync(require.resolve('../apps/desktop/desktop_hub/public/app.js'), 'utf8');
  const timers = [];
  const document = new EventTarget();
  document.hidden = true;
  const start = vm.runInNewContext(
    '(' + source.match(/function startPolling\([\s\S]*?\n  }/)[0] + ')',
    { document, setInterval: tick => timers.push(tick), ...extra }
  );
  return { start, document, timers };
}

test('hidden tabs keep chat active and refresh visible data on return', async () => {
  const { start, document, timers } = setup();
  const calls = [];
  start(() => calls.push('files'), 6000);
  start(() => calls.push('chat'), 1200, true);
  await Promise.all(timers.map(tick => tick()));
  assert.deepEqual(calls, ['chat']);
  document.hidden = false;
  document.dispatchEvent(new Event('visibilitychange'));
  assert.deepEqual(calls, ['chat', 'files', 'chat']);
});

test('a slow poll cannot overlap itself and failures release the next tick', async () => {
  const { start, timers } = setup();
  let count = 0;
  const request = Promise.withResolvers();
  start(() => ++count === 1 ? request.promise : undefined, 100, true);
  const first = timers[0]();
  await timers[0]();
  assert.equal(count, 1);
  request.reject(new Error('timeout'));
  await assert.rejects(first, /timeout/);
  await timers[0]();
  assert.equal(count, 2);
});

test('background chat polling is throttled while hidden and resumes immediately on return', async () => {
  let now = 100000;
  const { start, document, timers } = setup({ Date: { now: () => now } });
  const calls = [];
  start(() => calls.push('chat'), 1200, true);

  await timers[0]();
  assert.deepEqual(calls, ['chat']);

  now += 1200;
  await timers[0]();
  assert.deepEqual(calls, ['chat'], 'a hidden tab must not poll chat every 1.2s');

  now += 4800;
  await timers[0]();
  assert.deepEqual(calls, ['chat', 'chat'], 'hidden chat polling should run again after 6s');

  document.hidden = false;
  document.dispatchEvent(new Event('visibilitychange'));
  assert.deepEqual(calls, ['chat', 'chat', 'chat'], 'returning to the tab should refresh immediately');
});

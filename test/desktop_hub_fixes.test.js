/**
 * Regression tests for the desktop hub low-risk fixes and hot-path cleanup:
 *   - #10(a) changing the vault directory keeps saved device names
 *   - #10(b) radar blips are placed by each device's own lastSeen
 *   - #10(c) message relay times out and drains the target response
 *   - #10(d) message cursors are assigned by the hub, not the client clock
 *   - #10(e) the portal starts vault polling only after pairing
 *   - #8     files/list shape (no history) and chat history save cap
 *   - #7     static ETag/Last-Modified 304 and single favicon source
 *
 * Run: node --test test/*.test.js
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const vm = require('node:vm');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const HUB_DIR = path.join(ROOT, 'apps', 'desktop', 'desktop_hub');
const SERVER = path.join(HUB_DIR, 'server.js');
const APP_JS = path.join(HUB_DIR, 'public', 'app.js');
const PORTAL = path.join(HUB_DIR, 'public', 'portal.html');
const ANDROID_PORTAL = path.join(ROOT, 'apps', 'android', 'com', 'app', 'src', 'main', 'assets', 'portal.html');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'safedrop-desktop-fixes-'));
const CONFIG = path.join(TMP, 'config.json');
const TRUST = path.join(TMP, 'trust.json');
const VAULT = path.join(TMP, 'vault');
const NEW_VAULT = path.join(TMP, 'vault-2');
const WRAPPER = path.join(TMP, 'relay-wrapper.js');
const CONTROL = path.join(TMP, 'relay-control.json');
const RELAY_LOG = path.join(TMP, 'relay-log.jsonl');
const NET_LOG = path.join(TMP, 'network-interface-calls.txt');
const RELAY_CANDIDATES = ['10.200.200.200', '10.200.200.201'];

let hub = null;
let hubPort = 0;
let hubLog = '';
let relayHost = RELAY_CANDIDATES[0];

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

function request(pathname, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const req = http.request({
      host: '127.0.0.1',
      port: hubPort,
      path: pathname,
      method,
      headers: Object.assign(
        payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {},
        headers
      )
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks)
      }));
    });
    req.setTimeout(8000, () => req.destroy(new Error(`request timed out: ${method} ${pathname}`)));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function readRelayLog() {
  if (!fs.existsSync(RELAY_LOG)) return [];
  return fs.readFileSync(RELAY_LOG, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
}

before(async () => {
  fs.mkdirSync(VAULT, { recursive: true });
  fs.mkdirSync(NEW_VAULT, { recursive: true });
  fs.writeFileSync(CONFIG, JSON.stringify({
    downloadDir: VAULT,
    deviceNames: { 'fp-alice-0001': 'Alice' }
  }, null, 2));
  fs.writeFileSync(CONTROL, JSON.stringify({ mode: 'timeout', delayMs: 30 }));
  fs.writeFileSync(RELAY_LOG, '');
  fs.writeFileSync(NET_LOG, '0');

  fs.writeFileSync(WRAPPER, `
const http = require('http');
const fs = require('fs');
const os = require('os');
const { EventEmitter } = require('events');
let networkInterfaceCalls = 0;
const realNetworkInterfaces = os.networkInterfaces;
os.networkInterfaces = function () {
  networkInterfaceCalls++;
  try { fs.writeFileSync(process.env.TEST_NET_LOG, String(networkInterfaceCalls)); } catch (_) {}
  return realNetworkInterfaces.apply(this, arguments);
};
const targets = new Set((process.env.TEST_RELAY_HOSTS || '').split(',').filter(Boolean));
const controlPath = process.env.TEST_RELAY_CONTROL;
const logPath = process.env.TEST_RELAY_LOG;
const realRequest = http.request;
function log(event) {
  fs.appendFileSync(logPath, JSON.stringify(event) + '\\n');
}
http.request = function (options, callback) {
  if (!options || !targets.has(options.hostname)) return realRequest.apply(this, arguments);
  const req = new EventEmitter();
  req.write = () => {};
  req.setTimeout = () => {};
  req.destroy = (err) => {
    log({ event: 'destroy', error: err && err.message });
    if (err) req.emit('error', err);
  };
  req.end = () => {
    const control = JSON.parse(fs.readFileSync(controlPath, 'utf8'));
    log({ event: 'end', timeoutListeners: req.listenerCount('timeout'), errorListeners: req.listenerCount('error') });
    setTimeout(() => {
      if (control.mode === 'timeout') {
        log({ event: 'emit-timeout' });
        req.emit('timeout');
      } else {
        const res = new EventEmitter();
        res.resume = () => log({ event: 'resume' });
        callback(res);
      }
    }, control.delayMs || 20);
  };
  return req;
};
require(process.env.TEST_HUB_SERVER);
`);

  hubPort = await freePort();
  hub = spawn(process.execPath, [WRAPPER], {
    env: {
      ...process.env,
      PORT: String(hubPort),
      SAFEDROP_TLS: 'off',
      SAFEDROP_CONFIG: CONFIG,
      SAFEDROP_TRUST_FILE: TRUST,
      TEST_HUB_SERVER: SERVER,
      TEST_RELAY_HOSTS: RELAY_CANDIDATES.join(','),
      TEST_RELAY_CONTROL: CONTROL,
      TEST_RELAY_LOG: RELAY_LOG,
      TEST_NET_LOG: NET_LOG
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  hub.stdout.on('data', (chunk) => { hubLog += chunk.toString(); });
  hub.stderr.on('data', (chunk) => { hubLog += chunk.toString(); });

  let ready = false;
  for (let i = 0; i < 80; i++) {
    if (hub.exitCode !== null) break;
    try {
      const res = await request('/health');
      if (res.status === 200) { ready = true; break; }
    } catch (_) {}
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  assert.ok(ready, `hub did not become ready:\n${hubLog}`);

  const info = JSON.parse((await request('/api/v1/info')).body);
  relayHost = RELAY_CANDIDATES.find((ip) => ip !== info.localIp) || RELAY_CANDIDATES[0];
});

after(async () => {
  if (hub && hub.exitCode === null) {
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try { hub.kill(); } catch (_) {}
        resolve();
      }, 2000);
      hub.once('exit', () => { clearTimeout(timer); resolve(); });
      try { hub.kill(); } catch (_) { clearTimeout(timer); resolve(); }
    });
  }
  fs.rmSync(TMP, { recursive: true, force: true });
});

test('#10(a) changing the vault directory keeps saved device names', async () => {
  const res = await request('/api/v1/settings/dir', {
    method: 'POST',
    body: { dir: NEW_VAULT }
  });
  assert.equal(res.status, 200, res.body.toString());
  const saved = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
  assert.equal(saved.downloadDir, path.resolve(NEW_VAULT));
  assert.equal(saved.deviceNames['fp-alice-0001'], 'Alice', 'deviceNames were wiped by the directory change');
});

test('/api/v1/info reuses the cached network interface list', async () => {
  const before = Number(fs.readFileSync(NET_LOG, 'utf8'));
  const first = JSON.parse((await request('/api/v1/info')).body);
  const second = JSON.parse((await request('/api/v1/info')).body);
  const third = JSON.parse((await request('/api/v1/info')).body);
  const after = Number(fs.readFileSync(NET_LOG, 'utf8'));
  assert.equal(after, before, `os.networkInterfaces() was called ${after - before} times across three /api/v1/info requests`);
  assert.equal(first.code, 0);
  assert.ok(Array.isArray(first.availableIps));
  assert.equal(first.localIp, second.localIp);
  assert.deepEqual(first.availableIps, second.availableIps);
  assert.deepEqual(first.availableIps, third.availableIps);
});

test('#10(b) radar blip radius follows each device lastSeen', () => {
  const source = fs.readFileSync(APP_JS, 'utf8');
  const match = source.match(/function renderRadarBlips\(\) \{[\s\S]*?\n  \}/);
  assert.ok(match, 'renderRadarBlips() not found in app.js');
  const appended = [];
  const sandbox = {
    dom: {
      radarBlips: {
        replaceChildren() { appended.length = 0; },
        appendChild(el) { appended.push(el); }
      }
    },
    document: { createElement() { return { style: {}, className: '', title: '' }; } },
    state: { devices: [], targetDevice: null, devicesUpdatedAt: Date.now() },
    getDeviceDisplayName: (dev) => dev.name
  };
  const render = vm.runInNewContext(`(${match[0]})`, sandbox);
  const now = Date.now();
  sandbox.state.devices = [
    { id: 'fresh', ip: '192.168.1.11', name: 'Fresh', lastSeen: now },
    { id: 'stale', ip: '192.168.1.12', name: 'Stale', lastSeen: now - 12000 }
  ];
  render();
  assert.equal(appended.length, 2);
  const radiusOf = (el) => Math.hypot(parseFloat(el.style.left) - 74, parseFloat(el.style.top) - 74);
  const freshRadius = radiusOf(appended[0]);
  const staleRadius = radiusOf(appended[1]);
  assert.ok(staleRadius - freshRadius > 20,
    `expected the stale blip farther out: fresh=${freshRadius.toFixed(1)} stale=${staleRadius.toFixed(1)}`);
});

test('#10(c) message relay times out and drains the target response', async () => {
  fs.writeFileSync(CONTROL, JSON.stringify({ mode: 'timeout', delayMs: 30 }));
  fs.writeFileSync(RELAY_LOG, '');
  const started = Date.now();
  const timeoutRes = await request('/api/v1/message/send', {
    method: 'POST',
    body: {
      text: 'relay timeout probe',
      targetIp: relayHost,
      targetPort: 8899,
      senderId: 'relay-test'
    }
  });
  const elapsed = Date.now() - started;
  assert.equal(timeoutRes.status, 200, timeoutRes.body.toString());
  const timeoutBody = JSON.parse(timeoutRes.body);
  assert.equal(timeoutBody.status, 'stored_local');
  assert.match(String(timeoutBody.warning), /timed out/i);
  assert.ok(elapsed < 2000, `relay hung for ${elapsed}ms instead of timing out`);
  const timeoutEvents = readRelayLog();
  assert.ok(timeoutEvents.some((e) => e.event === 'end' && e.timeoutListeners >= 1),
    'the hub did not register a timeout handler on the relay request');
  assert.ok(timeoutEvents.some((e) => e.event === 'destroy'),
    'the relay request was not destroyed after the timeout');

  fs.writeFileSync(CONTROL, JSON.stringify({ mode: 'resume' }));
  fs.writeFileSync(RELAY_LOG, '');
  const okRes = await request('/api/v1/message/send', {
    method: 'POST',
    body: {
      text: 'relay resume probe',
      targetIp: relayHost,
      targetPort: 8899,
      senderId: 'relay-test'
    }
  });
  assert.equal(okRes.status, 200, okRes.body.toString());
  assert.equal(JSON.parse(okRes.body).status, 'relayed');
  assert.ok(readRelayLog().some((e) => e.event === 'resume'),
    'the relayed response body was not drained with resume()');
});

test('#10(d) message cursors are hub-assigned and monotonic', async () => {
  const future = Date.now() + 60000;
  const past = Date.now() - 60000;
  const send = async (text, timestamp) => {
    const res = await request('/api/v1/message/send', {
      method: 'POST',
      body: {
        text,
        timestamp,
        targetId: 'cursor-peer',
        senderId: 'cursor-test'
      }
    });
    assert.equal(res.status, 200, res.body.toString());
    return JSON.parse(res.body).message;
  };
  const first = await send('first', future);
  const second = await send('second', past);
  const third = await send('third', past);
  assert.equal(first.timestamp, future, 'client timestamp should be kept for display');
  assert.equal(second.timestamp, past, 'client timestamp should be kept for display');
  assert.ok(first.cursor > 0 && first.cursor < second.cursor && second.cursor < third.cursor,
    `cursors must be strictly increasing: ${first.cursor}, ${second.cursor}, ${third.cursor}`);

  const listSince = async (since) => {
    const res = await request(`/api/v1/messages/list?peerId=cursor-peer&since=${since}`);
    assert.equal(res.status, 200, res.body.toString());
    return JSON.parse(res.body).messages;
  };
  const afterFirst = await listSince(first.cursor);
  assert.deepEqual(afterFirst.map((m) => m.text), ['second', 'third'],
    'a slower clock message sent after a future-clock message must not be filtered out');
  const afterSecond = await listSince(second.cursor);
  assert.deepEqual(afterSecond.map((m) => m.text), ['third']);
  const afterThird = await listSince(third.cursor);
  assert.deepEqual(afterThird, []);
});

test('#10(e) portal starts file polling only once a session is active', () => {
  const portalSource = fs.readFileSync(PORTAL, 'utf8');
  const androidBuild = fs.readFileSync(path.join(ROOT, 'apps', 'android', 'com', 'app', 'build.gradle'), 'utf8');
  assert.match(androidBuild, /tasks\.register\('copySafeDropPortal',\s*Copy\)[\s\S]*?portal\.html/,
    'the Android build must copy the desktop portal into its assets');
  assert.match(androidBuild, /preBuild\.dependsOn\([^)]*portalAsset/, 'portal sync must run before preBuild');
  if (fs.existsSync(ANDROID_PORTAL)) {
    assert.equal(fs.readFileSync(ANDROID_PORTAL, 'utf8'), portalSource,
      'desktop and generated APK portal.html copies drifted apart');
  }

  const match = portalSource.match(/function startFilePolling\(\) \{[\s\S]*?\n      \}/);
  assert.ok(match, 'startFilePolling() not found in portal.html');
  const calls = [];
  const intervals = [];
  const sandbox = {
    session: { active: false },
    fetchFiles: () => calls.push('fetch'),
    setInterval: (fn, ms) => { intervals.push(ms); return 42; },
    filesPollTimer: null
  };
  const startFilePolling = vm.runInNewContext(`(${match[0]})`, sandbox);
  startFilePolling();
  assert.deepEqual(calls, [], 'file list must not be fetched before pairing');
  assert.deepEqual(intervals, [], 'file polling interval must not start before pairing');
  sandbox.session.active = true;
  startFilePolling();
  assert.deepEqual(calls, ['fetch']);
  assert.deepEqual(intervals, [6000]);
  assert.equal(sandbox.filesPollTimer, 42);
  startFilePolling();
  assert.deepEqual(calls, ['fetch', 'fetch'], 'a re-pair should refresh immediately');
  assert.equal(intervals.length, 1, 'a re-pair must not stack another interval');

  assert.match(portalSource, /async function fetchFiles\(\) \{\s*if \(!session\.active\) return;/);
  assert.equal((portalSource.match(/setInterval\(fetchFiles, 6000\)/g) || []).length, 1,
    'fetchFiles interval should only be created by startFilePolling');
  assert.match(portalSource, /showToast\('已连上对方端'\);\s*startFilePolling\(\);/);
  const initBlock = portalSource.slice(
    portalSource.indexOf('const saved = await loadPeer'),
    portalSource.indexOf('setInterval(updateFilesStamp')
  );
  assert.ok(!initBlock.includes('fetchFiles()'), 'init must not call fetchFiles before pairing');
});

test('#8 files/list returns the vault without the unused history field', async () => {
  fs.writeFileSync(path.join(NEW_VAULT, 'alpha.txt'), 'hello world');
  fs.writeFileSync(path.join(NEW_VAULT, 'beta.bin'), Buffer.alloc(2048, 7));
  fs.writeFileSync(path.join(NEW_VAULT, '.hidden'), 'secret');
  const res = await request('/api/v1/files/list');
  assert.equal(res.status, 200, res.body.toString());
  const data = JSON.parse(res.body);
  assert.equal(data.code, 0);
  assert.equal(data.downloadDir, path.resolve(NEW_VAULT));
  assert.ok(!Object.prototype.hasOwnProperty.call(data, 'history'), 'files/list still returns history');
  assert.deepEqual(data.files.map((f) => f.name).sort(), ['alpha.txt', 'beta.bin']);
  const alpha = data.files.find((f) => f.name === 'alpha.txt');
  const beta = data.files.find((f) => f.name === 'beta.bin');
  assert.equal(alpha.size, 11);
  assert.equal(beta.size, 2048);
  assert.ok(!Number.isNaN(Date.parse(alpha.mtime)), `mtime is not a valid timestamp: ${alpha.mtime}`);

  fs.writeFileSync(path.join(NEW_VAULT, 'gamma.txt'), 'new file');
  const again = JSON.parse((await request('/api/v1/files/list')).body);
  assert.deepEqual(again.files.map((f) => f.name).sort(), ['alpha.txt', 'beta.bin', 'gamma.txt']);
});

test('#8 progress persistence dead code is gone', () => {
  const source = fs.readFileSync(SERVER, 'utf8');
  for (const name of ['PROGRESS_FILE', 'transferProgress', 'loadPersistedProgress', 'persistProgress', 'findMissingChunks', 'transferHistory']) {
    assert.ok(!source.includes(name), `${name} is still referenced in server.js`);
  }
});

test('#8 saveChatHistories caps each conversation and reports write failures', () => {
  const source = fs.readFileSync(APP_JS, 'utf8');
  const start = source.indexOf('const CHAT_HISTORY_LIMIT = 200;');
  const end = source.indexOf('function openChatForDevice', start);
  assert.ok(start !== -1 && end > start, 'saveChatHistories block not found in app.js');
  const script = `${source.slice(start, end)}\nthis.saveChatHistories = saveChatHistories;`;

  const store = {};
  const toasts = [];
  const ctx = {
    state: {
      peerHistories: {
        p1: Array.from({ length: 250 }, (_, i) => ({ id: `m${i}` })),
        p2: Array.from({ length: 5 }, (_, i) => ({ id: `q${i}` }))
      }
    },
    localStorage: { setItem(key, value) { store[key] = value; } },
    showToast: (msg, kind) => toasts.push({ msg, kind }),
    console
  };
  vm.runInNewContext(script, ctx);
  ctx.saveChatHistories();
  const saved = JSON.parse(store.safedrop_chat_histories);
  assert.equal(saved.p1.length, 200);
  assert.equal(saved.p1[0].id, 'm50');
  assert.equal(saved.p1[199].id, 'm249');
  assert.equal(saved.p2.length, 5);
  assert.equal(toasts.length, 0);

  const failureToasts = [];
  const warnings = [];
  const failing = {
    state: { peerHistories: { p1: [{ id: 'x' }] } },
    localStorage: { setItem() { throw new Error('QuotaExceededError'); } },
    showToast: (msg, kind) => failureToasts.push({ msg, kind }),
    console: { warn: (...args) => warnings.push(args) }
  };
  vm.runInNewContext(script, failing);
  assert.doesNotThrow(() => failing.saveChatHistories());
  assert.equal(failureToasts.length, 1, 'a failed save should tell the user');
  assert.match(String(failureToasts[0].msg), /保存失败/);
  assert.ok(warnings.some((args) => String(args.join(' ')).includes('QuotaExceededError')));
  failing.saveChatHistories();
  assert.equal(failureToasts.length, 1, 'repeated failures should not spam toasts');
});

test('#7 static assets revalidate with ETag/Last-Modified and favicon reuses app.ico', async () => {
  const appRes = await request('/app.js');
  assert.equal(appRes.status, 200);
  assert.match(String(appRes.headers['cache-control']), /no-cache/);
  assert.ok(appRes.headers.etag, 'ETag header missing');
  assert.ok(appRes.headers['last-modified'], 'Last-Modified header missing');
  assert.ok(appRes.body.length > 1000);

  const etag = appRes.headers.etag;
  const notModified = await request('/app.js', { headers: { 'If-None-Match': etag } });
  assert.equal(notModified.status, 304);
  assert.equal(notModified.body.length, 0);
  assert.equal(notModified.headers.etag, etag);

  const ims = await request('/app.js', { headers: { 'If-Modified-Since': appRes.headers['last-modified'] } });
  assert.equal(ims.status, 304);

  const changed = await request('/app.js', { headers: { 'If-None-Match': '"stale-etag"' } });
  assert.equal(changed.status, 200);
  assert.ok(changed.body.length > 1000);

  const portalRes = await request('/portal');
  assert.equal(portalRes.status, 200);
  assert.ok(portalRes.headers.etag, 'portal.html should be cacheable with an ETag too');

  const favicon = await request('/favicon.ico');
  assert.equal(favicon.status, 200);
  assert.equal(favicon.headers['content-type'], 'image/x-icon');
  assert.ok(favicon.body.equals(fs.readFileSync(path.join(ROOT, 'app.ico'))),
    '/favicon.ico should serve the repository app.ico');
  assert.ok(!fs.existsSync(path.join(HUB_DIR, 'public', 'favicon.ico')),
    'the duplicate public/favicon.ico should be gone');
  assert.ok(!fs.existsSync(path.join(ROOT, 'apps', 'desktop', 'app.ico')),
    'the duplicate apps/desktop/app.ico should be gone');
  const favicon304 = await request('/favicon.ico', { headers: { 'If-None-Match': favicon.headers.etag } });
  assert.equal(favicon304.status, 304);
});

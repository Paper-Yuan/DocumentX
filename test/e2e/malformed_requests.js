/**
 * SafeDrop malformed-request robustness test.
 *
 * A request that cannot be parsed is a bad request, never a reason for the hub to exit: one
 * malformed Host header or percent-escape used to throw out of the request handler and terminate
 * the process for every connected peer. This suite spawns a real hub and sends raw TCP requests
 * that Node's HTTP client would refuse to construct.
 *
 * Run: node test/e2e/malformed_requests.js
 */
const assert = require('assert');
const http = require('http');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const HUB_PORT = 19000 + (process.pid % 1000) * 10;
const LOOPBACK = '127.0.0.1';
const VAULT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'safedrop-malformed-vault-'));

let passed = 0;
let failed = 0;

function check(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed++;
    console.log(`  ✗ ${name}\n      ${e.message}`);
  }
}

function health() {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: LOOPBACK, port: HUB_PORT, path: '/health', method: 'GET', timeout: 3000 }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('timeout', () => req.destroy(new Error('health request timed out')));
    req.on('error', reject);
    req.end();
  });
}

/** Send raw bytes so the HTTP client cannot normalize away the malformed parts. */
function rawRequest(payload) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: LOOPBACK, port: HUB_PORT }, () => socket.write(payload));
    let data = '';
    socket.setTimeout(5000, () => socket.destroy(new Error('raw request timed out')));
    socket.on('data', (chunk) => { data += chunk.toString('utf8'); });
    socket.on('end', () => resolve(data));
    socket.on('close', () => resolve(data));
    socket.on('error', reject);
  });
}

function decodeChunked(body) {
  let out = '';
  let rest = body;
  while (rest.length) {
    const lineEnd = rest.indexOf('\r\n');
    if (lineEnd === -1) break;
    const size = parseInt(rest.slice(0, lineEnd), 16);
    if (!Number.isFinite(size) || size === 0) break;
    out += rest.slice(lineEnd + 2, lineEnd + 2 + size);
    rest = rest.slice(lineEnd + 2 + size + 2);
  }
  return out;
}

function parseResponse(raw) {
  const split = raw.indexOf('\r\n\r\n');
  const head = split === -1 ? raw : raw.slice(0, split);
  let body = split === -1 ? '' : raw.slice(split + 4);
  if (/transfer-encoding:\s*chunked/i.test(head)) body = decodeChunked(body);
  const status = Number((head.match(/^HTTP\/1\.1 (\d{3})/) || [])[1]);
  return { status, body };
}

async function main() {
  console.log('\n▶ Booting hub process...');
  const hub = spawn(process.execPath, [path.join(__dirname, '..', '..', 'apps', 'desktop', 'desktop_hub', 'server.js')], {
    env: {
      ...process.env,
      PORT: String(HUB_PORT),
      SAFEDROP_TLS: 'off',
      SAFEDROP_CONFIG: path.join(VAULT_DIR, 'config.json'),
      SAFEDROP_TRUST_FILE: path.join(VAULT_DIR, '.test-trust.json')
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let hubLog = '';
  hub.stdout.on('data', (d) => { hubLog += d.toString(); });
  hub.stderr.on('data', (d) => { hubLog += d.toString(); });

  const shutdown = () => { try { hub.kill(); } catch (_) {} };
  process.on('exit', shutdown);

  let ready = false;
  for (let i = 0; i < 60; i++) {
    try {
      const r = await health();
      if (r.status === 200) { ready = true; break; }
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.ok(ready, `hub did not become ready:\n${hubLog}`);

  const assertStillAlive = () => {
    assert.strictEqual(hub.exitCode, null, `hub exited after malformed request:\n${hubLog}`);
  };

  console.log('\n▶ Malformed request handling');

  const badHost = parseResponse(await rawRequest(
    'GET /health HTTP/1.1\r\nHost: [\r\nConnection: close\r\n\r\n'
  ));
  check('malformed Host returns 400 JSON without a stack trace', () => {
    assert.strictEqual(badHost.status, 400, `expected 400, got ${badHost.status}`);
    const body = JSON.parse(badHost.body);
    assert.ok(body.error, 'response should carry an error message');
    assert.ok(!/\bat\s+\S+:\d+/.test(badHost.body), `stack leaked: ${badHost.body}`);
    assertStillAlive();
  });

  const badPercent = parseResponse(await rawRequest(
    'GET /api/v1/files/download/%E0%A4%A HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n'
  ));
  check('malformed percent-escape in download path returns 400 JSON', () => {
    assert.strictEqual(badPercent.status, 400, `expected 400, got ${badPercent.status}`);
    const body = JSON.parse(badPercent.body);
    assert.ok(body.error, 'response should carry an error message');
    assert.ok(!/\bat\s+\S+:\d+/.test(badPercent.body), `stack leaked: ${badPercent.body}`);
    assertStillAlive();
  });

  const badEscape = parseResponse(await rawRequest(
    'GET /api/v1/files/download/% HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n'
  ));
  check('truncated percent-escape returns 400 JSON', () => {
    assert.strictEqual(badEscape.status, 400, `expected 400, got ${badEscape.status}`);
    assertStillAlive();
  });

  const badFrame = parseResponse(await rawRequest(
    'GET /health HTTP/1.1\r\nHost: localhost\r\nNot A Header\r\nConnection: close\r\n\r\n'
  ));
  check('malformed HTTP frame returns 400 and keeps the hub running', () => {
    assert.strictEqual(badFrame.status, 400, `expected 400, got ${badFrame.status}`);
    const body = JSON.parse(badFrame.body);
    assert.ok(body.error, 'response should carry an error message');
    assertStillAlive();
  });

  const after = await health();
  check('hub still answers healthy requests after every malformed one', () => {
    assert.strictEqual(after.status, 200, `expected 200, got ${after.status}`);
    assert.strictEqual(JSON.parse(after.body).status, 'ok');
    assertStillAlive();
  });

  shutdown();
  fs.rmSync(VAULT_DIR, { recursive: true, force: true });

  console.log(`\n====================================================`);
  console.log(`  Passed: ${passed}    Failed: ${failed}`);
  console.log(`====================================================\n`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('\nTest harness error:', e);
  process.exit(1);
});

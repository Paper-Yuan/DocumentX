/**
 * Regression tests for the polling/render optimizations:
 *   - device grid, chat peer list and vault list skip DOM rebuilds when their data signature is unchanged
 *   - device rename, port change, pairing state change and new files still re-render
 *   - text nodes are only written when the text actually changes
 *   - transfer progress updates existing bars/text instead of replacing innerHTML
 *
 * Run: node --test test/*.test.js
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const APP_JS = path.join(ROOT, 'apps', 'desktop', 'desktop_hub', 'public', 'app.js');
const PORTAL = path.join(ROOT, 'apps', 'desktop', 'desktop_hub', 'public', 'portal.html');

const appSource = fs.readFileSync(APP_JS, 'utf8');
const portalSource = fs.readFileSync(PORTAL, 'utf8');

function extract(source, pattern, label) {
  const match = source.match(pattern);
  assert.ok(match, `${label} not found - did the source shape change?`);
  return match[0];
}

function loadPortalDownload(sandbox) {
  const source = extract(portalSource, /async function downloadFile\(name\) \{[\s\S]*?\n      \}/, 'portal downloadFile');
  return vm.runInNewContext('(' + source + ')', sandbox);
}

function makeDownloadSandbox(overrides = {}) {
  const calls = {
    fetch: [],
    toasts: [],
    picker: [],
    created: [],
    clicked: [],
    removed: [],
    appended: [],
    revoked: [],
    timers: [],
    anchors: 0,
    blobs: 0,
    pinModals: []
  };
  const sandbox = {
    session: { active: true },
    withSession: (headers = {}) => Object.assign(headers, { 'X-Session-Id': 'session-1' }),
    showPinModal: (...args) => calls.pinModals.push(args),
    showToast: (msg) => calls.toasts.push(msg),
    URL: {
      createObjectURL: (blob) => { calls.blobs++; calls.created.push(blob); return 'blob:mock'; },
      revokeObjectURL: (url) => calls.revoked.push(url)
    },
    document: {
      createElement: () => {
        calls.anchors++;
        const el = {
          href: '',
          download: '',
          click() { calls.clicked.push({ href: el.href, download: el.download }); },
          remove() { calls.removed.push(true); }
        };
        return el;
      },
      body: { appendChild: (el) => calls.appended.push(el) }
    },
    setTimeout: (fn, ms) => { calls.timers.push({ fn, ms }); return 1; },
    fetch: async (url, opts) => {
      calls.fetch.push({ url, opts });
      return { ok: true, status: 200, blob: async () => ({ bytes: 'stub' }), body: null };
    },
    ...overrides
  };
  return { sandbox, calls };
}

function makeTextElement(initial = '') {
  let text = String(initial);
  let writes = 0;
  return {
    style: { width: '' },
    get textContent() { return text; },
    set textContent(value) { text = String(value); writes++; },
    get writes() { return writes; }
  };
}

function makeContainer(rows = []) {
  const state = { html: '', writes: 0, rows };
  return {
    get innerHTML() { return state.html; },
    set innerHTML(value) { state.html = String(value); state.writes++; },
    get writes() { return state.writes; },
    querySelector() { return null; },
    querySelectorAll(selector) {
      if (selector === '.transfer-item' || selector === '.task-item') return state.rows;
      return [];
    }
  };
}

function makeRow(selectors) {
  const elements = {};
  for (const selector of selectors) elements[selector] = makeTextElement();
  return {
    elements,
    querySelector(selector) { return elements[selector] || null; }
  };
}

const setText = vm.runInNewContext(
  '(' + extract(appSource, /function setText\(el, value\) \{[\s\S]*?\n  \}/, 'setText') + ')',
  {}
);

test('device grid skips unchanged polls and re-renders on rename, port and pairing changes', () => {
  const grid = makeContainer();
  const peerSessions = new Map();
  const state = {
    devices: [{ id: 'd1', ip: '192.168.1.10', port: 8899, name: 'Phone', os: 'android', fingerprint: 'fp-1', isHost: false, lastSeen: 1 }],
    targetDevice: null,
    isMobile: false,
    info: null
  };
  const sandbox = {
    dom: { devicesGrid: grid },
    state,
    peerSessions,
    document: { getElementById: () => null, querySelectorAll: () => [] },
    renderRadarBlips() {},
    getDeviceDisplayName: (dev) => dev.customName || dev.name || `设备 (${dev.ip})`,
    escapeHtml: (value) => String(value ?? ''),
    setText,
    selectDevice() {},
    openChatForDevice() {}
  };
  const renderDevicesGrid = vm.runInNewContext(
    '(' + extract(appSource, /function renderDevicesGrid\(\) \{[\s\S]*?\n  \}/, 'renderDevicesGrid') + ')',
    sandbox
  );

  renderDevicesGrid();
  assert.equal(grid.writes, 1);
  assert.match(grid.innerHTML, /Phone/);

  state.devices[0].lastSeen = Date.now();
  renderDevicesGrid();
  assert.equal(grid.writes, 1, 'an unchanged device poll must not rebuild the grid');

  state.devices[0].name = 'Renamed Phone';
  renderDevicesGrid();
  assert.equal(grid.writes, 2, 'a device rename must re-render the grid');
  assert.match(grid.innerHTML, /Renamed Phone/);

  state.devices[0].port = 9000;
  renderDevicesGrid();
  assert.equal(grid.writes, 3, 'a port change must re-render the grid');
  assert.match(grid.innerHTML, /192\.168\.1\.10:9000/);

  peerSessions.set('192.168.1.10:9000', { id: 's1' });
  renderDevicesGrid();
  assert.equal(grid.writes, 4, 'a pairing state change must re-render the grid');
  assert.match(grid.innerHTML, /<span>发送<\/span>/);

  peerSessions.delete('192.168.1.10:9000');
  renderDevicesGrid();
  assert.equal(grid.writes, 5, 'unpairing must re-render the grid');
  assert.match(grid.innerHTML, /配对并发送/);
});

test('chat peer list skips unchanged polls and re-renders on last message, pairing and rename', () => {
  const list = makeContainer();
  const badge = makeTextElement('0');
  const peerSessions = new Map();
  const state = {
    devices: [{ id: 'd1', ip: '192.168.1.10', port: 8899, name: 'Phone', os: 'android', fingerprint: 'fp-1', isHost: false }],
    activeChatPeerId: null,
    peerHistories: { d1: [] }
  };
  const sandbox = {
    dom: { chatPeersList: list, chatPeerCountBadge: badge },
    state,
    peerSessions,
    getDeviceDisplayName: (dev) => dev.customName || dev.name || `设备 (${dev.ip})`,
    escapeHtml: (value) => String(value ?? ''),
    setText,
    selectChatPeer() {},
    renderChatConversation() {}
  };
  const renderChatPeersList = vm.runInNewContext(
    '(' + extract(appSource, /function renderChatPeersList\(\) \{[\s\S]*?\n  \}/, 'renderChatPeersList') + ')',
    sandbox
  );

  renderChatPeersList();
  assert.equal(list.writes, 1);
  renderChatPeersList();
  assert.equal(list.writes, 1, 'an unchanged peer poll must not rebuild the peer list');

  state.peerHistories.d1.push({ id: 'm1', type: 'text', text: '新消息' });
  renderChatPeersList();
  assert.equal(list.writes, 2, 'a new last message must update the peer preview');
  assert.match(list.innerHTML, /新消息/);

  peerSessions.set('192.168.1.10:8899', { id: 's1' });
  renderChatPeersList();
  assert.equal(list.writes, 3, 'a pairing state change must update the peer dot');
  assert.match(list.innerHTML, /chat-peer-status-dot online/);

  state.devices[0].name = 'Renamed Phone';
  renderChatPeersList();
  assert.equal(list.writes, 4, 'a device rename must update the peer list');
  assert.match(list.innerHTML, /Renamed Phone/);
});

test('vault file list skips unchanged polls and re-renders when a file is added or changed', () => {
  const list = makeContainer();
  const sandbox = {
    dom: { filesList: list },
    apiUrl: (pathname) => pathname,
    escapeHtml: (value) => String(value ?? ''),
    formatBytes: (value) => `${value} B`,
    formatTimestamp: (value) => `t:${value}`,
    openStorageDir() {}
  };
  const renderFilesList = vm.runInNewContext(
    '(' + extract(appSource, /function renderFilesList\(files\) \{[\s\S]*?\n  \}/, 'renderFilesList') + ')',
    sandbox
  );

  const files = [{ name: 'alpha.txt', size: 10, mtime: 1000 }];
  renderFilesList(files);
  assert.equal(list.writes, 1);
  renderFilesList(files.map((file) => ({ ...file })));
  assert.equal(list.writes, 1, 'an unchanged vault poll must not rebuild the file list');

  files.push({ name: 'beta.bin', size: 2048, mtime: 2000 });
  renderFilesList(files);
  assert.equal(list.writes, 2, 'a new file must appear in the list');
  assert.match(list.innerHTML, /beta\.bin/);

  files[0].mtime = 3000;
  renderFilesList(files);
  assert.equal(list.writes, 3, 'a changed mtime must re-render the list');
  assert.match(list.innerHTML, /t:3000/);
});

test('text updates are skipped when the value has not changed', () => {
  const el = makeTextElement('刚刚更新');
  const now = 100000;
  const sandbox = {
    dom: { deviceListUpdatedAgo: el },
    state: { devicesUpdatedAt: now - 5000 },
    Date: { now: () => now },
    setText
  };
  const script = [
    extract(appSource, /function agoText\(timestamp\) \{[\s\S]*?\n  \}/, 'agoText'),
    extract(appSource, /function updatePollStamps\(\) \{[\s\S]*?\n  \}/, 'updatePollStamps')
  ].join('\n');
  vm.runInNewContext(`${script}\nthis.updatePollStamps = updatePollStamps;`, sandbox);
  sandbox.updatePollStamps();
  assert.equal(el.writes, 1);
  assert.equal(el.textContent, '5 秒前更新');
  sandbox.updatePollStamps();
  assert.equal(el.writes, 1, 'writing the same timestamp text again should be skipped');
});

test('transfer list updates progress in place instead of rebuilding innerHTML', () => {
  const row = makeRow(['.progress-fill', '.transfer-status-badge', '.transfer-foot-left', '.transfer-speed-text']);
  const container = makeContainer([row]);
  const state = {
    tasks: [{
      id: 't1',
      fileName: 'big.bin',
      fileSize: 100,
      bytesUploaded: 0,
      currentChunk: 0,
      totalChunks: 4,
      status: 'transferring',
      speed: '0 KB/s',
      eta: '',
      compressionEnabled: false,
      targetName: '本机'
    }],
    transferQueue: []
  };
  const sandbox = {
    dom: { transfersList: container, noTransfersEmpty: { style: {} } },
    state,
    escapeHtml: (value) => String(value ?? ''),
    formatBytes: (value) => `${value} B`,
    setText,
    retryTask() {},
    cancelTask() {}
  };
  const renderTransfersList = vm.runInNewContext(
    '(' + extract(appSource, /function renderTransfersList\(\) \{[\s\S]*?\n  \}/, 'renderTransfersList') + ')',
    sandbox
  );

  renderTransfersList();
  assert.equal(container.writes, 1);
  assert.equal(row.elements['.progress-fill'].style.width, '0%');

  state.tasks[0].bytesUploaded = 50;
  state.tasks[0].currentChunk = 2;
  state.tasks[0].speed = '1 MB/s';
  renderTransfersList();
  assert.equal(container.writes, 1, 'progress updates must not replace the transfer list DOM');
  assert.equal(row.elements['.progress-fill'].style.width, '50%');
  assert.equal(row.elements['.transfer-status-badge'].textContent, '50%');
  assert.match(row.elements['.transfer-foot-left'].textContent, /50 B/);
  assert.equal(row.elements['.transfer-speed-text'].textContent, '1 MB/s');

  const badgeWrites = row.elements['.transfer-status-badge'].writes;
  const leftWrites = row.elements['.transfer-foot-left'].writes;
  renderTransfersList();
  assert.equal(row.elements['.transfer-status-badge'].writes, badgeWrites);
  assert.equal(row.elements['.transfer-foot-left'].writes, leftWrites);
});

function portalScript() {
  return portalSource;
}

test('portal file polling pauses while hidden and suppresses overlapping requests', async () => {
  const fetchFilesSource = extract(
    portalSource,
    /async function fetchFiles\(\) \{[\s\S]*?\n      \}/,
    'portal fetchFiles'
  );
  const makeSandbox = (overrides = {}) => {
    const sandbox = {
      session: { active: true, id: 's1', key: new Uint8Array([1]) },
      document: { hidden: false },
      state: { files: [], filesUpdatedAt: 0 },
      withSession: (headers = {}) => headers,
      renderFilesList() {},
      updateFilesStamp() {},
      loadPeer: async () => null,
      verifyPin: async () => false,
      finishFailedPairing() {},
      ...overrides
    };
    sandbox.fetchFiles = vm.runInNewContext(`(${fetchFilesSource})`, sandbox);
    return sandbox;
  };

  let calls = 0;
  const hiddenSandbox = makeSandbox({
    document: { hidden: true },
    fetch: async () => {
      calls++;
      return { ok: true, status: 200, json: async () => ({ files: [] }) };
    }
  });
  await hiddenSandbox.fetchFiles();
  assert.equal(calls, 0, 'hidden portal tabs must not poll the vault');
  hiddenSandbox.document.hidden = false;
  await hiddenSandbox.fetchFiles();
  assert.equal(calls, 1, 'a visible portal tab should poll normally');

  let active = 0;
  let maxActive = 0;
  let release = null;
  let fetchCalls = 0;
  const flightSandbox = makeSandbox({
    fetch: () => {
      fetchCalls++;
      active++;
      maxActive = Math.max(maxActive, active);
      return new Promise((resolve) => {
        release = () => {
          active--;
          resolve({ ok: true, status: 200, json: async () => ({ files: [] }) });
        };
      });
    }
  });
  const first = flightSandbox.fetchFiles();
  const second = flightSandbox.fetchFiles();
  assert.equal(fetchCalls, 1, 'a second file poll must not start while the first is in flight');
  assert.equal(maxActive, 1);
  flightSandbox.document.hidden = true;
  release();
  await first;
  await second;
  assert.equal(fetchCalls, 1);
  assert.equal(flightSandbox.fetchFiles.pending, false);
  flightSandbox.document.hidden = false;
  flightSandbox.fetch = async () => {
    fetchCalls++;
    return { ok: true, status: 200, json: async () => ({ files: [] }) };
  };
  await flightSandbox.fetchFiles();
  assert.equal(fetchCalls, 2, 'polling should resume after the in-flight request settles');
});

test('portal timestamp skips unchanged writes and pauses while hidden', () => {
  let now = 100000;
  const el = makeTextElement('等待读取');
  const sandbox = {
    dom: { filesUpdatedAgo: el },
    state: { filesUpdatedAt: now - 5000 },
    document: { hidden: false },
    Date: { now: () => now }
  };
  const script = [
    extract(portalSource, /function setText\(el, value\) \{[\s\S]*?\n      \}/, 'portal setText'),
    extract(portalSource, /function updateFilesStamp\(\) \{[\s\S]*?\n      \}/, 'portal updateFilesStamp')
  ].join('\n');
  vm.runInNewContext(`${script}\nthis.updateFilesStamp = updateFilesStamp;`, sandbox);
  sandbox.updateFilesStamp();
  assert.equal(el.writes, 1);
  assert.equal(el.textContent, '5 秒前更新');
  sandbox.updateFilesStamp();
  assert.equal(el.writes, 1, 'the portal timestamp should not rewrite identical text');
  now += 3000;
  sandbox.updateFilesStamp();
  assert.equal(el.writes, 2);
  sandbox.document.hidden = true;
  now += 5000;
  sandbox.updateFilesStamp();
  assert.equal(el.writes, 2, 'the portal timestamp should pause while hidden');
});

test('portal file list skips unchanged polls and shows new files', () => {
  const container = makeContainer();
  const state = { files: [{ name: 'alpha.txt', size: 10, mtime: 1000 }] };
  const sandbox = {
    dom: { filesEmptyPlaceholder: { style: {} }, filesListContainer: container },
    state,
    escapeHtml: (value) => String(value ?? ''),
    formatBytes: (value) => `${value} B`,
    formatTimestamp: (value) => `t:${value}`,
    downloadFile() {}
  };
  const renderFilesList = vm.runInNewContext(
    '(' + extract(portalSource, /function renderFilesList\(\) \{[\s\S]*?\n      \}/, 'portal renderFilesList') + ')',
    sandbox
  );

  renderFilesList();
  assert.equal(container.writes, 1);
  renderFilesList();
  assert.equal(container.writes, 1, 'an unchanged portal vault poll must not rebuild the list');
  state.files.push({ name: 'beta.bin', size: 2048, mtime: 2000 });
  renderFilesList();
  assert.equal(container.writes, 2, 'a new file must appear in the portal list');
  assert.match(container.innerHTML, /beta\.bin/);
});

test('portal transfer rows update progress in place instead of rebuilding innerHTML', () => {
  const row = makeRow(['.task-progress-fill', '.task-status-badge', '.task-foot-left', '.task-speed-text']);
  const container = makeContainer([row]);
  const stats = makeTextElement('');
  const state = {
    tasks: [{
      id: 'p1',
      name: 'big.bin',
      size: 100,
      uploaded: 0,
      currentChunk: 0,
      totalChunks: 4,
      status: 'transferring',
      speed: '0 KB/s',
      error: ''
    }]
  };
  const sandbox = {
    dom: {
      taskStatsText: stats,
      taskQueueCard: { style: {} },
      taskItemsContainer: container
    },
    state,
    escapeHtml: (value) => String(value ?? ''),
    formatBytes: (value) => `${value} B`,
    setText: vm.runInNewContext(
      '(' + extract(portalSource, /function setText\(el, value\) \{[\s\S]*?\n      \}/, 'portal setText') + ')',
      {}
    ),
    retryTask() {},
    cancelTask() {}
  };
  const renderTasks = vm.runInNewContext(
    '(' + extract(portalScript(), /function renderTasks\(\) \{[\s\S]*?\n      \}/, 'portal renderTasks') + ')',
    sandbox
  );

  renderTasks();
  assert.equal(container.writes, 1);
  state.tasks[0].uploaded = 50;
  state.tasks[0].currentChunk = 2;
  state.tasks[0].speed = '1 MB/s';
  renderTasks();
  assert.equal(container.writes, 1, 'portal progress updates must not replace the task list DOM');
  assert.equal(row.elements['.task-progress-fill'].style.width, '50%');
  assert.equal(row.elements['.task-status-badge'].textContent, '50%');
  assert.match(row.elements['.task-foot-left'].textContent, /50 B/);
  assert.equal(row.elements['.task-speed-text'].textContent, '1 MB/s');
});

test('portal download falls back to a blob link when File System Access is unavailable', async () => {
  const name = 'big file.bin';
  const blob = { size: 5 };
  const { sandbox, calls } = makeDownloadSandbox();
  sandbox.fetch = async (url, opts) => {
    calls.fetch.push({ url, opts });
    return { ok: true, status: 200, blob: async () => blob, body: null };
  };
  const downloadFile = loadPortalDownload(sandbox);

  await downloadFile(name);

  assert.equal(calls.fetch.length, 1);
  assert.equal(calls.fetch[0].url, `/api/v1/files/download/${encodeURIComponent(name)}`);
  assert.equal(calls.fetch[0].opts.headers['X-Session-Id'], 'session-1');
  assert.deepEqual(calls.created, [blob]);
  assert.equal(calls.appended.length, 1);
  assert.deepEqual(calls.clicked, [{ href: 'blob:mock', download: name }]);
  assert.equal(calls.removed.length, 1);
  assert.equal(calls.timers.length, 1);
  assert.equal(calls.timers[0].ms, 10000);
  calls.timers[0].fn();
  assert.deepEqual(calls.revoked, ['blob:mock']);
  assert.deepEqual(calls.toasts, [`开始保存 ${name}`]);
  assert.deepEqual(calls.pinModals, []);
});

test('portal download exits quietly when the save picker is cancelled', async () => {
  const { sandbox, calls } = makeDownloadSandbox({
    showSaveFilePicker: async (options) => {
      calls.picker.push(options);
      const err = new Error('cancelled');
      err.name = 'AbortError';
      throw err;
    },
    fetch: async () => {
      calls.fetch.push('unexpected');
      throw new Error('fetch must not start after cancel');
    }
  });
  const downloadFile = loadPortalDownload(sandbox);

  await downloadFile('cancel.bin');

  assert.equal(calls.picker.length, 1);
  assert.equal(calls.picker[0].suggestedName, 'cancel.bin');
  assert.equal(calls.fetch.length, 0, 'cancelling must not start the download');
  assert.deepEqual(calls.toasts, [], 'cancelling must not show an error toast');
  assert.equal(calls.anchors, 0);
  assert.equal(calls.blobs, 0);
  assert.equal(calls.timers.length, 0);
});

test('portal download streams through the picked file handle instead of buffering a blob', async () => {
  const order = [];
  const writable = {
    chunks: [],
    closed: false,
    aborted: false,
    async write(chunk) { this.chunks.push(chunk); },
    async close() { this.closed = true; },
    async abort() { this.aborted = true; }
  };
  const { sandbox, calls } = makeDownloadSandbox({
    showSaveFilePicker: async (options) => {
      order.push('picker');
      calls.picker.push(options);
      return { createWritable: async () => { order.push('createWritable'); return writable; } };
    },
    fetch: async () => {
      order.push('fetch');
      return {
        ok: true,
        status: 200,
        blob: async () => { throw new Error('streaming path must not read a blob'); },
        body: {
          pipeTo: async (dest) => {
            order.push('pipeTo');
            await dest.write('chunk-1');
            await dest.write('chunk-2');
            await dest.close();
          }
        }
      };
    }
  });
  const downloadFile = loadPortalDownload(sandbox);

  await downloadFile('movie.mkv');

  assert.equal(calls.picker.length, 1);
  assert.equal(calls.picker[0].suggestedName, 'movie.mkv');
  assert.deepEqual(order, ['picker', 'fetch', 'createWritable', 'pipeTo']);
  assert.deepEqual(writable.chunks, ['chunk-1', 'chunk-2']);
  assert.equal(writable.closed, true);
  assert.equal(writable.aborted, false);
  assert.equal(calls.blobs, 0);
  assert.equal(calls.anchors, 0);
  assert.deepEqual(calls.toasts, ['开始保存 movie.mkv']);
});

test('portal download aborts the writable and reports failure when streaming breaks', async () => {
  const writable = {
    aborted: 0,
    async abort() { this.aborted++; }
  };
  const { sandbox, calls } = makeDownloadSandbox({
    showSaveFilePicker: async () => ({ createWritable: async () => writable }),
    fetch: async () => ({
      ok: true,
      status: 200,
      blob: async () => { throw new Error('streaming path must not read a blob'); },
      body: {
        pipeTo: async () => {
          const err = new Error('disk full');
          err.name = 'QuotaExceededError';
          throw err;
        }
      }
    })
  });
  const downloadFile = loadPortalDownload(sandbox);

  await downloadFile('fail.bin');

  assert.equal(writable.aborted, 1);
  assert.equal(calls.blobs, 0);
  assert.equal(calls.anchors, 0);
  assert.deepEqual(calls.toasts, ['这个文件没取下来，再试一次']);
});

test('portal download stays quiet when the save stream is aborted', async () => {
  const writable = {
    aborted: 0,
    async abort() { this.aborted++; }
  };
  const { sandbox, calls } = makeDownloadSandbox({
    showSaveFilePicker: async () => ({ createWritable: async () => writable }),
    fetch: async () => ({
      ok: true,
      status: 200,
      body: {
        pipeTo: async () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          throw err;
        }
      }
    })
  });
  const downloadFile = loadPortalDownload(sandbox);

  await downloadFile('aborted.bin');

  assert.equal(writable.aborted, 1);
  assert.deepEqual(calls.toasts, []);
  assert.equal(calls.anchors, 0);
});

test('portal download falls back to blob when the save picker fails for another reason', async () => {
  const { sandbox, calls } = makeDownloadSandbox({
    showSaveFilePicker: async (options) => {
      calls.picker.push(options);
      const err = new Error('no user activation');
      err.name = 'SecurityError';
      throw err;
    }
  });
  const downloadFile = loadPortalDownload(sandbox);

  await downloadFile('fallback.txt');

  assert.equal(calls.picker.length, 1);
  assert.equal(calls.picker[0].suggestedName, 'fallback.txt');
  assert.equal(calls.fetch.length, 1);
  assert.equal(calls.blobs, 1);
  assert.deepEqual(calls.clicked, [{ href: 'blob:mock', download: 'fallback.txt' }]);
  assert.deepEqual(calls.toasts, ['开始保存 fallback.txt']);
});

test('portal download keeps the session gate and HTTP error handling', async () => {
  const inactive = makeDownloadSandbox({ session: { active: false } });
  const inactiveDownload = loadPortalDownload(inactive.sandbox);
  await inactiveDownload('gated.bin');
  assert.equal(inactive.calls.pinModals.length, 1);
  assert.match(inactive.calls.pinModals[0][0], /先输入配对码/);
  assert.equal(inactive.calls.fetch.length, 0);
  assert.deepEqual(inactive.calls.toasts, []);

  let createWritableCalls = 0;
  const failing = makeDownloadSandbox({
    showSaveFilePicker: async () => ({
      createWritable: async () => { createWritableCalls++; throw new Error('should not write'); }
    }),
    fetch: async (url, opts) => {
      failing.calls.fetch.push({ url, opts });
      return { ok: false, status: 404, blob: async () => ({}) };
    }
  });
  const failingDownload = loadPortalDownload(failing.sandbox);
  await failingDownload('missing.bin');
  assert.equal(failing.calls.fetch.length, 1);
  assert.equal(failing.calls.fetch[0].opts.headers['X-Session-Id'], 'session-1');
  assert.equal(createWritableCalls, 0);
  assert.equal(failing.calls.blobs, 0);
  assert.equal(failing.calls.anchors, 0);
  assert.deepEqual(failing.calls.toasts, ['这个文件没取下来，再试一次']);
});

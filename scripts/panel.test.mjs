import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_SETTINGS,
  RESPONSIVE_PRESET_ORDER,
  WRITE_PRESET_ORDER,
  readSettings,
  renderAgentsRule,
  syncRulesFromSettings,
} from './config.mjs';
import { readTriggerStats, recordTriggerEvent, resetTriggerStats } from './stats.mjs';
import { decodeStdinBuffer, runHookSelfTest } from './transcript.mjs';
import {
  createStateVersionTracker,
  registerApiRoutes,
  startSelfReloadWatcher,
} from '../sidecars/panel/main.mjs';
import {
  buildPanelState,
  handleResetStats,
  handleUpdateSettings,
  readChangelog,
  removeSidecarPidFile,
  writeSidecarPidFile,
} from '../sidecars/panel/panel-logic.mjs';

const createTempWorkspace = () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rail-panel-test-'));
  return {
    tempDir,
    configPath: path.join(tempDir, 'settings.json'),
    rulesPath: path.join(tempDir, 'AGENTS.md'),
    eventsPath: path.join(tempDir, 'events.jsonl'),
    cleanup: () => fs.rmSync(tempDir, { recursive: true, force: true }),
  };
};

test('buildPanelState exposes all three modules, preset orders, and version', () => {
  const ws = createTempWorkspace();
  try {
    const state = buildPanelState({ configPath: ws.configPath, eventsPath: ws.eventsPath });
    assert.match(state.version, /^\d+\.\d+\.\d+$/);
    assert.deepEqual(
      state.writePresets.map((p) => p.id),
      WRITE_PRESET_ORDER,
    );
    assert.deepEqual(
      state.responsivePresets.map((p) => p.threshold),
      RESPONSIVE_PRESET_ORDER,
    );
    assert.equal(state.settings.writeGuard.enabled, true);
    assert.equal(state.settings.writeGuard.presetId, '700');
    assert.equal(state.settings.responsive.silentThreshold, 7);
    assert.equal(state.settings.toolLocale.hookEnabled, true);

    // 历史遗留档位（如旧版 300 行或 3 次）读取时平滑回退至新默认值 700 / 7
    fs.writeFileSync(
      ws.configPath,
      JSON.stringify({
        writeGuard: { enabled: true, presetId: '300', hookEnabled: true },
        responsive: { enabled: true, silentThreshold: 3, hookEnabled: true },
      }),
      'utf8',
    );
    const fallback = readSettings({ configPath: ws.configPath });
    assert.equal(fallback.writeGuard.presetId, '700');
    assert.equal(fallback.responsive.silentThreshold, 7);
  } finally {
    ws.cleanup();
  }
});

test('handleUpdateSettings validates input, syncs AGENTS.md sections, and skips redundant disk writes', () => {
  const ws = createTempWorkspace();
  const opts = { configPath: ws.configPath, rulesPath: ws.rulesPath, eventsPath: ws.eventsPath };
  try {
    assert.equal(handleUpdateSettings({}, opts).ok, false);
    assert.equal(handleUpdateSettings({ unknown: {} }, opts).ok, false);
    assert.equal(handleUpdateSettings({ writeGuard: { presetId: '300' } }, opts).ok, false);
    assert.equal(handleUpdateSettings({ responsive: { silentThreshold: 3 } }, opts).ok, false);
    assert.equal(handleUpdateSettings({ toolLocale: { enabled: 'yes' } }, opts).ok, false);

    // 1. 切换分段写入为 500 档，关闭响应汇报模块，关闭摘要中文 Hook
    const first = handleUpdateSettings(
      {
        writeGuard: { presetId: '500' },
        responsive: { enabled: false },
        toolLocale: { hookEnabled: false },
      },
      opts,
    );
    assert.equal(first.ok, true);
    assert.equal(first.changed, true);

    const rules = fs.readFileSync(ws.rulesPath, 'utf8');
    assert.match(rules, /## Chunked Write Guard/);
    assert.match(rules, /Target ≤ 500 lines per write/);
    assert.doesNotMatch(rules, /## Reply First, Report Progress/);
    assert.match(rules, /## Match User's Language for Tool Summaries/);
    assert.doesNotMatch(rules, /[\u4e00-\u9fff]/);

    // 2. 重复提交相同配置不重写文件
    const mtimeBefore = fs.statSync(ws.rulesPath).mtimeMs;
    const repeat = handleUpdateSettings({ writeGuard: { presetId: '500' } }, opts);
    assert.equal(repeat.ok, true);
    assert.equal(repeat.changed, false);
    assert.equal(fs.statSync(ws.rulesPath).mtimeMs, mtimeBefore);

    // 3. 关闭全部三个模块时，AGENTS.md 仅保留极简注释，彻底清空规则正文
    const allOff = handleUpdateSettings(
      {
        writeGuard: { enabled: false },
        responsive: { enabled: false },
        toolLocale: { enabled: false },
      },
      opts,
    );
    assert.equal(allOff.ok, true);
    const minimalRules = fs.readFileSync(ws.rulesPath, 'utf8');
    assert.match(minimalRules, /all guardrail modules are disabled/);
    assert.doesNotMatch(minimalRules, /## /);

    // 4. syncRulesFromSettings 保留已有配置不重置
    const synced = syncRulesFromSettings(opts);
    assert.equal(synced.writeGuard.presetId, '500');
    assert.equal(synced.writeGuard.enabled, false);
    assert.equal(readSettings({ configPath: ws.configPath }).toolLocale.hookEnabled, false);
  } finally {
    ws.cleanup();
  }
});

test('renderAgentsRule includes all three sections by default and omits oversize hook item when hookEnabled=false', () => {
  const full = renderAgentsRule(DEFAULT_SETTINGS);
  assert.match(full, /## Chunked Write Guard/);
  assert.match(full, /Oversize detection & post-write reminder/);
  assert.match(full, /## Reply First, Report Progress/);
  assert.match(full, /alongside your first tool call\(s\)/);
  assert.match(full, /clickable Markdown link/);
  assert.match(full, /## Match User's Language for Tool Summaries/);
  assert.doesNotMatch(full, /[\u4e00-\u9fff]/);

  const noWriteHook = renderAgentsRule({
    ...DEFAULT_SETTINGS,
    writeGuard: { ...DEFAULT_SETTINGS.writeGuard, hookEnabled: false },
  });
  assert.match(noWriteHook, /## Chunked Write Guard/);
  assert.doesNotMatch(noWriteHook, /Oversize detection & post-write reminder/);
});

test('stats records all four event types, keeps latest 3 recent events newest-first, skips corrupted lines, and resets cleanly', () => {
  const ws = createTempWorkspace();
  try {
    assert.deepEqual(readTriggerStats({ eventsPath: ws.eventsPath }), {
      writeOversizeCount: 0,
      writeReminderCount: 0,
      responsiveReminderCount: 0,
      toolLocaleReminderCount: 0,
      recentEvents: [],
    });

    assert.equal(recordTriggerEvent('invalid', { eventsPath: ws.eventsPath }), false);
    recordTriggerEvent('write_oversize', { eventsPath: ws.eventsPath, timestamp: '2026-11-26T10:00:00Z' });
    fs.appendFileSync(ws.eventsPath, '{bad json\n', 'utf8');
    recordTriggerEvent('write_reminder', { eventsPath: ws.eventsPath, timestamp: '2026-11-26T10:01:00Z' });
    recordTriggerEvent('responsive_reminder', { eventsPath: ws.eventsPath, timestamp: '2026-11-26T10:02:00Z' });
    recordTriggerEvent('tool_locale_reminder', { eventsPath: ws.eventsPath, timestamp: '2026-11-26T10:03:00Z' });

    assert.deepEqual(readTriggerStats({ eventsPath: ws.eventsPath }), {
      writeOversizeCount: 1,
      writeReminderCount: 1,
      responsiveReminderCount: 1,
      toolLocaleReminderCount: 1,
      recentEvents: [
        { ts: '2026-11-26T10:03:00Z', type: 'tool_locale_reminder' },
        { ts: '2026-11-26T10:02:00Z', type: 'responsive_reminder' },
        { ts: '2026-11-26T10:01:00Z', type: 'write_reminder' },
      ],
    });

    const resetOnce = handleResetStats({ configPath: ws.configPath, eventsPath: ws.eventsPath });
    assert.equal(resetOnce.changed, true);
    assert.equal(resetOnce.state.stats.toolLocaleReminderCount, 0);
    assert.deepEqual(resetOnce.state.stats.recentEvents, []);

    const resetAgain = handleResetStats({ configPath: ws.configPath, eventsPath: ws.eventsPath });
    assert.equal(resetAgain.changed, false);
    resetTriggerStats({ eventsPath: ws.eventsPath });

    const changelog = readChangelog();
    assert.match(changelog.markdown, /## \[3\.0\.0\]/);
    assert.equal(readChangelog({ changelogPath: path.join(ws.tempDir, 'MISSING.md') }).markdown, '');
  } finally {
    ws.cleanup();
  }
});

test('writeSidecarPidFile and removeSidecarPidFile guard against deleting a newer process PID', () => {
  const ws = createTempWorkspace();
  const pidPath = path.join(ws.tempDir, 'config', 'sidecar.pid');
  try {
    assert.equal(writeSidecarPidFile({ pidPath, pid: 0 }), false);
    assert.equal(writeSidecarPidFile({ pidPath, pid: 12345, startedAt: 1700000000000 }), true);

    const written = JSON.parse(fs.readFileSync(pidPath, 'utf8'));
    assert.deepEqual(written, { pid: 12345, startedAt: 1700000000000, execPath: process.execPath });

    // 另一进程接管 PID 文件后，旧进程退出不能误删
    assert.equal(removeSidecarPidFile({ pidPath, pid: 99999 }), false);
    assert.equal(fs.existsSync(pidPath), true);

    // 仅 PID 匹配时删除
    assert.equal(removeSidecarPidFile({ pidPath, pid: 12345 }), true);
    assert.equal(fs.existsSync(pidPath), false);

    // 文件缺失时幂等返回 false
    assert.equal(removeSidecarPidFile({ pidPath, pid: 12345 }), false);
  } finally {
    ws.cleanup();
  }
});

const PANEL_HTML_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../sidecars/panel/index.html',
);

const createFakeClassList = (el) => {
  const tokens = () => new Set(String(el.className || '').split(/\s+/).filter(Boolean));
  return {
    contains: (name) => tokens().has(name),
    toggle: (name, force) => {
      const set = tokens();
      const shouldAdd = force === undefined ? !set.has(name) : Boolean(force);
      if (shouldAdd) set.add(name);
      else set.delete(name);
      el.className = Array.from(set).join(' ');
      return shouldAdd;
    },
  };
};

const createFakeElement = (tagName, id = '') => {
  const attrs = new Map();
  const listeners = new Map();
  const el = {
    tagName: tagName.toUpperCase(),
    id,
    className: '',
    textContent: '',
    hidden: false,
    disabled: false,
    open: false,
    title: '',
    style: {},
    dataset: {},
    children: [],
    set innerHTML(val) {
      this._innerHTML = String(val ?? '');
      if (this._innerHTML === '') {
        this.children = [];
      }
    },
    get innerHTML() {
      return this._innerHTML ?? '';
    },
    setAttribute(name, value) {
      const str = String(value);
      attrs.set(name, str);
      if (name === 'class') this.className = str;
    },
    getAttribute(name) {
      return attrs.has(name) ? attrs.get(name) : null;
    },
    removeAttribute(name) {
      attrs.delete(name);
    },
    showModal() {
      this.open = true;
    },
    close() {
      this.open = false;
      this.dispatch('close');
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatch(type, event = {}) {
      const handlers = listeners.get(type) || [];
      for (const fn of handlers) fn({ target: el, preventDefault() {}, ...event });
    },
    click() {
      if (this.disabled) return;
      this.dispatch('click');
    },
    appendChild(child) {
      this.children.push(child);
      return child;
    },
    append(...nodes) {
      for (const node of nodes) this.children.push(node);
    },
    replaceChildren(...nodes) {
      this.children = [...nodes];
    },
    querySelectorAll(selector) {
      if (selector === 'button') {
        return this.children.filter((child) => child.tagName === 'BUTTON');
      }
      return [];
    },
  };
  el.classList = createFakeClassList(el);
  return el;
};

const mountPanelScript = async ({
  serverOptions,
  storageMap = new Map(),
  failNextPost = false,
  updateHandler = null,
  broadcastHub = null,
  sharedStateTracker = null,
  initialWidth = 400,
  initialHeight = 700,
}) => {
  const html = fs.readFileSync(PANEL_HTML_PATH, 'utf8');
  const scriptMatches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.ok(scriptMatches.length >= 1, 'Expected inline <script> in panel index.html');
  const scriptCode = scriptMatches[scriptMatches.length - 1][1];

  const elementsById = new Map();
  const getEl = (id) => {
    if (!elementsById.has(id)) {
      const el = createFakeElement('div', id);
      if (id === 'tabWriteGuard') el.dataset.tab = 'writeGuard';
      if (id === 'tabResponsive') el.dataset.tab = 'responsive';
      if (id === 'tabToolLocale') el.dataset.tab = 'toolLocale';
      elementsById.set(id, el);
    }
    return elementsById.get(id);
  };
  const tabBtns = [getEl('tabWriteGuard'), getEl('tabResponsive'), getEl('tabToolLocale')];

  const requests = [];
  const stateTracker = sharedStateTracker ?? createStateVersionTracker(serverOptions);
  let shouldFailPost = failNextPost;
  let holdNextStateGet = false;
  let heldStateResolver = null;
  const sidecarFetch = async (url, options = {}) => {
    const method = (options.method || 'GET').toUpperCase();
    const body = options.body ? JSON.parse(options.body) : undefined;
    requests.push({ url, method, body });

    if (url === '/api/version' && method === 'GET') {
      return { ok: true, status: 200, json: async () => ({ version: stateTracker.getVersion() }) };
    }
    if (url === '/api/state' && method === 'GET') {
      const payload = { ...buildPanelState(serverOptions), stateVersion: stateTracker.getVersion() };
      if (holdNextStateGet) {
        holdNextStateGet = false;
        await new Promise((resolve) => {
          heldStateResolver = resolve;
        });
      }
      return { ok: true, status: 200, json: async () => payload };
    }
    if (url === '/api/settings' && method === 'POST') {
      if (shouldFailPost) {
        shouldFailPost = false;
        return { ok: false, status: 500, json: async () => ({ error: 'disk full' }) };
      }
      const res = handleUpdateSettings(body, serverOptions);
      if (!res.ok) {
        return { ok: false, status: res.status, json: async () => ({ error: res.error }) };
      }
      const stateVersion = res.changed ? stateTracker.bump() : stateTracker.getVersion();
      return { ok: true, status: 200, json: async () => ({ ...res.state, stateVersion }) };
    }
    if (url === '/api/stats/reset' && method === 'POST') {
      const res = handleResetStats(serverOptions);
      const stateVersion = res.changed ? stateTracker.bump() : stateTracker.getVersion();
      return { ok: true, status: 200, json: async () => ({ ...res.state, stateVersion }) };
    }
    if (url === '/api/update' && method === 'POST') {
      const payload = updateHandler ? await updateHandler(body) : { status: 'current' };
      return { ok: true, status: 200, json: async () => payload };
    }
    throw new Error(`Unexpected request: ${method} ${url}`);
  };

  const localStorage = {
    getItem: (key) => (storageMap.has(key) ? storageMap.get(key) : null),
    setItem: (key, val) => storageMap.set(key, String(val)),
    removeItem: (key) => storageMap.delete(key),
  };

  const intervals = new Map();
  let nextIntervalId = 1;
  const windowListeners = new Map();
  const docListeners = new Map();
  const docElListeners = new Map();
  const resizeCallbacks = [];
  const intersectionCallbacks = [];

  const addListener = (map, type, fn) => {
    if (!map.has(type)) map.set(type, []);
    map.get(type).push(fn);
  };
  const dispatchListeners = (map, type, event = {}) => {
    for (const fn of map.get(type) || []) fn(event);
  };

  class FakeResizeObserver {
    constructor(callback) {
      this.callback = callback;
      resizeCallbacks.push(callback);
    }
    observe() {}
    disconnect() {}
  }

  class FakeIntersectionObserver {
    constructor(callback) {
      this.callback = callback;
      intersectionCallbacks.push(callback);
    }
    observe() {}
    disconnect() {}
  }

  class FakeBroadcastChannel {
    constructor(name) {
      this.name = name;
      this.listeners = [];
      if (broadcastHub) {
        if (!broadcastHub.has(name)) broadcastHub.set(name, new Set());
        broadcastHub.get(name).add(this);
      }
    }
    addEventListener(type, fn) {
      if (type === 'message') this.listeners.push(fn);
    }
    postMessage(data) {
      if (!broadcastHub) return;
      for (const peer of broadcastHub.get(this.name) || []) {
        if (peer === this) continue;
        for (const fn of peer.listeners) fn({ data });
      }
    }
    close() {
      broadcastHub?.get(this.name)?.delete(this);
    }
  }

  const documentObj = {
    documentElement: {
      lang: 'en',
      addEventListener: (type, fn) => addListener(docElListeners, type, fn),
    },
    body: createFakeElement('body'),
    visibilityState: 'visible',
    getElementById: (id) => getEl(id),
    querySelectorAll: (selector) => (selector === '.tab-btn' ? tabBtns : []),
    createElement: (tag) => createFakeElement(tag),
    createTextNode: (text) => ({ textContent: String(text) }),
    addEventListener: (type, fn) => addListener(docListeners, type, fn),
  };

  const windowObj = {
    innerWidth: initialWidth,
    innerHeight: initialHeight,
    localStorage,
    sidecar: { fetch: sidecarFetch },
    location: { reload: () => {} },
    addEventListener: (type, fn) => addListener(windowListeners, type, fn),
  };

  const sandbox = {
    window: windowObj,
    document: documentObj,
    navigator: { language: 'zh-CN' },
    fetch: sidecarFetch,
    ResizeObserver: FakeResizeObserver,
    IntersectionObserver: FakeIntersectionObserver,
    ...(broadcastHub ? { BroadcastChannel: FakeBroadcastChannel } : {}),
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: (fn) => {
      const id = nextIntervalId;
      nextIntervalId += 1;
      intervals.set(id, fn);
      return id;
    },
    clearInterval: (id) => {
      intervals.delete(id);
    },
    console,
    Date,
    JSON,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    Promise,
    Error,
  };

  vm.runInNewContext(scriptCode, sandbox);
  await new Promise((resolve) => setImmediate(resolve));

  const triggerPollTick = () => {
    for (const fn of [...intervals.values()]) fn();
  };

  return {
    getEl,
    getDocLang: () => documentObj.documentElement.lang,
    requests,
    storageMap,
    setFailNextPost: (val) => {
      shouldFailPost = val;
    },
    holdNextStateGet: () => {
      holdNextStateGet = true;
      stateTracker.bump();
    },
    hasHeldStateGet: () => heldStateResolver !== null,
    releaseHeldStateGet: async () => {
      if (heldStateResolver) {
        const resolve = heldStateResolver;
        heldStateResolver = null;
        resolve();
      }
      await new Promise((resolve) => setImmediate(resolve));
    },
    setViewportSize: (width, height) => {
      windowObj.innerWidth = width;
      windowObj.innerHeight = height;
      for (const callback of resizeCallbacks) callback();
      dispatchListeners(windowListeners, 'resize', {});
    },
    emitIntersectionEntries: (entries) => {
      for (const callback of intersectionCallbacks) callback(entries);
    },
    dispatchWindowEvent: (type, event = {}) => dispatchListeners(windowListeners, type, event),
    triggerPollTick,
    runPollTick: async () => {
      triggerPollTick();
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
    },
    flush: async () => {
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
};

test('panel stages cross-module changes without immediate POST and applies only the staged patch', async () => {
  const ws = createTempWorkspace();
  const serverOptions = {
    configPath: ws.configPath,
    rulesPath: ws.rulesPath,
    eventsPath: ws.eventsPath,
  };

  try {
    const ui = await mountPanelScript({ serverOptions });

    assert.equal(ui.getEl('applyChangesBtn').disabled, true);
    assert.equal(ui.getEl('discardChangesBtn').hidden, true);
    assert.equal(ui.getEl('applyBar').classList.contains('is-dirty'), false);

    // 顺序为 500, 700, 900 -> 暂选 900 档，并关闭响应汇报主开关、关闭摘要语言 Hook
    ui.getEl('writePresetList').children[2].click();
    ui.getEl('respEnabledToggle').click();
    ui.getEl('localeHookToggle').click();

    const settingsPostsBefore = ui.requests.filter((request) => request.url === '/api/settings');
    assert.equal(settingsPostsBefore.length, 0);
    assert.equal(ui.getEl('applyChangesBtn').disabled, false);
    assert.equal(ui.getEl('discardChangesBtn').hidden, false);
    assert.equal(ui.getEl('applyBar').classList.contains('is-dirty'), true);
    assert.match(ui.getEl('applyBarText').textContent, /3/);
    assert.match(ui.getEl('respMasterDesc').textContent, /待关闭/);

    ui.getEl('applyChangesBtn').click();
    await ui.flush();

    const settingsPostsAfter = ui.requests.filter((request) => request.url === '/api/settings');
    assert.equal(settingsPostsAfter.length, 1);
    assert.deepEqual(settingsPostsAfter[0].body, {
      writeGuard: { presetId: '900' },
      responsive: { enabled: false },
      toolLocale: { hookEnabled: false },
    });

    assert.equal(ui.getEl('applyChangesBtn').disabled, true);
    assert.equal(ui.getEl('discardChangesBtn').hidden, true);
    const persisted = readSettings({ configPath: ws.configPath });
    assert.equal(persisted.writeGuard.presetId, '900');
    assert.equal(persisted.responsive.enabled, false);
    assert.equal(persisted.toolLocale.hookEnabled, false);
  } finally {
    ws.cleanup();
  }
});

test('panel persists staged draft across reloads and falls back cleanly on corrupted storage', async () => {
  const ws = createTempWorkspace();
  const serverOptions = {
    configPath: ws.configPath,
    rulesPath: ws.rulesPath,
    eventsPath: ws.eventsPath,
  };
  const sharedStorage = new Map();

  try {
    const ui1 = await mountPanelScript({ serverOptions, storageMap: sharedStorage });
    ui1.getEl('writePresetList').children[2].click();
    ui1.getEl('respEnabledToggle').click();

    // 重新挂载面板，未应用的草稿应完整恢复
    const ui2 = await mountPanelScript({ serverOptions, storageMap: sharedStorage });
    assert.equal(ui2.getEl('applyChangesBtn').disabled, false);
    assert.equal(ui2.getEl('discardChangesBtn').hidden, false);
    assert.match(ui2.getEl('applyBarText').textContent, /2/);
    assert.equal(ui2.getEl('respEnabledToggle').getAttribute('aria-checked'), 'false');

    // 破坏持久化条目内容后重载，应安全回退为生效态
    for (const key of sharedStorage.keys()) {
      sharedStorage.set(key, '{corrupted-json');
    }
    const ui3 = await mountPanelScript({ serverOptions, storageMap: sharedStorage });
    assert.equal(ui3.getEl('applyChangesBtn').disabled, true);
    assert.equal(ui3.getEl('respEnabledToggle').getAttribute('aria-checked'), 'true');
  } finally {
    ws.cleanup();
  }
});

test('incremental draft preserves external server changes and ignores stale in-flight poll responses', async () => {
  const ws = createTempWorkspace();
  const serverOptions = {
    configPath: ws.configPath,
    rulesPath: ws.rulesPath,
    eventsPath: ws.eventsPath,
  };
  const sharedStorage = new Map();

  try {
    const ui = await mountPanelScript({ serverOptions, storageMap: sharedStorage });

    // 仅暂存 writeGuard 档位变更，未触碰 responsive
    ui.getEl('writePresetList').children[2].click();
    assert.match(ui.getEl('applyBarText').textContent, /1/);

    // 外部修改 responsive 档位为 9，轮询后不应误标 responsive 为待应用
    handleUpdateSettings({ responsive: { silentThreshold: 9 } }, serverOptions);
    await ui.runPollTick();
    assert.match(ui.getEl('applyBarText').textContent, /1/);
    assert.equal(ui.getEl('pendingResponsive').hidden, true);
    assert.equal(ui.getEl('pendingWriteGuard').hidden, false);

    // 发起一次慢轮询（捕获旧快照），在其返回前点击应用，迟到的旧轮询不能回滚已应用的 900 档
    ui.holdNextStateGet();
    ui.triggerPollTick();
    await ui.flush();
    assert.equal(ui.hasHeldStateGet(), true, '慢轮询必须真实进入 /api/state 挂起态');
    ui.getEl('applyChangesBtn').click();
    await ui.flush();
    await ui.releaseHeldStateGet();

    assert.equal(ui.getEl('applyChangesBtn').disabled, true);
    const persisted = readSettings({ configPath: ws.configPath });
    assert.equal(persisted.writeGuard.presetId, '900');
    assert.equal(persisted.responsive.silentThreshold, 9);
    assert.equal(ui.getEl('writePresetList').children[2].getAttribute('aria-pressed'), 'true');
  } finally {
    ws.cleanup();
  }
});

test('panel preserves draft and error banner across polling and stats reset when apply fails', async () => {
  const ws = createTempWorkspace();
  const serverOptions = {
    configPath: ws.configPath,
    rulesPath: ws.rulesPath,
    eventsPath: ws.eventsPath,
  };
  const sharedStorage = new Map();

  try {
    const ui = await mountPanelScript({ serverOptions, storageMap: sharedStorage });
    recordTriggerEvent('write_oversize', { eventsPath: ws.eventsPath });
    await ui.runPollTick();
    assert.equal(ui.getEl('writeOversizeCount').textContent, '1');

    ui.getEl('localeHookToggle').click();

    // 清零统计不会丢失草稿
    ui.getEl('resetStatsBtn').click();
    await ui.flush();
    assert.equal(ui.getEl('writeOversizeCount').textContent, '0');
    assert.equal(ui.getEl('applyChangesBtn').disabled, false);

    // 提交失败后草稿保留，且后续静默轮询不会清掉应用失败的错误提示
    ui.setFailNextPost(true);
    ui.getEl('applyChangesBtn').click();
    await ui.flush();
    assert.equal(ui.getEl('applyChangesBtn').disabled, false);
    assert.equal(ui.getEl('statusRow').hidden, false);
    assert.match(ui.getEl('statusMsg').textContent, /disk full/);

    await ui.runPollTick();
    assert.equal(ui.getEl('statusRow').hidden, false);
    assert.match(ui.getEl('statusMsg').textContent, /disk full/);
  } finally {
    ws.cleanup();
  }
});

test('reverting manually or clicking discard clears pending state across reloads', async () => {
  const ws = createTempWorkspace();
  const serverOptions = {
    configPath: ws.configPath,
    rulesPath: ws.rulesPath,
    eventsPath: ws.eventsPath,
  };
  const sharedStorage = new Map();

  try {
    const ui = await mountPanelScript({ serverOptions, storageMap: sharedStorage });

    ui.getEl('localeHookToggle').click();
    assert.equal(ui.getEl('applyChangesBtn').disabled, false);
    ui.getEl('localeHookToggle').click();
    assert.equal(ui.getEl('applyChangesBtn').disabled, true);

    ui.getEl('writeEnabledToggle').click();
    assert.equal(ui.getEl('applyChangesBtn').disabled, false);
    ui.getEl('discardChangesBtn').click();
    assert.equal(ui.getEl('applyChangesBtn').disabled, true);
    assert.equal(ui.getEl('writeEnabledToggle').getAttribute('aria-checked'), 'true');

    // 放弃后重新挂载不应再恢复旧草稿
    const reloaded = await mountPanelScript({ serverOptions, storageMap: sharedStorage });
    assert.equal(reloaded.getEl('applyChangesBtn').disabled, true);
    assert.equal(reloaded.getEl('discardChangesBtn').hidden, true);
  } finally {
    ws.cleanup();
  }
});

test('panel auto-checks updates once per sidecar lifecycle, shows badge dot, and opens details immediately', async () => {
  const ws = createTempWorkspace();
  const serverOptions = {
    configPath: ws.configPath,
    rulesPath: ws.rulesPath,
    eventsPath: ws.eventsPath,
  };

  let remoteState = { status: 'idle', currentVersion: '3.1.2', latestVersion: null };
  let checkCallCount = 0;
  const updateHandler = (body) => {
    if (body.action === 'status') {
      return remoteState;
    }
    if (body.action === 'check') {
      checkCallCount += 1;
      remoteState = { status: 'checking', phase: 'check', currentVersion: '3.1.2', latestVersion: null };
      return remoteState;
    }
    return remoteState;
  };

  try {
    // 首次打开面板：后端为 idle，应自动触发一次 check 且不自动弹窗
    const ui1 = await mountPanelScript({ serverOptions, updateHandler });
    assert.equal(checkCallCount, 1);
    assert.equal(ui1.getEl('updateDialog').open, false);
    assert.equal(ui1.getEl('updateBadgeDot').hidden, true);

    // 后端检查完成后，静默轮询拿到 available 状态并点亮右上角徽标与悬停提示
    remoteState = {
      status: 'available',
      phase: 'complete',
      currentVersion: '3.1.2',
      latestVersion: '3.2.0',
      planExpiresAt: Date.now() + 15 * 60_000,
      releaseUrl: 'https://github.com/Lynn-zy/antigravity-rail/releases/tag/v3.2.0',
      releaseNotes: '## What changed\n- Batch apply',
      source: 'release',
    };
    await ui1.runPollTick();

    assert.equal(ui1.getEl('updateBadgeDot').hidden, false);
    assert.equal(ui1.getEl('checkUpdateBtn').classList.contains('has-update'), true);
    assert.match(ui1.getEl('checkUpdateBtn').title, /3\.2\.0/);
    assert.equal(ui1.getEl('updateDialog').open, false);

    // 切换语言后悬停提示同步切换
    ui1.getEl('langToggleBtn').click();
    assert.match(ui1.getEl('checkUpdateBtn').title, /Update available: v3\.2\.0/);

    // 同会话再次打开新面板：直接复用已有 available 状态，不重复发起 check
    const ui2 = await mountPanelScript({ serverOptions, updateHandler });
    assert.equal(checkCallCount, 1);
    assert.equal(ui2.getEl('updateBadgeDot').hidden, false);

    // 点击「检查更新」按钮（未过期）：秒开新版本详情与更新按钮，不重复发起 check
    ui2.getEl('checkUpdateBtn').click();
    await ui2.flush();
    assert.equal(ui2.getEl('updateDialog').open, true);
    assert.equal(checkCallCount, 1);
    assert.equal(ui2.getEl('updateActionBtn').hidden, false);
    assert.match(ui2.getEl('updateVersionPair').textContent, /3\.2\.0/);

    // 计划过期后重开面板：徽标保持亮起且不自动重查 GitHub；手动点开弹窗时自动刷新 check
    remoteState = { ...remoteState, planExpiresAt: Date.now() - 1000 };
    const ui3 = await mountPanelScript({ serverOptions, updateHandler });
    assert.equal(checkCallCount, 1);
    assert.equal(ui3.getEl('updateBadgeDot').hidden, false);
    ui3.getEl('checkUpdateBtn').click();
    await ui3.flush();
    assert.equal(checkCallCount, 2);
  } finally {
    ws.cleanup();
  }
});

test('closing update dialog mid-check keeps polling silently and lights up badge once available', async () => {
  const ws = createTempWorkspace();
  const serverOptions = {
    configPath: ws.configPath,
    rulesPath: ws.rulesPath,
    eventsPath: ws.eventsPath,
  };

  let remoteState = { status: 'checking', phase: 'check', currentVersion: '3.1.2', latestVersion: null };
  const updateHandler = () => remoteState;

  try {
    const ui = await mountPanelScript({ serverOptions, updateHandler });
    ui.getEl('checkUpdateBtn').click();
    await ui.flush();
    assert.equal(ui.getEl('updateDialog').open, true);

    ui.getEl('updateDialog').close();
    assert.equal(ui.getEl('updateDialog').open, false);

    remoteState = {
      status: 'available',
      phase: 'complete',
      currentVersion: '3.1.2',
      latestVersion: '3.2.0',
      planExpiresAt: Date.now() + 15 * 60_000,
    };
    await ui.runPollTick();

    assert.equal(ui.getEl('updateBadgeDot').hidden, false);
    assert.match(ui.getEl('checkUpdateBtn').title, /3\.2\.0/);
  } finally {
    ws.cleanup();
  }
});

test('silent auto-check failure stays quiet without opening dialog, showing badge, or displaying error banner', async () => {
  const ws = createTempWorkspace();
  const serverOptions = {
    configPath: ws.configPath,
    rulesPath: ws.rulesPath,
    eventsPath: ws.eventsPath,
  };

  let remoteState = { status: 'idle', currentVersion: '3.1.2', latestVersion: null };
  const updateHandler = (body) => {
    if (body.action === 'check') {
      remoteState = { status: 'error', phase: 'check', error: 'network down' };
      return remoteState;
    }
    return remoteState;
  };

  try {
    const ui = await mountPanelScript({ serverOptions, updateHandler });
    assert.equal(ui.getEl('updateDialog').open, false);
    assert.equal(ui.getEl('updateBadgeDot').hidden, true);
    assert.equal(ui.getEl('checkUpdateBtn').classList.contains('has-update'), false);
    assert.equal(ui.getEl('statusRow').hidden, true);
  } finally {
    ws.cleanup();
  }
});

test('registerApiRoutes attaches no-store headers, skips version bump on no-op writes, and tracks external file and env overrides', () => {
  const ws = createTempWorkspace();
  const serverOptions = {
    configPath: ws.configPath,
    rulesPath: ws.rulesPath,
    eventsPath: ws.eventsPath,
  };
  const prevConfigEnv = process.env.ANTIGRAVITY_RAIL_CONFIG_PATH;
  const prevEventsEnv = process.env.ANTIGRAVITY_RAIL_EVENTS_PATH;

  try {
    const routes = new Map();
    const fakeApp = {
      api: (routePath, handler, method) => {
        routes.set(`${method} ${routePath}`, handler);
      },
    };
    class FakeResponse {
      constructor(body, init = {}) {
        this.body = body;
        this.status = init.status ?? 200;
        this.headers = init.headers ?? {};
      }
      json() {
        return JSON.parse(this.body);
      }
    }
    registerApiRoutes(fakeApp, FakeResponse, {
      updater: { request: () => ({ ok: true, state: { status: 'idle' } }) },
      storeOptions: serverOptions,
    });
    const invoke = (method, routePath, data) => routes.get(`${method} ${routePath}`)(data);

    const initStateRes = invoke('GET', '/api/state');
    assert.equal(initStateRes.headers['Cache-Control'], 'no-store');
    assert.equal(invoke('GET', '/api/changelog').headers['Cache-Control'], 'no-store');
    assert.equal(invoke('POST', '/api/update', { action: 'status' }).headers['Cache-Control'], 'no-store');

    const v0 = invoke('GET', '/api/version');
    assert.equal(v0.headers['Cache-Control'], 'no-store');
    assert.equal(v0.json().version, initStateRes.json().stateVersion);

    // 非法提交、空统计清零与重复相同配置均不得误增版本号
    const badPost = invoke('POST', '/api/settings', { writeGuard: { presetId: '300' } });
    assert.equal(badPost.status, 400);
    assert.equal(badPost.headers['Cache-Control'], 'no-store');
    assert.equal(invoke('GET', '/api/version').json().version, v0.json().version);

    const emptyReset = invoke('POST', '/api/stats/reset');
    assert.equal(emptyReset.headers['Cache-Control'], 'no-store');
    assert.equal(emptyReset.json().stateVersion, v0.json().version);

    const okPost = invoke('POST', '/api/settings', { writeGuard: { presetId: '500' } });
    assert.equal(okPost.status, 200);
    assert.equal(okPost.headers['Cache-Control'], 'no-store');
    const v1 = okPost.json().stateVersion;
    assert.notEqual(v1, v0.json().version);

    const duplicatePost = invoke('POST', '/api/settings', { writeGuard: { presetId: '500' } });
    assert.equal(duplicatePost.json().stateVersion, v1);

    // 外部写入 events.jsonl、修改 AGENTS.md 与环境变量覆盖均被版本追踪器感知
    recordTriggerEvent('responsive_reminder', { eventsPath: ws.eventsPath });
    const v2 = invoke('GET', '/api/version').json().version;
    assert.notEqual(v2, v1);

    const resetNonEmpty = invoke('POST', '/api/stats/reset');
    const v3 = resetNonEmpty.json().stateVersion;
    assert.notEqual(v3, v2);

    fs.writeFileSync(ws.rulesPath, `${fs.readFileSync(ws.rulesPath, 'utf8')}\n`, 'utf8');
    assert.notEqual(invoke('GET', '/api/version').json().version, v3);

    process.env.ANTIGRAVITY_RAIL_CONFIG_PATH = ws.configPath;
    process.env.ANTIGRAVITY_RAIL_EVENTS_PATH = ws.eventsPath;
    const envTracker = createStateVersionTracker();
    const envV0 = envTracker.getVersion();
    recordTriggerEvent('write_oversize');
    assert.notEqual(envTracker.getVersion(), envV0);
  } finally {
    if (prevConfigEnv === undefined) delete process.env.ANTIGRAVITY_RAIL_CONFIG_PATH;
    else process.env.ANTIGRAVITY_RAIL_CONFIG_PATH = prevConfigEnv;
    if (prevEventsEnv === undefined) delete process.env.ANTIGRAVITY_RAIL_EVENTS_PATH;
    else process.env.ANTIGRAVITY_RAIL_EVENTS_PATH = prevEventsEnv;
    ws.cleanup();
  }
});

test('same-origin sessions sync settings, stats reset, language, and pruneDraftPatch without masking external edits', async () => {
  const ws = createTempWorkspace();
  const serverOptions = {
    configPath: ws.configPath,
    rulesPath: ws.rulesPath,
    eventsPath: ws.eventsPath,
  };

  try {
    const hub = new Map();
    const sharedStorage = new Map();
    const sharedStateTracker = createStateVersionTracker(serverOptions);
    const sessionA = await mountPanelScript({
      serverOptions,
      storageMap: sharedStorage,
      broadcastHub: hub,
      sharedStateTracker,
    });
    const sessionB = await mountPanelScript({
      serverOptions,
      storageMap: sharedStorage,
      broadcastHub: hub,
      sharedStateTracker,
    });
    assert.equal(sessionA.getEl('writePresetList').children[1].getAttribute('aria-pressed'), 'true');
    assert.equal(sessionA.getDocLang(), 'zh-CN');

    // 会话 A 暂存 responsive 草稿；会话 B 切换 writeGuard 为 900 档并应用，会话 A 同步新档位且保留自身草稿
    sessionA.getEl('respEnabledToggle').click();
    sessionB.getEl('writePresetList').children[2].click();
    sessionB.getEl('applyChangesBtn').click();
    await sessionB.flush();
    await sessionA.flush();
    assert.equal(sessionA.getEl('writePresetList').children[2].getAttribute('aria-pressed'), 'true');
    assert.equal(sessionA.getEl('pendingResponsive').hidden, false);
    assert.equal(sessionA.getEl('pendingWriteGuard').hidden, true);
    sessionA.getEl('discardChangesBtn').click();

    // 外部修改配置为 500 档且存在统计记录；会话 A 直接点击清零时必须同步外部新档位，不得因推进 stateVersion 而屏蔽
    recordTriggerEvent('write_oversize', { eventsPath: ws.eventsPath });
    await sessionA.runPollTick();
    assert.equal(sessionA.getEl('writeOversizeCount').textContent, '1');
    handleUpdateSettings({ writeGuard: { presetId: '500' } }, serverOptions);
    sessionA.getEl('resetStatsBtn').click();
    await sessionA.flush();
    await sessionB.flush();
    assert.equal(sessionA.getEl('writeOversizeCount').textContent, '0');
    assert.equal(sessionB.getEl('writeOversizeCount').textContent, '0');
    assert.equal(sessionA.getEl('writePresetList').children[0].getAttribute('aria-pressed'), 'true');

    // 会话 B 切换语言，会话 A 通过 BroadcastChannel 同步；storage 事件亦可同步回中文
    sessionB.getEl('langToggleBtn').click();
    assert.equal(sessionA.getDocLang(), 'en');
    assert.equal(sessionA.getEl('applyBarText').textContent, 'All settings applied');

    sessionA.dispatchWindowEvent('storage', { key: 'antigravity-rail-ui-lang', newValue: 'zh' });
    assert.equal(sessionA.getDocLang(), 'zh-CN');
    assert.equal(sessionA.getEl('applyBarText').textContent, '当前设置已生效');
  } finally {
    ws.cleanup();
  }
});

test('isolated panel pauses polling while 0x0 hidden and resyncs settings and language on ResizeObserver or IntersectionObserver return', async () => {
  const ws = createTempWorkspace();
  const serverOptions = {
    configPath: ws.configPath,
    rulesPath: ws.rulesPath,
    eventsPath: ws.eventsPath,
  };
  const sharedStorage = new Map();

  try {
    const isolatedPanel = await mountPanelScript({ serverOptions, storageMap: sharedStorage });
    assert.equal(isolatedPanel.getEl('writePresetList').children[1].getAttribute('aria-pressed'), 'true');

    isolatedPanel.setViewportSize(0, 0);
    const beforeHiddenSyncCount = isolatedPanel.requests.filter(
      (request) => request.url === '/api/version' || request.url === '/api/state',
    ).length;
    await isolatedPanel.runPollTick();
    assert.equal(
      isolatedPanel.requests.filter(
        (request) => request.url === '/api/version' || request.url === '/api/state',
      ).length,
      beforeHiddenSyncCount,
      '0x0 隐藏态应暂停轮询请求',
    );

    // 离线期间外部改档位且另一会话写 localStorage 改语言，恢复尺寸瞬间两者均同步
    handleUpdateSettings({ writeGuard: { presetId: '900' } }, serverOptions);
    sharedStorage.set('antigravity-rail-ui-lang', 'en');
    isolatedPanel.setViewportSize(380, 720);
    await isolatedPanel.flush();
    assert.equal(isolatedPanel.getEl('writePresetList').children[2].getAttribute('aria-pressed'), 'true');
    assert.equal(isolatedPanel.getDocLang(), 'en');

    // IntersectionObserver 同批次出现 [false, true] 跃迁时不得漏掉同步
    handleUpdateSettings({ writeGuard: { presetId: '500' } }, serverOptions);
    isolatedPanel.emitIntersectionEntries([{ isIntersecting: false }, { isIntersecting: true }]);
    await isolatedPanel.flush();
    assert.equal(isolatedPanel.getEl('writePresetList').children[0].getAttribute('aria-pressed'), 'true');
  } finally {
    ws.cleanup();
  }
});

test('decodeStdinBuffer, Hook CLI no-EOF timeout exit, and runHookSelfTest validation/isolation', async () => {
  const utf8WithBom = Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]),
    Buffer.from('{"msg":"中文正常"}', 'utf8'),
  ]);
  assert.equal(decodeStdinBuffer(utf8WithBom), '{"msg":"中文正常"}');

  // GBK 编码的 {"msg":"你好"}
  const gbkBuf = Buffer.from([
    0x7b, 0x22, 0x6d, 0x73, 0x67, 0x22, 0x3a, 0x22,
    0xc4, 0xe3, 0xba, 0xc3,
    0x22, 0x7d,
  ]);
  assert.equal(decodeStdinBuffer(gbkBuf), '{"msg":"你好"}');

  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const snapshotPath = (targetPath) => {
    if (!fs.existsSync(targetPath)) return null;
    const stat = fs.statSync(targetPath);
    if (stat.isDirectory()) return fs.readdirSync(targetPath).sort().join(',');
    return fs.readFileSync(targetPath, 'utf8');
  };
  const trackedPaths = [
    path.join(repoRoot, 'config', 'events.jsonl'),
    path.join(repoRoot, 'config', 'settings.json'),
    path.join(repoRoot, 'config', 'pending'),
  ];
  const beforeSnapshots = trackedPaths.map(snapshotPath);

  const report = runHookSelfTest(repoRoot);
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.deepEqual(
    report.checks.map((item) => item.name),
    ['hooks.json', 'write-guard', 'responsive-mode', 'tool-locale'],
  );
  assert.deepEqual(trackedPaths.map(snapshotPath), beforeSnapshots);

  // 空数组 hooks.json 声明必须被 --self-test 拦截
  const brokenRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rail-broken-hooks-'));
  try {
    fs.writeFileSync(
      path.join(brokenRoot, 'hooks.json'),
      JSON.stringify({
        'write-guard': { enabled: true, PostToolUse: [], PreInvocation: [] },
        'responsive-mode': { enabled: true, PreInvocation: [] },
        'tool-locale': { enabled: true, PreInvocation: [] },
      }),
      'utf8',
    );
    const brokenReport = runHookSelfTest(brokenRoot);
    assert.equal(brokenReport.ok, false);
  } finally {
    fs.rmSync(brokenRoot, { recursive: true, force: true });
  }

  // stdin 保持打开且不发 EOF 时，Hook CLI 必须在超时后释放 stdin 句柄、输出 {} 并以退出码 0 结束（不可挂死）
  const noEofResult = await new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [path.join(repoRoot, 'scripts', 'responsive-hook.mjs')],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
    let stdout = '';
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    const killTimer = setTimeout(() => {
      child.kill();
      resolve({ timedOut: true, code: null, stdout });
    }, 3_800);
    child.once('exit', (code) => {
      clearTimeout(killTimer);
      resolve({ timedOut: false, code, stdout });
    });
  });
  assert.equal(noEofResult.timedOut, false, 'stdin 无 EOF 时 Hook 进程未按时退出');
  assert.equal(noEofResult.code, 0);
  assert.equal(noEofResult.stdout.trim(), '{}');
});

test('Sidecar self-reload watcher handles pause/fast-rollback/debounce/delete and installEpipeGuard guards all channels', async () => {
  const ws = createTempWorkspace();
  const stopHandles = [];
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  try {
    const watchFile = path.join(ws.tempDir, 'panel-logic.mjs');
    fs.writeFileSync(watchFile, 'export const v = 1;\n', 'utf8');

    let paused = true;
    let pauseEpoch = 0;
    let fired = 0;
    stopHandles.push(
      startSelfReloadWatcher(
        [watchFile],
        () => {
          fired += 1;
        },
        {
          pollIntervalMs: 30,
          settleMs: 160,
          shouldPause: () => paused,
          getPauseEpoch: () => pauseEpoch,
        },
      ),
    );

    // 1. 暂停期间改文件不得触发自重载
    fs.writeFileSync(watchFile, 'export const v = 2; // swapped during updater\n', 'utf8');
    await wait(240);
    assert.equal(fired, 0);

    // 2. 回滚后退出暂停态应重设基线，不误重启
    paused = false;
    await wait(240);
    assert.equal(fired, 0);

    // 3. 模拟在单次轮询间隔内完成快速更新失败并回滚（轮询从未观测到 paused=true，仅 pauseEpoch 递增）
    pauseEpoch += 2;
    fs.writeFileSync(watchFile, 'export const v = 2.5; // fast rollback mtime\n', 'utf8');
    await wait(240);
    assert.equal(fired, 0, '跨 tick 短时回滚应通过 pauseEpoch 重设基线而非误重启');

    // 4. 真实防抖验证：未满 settleMs 不提前触发，连续写入重置计时，稳定后触发一次
    fs.writeFileSync(watchFile, 'export const v = 3;\n', 'utf8');
    await wait(80);
    assert.equal(fired, 0, '写入后未满 settleMs 不得提前触发');
    fs.writeFileSync(watchFile, 'export const v = 4;\n', 'utf8');
    await wait(80);
    assert.equal(fired, 0, '连续写入重置防抖后仍不得提前触发');
    await wait(220);
    assert.equal(fired, 1);

    // 5. 任一被监听文件被删除时不得永久静默失效
    const keepFile = path.join(ws.tempDir, 'keep.mjs');
    const deletedFile = path.join(ws.tempDir, 'removed.mjs');
    fs.writeFileSync(keepFile, 'export const a = 1;\n', 'utf8');
    fs.writeFileSync(deletedFile, 'export const b = 1;\n', 'utf8');
    let deleteFired = 0;
    stopHandles.push(
      startSelfReloadWatcher(
        [keepFile, deletedFile],
        () => {
          deleteFired += 1;
        },
        { pollIntervalMs: 30, settleMs: 80 },
      ),
    );
    fs.unlinkSync(deletedFile);
    fs.writeFileSync(keepFile, 'export const a = 2;\n', 'utf8');
    await wait(220);
    assert.equal(deleteFired, 1);

    // 6. 子进程验证 installEpipeGuard 忽略全通道 EPIPE，非 EPIPE 仅触发一次且无 stderr 重入循环
    const mainUrl = new URL('../sidecars/panel/main.mjs', import.meta.url).href;
    const runGuardScript = (snippet) =>
      spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import { installEpipeGuard } from ${JSON.stringify(mainUrl)};\n${snippet}`,
        ],
        { encoding: 'utf8' },
      );

    const stderrCheck = runGuardScript(`
      const calls = [];
      installEpipeGuard((error) => { calls.push(error?.message ?? String(error)); });
      const epipeError = Object.assign(new Error('broken pipe'), { code: 'EPIPE' });
      process.stdout.emit('error', epipeError);
      process.stderr.emit('error', epipeError);
      process.emit('uncaughtException', epipeError);
      process.emit('unhandledRejection', epipeError);
      if (calls.length !== 0) process.exit(2);

      let cascade = 0;
      process.stderr.write = () => {
        cascade += 1;
        if (cascade <= 3) {
          queueMicrotask(() => process.stderr.emit('error', Object.assign(new Error('cascade-' + cascade), { code: 'EBADF' })));
        }
        return true;
      };
      process.stderr.emit('error', Object.assign(new Error('initial-ebadf'), { code: 'EBADF' }));
      setTimeout(() => {
        process.exit(calls.length === 1 && calls[0] === 'initial-ebadf' ? 0 : 3);
      }, 60);
    `);
    assert.equal(stderrCheck.status, 0, stderrCheck.stderr);

    const stdoutCheck = runGuardScript(`
      let fatalCount = 0;
      installEpipeGuard(() => { fatalCount += 1; });
      process.stdout.emit('error', Object.assign(new Error('stdout-ebadf'), { code: 'EBADF' }));
      process.exit(fatalCount === 1 ? 0 : 2);
    `);
    assert.equal(stdoutCheck.status, 0, stdoutCheck.stderr);

    const rejectionCheck = runGuardScript(`
      let fatalCount = 0;
      installEpipeGuard(() => { fatalCount += 1; });
      process.emit('unhandledRejection', new Error('real-rejection'));
      process.exit(fatalCount === 1 ? 0 : 2);
    `);
    assert.equal(rejectionCheck.status, 0, rejectionCheck.stderr);
  } finally {
    for (const stop of stopHandles) {
      stop();
    }
    ws.cleanup();
  }
});

test(
  'install.ps1 preserves UTF-8 BOM, runs live hook self-test cleanly, and restarts matching Electron host sidecars',
  { skip: process.platform !== 'win32' },
  async () => {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const installScript = path.join(repoRoot, 'scripts', 'install.ps1');
    const rawBytes = fs.readFileSync(installScript);
    assert.equal(
      rawBytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])),
      true,
      'install.ps1 必须保留 UTF-8 BOM',
    );

    const waitExit = (child, timeoutMs = 2_000) =>
      new Promise((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolve(true);
          return;
        }
        const timer = setTimeout(() => resolve(false), timeoutMs);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve(true);
        });
      });

    const pwshExe = path.join(
      process.env.SystemRoot || 'C:\\Windows',
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe',
    );
    const targetDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rail-install-test-'));
    const children = [];

    try {
      const firstInstall = spawnSync(
        pwshExe,
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', installScript, '-TargetDir', targetDir],
        { encoding: 'utf8' },
      );
      assert.equal(firstInstall.status, 0, firstInstall.stderr);
      assert.match(firstInstall.stdout, /Hook 活体自检通过/);
      assert.equal(
        fs.existsSync(path.join(targetDir, 'config', 'events.jsonl')),
        false,
        '安装期 Hook 活体自检不得污染 config/events.jsonl',
      );

      const hostSidecarProc = spawn(
        pwshExe,
        ['-NoProfile', '-Command', 'Start-Sleep -Seconds 30; # main.mjs'],
        { stdio: 'ignore' },
      );
      children.push(hostSidecarProc);
      writeSidecarPidFile({
        pidPath: path.join(targetDir, 'config', 'sidecar.pid'),
        pid: hostSidecarProc.pid,
        startedAt: Date.now(),
        execPath: pwshExe,
      });

      const restartResult = spawnSync(
        pwshExe,
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', installScript, '-TargetDir', targetDir],
        { encoding: 'utf8' },
      );
      assert.equal(restartResult.status, 0, restartResult.stderr);
      assert.equal(await waitExit(hostSidecarProc), true);
      assert.match(restartResult.stdout, new RegExp(`已触发侧边栏 Sidecar 重启（PID ${hostSidecarProc.pid}）`));

      const unrelatedHostProc = spawn(
        pwshExe,
        ['-NoProfile', '-Command', 'Start-Sleep -Seconds 30'],
        { stdio: 'ignore' },
      );
      children.push(unrelatedHostProc);
      writeSidecarPidFile({
        pidPath: path.join(targetDir, 'config', 'sidecar.pid'),
        pid: unrelatedHostProc.pid,
        startedAt: Date.now(),
        execPath: pwshExe,
      });

      const guardResult = spawnSync(
        pwshExe,
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', installScript, '-TargetDir', targetDir],
        { encoding: 'utf8' },
      );
      assert.equal(guardResult.status, 0, guardResult.stderr);
      assert.equal(unrelatedHostProc.exitCode, null);
      assert.doesNotMatch(guardResult.stdout, /已触发侧边栏 Sidecar 重启/);
      unrelatedHostProc.kill();
    } finally {
      for (const child of children) {
        if (child.exitCode === null) {
          try {
            child.kill();
          } catch {
            // 忽略已退出进程
          }
        }
      }
      fs.rmSync(targetDir, { recursive: true, force: true });
    }
  },
);

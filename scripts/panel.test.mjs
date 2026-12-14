import assert from 'node:assert/strict';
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
    assert.equal(state.settings.writeGuard.presetId, '500');
    assert.equal(state.settings.responsive.silentThreshold, 5);
    assert.equal(state.settings.toolLocale.hookEnabled, true);

    // 历史遗留档位（如旧版 2 或 6 次）读取时平滑回退至新默认值 5
    fs.writeFileSync(
      ws.configPath,
      JSON.stringify({ responsive: { enabled: true, silentThreshold: 2, hookEnabled: true } }),
      'utf8',
    );
    assert.equal(readSettings({ configPath: ws.configPath }).responsive.silentThreshold, 5);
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
    assert.equal(handleUpdateSettings({ writeGuard: { presetId: '999' } }, opts).ok, false);
    assert.equal(handleUpdateSettings({ responsive: { silentThreshold: 6 } }, opts).ok, false);
    assert.equal(handleUpdateSettings({ toolLocale: { enabled: 'yes' } }, opts).ok, false);

    // 1. 切换分段写入为 300 档，关闭响应汇报模块，关闭摘要中文 Hook
    const first = handleUpdateSettings(
      {
        writeGuard: { presetId: '300' },
        responsive: { enabled: false },
        toolLocale: { hookEnabled: false },
      },
      opts,
    );
    assert.equal(first.ok, true);
    assert.equal(first.changed, true);

    const rules = fs.readFileSync(ws.rulesPath, 'utf8');
    assert.match(rules, /## Chunked Write Guard/);
    assert.match(rules, /Target ≤ 300 lines per write/);
    assert.doesNotMatch(rules, /## Reply First, Report Progress/);
    assert.match(rules, /## Match User's Language for Tool Summaries/);
    assert.doesNotMatch(rules, /[\u4e00-\u9fff]/);

    // 2. 重复提交相同配置不重写文件
    const mtimeBefore = fs.statSync(ws.rulesPath).mtimeMs;
    const repeat = handleUpdateSettings({ writeGuard: { presetId: '300' } }, opts);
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
    assert.equal(synced.writeGuard.presetId, '300');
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
    assert.deepEqual(written, { pid: 12345, startedAt: 1700000000000 });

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

const mountPanelScript = async ({ serverOptions, storageMap = new Map(), failNextPost = false }) => {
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
  let shouldFailPost = failNextPost;
  let holdNextStateGet = false;
  let heldStateResolver = null;
  const sidecarFetch = async (url, options = {}) => {
    const method = (options.method || 'GET').toUpperCase();
    const body = options.body ? JSON.parse(options.body) : undefined;
    requests.push({ url, method, body });

    if (url === '/api/state' && method === 'GET') {
      const payload = buildPanelState(serverOptions);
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
      return { ok: true, status: 200, json: async () => res.state };
    }
    if (url === '/api/stats/reset' && method === 'POST') {
      const res = handleResetStats(serverOptions);
      return { ok: true, status: 200, json: async () => res.state };
    }
    throw new Error(`Unexpected request: ${method} ${url}`);
  };

  const localStorage = {
    getItem: (key) => (storageMap.has(key) ? storageMap.get(key) : null),
    setItem: (key, val) => storageMap.set(key, String(val)),
    removeItem: (key) => storageMap.delete(key),
  };

  const intervals = [];

  const documentObj = {
    documentElement: { lang: 'en' },
    visibilityState: 'visible',
    getElementById: (id) => getEl(id),
    querySelectorAll: (selector) => (selector === '.tab-btn' ? tabBtns : []),
    createElement: (tag) => createFakeElement(tag),
    createTextNode: (text) => ({ textContent: String(text) }),
    addEventListener: () => {},
  };

  const windowObj = {
    localStorage,
    sidecar: { fetch: sidecarFetch },
    location: { reload: () => {} },
    addEventListener: () => {},
  };

  const sandbox = {
    window: windowObj,
    document: documentObj,
    navigator: { language: 'zh-CN' },
    fetch: sidecarFetch,
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: (fn) => {
      intervals.push(fn);
      return intervals.length;
    },
    clearInterval: () => {},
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

  return {
    getEl,
    requests,
    storageMap,
    setFailNextPost: (val) => {
      shouldFailPost = val;
    },
    holdNextStateGet: () => {
      holdNextStateGet = true;
    },
    releaseHeldStateGet: async () => {
      if (heldStateResolver) {
        const resolve = heldStateResolver;
        heldStateResolver = null;
        resolve();
      }
      await new Promise((resolve) => setImmediate(resolve));
    },
    triggerPollTick: () => {
      for (const fn of intervals) fn();
    },
    runPollTick: async () => {
      for (const fn of intervals) fn();
      await new Promise((resolve) => setImmediate(resolve));
    },
    flush: async () => {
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

    // 顺序为 700, 500, 300 -> 暂选 300 档，并关闭响应汇报主开关、关闭摘要语言 Hook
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
      writeGuard: { presetId: '300' },
      responsive: { enabled: false },
      toolLocale: { hookEnabled: false },
    });

    assert.equal(ui.getEl('applyChangesBtn').disabled, true);
    assert.equal(ui.getEl('discardChangesBtn').hidden, true);
    const persisted = readSettings({ configPath: ws.configPath });
    assert.equal(persisted.writeGuard.presetId, '300');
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

    // 外部修改 responsive 档位为 7，轮询后不应误标 responsive 为待应用
    handleUpdateSettings({ responsive: { silentThreshold: 7 } }, serverOptions);
    await ui.runPollTick();
    assert.match(ui.getEl('applyBarText').textContent, /1/);
    assert.equal(ui.getEl('pendingResponsive').hidden, true);
    assert.equal(ui.getEl('pendingWriteGuard').hidden, false);

    // 发起一次慢轮询（捕获旧快照），在其返回前点击应用，迟到的旧轮询不能回滚已应用的 300 档
    ui.holdNextStateGet();
    ui.triggerPollTick();
    ui.getEl('applyChangesBtn').click();
    await ui.flush();
    await ui.releaseHeldStateGet();

    assert.equal(ui.getEl('applyChangesBtn').disabled, true);
    const persisted = readSettings({ configPath: ws.configPath });
    assert.equal(persisted.writeGuard.presetId, '300');
    assert.equal(persisted.responsive.silentThreshold, 7);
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

import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  DEFAULT_CONFIG_PATH,
  DEFAULT_RULES_PATH,
} from '../../scripts/config.mjs';
import { DEFAULT_EVENTS_PATH } from '../../scripts/stats.mjs';
import {
  buildPanelState,
  handleResetStats,
  handleUpdateSettings,
  readChangelog,
  removeSidecarPidFile,
  writeSidecarPidFile,
} from './panel-logic.mjs';
import { PluginUpdater } from './updater.mjs';

const THIS_FILE = fileURLToPath(import.meta.url);
const PANEL_DIR = path.dirname(THIS_FILE);
const PLUGIN_ROOT = path.resolve(PANEL_DIR, '..', '..');
const INDEX_HTML_PATH = path.join(PANEL_DIR, 'index.html');

const SELF_RELOAD_WATCH_FILES = [
  path.join(PLUGIN_ROOT, 'plugin.json'),
  path.join(PANEL_DIR, 'sidecar.json'),
  THIS_FILE,
  path.join(PANEL_DIR, 'panel-logic.mjs'),
  path.join(PANEL_DIR, 'updater.mjs'),
  path.join(PLUGIN_ROOT, 'scripts', 'config.mjs'),
  path.join(PLUGIN_ROOT, 'scripts', 'stats.mjs'),
];

const UPDATER_HOLD_STATES = new Set(['installing', 'installed', 'reloading']);
const SHUTDOWN_TIMEOUT_MS = 3_000;

const isEpipeError = (error) => error?.code === 'EPIPE';

const resolveRealPath = (filePath) => {
  const resolved = path.resolve(filePath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
};

/**
 * 安装 Sidecar 进程级 EPIPE 与未捕获异常守卫，避免宿主重载断开管道时崩溃进程。
 * 副作用：向全局 `process.stdout`、`process.stderr` 与 `process` 注册进程级监听器；非 EPIPE 致命错误带重入保护，仅触发一次 `onFatal`。
 * @param {(error: unknown) => void} [onFatal] - 非 EPIPE 致命错误回调
 * @returns {void}
 */
export const installEpipeGuard = (onFatal = () => process.exit(1)) => {
  let handlingFatal = false;
  const handleFatal = (error, skipStderrLog = false) => {
    if (isEpipeError(error) || handlingFatal) return;
    handlingFatal = true;
    if (!skipStderrLog) {
      try {
        console.error('[antigravity-rail sidecar] fatal:', error);
      } catch {
        // 忽略二次管道写入错误
      }
    }
    onFatal(error);
  };

  for (const stream of [process.stdout, process.stderr]) {
    stream.on('error', (error) => {
      if (isEpipeError(error)) return;
      handleFatal(error, stream === process.stderr);
    });
  }
  process.on('uncaughtException', (error) => handleFatal(error, false));
  process.on('unhandledRejection', (error) => handleFatal(error, false));
};

const captureWatchSnapshot = (watchFiles) => {
  const entries = [];
  for (const filePath of watchFiles) {
    try {
      const stat = fs.statSync(filePath);
      entries.push([filePath, stat.mtimeMs, stat.size]);
    } catch (error) {
      if (error?.code === 'ENOENT') {
        entries.push([filePath, null, null]);
        continue;
      }
      return null;
    }
  }
  return JSON.stringify(entries);
};

/**
 * 启动轻量文件变更轮询：关键运行时文件变更并稳定防抖后触发平滑退出，由宿主按 restart_policy 自动拉起新版本。
 * 当面板内更新器处于安装、待手动重载或重载中状态时自动暂停；退出暂停或检测到安装代次变化后重设基线，避免快速回滚误触自重载。
 * @param {Array<string>} watchFiles - 待监测的文件绝对路径列表
 * @param {() => void} onChanged - 变更稳定后的回调
 * @param {{ pollIntervalMs?: number, settleMs?: number, shouldPause?: () => boolean, getPauseEpoch?: () => number }} [options] - 轮询间隔、防抖时长、暂停条件与安装代次读取器
 * @returns {() => void} 停止轮询的清理函数
 */
export const startSelfReloadWatcher = (
  watchFiles,
  onChanged,
  {
    pollIntervalMs = 1500,
    settleMs = 1200,
    shouldPause = () => false,
    getPauseEpoch = () => 0,
  } = {},
) => {
  let baseline = captureWatchSnapshot(watchFiles);
  let pendingSnapshot = null;
  let pendingSince = 0;
  let wasPaused = false;
  let lastPauseEpoch = getPauseEpoch();

  const timer = setInterval(() => {
    const currentPauseEpoch = getPauseEpoch();
    if (shouldPause()) {
      wasPaused = true;
      lastPauseEpoch = currentPauseEpoch;
      pendingSnapshot = null;
      return;
    }
    const current = captureWatchSnapshot(watchFiles);
    if (current === null) return;
    if (wasPaused || currentPauseEpoch !== lastPauseEpoch) {
      // 在线更新暂停退出或短时安装回滚（在单次轮询间隔内完成）后重设基线，避免回滚刷新的 mtime 误重启
      wasPaused = false;
      lastPauseEpoch = currentPauseEpoch;
      baseline = current;
      pendingSnapshot = null;
      return;
    }
    if (baseline === null) {
      baseline = current;
      return;
    }
    if (current === baseline) {
      pendingSnapshot = null;
      return;
    }
    if (current !== pendingSnapshot) {
      pendingSnapshot = current;
      pendingSince = Date.now();
      return;
    }
    if (Date.now() - pendingSince < settleMs) {
      return;
    }
    clearInterval(timer);
    onChanged();
  }, pollIntervalMs);

  timer.unref();
  return () => clearInterval(timer);
};

const loadSidecarSdk = async () => {
  try {
    const mod = await import('sidecar_sdk');
    if (mod && typeof mod.SidecarApp === 'function') {
      return mod;
    }
  } catch {
    // 回退至 createRequire 解析以兼容 NODE_PATH
  }

  const resolvedPath = createRequire(import.meta.url).resolve('sidecar_sdk');
  const fileUrl = resolvedPath.startsWith('file://')
    ? resolvedPath
    : pathToFileURL(resolvedPath).href;
  return import(fileUrl);
};

const captureFileStatToken = (filePath) => {
  try {
    const stat = fs.statSync(filePath);
    return `${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}:${stat.ino}`;
  } catch (error) {
    return error?.code === 'ENOENT' ? 'missing' : 'err';
  }
};

/**
 * 创建面板状态版本追踪器：组合进程内变更序号与关键状态文件（settings.json、AGENTS.md、events.jsonl）stat 指纹，
 * 与 config.mjs / stats.mjs 一致遵循 `options > 环境变量 > 默认路径` 解析规则，同时感知跨会话写入与 Hook 外部写盘。
 * @param {{ configPath?: string, rulesPath?: string, eventsPath?: string }} [options] - 可选路径覆盖
 * @returns {{ getVersion: () => string, bump: () => string }} 版本读取与递增接口
 */
export const createStateVersionTracker = (options = {}) => {
  const trackedPaths = [
    options.configPath || process.env.ANTIGRAVITY_RAIL_CONFIG_PATH || DEFAULT_CONFIG_PATH,
    options.rulesPath || DEFAULT_RULES_PATH,
    options.eventsPath || process.env.ANTIGRAVITY_RAIL_EVENTS_PATH || DEFAULT_EVENTS_PATH,
  ].filter(Boolean);
  let mutationSeq = 0;

  const getVersion = () =>
    `${mutationSeq}|${trackedPaths.map(captureFileStatToken).join('|')}`;

  const bump = () => {
    mutationSeq += 1;
    return getVersion();
  };

  return { getVersion, bump };
};

const jsonResponse = (Response, payload, status = 200) =>
  new Response(JSON.stringify(payload), {
    status,
    contentType: 'application/json; charset=utf-8',
    headers: { 'Cache-Control': 'no-store' },
  });

/**
 * 向 SidecarApp 注册全部配置、统计、版本探测与更新接口，统一附带 `Cache-Control: no-store`，并在状态类响应中附带 `stateVersion`。
 * 副作用：向传入的 `app` 实例注册 6 个 `/api/*` 路由。
 * @param {object} app - SidecarApp 实例
 * @param {Function} Response - Sidecar Response 构造函数
 * @param {{ updater: { request: (data: unknown) => { ok: boolean, status?: number, state?: unknown, error?: string } }, storeOptions?: { configPath?: string, rulesPath?: string, eventsPath?: string, manifestPath?: string, changelogPath?: string } }} dependencies - 路由依赖
 * @returns {void}
 */
export const registerApiRoutes = (app, Response, { updater, storeOptions = {} }) => {
  const stateTracker = createStateVersionTracker(storeOptions);

  app.api('/api/version', () => jsonResponse(Response, { version: stateTracker.getVersion() }), 'GET');

  app.api(
    '/api/state',
    () =>
      jsonResponse(Response, {
        ...buildPanelState(storeOptions),
        stateVersion: stateTracker.getVersion(),
      }),
    'GET',
  );

  app.api('/api/changelog', () => jsonResponse(Response, readChangelog(storeOptions)), 'GET');

  app.api(
    '/api/settings',
    (data) => {
      const result = handleUpdateSettings(data, storeOptions);
      if (!result.ok) {
        return jsonResponse(Response, { error: result.error }, result.status);
      }
      const stateVersion = result.changed ? stateTracker.bump() : stateTracker.getVersion();
      return jsonResponse(Response, { ...result.state, stateVersion });
    },
    'POST',
  );

  app.api(
    '/api/stats/reset',
    () => {
      const result = handleResetStats(storeOptions);
      const stateVersion = result.changed ? stateTracker.bump() : stateTracker.getVersion();
      return jsonResponse(Response, { ...result.state, stateVersion });
    },
    'POST',
  );

  app.api(
    '/api/update',
    (data) => {
      const result = updater.request(data);
      return result.ok
        ? jsonResponse(Response, result.state)
        : jsonResponse(Response, { error: result.error }, result.status);
    },
    'POST',
  );
};

const start = async () => {
  let shutdownImpl = (exitCode) => process.exit(exitCode);
  installEpipeGuard(() => shutdownImpl(1));

  // 启动后释放插件目录句柄，避免 Windows 下阻塞后续文件更新或卸载
  try {
    process.chdir(os.tmpdir());
  } catch {
    // 忽略受限环境下的 chdir 失败
  }

  const { SidecarApp, Response } = await loadSidecarSdk();
  const app = new SidecarApp();
  let shuttingDown = false;
  let stopWatch = () => {};
  const shutdown = (exitCode = 0) => {
    process.exitCode = exitCode;
    if (shuttingDown) {
      if (exitCode !== 0) {
        process.exit(exitCode);
      }
      return;
    }
    shuttingDown = true;
    stopWatch();
    removeSidecarPidFile();
    const forceExitTimer = setTimeout(() => process.exit(exitCode), SHUTDOWN_TIMEOUT_MS);
    forceExitTimer.unref();
    try {
      Promise.resolve(app.close()).finally(() => {
        clearTimeout(forceExitTimer);
        process.exit(exitCode);
      });
    } catch {
      clearTimeout(forceExitTimer);
      process.exit(exitCode);
    }
  };
  shutdownImpl = shutdown;

  const updater = new PluginUpdater({
    pluginDir: PLUGIN_ROOT,
    onReload: () => shutdown(0),
  });

  app.page('/', () => {
    const html = fs.readFileSync(INDEX_HTML_PATH, 'utf8');
    return new Response(html, {
      contentType: 'text/html; charset=utf-8',
      headers: { 'Cache-Control': 'no-store' },
    });
  });

  registerApiRoutes(app, Response, { updater });

  await app.run();
  writeSidecarPidFile();
  stopWatch = startSelfReloadWatcher(SELF_RELOAD_WATCH_FILES, () => shutdown(0), {
    shouldPause: () => UPDATER_HOLD_STATES.has(updater.state.status),
    getPauseEpoch: () => updater.installEpoch,
  });

  process.on('SIGINT', () => shutdown(0));
  process.on('SIGTERM', () => shutdown(0));
  process.on('exit', () => removeSidecarPidFile());
};

const isMainModule =
  Boolean(process.argv[1]) && resolveRealPath(process.argv[1]) === resolveRealPath(THIS_FILE);

if (isMainModule) {
  start().catch((error) => {
    console.error('[antigravity-rail sidecar] startup failed:', error);
    process.exit(1);
  });
}

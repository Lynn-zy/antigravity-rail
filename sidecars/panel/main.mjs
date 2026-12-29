import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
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

const jsonErrorResponse = (Response, status, error) =>
  new Response(JSON.stringify({ error }), {
    status,
    contentType: 'application/json; charset=utf-8',
  });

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

  app.api('/api/state', () => buildPanelState(), 'GET');

  app.api('/api/changelog', () => readChangelog(), 'GET');

  app.api(
    '/api/settings',
    (data) => {
      const result = handleUpdateSettings(data);
      return result.ok ? result.state : jsonErrorResponse(Response, result.status, result.error);
    },
    'POST',
  );

  app.api('/api/stats/reset', () => handleResetStats().state, 'POST');

  app.api(
    '/api/update',
    (data) => {
      const result = updater.request(data);
      return result.ok ? result.state : jsonErrorResponse(Response, result.status, result.error);
    },
    'POST',
  );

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

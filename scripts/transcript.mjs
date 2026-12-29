import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const THIS_FILE = fileURLToPath(import.meta.url);
const DEFAULT_PLUGIN_ROOT = path.resolve(path.dirname(THIS_FILE), '..');
const HOOK_SELF_TIMEOUT_MS = 4_000;

// 会话记录中位数约 340 KB、单行最长约 32 KB，读末尾 256 KB 通常就能覆盖最近一两轮
export const TAIL_WINDOW_BYTES = 256 * 1024;

/** @type {symbol} 评估函数返回该标记时，表示尾部窗口不足以判断，需要回退读取整份会话记录 */
export const NEED_FULL_TRANSCRIPT = Symbol('need_full_transcript');

/**
 * 解析 transcript.jsonl 中的单行 JSON；遇到半行或非法 JSON 时返回 null。
 * @param {string} line - 单行文本
 * @returns {Record<string, unknown> | null} 解析后的步骤对象或 null
 */
export const parseStep = (line) => {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
};

/**
 * 解析 transcript.jsonl 中 tool_calls[].args 被序列化为 JSON 字符串的字段值；非 JSON 原样返回。
 * @param {unknown} value - 工具参数原始字段值
 * @returns {unknown} 反序列化后的值或原值
 */
export const parseArgValue = (value) => {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
};

/**
 * 读取会话记录末尾指定字节窗口内的非空行；windowBytes 为 Infinity 时读取整份文件。
 * @param {string} transcriptPath - transcript.jsonl 路径
 * @param {number} windowBytes - 读取末尾的最大字节数
 * @returns {{ lines: string[], coversWholeFile: boolean }} 非空行数组及是否覆盖了整个文件
 */
export const readTranscriptLines = (transcriptPath, windowBytes) => {
  const fd = fs.openSync(transcriptPath, 'r');
  try {
    const { size } = fs.fstatSync(fd);
    const start = Math.max(0, size - windowBytes);
    const buffer = Buffer.alloc(size - start);
    fs.readSync(fd, buffer, 0, buffer.length, start);
    const lines = buffer.toString('utf8').split('\n');
    // 窗口没有从文件开头读起时，第一行可能只读到一半
    if (start > 0) lines.shift();
    return { lines: lines.filter((line) => line.trim() !== ''), coversWholeFile: start === 0 };
  } finally {
    fs.closeSync(fd);
  }
};

/**
 * 先在会话记录末尾窗口内执行评估函数，若返回 NEED_FULL_TRANSCRIPT 则回退读取整份文件再评估。
 * @template T
 * @param {string} transcriptPath - transcript.jsonl 路径
 * @param {(lines: string[], coversWholeFile: boolean) => T | symbol} evaluator - 行列表评估函数
 * @param {number} [windowBytes] - 优先读取的末尾字节数
 * @returns {T | null} 评估结果；若仍无法判定则返回 null
 */
export const evaluateTranscript = (transcriptPath, evaluator, windowBytes = TAIL_WINDOW_BYTES) => {
  const tail = readTranscriptLines(transcriptPath, windowBytes);
  let result = evaluator(tail.lines, tail.coversWholeFile);
  if (result === NEED_FULL_TRANSCRIPT) {
    result = evaluator(readTranscriptLines(transcriptPath, Infinity).lines, true);
  }
  return result === NEED_FULL_TRANSCRIPT ? null : result;
};

/**
 * 构造 PreInvocation 注入系统消息的响应对象。
 * @param {string} systemMessage - 注入给模型的系统消息文本
 * @returns {{ injectSteps: Array<{ systemMessage: { systemMessage: string } }> }} Hook 响应对象
 */
export const createReminderResponse = (systemMessage) => ({
  injectSteps: [{ systemMessage: { systemMessage } }],
});

const installHookPipeGuard = () => {
  // Hook 入口严格 fail-open：吞掉 stdout/stderr 的管道断开及流错误（EPIPE/EBADF/ECONNRESET 等），绝不非零崩溃
  for (const stream of [process.stdout, process.stderr]) {
    stream.on('error', () => {});
  }
};

/**
 * 严格按 UTF-8 解码 stdin 原始字节，遇到非法字节时回退 GBK 并剥离 UTF-8 BOM。
 * @param {Buffer} buffer - stdin 原始字节缓冲区
 * @returns {string} 解码后的文本
 */
export const decodeStdinBuffer = (buffer) => {
  if (!buffer || buffer.length === 0) return '';
  for (const [encoding, fatal] of [
    ['utf-8', true],
    ['gbk', true],
    ['gbk', false],
  ]) {
    try {
      return new TextDecoder(encoding, { fatal }).decode(buffer).replace(/^\uFEFF/, '');
    } catch {
      // 当前编码无法严格解码时回退下一候选编码
    }
  }
  return buffer.toString('utf8').replace(/^\uFEFF/, '');
};

const resolveRealPath = (filePath) => {
  const resolved = path.resolve(filePath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
};

/**
 * 读取 stdin 输入（带超时保护与 UTF-8/GBK 回退解码，避免无 EOF 或非 UTF-8 管道导致挂起或乱码）。
 * @param {number} [timeoutMs] - 超时毫秒数
 * @returns {Promise<string>} 读取到的原始文本
 */
export const readStdinAsync = (timeoutMs = 2_000) =>
  new Promise((resolve) => {
    if (process.stdin.isTTY) {
      resolve('');
      return;
    }
    const chunks = [];
    let settled = false;
    const onData = (chunk) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    };
    const done = (timedOut = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.off('data', onData);
      process.stdin.off('end', onEnd);
      process.stdin.off('error', onEnd);
      process.stdin.pause();
      if (timedOut) {
        // 宿主未关闭 stdin 时立即销毁管道句柄，避免事件循环被残留句柄挂住
        process.stdin.destroy();
      }
      resolve(decodeStdinBuffer(Buffer.concat(chunks)));
    };
    const onEnd = () => done(false);
    const timer = setTimeout(() => done(true), timeoutMs);
    process.stdin.on('data', onData);
    process.stdin.on('end', onEnd);
    process.stdin.on('error', onEnd);
    process.stdin.resume();
  });

/**
 * 以 EPIPE 防护、总超时保护与 fail-open 语义运行单个 Hook CLI：读取 stdin JSON、交由处理器返回响应对象并写入 stdout。
 * 任何异常都输出 {}，确保提醒注入失败不会阻断宿主调用模型。
 * @param {(payload: Record<string, unknown>) => Record<string, unknown> | Promise<Record<string, unknown>>} handler - 事件处理函数
 * @returns {Promise<void>} 无返回值，结果写入 stdout
 */
export const runHookCli = async (handler) => {
  installHookPipeGuard();
  let finished = false;
  const finish = (output, exitAfterWrite = false) => {
    if (finished) return;
    finished = true;
    clearTimeout(guardTimer);
    let serialized = '{}\n';
    try {
      serialized = `${JSON.stringify(output ?? {})}\n`;
    } catch {
      serialized = '{}\n';
    }
    try {
      if (exitAfterWrite) {
        // 超时强退前等待 stdout 刷新缓冲，并加短兜底避免管道阻塞
        const flushFallback = setTimeout(() => process.exit(0), 100);
        flushFallback.unref();
        process.stdout.write(serialized, () => {
          clearTimeout(flushFallback);
          process.exit(0);
        });
      } else {
        process.stdout.write(serialized);
      }
    } catch {
      if (exitAfterWrite) {
        process.exit(0);
      }
    }
  };

  process.on('uncaughtException', () => finish({}, true));
  process.on('unhandledRejection', () => finish({}, true));

  // 保持 guardTimer 活跃直至 finish 清理，防止异步 handler 悬挂于无活跃句柄 Promise 时空 stdout 提前退出
  const guardTimer = setTimeout(() => {
    finish({}, true);
  }, HOOK_SELF_TIMEOUT_MS);

  let output = {};
  try {
    const raw = (await readStdinAsync()).trim();
    const payload = raw ? JSON.parse(raw) : {};
    output = (await handler(payload)) ?? {};
  } catch {
    output = {};
  }
  finish(output, false);
};

/**
 * 执行 PreInvocation Hook CLI 入口：读取 stdin JSON、调用处理函数、可选记录统计并输出结果。
 * @param {(payload: Record<string, unknown>) => Record<string, unknown>} handler - 事件处理函数
 * @param {() => void} [onInject] - 实际注入提醒时的回调（用于统计记录）
 * @returns {Promise<void>} 无返回值，结果写入 stdout
 */
export const runPreInvocationHook = (handler, onInject) =>
  runHookCli((payload) => {
    const output = handler(payload);
    if (Array.isArray(output?.injectSteps) && output.injectSteps.length > 0) {
      onInject?.();
    }
    return output;
  });

/**
 * 对当前插件目录执行 Hook 活体自检：校验 hooks.json 声明，并以独立隔离环境真跑全部 3 个 Hook 脚本（不污染真实统计与配置）。
 * @param {string} [pluginRoot] - 待检插件根目录
 * @returns {{ ok: boolean, checks: Array<{ name: string, ok: boolean, detail: string }> }} 自检结果明细
 */
export const runHookSelfTest = (pluginRoot = DEFAULT_PLUGIN_ROOT) => {
  const root = path.resolve(pluginRoot);
  const checks = [];
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rail-hook-selftest-'));

  const tempEnv = {
    ...process.env,
    ANTIGRAVITY_RAIL_CONFIG_PATH: path.join(tempDir, 'settings.json'),
    ANTIGRAVITY_RAIL_EVENTS_PATH: path.join(tempDir, 'events.jsonl'),
    ANTIGRAVITY_RAIL_PENDING_DIR: path.join(tempDir, 'pending'),
  };

  const runProbe = (scriptRelPath, args, payload) => {
    const scriptPath = path.join(root, scriptRelPath);
    const result = spawnSync(process.execPath, [scriptPath, ...args], {
      cwd: root,
      input: JSON.stringify(payload),
      encoding: 'utf8',
      timeout: 6_000,
      windowsHide: true,
      env: tempEnv,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      throw new Error(
        `${scriptRelPath} 退出码 ${result.status}：${(result.stderr || result.stdout || '').trim()}`,
      );
    }
    const parsed = JSON.parse(String(result.stdout ?? '').trim() || '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`${scriptRelPath} 未返回合法 JSON 对象`);
    }
    return parsed;
  };

  try {
    const hooksConfig = JSON.parse(fs.readFileSync(path.join(root, 'hooks.json'), 'utf8'));
    const matchesCommand = (hook, expectedFragment) =>
      hook?.type === 'command' &&
      typeof hook.command === 'string' &&
      hook.command.includes(expectedFragment);
    const hasHookCommand = (moduleConfig, eventName, expectedFragment) =>
      moduleConfig?.enabled === true &&
      Array.isArray(moduleConfig?.[eventName]) &&
      moduleConfig[eventName].some(
        (entry) =>
          matchesCommand(entry, expectedFragment) ||
          (Array.isArray(entry?.hooks) &&
            entry.hooks.some((hook) => matchesCommand(hook, expectedFragment))),
      );
    const hasAllModules =
      hasHookCommand(hooksConfig['write-guard'], 'PostToolUse', 'write-guard-hook.mjs post-tool-use') &&
      hasHookCommand(hooksConfig['write-guard'], 'PreInvocation', 'write-guard-hook.mjs pre-invocation') &&
      hasHookCommand(hooksConfig['responsive-mode'], 'PreInvocation', 'responsive-hook.mjs') &&
      hasHookCommand(hooksConfig['tool-locale'], 'PreInvocation', 'tool-locale-hook.mjs');
    if (!hasAllModules) {
      throw new Error('hooks.json 缺少有效的 write-guard / responsive-mode / tool-locale 命令声明');
    }
    checks.push({ name: 'hooks.json', ok: true, detail: '三模块 Hook 声明完整' });

    // 1. write-guard: PostToolUse(超限写入) -> PreInvocation(提醒注入)
    const bigContent = Array.from({ length: 1150 }, () => 'const x = 1;').join('\n');
    runProbe('scripts/write-guard-hook.mjs', ['post-tool-use'], {
      conversationId: 'selftest-conv',
      toolCall: { name: 'write_file', args: { Path: '/tmp/selftest.js', Content: bigContent } },
    });
    const writeReminder = runProbe('scripts/write-guard-hook.mjs', ['pre-invocation'], {
      conversationId: 'selftest-conv',
    });
    const writeMessage = writeReminder?.injectSteps?.[0]?.systemMessage?.systemMessage ?? '';
    if (!writeMessage.includes('1150 lines')) {
      throw new Error('write-guard-hook 未返回预期超限写入提醒');
    }
    checks.push({ name: 'write-guard', ok: true, detail: '超限检测与提醒正常' });

    // 2. responsive-mode: 上轮开场空正文调工具 -> 下轮触发提醒
    const responsiveTranscript = path.join(tempDir, 'responsive.jsonl');
    fs.writeFileSync(
      responsiveTranscript,
      [
        { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>\n检查报错\n</USER_REQUEST>' },
        { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', content: '', tool_calls: [{ name: 'read_file' }] },
        { step_index: 2, type: 'GENERIC', source: 'MODEL', content: 'ok' },
        { step_index: 3, type: 'PLANNER_RESPONSE', source: 'MODEL', content: '看完了', tool_calls: [] },
        { step_index: 4, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>\n继续\n</USER_REQUEST>' },
      ]
        .map((step) => JSON.stringify(step))
        .join('\n') + '\n',
      'utf8',
    );
    const responsiveOut = runProbe('scripts/responsive-hook.mjs', [], {
      hookEventName: 'PreInvocation',
      transcriptPath: responsiveTranscript,
    });
    if (!responsiveOut?.injectSteps?.[0]?.systemMessage?.systemMessage) {
      throw new Error('responsive-hook 未返回预期响应纠偏提醒');
    }
    checks.push({ name: 'responsive-mode', ok: true, detail: '响应纠偏正常' });

    // 3. tool-locale: 中文请求下英文 toolSummary -> 同轮触发纠偏提醒
    const localeTranscript = path.join(tempDir, 'locale.jsonl');
    fs.writeFileSync(
      localeTranscript,
      [
        { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>\n跑一下单元测试\n</USER_REQUEST>' },
        {
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          source: 'MODEL',
          content: '先跑测试。',
          tool_calls: [{ name: 'run_command', args: { toolSummary: '"Run unit tests"' } }],
        },
        { step_index: 2, type: 'GENERIC', source: 'MODEL', content: 'ok' },
      ]
        .map((step) => JSON.stringify(step))
        .join('\n') + '\n',
      'utf8',
    );
    const localeOut = runProbe('scripts/tool-locale-hook.mjs', [], {
      hookEventName: 'PreInvocation',
      transcriptPath: localeTranscript,
    });
    if (!localeOut?.injectSteps?.[0]?.systemMessage?.systemMessage) {
      throw new Error('tool-locale-hook 未返回预期语言纠偏提醒');
    }
    checks.push({ name: 'tool-locale', ok: true, detail: '摘要语言纠偏正常' });

    return { ok: true, checks };
  } catch (error) {
    checks.push({
      name: 'error',
      ok: false,
      detail: error instanceof Error ? error.message : String(error),
    });
    return { ok: false, checks };
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // 忽略临时目录清理异常
    }
  }
};

const isMainModule =
  Boolean(process.argv[1]) && resolveRealPath(process.argv[1]) === resolveRealPath(THIS_FILE);

if (isMainModule && process.argv.includes('--self-test')) {
  installHookPipeGuard();
  const report = runHookSelfTest(DEFAULT_PLUGIN_ROOT);
  process.stdout.write(`${JSON.stringify(report)}\n`);
  process.exit(report.ok ? 0 : 1);
}

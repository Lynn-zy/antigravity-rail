#!/usr/bin/env bash
set -euo pipefail

# 将 Antigravity Rail 插件安装或同步到本机 Antigravity 全局插件目录
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
TARGET_DIR="${HOME}/.gemini/config/plugins/antigravity-rail"
UNINSTALL=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --uninstall)
      UNINSTALL=1
      shift
      ;;
    --target)
      TARGET_DIR="$2"
      shift 2
      ;;
    *)
      echo "未知参数: $1" >&2
      echo "用法: $0 [--target <dir>] [--uninstall]" >&2
      exit 1
      ;;
  esac
done

stop_running_sidecar() {
  local plugin_dir="$1"
  local mode="${2:-restart}"
  local pid_file="${plugin_dir}/config/sidecar.pid"

  if [[ ! -f "${pid_file}" ]]; then
    return 0
  fi

  local sidecar_pid=""
  local exec_path=""
  if command -v node >/dev/null 2>&1; then
    local pid_meta=""
    pid_meta="$(node -e "const fs = require('node:fs'); try { const d = JSON.parse(fs.readFileSync(process.argv[1], 'utf8')); const pid = Number.isInteger(d?.pid) && d.pid > 1 ? String(d.pid) : ''; const execPath = typeof d?.execPath === 'string' ? d.execPath.trim() : ''; process.stdout.write(pid + '\t' + execPath); } catch {}" "${pid_file}" 2>/dev/null || true)"
    sidecar_pid="${pid_meta%%$'\t'*}"
    if [[ "${pid_meta}" == *$'\t'* ]]; then
      exec_path="${pid_meta#*$'\t'}"
    fi
  fi

  if [[ ! "${sidecar_pid}" =~ ^[0-9]+$ ]] || [[ "${sidecar_pid}" -eq "$$" ]]; then
    rm -f "${pid_file}"
    return 0
  fi

  if ! kill -0 "${sidecar_pid}" 2>/dev/null; then
    rm -f "${pid_file}"
    return 0
  fi

  local comm=""
  comm="$(ps -p "${sidecar_pid}" -o comm= 2>/dev/null | sed 's/^[[:space:]]*//;s/[[:space:]]*$//' || true)"
  local base_comm="${comm##*/}"
  local cmd_args=""
  cmd_args="$(ps -p "${sidecar_pid}" -o args= 2>/dev/null || true)"
  local main_pattern='(^|[[:space:]/'"'"'"])main\.mjs($|[[:space:]'"'"'"])'
  local has_sidecar_args=0
  if [[ "${cmd_args}" =~ ${main_pattern} ]] || [[ "${cmd_args}" == *"sidecar_sdk"* ]]; then
    has_sidecar_args=1
  fi
  local is_matching=0
  if [[ -n "${exec_path}" ]]; then
    local expected_base="${exec_path##*/}"
    local is_node_expected=0
    if [[ "${expected_base}" == "node" || "${expected_base}" == "nodejs" ]]; then
      is_node_expected=1
    fi
    if [[ "${is_node_expected}" -eq 1 && ( "${base_comm}" == "node" || "${base_comm}" == "nodejs" ) ]]; then
      is_matching=1
    elif [[ "${is_node_expected}" -eq 0 && "${has_sidecar_args}" -eq 1 ]]; then
      # 非 node 宿主进程在 macOS/Linux 上 comm 可能含空格或截断至 15 字符，优先匹配命令行可执行路径或前 15 字符
      if [[ "${cmd_args}" == *"${exec_path}"* || "${base_comm}" == "${expected_base}" || "${base_comm}" == "${expected_base:0:15}" ]]; then
        is_matching=1
      fi
    fi
  elif [[ "${base_comm}" == "node" || "${base_comm}" == "nodejs" ]]; then
    is_matching=1
  elif [[ "${base_comm}" == *"Antigravity"* && "${has_sidecar_args}" -eq 1 ]]; then
    is_matching=1
  fi
  if [[ "${is_matching}" -ne 1 ]]; then
    rm -f "${pid_file}"
    return 0
  fi

  kill -TERM "${sidecar_pid}" 2>/dev/null || true
  rm -f "${pid_file}"

  if [[ "${mode}" == "uninstall" ]]; then
    echo "[antigravity-rail] 已停止运行中的侧边栏 Sidecar（PID ${sidecar_pid}）"
  else
    echo "[antigravity-rail] 已触发侧边栏 Sidecar 重启（PID ${sidecar_pid}），宿主将自动拉起新版本"
  fi
}

if [[ "${UNINSTALL}" -eq 1 ]]; then
  if [[ -d "${TARGET_DIR}" ]]; then
    stop_running_sidecar "${TARGET_DIR}" "uninstall"
    rm -rf "${TARGET_DIR}"
    echo "[antigravity-rail] 已卸载：${TARGET_DIR}"
  else
    echo "[antigravity-rail] 未找到安装目录，无需卸载：${TARGET_DIR}"
  fi
  exit 0
fi

if ! command -v node >/dev/null 2>&1; then
  echo "未检测到 Node.js，请先安装 Node.js >= 20 后重试。" >&2
  exit 1
fi

mkdir -p \
  "${TARGET_DIR}/assets" \
  "${TARGET_DIR}/rules" \
  "${TARGET_DIR}/scripts" \
  "${TARGET_DIR}/sidecars/panel"

# 清理旧版本遗留的脚本文件，确保安装目录与白名单一致
rm -f "${TARGET_DIR}/scripts/"*.mjs

FILES=(
  "plugin.json"
  "hooks.json"
  "CHANGELOG.md"
  "assets/logo.svg"
  "rules/AGENTS.md"
  "scripts/config.mjs"
  "scripts/stats.mjs"
  "scripts/transcript.mjs"
  "scripts/write-guard-core.mjs"
  "scripts/write-guard-hook.mjs"
  "scripts/responsive-core.mjs"
  "scripts/responsive-hook.mjs"
  "scripts/tool-locale-core.mjs"
  "scripts/tool-locale-hook.mjs"
  "sidecars/panel/sidecar.json"
  "sidecars/panel/main.mjs"
  "sidecars/panel/panel-logic.mjs"
  "sidecars/panel/updater.mjs"
  "sidecars/panel/index.html"
)

for rel in "${FILES[@]}"; do
  cp -f "${REPO_ROOT}/${rel}" "${TARGET_DIR}/${rel}"
done

# 按当前持久化配置（首次安装时按默认三模块配置）同步生成 AGENTS.md 并执行 Hook 活体自检
SUMMARY="$(cd "${TARGET_DIR}" && node -e "import('./scripts/config.mjs').then((m) => { const s = m.syncRulesFromSettings(); const n = [s.writeGuard.enabled, s.responsive.enabled, s.toolLocale.enabled].filter(Boolean).length; console.log(n + '/3 模块已启用（写入 ' + s.writeGuard.presetId + ' 行档 / 静默 ' + s.responsive.silentThreshold + ' 次档）'); })")"
SELF_TEST_RAW=""
if ! SELF_TEST_RAW="$(cd "${TARGET_DIR}" && node ./scripts/transcript.mjs --self-test 2>&1)"; then
  echo "[antigravity-rail] Hook 活体自检失败：${SELF_TEST_RAW}" >&2
  exit 1
fi
HOOK_SUMMARY=""
if ! HOOK_SUMMARY="$(node -e "const r = JSON.parse(process.argv[1]); if (!r.ok) process.exit(1); console.log(r.checks.map((c) => c.name).join(' / '));" "${SELF_TEST_RAW}")"; then
  echo "[antigravity-rail] Hook 活体自检未通过：${SELF_TEST_RAW}" >&2
  exit 1
fi
echo "[antigravity-rail] 安装/更新完成：${TARGET_DIR}"
echo "[antigravity-rail] 当前状态：${SUMMARY}"
echo "[antigravity-rail] Hook 活体自检通过：${HOOK_SUMMARY}"
stop_running_sidecar "${TARGET_DIR}" "restart"

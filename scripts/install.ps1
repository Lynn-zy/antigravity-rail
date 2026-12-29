<#
.SYNOPSIS
    将 Antigravity Rail 插件安装或同步到本机 Antigravity 全局插件目录。
.PARAMETER TargetDir
    自定义目标安装目录，默认为 ~/.gemini/config/plugins/antigravity-rail。
.PARAMETER Uninstall
    卸载目标目录中的已安装插件。
#>
param(
    [string]$TargetDir = (Join-Path $HOME ".gemini\config\plugins\antigravity-rail"),
    [switch]$Uninstall
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

function Get-ProcessCommandLine {
    param(
        [Parameter(Mandatory = $true)]
        [int]$ProcessId
    )

    try {
        $CimProc = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId=$ProcessId" -ErrorAction SilentlyContinue
        if ($CimProc -and $CimProc.CommandLine) {
            return [string]$CimProc.CommandLine
        }
    } catch {
        # 忽略受限环境下的 CIM 查询失败
    }
    return ""
}

function Stop-RunningSidecar {
    param(
        [string]$PluginDir,
        [ValidateSet("restart", "uninstall")]
        [string]$Mode = "restart"
    )

    $PidFile = Join-Path $PluginDir "config\sidecar.pid"
    if (-not (Test-Path $PidFile)) {
        return
    }

    $SidecarPid = 0
    $StartedAtMs = $null
    $ExecPath = $null
    try {
        $Raw = Get-Content -Path $PidFile -Raw -Encoding UTF8
        $Parsed = $Raw | ConvertFrom-Json
        if ($Parsed -and $Parsed.PSObject.Properties["pid"]) {
            $SidecarPid = [int]$Parsed.pid
        }
        if ($Parsed -and $Parsed.PSObject.Properties["startedAt"]) {
            $StartedAtMs = [int64]$Parsed.startedAt
        }
        if ($Parsed -and $Parsed.PSObject.Properties["execPath"] -and (-not [string]::IsNullOrWhiteSpace([string]$Parsed.execPath))) {
            $ExecPath = ([string]$Parsed.execPath).Trim()
        }
    } catch {
        Remove-Item -Path $PidFile -Force -ErrorAction SilentlyContinue
        return
    }

    if ($SidecarPid -le 0 -or $SidecarPid -eq $PID) {
        Remove-Item -Path $PidFile -Force -ErrorAction SilentlyContinue
        return
    }

    $Proc = Get-Process -Id $SidecarPid -ErrorAction SilentlyContinue
    if (-not $Proc) {
        Remove-Item -Path $PidFile -Force -ErrorAction SilentlyContinue
        return
    }

    # Antigravity 2.0 可能通过内置 Electron（Antigravity.exe）而非独立 node.exe 拉起 Sidecar，需同时校验可执行身份与命令行
    $IsMatchingProcess = $false
    if ($ExecPath) {
        $ExpectedName = [System.IO.Path]::GetFileNameWithoutExtension($ExecPath)
        $ActualPath = $null
        try {
            $ActualPath = $Proc.Path
        } catch {
            $ActualPath = $null
        }
        if ($ActualPath) {
            if ($ActualPath.Equals($ExecPath, [System.StringComparison]::OrdinalIgnoreCase)) {
                $IsMatchingProcess = $true
            }
        } elseif ($ExpectedName -and ($Proc.ProcessName -ieq $ExpectedName)) {
            $IsMatchingProcess = $true
        }
    } elseif (($Proc.ProcessName -ieq "node") -or ($Proc.ProcessName -ieq "Antigravity")) {
        $IsMatchingProcess = $true
    }

    # 非 node 宿主进程同时承载桌面端主窗口与渲染进程，必须确认命令行属于 Sidecar
    if ($IsMatchingProcess -and ($Proc.ProcessName -ine "node")) {
        $CmdLine = Get-ProcessCommandLine -ProcessId $SidecarPid
        if ($CmdLine -notmatch '(?:\bmain\.mjs\b|sidecar_sdk)') {
            $IsMatchingProcess = $false
        }
    }

    if ($IsMatchingProcess -and $null -ne $StartedAtMs) {
        try {
            $RecordedUtc = [DateTimeOffset]::FromUnixTimeMilliseconds($StartedAtMs).UtcDateTime
            if ($Proc.StartTime.ToUniversalTime() -gt $RecordedUtc.AddSeconds(60)) {
                $IsMatchingProcess = $false
            }
        } catch {
            # 无法读取进程启动时间时保留可执行与命令行校验结果
        }
    }

    if (-not $IsMatchingProcess) {
        Remove-Item -Path $PidFile -Force -ErrorAction SilentlyContinue
        return
    }

    Stop-Process -Id $SidecarPid -Force -ErrorAction SilentlyContinue
    Remove-Item -Path $PidFile -Force -ErrorAction SilentlyContinue

    if ($Mode -eq "uninstall") {
        Start-Sleep -Milliseconds 200
        Write-Host "[antigravity-rail] 已停止运行中的侧边栏 Sidecar（PID $SidecarPid）" -ForegroundColor Cyan
    } else {
        Write-Host "[antigravity-rail] 已触发侧边栏 Sidecar 重启（PID $SidecarPid），宿主将自动拉起新版本" -ForegroundColor Cyan
    }
}

if ($Uninstall) {
    if (Test-Path $TargetDir) {
        Stop-RunningSidecar -PluginDir $TargetDir -Mode "uninstall"
        Remove-Item -Path $TargetDir -Recurse -Force
        Write-Host "[antigravity-rail] 已卸载：$TargetDir" -ForegroundColor Green
    } else {
        Write-Host "[antigravity-rail] 未找到安装目录，无需卸载：$TargetDir" -ForegroundColor Yellow
    }
    exit 0
}

$RepoRoot = Split-Path -Parent $PSScriptRoot
$RequiredNode = Get-Command node -ErrorAction SilentlyContinue
if (-not $RequiredNode) {
    throw "未检测到 Node.js，请先安装 Node.js >= 20 后重试。"
}

# 创建所需子目录（不覆盖已有的 config/settings.json 以保留用户偏好）
$SubDirs = @("assets", "rules", "scripts", "sidecars\panel")
foreach ($Sub in $SubDirs) {
    New-Item -ItemType Directory -Force -Path (Join-Path $TargetDir $Sub) | Out-Null
}

# 清理旧版本遗留的脚本文件，确保安装目录与白名单一致
Get-ChildItem -Path (Join-Path $TargetDir "scripts") -Filter "*.mjs" -File -ErrorAction SilentlyContinue | Remove-Item -Force

$FilesToCopy = @(
    "plugin.json",
    "hooks.json",
    "CHANGELOG.md",
    "assets\logo.svg",
    "rules\AGENTS.md",
    "scripts\config.mjs",
    "scripts\stats.mjs",
    "scripts\transcript.mjs",
    "scripts\write-guard-core.mjs",
    "scripts\write-guard-hook.mjs",
    "scripts\responsive-core.mjs",
    "scripts\responsive-hook.mjs",
    "scripts\tool-locale-core.mjs",
    "scripts\tool-locale-hook.mjs",
    "sidecars\panel\sidecar.json",
    "sidecars\panel\main.mjs",
    "sidecars\panel\panel-logic.mjs",
    "sidecars\panel\updater.mjs",
    "sidecars\panel\index.html"
)

foreach ($RelPath in $FilesToCopy) {
    Copy-Item -Path (Join-Path $RepoRoot $RelPath) -Destination (Join-Path $TargetDir $RelPath) -Force
}

# 按当前持久化配置（首次安装时按默认三模块配置）同步生成 AGENTS.md 并执行 Hook 活体自检
Push-Location $TargetDir
try {
    $Summary = node -e "import('./scripts/config.mjs').then((m) => { const s = m.syncRulesFromSettings(); const n = [s.writeGuard.enabled, s.responsive.enabled, s.toolLocale.enabled].filter(Boolean).length; console.log(n + '/3 模块已启用（写入 ' + s.writeGuard.presetId + ' 行档 / 静默 ' + s.responsive.silentThreshold + ' 次档）'); })"
    $SelfTestRaw = node ./scripts/transcript.mjs --self-test
    if ($LASTEXITCODE -ne 0) {
        throw "Hook 活体自检失败：$SelfTestRaw"
    }
    $SelfTest = $SelfTestRaw | ConvertFrom-Json
    if (-not $SelfTest.ok) {
        throw "Hook 活体自检未通过：$SelfTestRaw"
    }
    $HookSummary = ($SelfTest.checks | ForEach-Object { $_.name }) -join " / "
    Write-Host "[antigravity-rail] 安装/更新完成：$TargetDir" -ForegroundColor Green
    Write-Host "[antigravity-rail] 当前状态：$Summary" -ForegroundColor Cyan
    Write-Host "[antigravity-rail] Hook 活体自检通过：$HookSummary" -ForegroundColor Cyan
} finally {
    Pop-Location
}

Stop-RunningSidecar -PluginDir $TargetDir -Mode "restart"

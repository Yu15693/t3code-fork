#Requires -Version 5.1
<#
.SYNOPSIS
Windows 自建 T3 Code 安全换包脚本（与 install-macos-dmg.sh 对称）。

.DESCRIPTION
支持两种替换模式（二选一）：
  1. -Installer <path-to.exe>   完整 NSIS 安装包静默替换（/S）
  2. -ServerAsar <path-to.asar> 仅改动 apps/server 时的轻量热替换（替换 resources\server.asar）

执行流程：
  退出旧应用 -> 备份旧 server.asar 与核心 userdata 状态/配置 -> 执行替换 ->
  失败自动回滚 -> 通过交互式桌面会话拉起新版并核对进程与 server-runtime.json -> 清理超额旧备份。

支持 -Detach 通过 Windows 交互式计划任务（schtasks /IT）脱离当前进程树执行，
避免在 T3 Code 内部会话或远程 SSH（Session 0）中关停应用时中止换包流程。
#>
[CmdletBinding()]
param(
  [string]$Installer = '',
  [string]$ServerAsar = '',
  [string]$InstallDir = (Join-Path $env:LOCALAPPDATA 'Programs\t3code'),
  [string]$AppExeName = 'T3 Code (Beta).exe',
  [string]$T3Home = $(if ($env:T3CODE_HOME) { $env:T3CODE_HOME } else { Join-Path $env:USERPROFILE '.t3' }),
  [string]$BackupRoot = (Join-Path $env:USERPROFILE '.t3-backups'),
  [string]$BackupDir = '',
  [int]$KeepBackups = 3,
  [int]$DelaySeconds = 20,
  [int]$QuitTimeoutSeconds = 12,
  [switch]$DryRun,
  [switch]$Detach,
  [switch]$DetachedWorker
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$CoreUserdataItems = @(
  'statev2.sqlite',
  'statev2.sqlite-wal',
  'statev2.sqlite-shm',
  'server-owner.sqlite',
  'server-owner.sqlite-journal',
  'server-owner.sqlite-wal',
  'server-owner.sqlite-shm',
  'settings.json',
  'client-settings.json',
  'desktop-settings.json',
  'keybindings.json',
  'connection-catalog.json',
  'secrets',
  'clerk',
  'themes'
)

function Write-Log {
  param([string]$Message)
  $line = '[{0}] {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message
  Write-Output $line
  if ($script:LogFile) {
    Add-Content -LiteralPath $script:LogFile -Value $line -Encoding UTF8
  }
}

function Resolve-FullPathSafe {
  param([string]$PathValue)
  if ([string]::IsNullOrWhiteSpace($PathValue)) { return '' }
  return [System.IO.Path]::GetFullPath($PathValue)
}

function Test-IsSubPath {
  param([string]$Child, [string]$Parent)
  $c = (Resolve-FullPathSafe $Child).TrimEnd('\') + '\'
  $p = (Resolve-FullPathSafe $Parent).TrimEnd('\') + '\'
  return $c.StartsWith($p, [System.StringComparison]::OrdinalIgnoreCase)
}

function Get-T3Processes {
  $stem = [System.IO.Path]::GetFileNameWithoutExtension($AppExeName)
  return @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -eq $stem })
}

function Stop-T3Processes {
  param([int]$TimeoutSec)
  $procs = Get-T3Processes
  if ($procs.Count -eq 0) {
    Write-Log '未检测到运行中的旧应用进程。'
    return
  }
  Write-Log "请求优雅退出运行中的应用: $AppExeName (count=$($procs.Count))"
  foreach ($p in $procs) {
    try { [void]$p.CloseMainWindow() } catch {}
  }
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  while ((Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 400
    if ((Get-T3Processes).Count -eq 0) {
      Write-Log '旧应用与后台服务已优雅退出。'
      return
    }
  }
  $left = Get-T3Processes
  if ($left.Count -gt 0) {
    Write-Log "等待 ${TimeoutSec}s 后仍有残留进程 ($($left.Count))，强制结束..."
    $left | Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 2
  }
  if ((Get-T3Processes).Count -gt 0) {
    throw "无法完全退出旧应用进程: $AppExeName"
  }
  Write-Log '旧应用与后台服务已停止。'
}

function Backup-CoreUserdata {
  param([string]$T3HomeDir, [string]$DestDir)
  $userdataSrc = Join-Path $T3HomeDir 'userdata'
  if (-not (Test-Path -LiteralPath $userdataSrc)) {
    Write-Log "未发现 userdata 目录，跳过核心状态备份: $userdataSrc"
    return
  }
  New-Item -ItemType Directory -Force -Path $DestDir | Out-Null
  foreach ($item in $CoreUserdataItems) {
    $src = Join-Path $userdataSrc $item
    if (Test-Path -LiteralPath $src) {
      Copy-Item -LiteralPath $src -Destination (Join-Path $DestDir $item) -Recurse -Force
    }
  }
}

function Start-InteractiveApp {
  param([string]$ExePath)
  # 通过交互式计划任务 + wscript.exe 启动，确保在远程 SSH（Session 0）与本机终端下均能进入桌面会话。
  $vbsPath = Join-Path $env:TEMP ("t3code-launch-{0}.vbs" -f [guid]::NewGuid().ToString('N').Substring(0, 8))
  $taskName = "T3CodeLaunchOnce_{0}" -f (Get-Date -Format 'yyyyMMddHHmmss')
  $escapedExe = $ExePath.Replace('"', '""')
  "CreateObject(`"WScript.Shell`").Run `"`"`"$escapedExe`"`"`", 1, False" | Set-Content -LiteralPath $vbsPath -Encoding ASCII
  try {
    $createOut = schtasks /Create /TN $taskName /TR "wscript.exe `"$vbsPath`"" /SC ONCE /ST 00:00 /IT /F 2>&1
    if ($LASTEXITCODE -ne 0) {
      throw "创建交互启动任务失败: $($createOut -join ' ')"
    }
    $runOut = schtasks /Run /TN $taskName 2>&1
    if ($LASTEXITCODE -ne 0) {
      throw "触发交互启动任务失败: $($runOut -join ' ')"
    }
    Start-Sleep -Seconds 5
  } finally {
    schtasks /Delete /TN $taskName /F 2>&1 | Out-Null
    Remove-Item -LiteralPath $vbsPath -Force -ErrorAction SilentlyContinue
  }
}

function Prune-OldBackups {
  param([string]$Root, [int]$Keep)
  if ($Keep -le 0 -or -not (Test-Path -LiteralPath $Root)) { return }
  $dirs = @(Get-ChildItem -LiteralPath $Root -Directory | Where-Object { $_.Name -match '^\d{8}-\d{6}$' } | Sort-Object Name -Descending)
  if ($dirs.Count -le $Keep) { return }
  foreach ($old in $dirs[$Keep..($dirs.Count - 1)]) {
    Write-Log "清理超额旧备份（保留最新 $Keep 份）: $($old.FullName)"
    Remove-Item -LiteralPath $old.FullName -Recurse -Force -ErrorAction SilentlyContinue
  }
}

# --- 参数校验 ---
$hasInstaller = -not [string]::IsNullOrWhiteSpace($Installer)
$hasAsar = -not [string]::IsNullOrWhiteSpace($ServerAsar)
if ($hasInstaller -eq $hasAsar) {
  throw '必须且只能指定 -Installer <path-to.exe> 或 -ServerAsar <path-to-server.asar> 之一。'
}

$mode = if ($hasInstaller) { 'installer' } else { 'server-asar' }
$sourcePath = Resolve-FullPathSafe $(if ($hasInstaller) { $Installer } else { $ServerAsar })
if (-not (Test-Path -LiteralPath $sourcePath -PathType Leaf)) {
  throw "源文件不存在: $sourcePath"
}

$InstallDir = Resolve-FullPathSafe $InstallDir
$T3Home = Resolve-FullPathSafe $T3Home
$BackupRoot = Resolve-FullPathSafe $BackupRoot
$appExePath = Join-Path $InstallDir $AppExeName
$targetAsarPath = Join-Path $InstallDir 'resources\server.asar'

if (Test-IsSubPath -Child $BackupRoot -Parent $T3Home) {
  throw "备份根目录不可位于 T3 home 内: $BackupRoot"
}
if ($mode -eq 'server-asar' -and -not (Test-Path -LiteralPath $targetAsarPath -PathType Leaf)) {
  throw "目标 resources\server.asar 不存在，请先使用 -Installer 执行完整安装: $targetAsarPath"
}

$timestamp = Get-Date -Format 'yyyyMMdd-HHmmss'
if ([string]::IsNullOrWhiteSpace($BackupDir)) {
  $BackupDir = Join-Path $BackupRoot $timestamp
} else {
  $BackupDir = Resolve-FullPathSafe $BackupDir
}

$sourceInfo = Get-Item -LiteralPath $sourcePath
$sourceHash = (Get-FileHash -LiteralPath $sourcePath -Algorithm SHA256).Hash.ToLowerInvariant()

if ($DryRun) {
  Write-Output '=== Dry-Run 换包计划 ==='
  Write-Output "模式:       $mode"
  Write-Output "源文件:     $sourcePath ($($sourceInfo.Length) bytes, sha256=$sourceHash)"
  Write-Output "目标目录:   $InstallDir"
  Write-Output "目标应用:   $appExePath"
  Write-Output "T3 Home:    $T3Home"
  Write-Output "备份目录:   $BackupDir (保留最新 $KeepBackups 份)"
  Write-Output "脱离执行:   $Detach (延迟 ${DelaySeconds}s)"
  exit 0
}

# --- -Detach 模式：通过交互式计划任务脱离父进程树 ---
if ($Detach -and -not $DetachedWorker) {
  New-Item -ItemType Directory -Force -Path $BackupDir | Out-Null
  $logPath = Join-Path $BackupDir 'install.log'
  $scriptPath = $MyInvocation.MyCommand.Path
  $argList = @(
    '-NoProfile',
    '-ExecutionPolicy', 'Bypass',
    '-File', "`"$scriptPath`"",
    $(if ($mode -eq 'installer') { '-Installer' } else { '-ServerAsar' }), "`"$sourcePath`"",
    '-InstallDir', "`"$InstallDir`"",
    '-AppExeName', "`"$AppExeName`"",
    '-T3Home', "`"$T3Home`"",
    '-BackupRoot', "`"$BackupRoot`"",
    '-BackupDir', "`"$BackupDir`"",
    '-KeepBackups', "$KeepBackups",
    '-DelaySeconds', "$DelaySeconds",
    '-QuitTimeoutSeconds', "$QuitTimeoutSeconds",
    '-DetachedWorker'
  ) -join ' '

  $vbsPath = Join-Path $BackupDir 'run-detached.vbs'
  $cmdLine = "powershell.exe $argList"
  $escapedCmd = $cmdLine.Replace('"', '""')
  "CreateObject(`"WScript.Shell`").Run `"$escapedCmd`", 0, False" | Set-Content -LiteralPath $vbsPath -Encoding ASCII

  $taskName = "T3CodeInstall_$timestamp"
  $createOut = schtasks /Create /TN $taskName /TR "wscript.exe `"$vbsPath`"" /SC ONCE /ST 00:00 /IT /F 2>&1
  if ($LASTEXITCODE -ne 0) {
    throw "创建脱离换包计划任务失败: $($createOut -join ' ')"
  }
  $runOut = schtasks /Run /TN $taskName 2>&1
  if ($LASTEXITCODE -ne 0) {
    schtasks /Delete /TN $taskName /F 2>&1 | Out-Null
    throw "启动脱离换包计划任务失败: $($runOut -join ' ')"
  }
  Start-Sleep -Seconds 1
  schtasks /Delete /TN $taskName /F 2>&1 | Out-Null

  Write-Output "已通过交互式计划任务启动独立换包: $taskName"
  Write-Output "等待 ${DelaySeconds}s 后开始执行；日志路径: $logPath"
  exit 0
}

# --- 正式执行换包 ---
New-Item -ItemType Directory -Force -Path $BackupDir | Out-Null
$script:LogFile = Join-Path $BackupDir 'install.log'

if ($DetachedWorker -and $DelaySeconds -gt 0) {
  Write-Log "等待 ${DelaySeconds}s 以便调用会话收尾..."
  Start-Sleep -Seconds $DelaySeconds
}

Write-Log "开始换包: mode=$mode, source=$sourcePath (sha256=$sourceHash)"
Stop-T3Processes -TimeoutSec $QuitTimeoutSeconds

Write-Log "备份核心状态与配置 -> $(Join-Path $BackupDir 'userdata')"
Backup-CoreUserdata -T3HomeDir $T3Home -DestDir (Join-Path $BackupDir 'userdata')

$asarBackupPath = Join-Path $BackupDir 'server.asar.bak'
if (Test-Path -LiteralPath $targetAsarPath) {
  Write-Log "备份旧 server.asar -> $asarBackupPath"
  Copy-Item -LiteralPath $targetAsarPath -Destination $asarBackupPath -Force
}

$startedAtBefore = Get-Date
$replaced = $false
try {
  if ($mode -eq 'installer') {
    Write-Log "执行 NSIS 静默安装 (/S): $sourcePath"
    $proc = Start-Process -FilePath $sourcePath -ArgumentList '/S' -Wait -PassThru
    if ($proc.ExitCode -ne 0) {
      throw "NSIS 安装器返回非零退出码: $($proc.ExitCode)"
    }
    $replaced = $true
  } else {
    Write-Log "热替换 resources\server.asar -> $targetAsarPath"
    Copy-Item -LiteralPath $sourcePath -Destination $targetAsarPath -Force
    $replaced = $true
  }

  if (-not (Test-Path -LiteralPath $appExePath)) {
    throw "替换后未找到目标可执行文件: $appExePath"
  }
  $exeInfo = Get-Item -LiteralPath $appExePath
  Write-Log "已替换完成: $appExePath (version=$($exeInfo.VersionInfo.FileVersion))"

  Write-Log "拉起新版应用: $appExePath"
  Start-InteractiveApp -ExePath $appExePath

  $running = Get-T3Processes
  $runtimePath = Join-Path $T3Home 'userdata\server-runtime.json'
  $runtimeInfo = $null
  if (Test-Path -LiteralPath $runtimePath) {
    $runtimeInfo = Get-Content -LiteralPath $runtimePath -Raw | ConvertFrom-Json
  }
  if ($running.Count -eq 0) {
    throw '重启后未检测到运行中的 T3 Code 进程。'
  }
  Write-Log "已检测到新版应用进程 (count=$($running.Count))；server-runtime: pid=$($runtimeInfo.pid), version=$($runtimeInfo.serverVersion), startedAt=$($runtimeInfo.startedAt)"
} catch {
  Write-Log "换包失败: $($_.Exception.Message)"
  if ($mode -eq 'server-asar' -and $replaced -and (Test-Path -LiteralPath $asarBackupPath)) {
    Write-Log '正在自动回滚旧版 server.asar...'
    Stop-T3Processes -TimeoutSec $QuitTimeoutSeconds
    Copy-Item -LiteralPath $asarBackupPath -Destination $targetAsarPath -Force
    Start-InteractiveApp -ExePath $appExePath
    Write-Log '已回滚旧版 server.asar 并重新拉起应用。'
  }
  throw
} finally {
  Remove-Item -LiteralPath (Join-Path $BackupDir 'run-detached.vbs') -Force -ErrorAction SilentlyContinue
}

Prune-OldBackups -Root $BackupRoot -Keep $KeepBackups
Write-Log "新版应用已启动并运行正常；备份保存在: $BackupDir"

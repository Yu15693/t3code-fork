#!/usr/bin/env bash
# macOS 自建 T3 Code DMG 安全换包脚本：
# 退出旧应用 -> 备份旧 .app 与资料目录 -> 挂载 DMG 替换 -> 失败自动回滚 -> 重启并核对主/后端进程 -> 清理超额旧备份。
# 支持 --detach 通过 launchd 脱离当前进程树执行，避免关停 T3 Code 时中止换包流程。

set -euo pipefail

DMG_PATH=""
APP_PATH="/Applications/T3 Code (Beta).app"
T3_HOME="${T3CODE_HOME:-$HOME/.t3}"
ELECTRON_DATA_DIR="$HOME/Library/Application Support/t3code-v2"
BACKUP_ROOT="$HOME/.t3-backups"
BACKUP_DIR=""
KEEP_BACKUPS=3
DELAY_SECONDS=10
QUIT_TIMEOUT=12
DRY_RUN=0
DETACH=0
LAUNCHD_LABEL=""

usage() {
  cat <<'EOF'
用法:
  install-macos-dmg.sh --dmg <path-to.dmg> [选项]

选项:
  --dmg <path>             必选，新构建的 macOS DMG 路径
  --app <path>             目标 .app 路径（默认: /Applications/T3 Code (Beta).app）
  --t3-home <path>         T3 home 目录（默认: ${T3CODE_HOME:-$HOME/.t3}）
  --electron-data <path>   Electron 资料目录（默认: $HOME/Library/Application Support/t3code-v2）
  --backup-root <path>     备份根目录（默认: $HOME/.t3-backups；不可位于 T3 home 或资料目录内）
  --keep-backups <n>       升级成功后最多保留最近 n 份备份，0 表示不自动清理（默认: 3）
  --delay <sec>            执行前等待秒数，用于 --detach 模式让调用方结束（默认: 10）
  --detach                 通过 macOS launchd 脱离父进程树异步执行
  --dry-run                仅校验参数、权限并打印计划，不做任何修改
  -h, --help               显示帮助
EOF
}

log() {
  printf '[%s] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*"
}

notify() {
  local title="$1"
  local message="$2"
  osascript -e "display notification \"${message//\"/\\\"}\" with title \"${title//\"/\\\"}\"" >/dev/null 2>&1 || true
}

clone_dir() {
  local src="$1"
  local dst="$2"
  mkdir -p "$(dirname "$dst")"
  if cp -cR "$src" "$dst" 2>/dev/null; then
    return 0
  fi
  rm -rf "$dst"
  cp -a "$src" "$dst"
}

# 备份 T3 home 时跳过体积大且可重建/非状态的目录（如 worktrees 含大量 node_modules），
# 避免 APFS clone 逐文件遍历耗时数分钟导致换包看似卡死。
backup_t3_home() {
  local src="$1"
  local dst="$2"
  mkdir -p "$dst"
  local entry base
  shopt -s dotglob nullglob
  for entry in "$src"/*; do
    base="$(basename "$entry")"
    case "$base" in
      worktrees|caches|tools|scratch)
        log "跳过 T3 home 大体积/非状态目录: $base"
        continue
        ;;
    esac
    clone_dir "$entry" "$dst/$base"
  done
  shopt -u dotglob nullglob
}

# 使用字面量匹配而非 pgrep 正则，避免 .app 路径中的括号/点号（如 (Beta).app）被误解析。
find_pids_with_prefix() {
  local prefix="$1"
  ps -axo pid=,command= | awk -v p="$prefix" -v self="$$" 'index($0, p) > 0 && $1 != self { print $1 }'
}

find_main_app_pids() {
  local exact_cmd="${APP_PATH}/Contents/MacOS/${APP_NAME}"
  ps -axo pid=,command= | awk -v exact="$exact_cmd" -v self="$$" '
    $1 != self {
      cmd = $0
      sub(/^[[:space:]]*[0-9]+[[:space:]]+/, "", cmd)
      if (cmd == exact) print $1
    }
  '
}

find_server_pids() {
  local app_prefix="${APP_PATH}/Contents/"
  ps -axo pid=,command= | awk -v p="$app_prefix" -v self="$$" '
    $1 != self && index($0, p) > 0 && index($0, "apps/server/dist/bin.mjs") > 0 && index($0, "acp-mcp-bridge") == 0 {
      print $1
    }
  '
}

kill_pids() {
  local sig="$1"
  local pids="$2"
  if [[ -n "$pids" ]]; then
    # shellcheck disable=SC2086
    kill "-${sig}" $pids 2>/dev/null || true
  fi
}

prune_old_backups() {
  if [[ "$KEEP_BACKUPS" -le 0 || ! -d "$BACKUP_ROOT" ]]; then
    return 0
  fi
  local dirs=()
  local entry base
  for entry in "$BACKUP_ROOT"/*; do
    [[ -d "$entry" ]] || continue
    base="$(basename "$entry")"
    if [[ "$base" =~ ^[0-9]{8}-[0-9]{6}$ ]]; then
      dirs+=("$entry")
    fi
  done
  local count="${#dirs[@]}"
  if [[ "$count" -le "$KEEP_BACKUPS" ]]; then
    return 0
  fi
  # 按时间戳升序（bash glob 默认字典序）删除最旧目录，保留最新 KEEP_BACKUPS 份且绝不删除本次备份。
  local to_remove=$((count - KEEP_BACKUPS))
  local idx=0
  while [[ "$idx" -lt "$to_remove" ]]; do
    local target="${dirs[$idx]}"
    if [[ "$target" != "$BACKUP_DIR" ]]; then
      log "清理超额旧备份（保留最新 ${KEEP_BACKUPS} 份）: $target"
      # T3 home 内部分只读工具版本目录（0555）需先补写权限才能正常删除。
      chmod -R u+w "$target" 2>/dev/null || true
      rm -rf "$target"
    fi
    idx=$((idx + 1))
  done
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dmg) DMG_PATH="$2"; shift 2 ;;
    --app) APP_PATH="$2"; shift 2 ;;
    --t3-home) T3_HOME="$2"; shift 2 ;;
    --electron-data) ELECTRON_DATA_DIR="$2"; shift 2 ;;
    --backup-root) BACKUP_ROOT="$2"; shift 2 ;;
    --keep-backups) KEEP_BACKUPS="$2"; shift 2 ;;
    --delay) DELAY_SECONDS="$2"; shift 2 ;;
    --detach) DETACH=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    --_launchd-label) LAUNCHD_LABEL="$2"; shift 2 ;;
    --_backup-dir) BACKUP_DIR="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "未知参数: $1" >&2; usage >&2; exit 2 ;;
  esac
done

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "错误：此脚本仅支持 macOS。" >&2
  exit 1
fi

if [[ -z "$DMG_PATH" || ! -f "$DMG_PATH" ]]; then
  echo "错误：DMG 文件不存在: ${DMG_PATH:-<未指定>}" >&2
  exit 1
fi

if ! [[ "$KEEP_BACKUPS" =~ ^[0-9]+$ ]]; then
  echo "错误：--keep-backups 必须为非负整数: $KEEP_BACKUPS" >&2
  exit 2
fi

DMG_PATH="$(cd "$(dirname "$DMG_PATH")" && pwd)/$(basename "$DMG_PATH")"
APP_PARENT="$(dirname "$APP_PATH")"
APP_NAME="$(basename "$APP_PATH" .app)"
SCRIPT_PATH="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/$(basename "${BASH_SOURCE[0]}")"

if [[ ! -d "$APP_PARENT" || ! -w "$APP_PARENT" ]]; then
  echo "错误：目标目录不可写: $APP_PARENT" >&2
  exit 1
fi

if [[ -e "$APP_PATH" && ! -w "$APP_PATH" ]]; then
  echo "错误：现有应用不可写，无法免 sudo 替换: $APP_PATH" >&2
  exit 1
fi

STAMP="$(date '+%Y%m%d-%H%M%S')"
if [[ -z "$BACKUP_DIR" ]]; then
  BACKUP_DIR="$BACKUP_ROOT/$STAMP"
fi
LOG_FILE="$BACKUP_DIR/install.log"

case "$BACKUP_DIR" in
  "$T3_HOME"/*|"$T3_HOME"|"$ELECTRON_DATA_DIR"/*|"$ELECTRON_DATA_DIR")
    echo "错误：备份目录不能位于 T3 home 或 Electron 资料目录内部: $BACKUP_DIR" >&2
    exit 1
    ;;
esac

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "=== Dry Run（不做任何修改）==="
  echo "DMG:           $DMG_PATH"
  echo "Target App:    $APP_PATH"
  echo "App Name:      $APP_NAME"
  echo "T3 Home:       $T3_HOME ($( [[ -d "$T3_HOME" ]] && echo '存在' || echo '不存在' ))"
  echo "Electron Data: $ELECTRON_DATA_DIR ($( [[ -d "$ELECTRON_DATA_DIR" ]] && echo '存在' || echo '不存在' ))"
  echo "Backup Dir:    $BACKUP_DIR"
  echo "Keep Backups:  $( [[ "$KEEP_BACKUPS" -eq 0 ]] && echo '不限' || echo "最多保留最新 ${KEEP_BACKUPS} 份" )"
  echo "Detach Mode:   $( [[ "$DETACH" -eq 1 ]] && echo 'launchd 脱离父进程树' || echo '当前进程同步执行' )"
  if [[ -f "$APP_PATH/Contents/Info.plist" ]]; then
    CUR_VER="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$APP_PATH/Contents/Info.plist" 2>/dev/null || echo 'unknown')"
    echo "Current Ver:   $CUR_VER"
  fi
  exit 0
fi

if [[ "$DETACH" -eq 1 ]]; then
  mkdir -p "$BACKUP_DIR"
  UID_NUM="$(id -u)"
  LABEL="local.t3code.install.${STAMP}.$$"
  PLIST_PATH="/tmp/${LABEL}.plist"
  cat > "$PLIST_PATH" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>${SCRIPT_PATH}</string>
    <string>--dmg</string>
    <string>${DMG_PATH}</string>
    <string>--app</string>
    <string>${APP_PATH}</string>
    <string>--t3-home</string>
    <string>${T3_HOME}</string>
    <string>--electron-data</string>
    <string>${ELECTRON_DATA_DIR}</string>
    <string>--backup-root</string>
    <string>${BACKUP_ROOT}</string>
    <string>--keep-backups</string>
    <string>${KEEP_BACKUPS}</string>
    <string>--delay</string>
    <string>${DELAY_SECONDS}</string>
    <string>--_launchd-label</string>
    <string>${LABEL}</string>
    <string>--_backup-dir</string>
    <string>${BACKUP_DIR}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>LaunchOnlyOnce</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${LOG_FILE}</string>
  <key>StandardErrorPath</key>
  <string>${LOG_FILE}</string>
</dict>
</plist>
EOF
  launchctl bootstrap "gui/${UID_NUM}" "$PLIST_PATH"
  echo "已通过 launchd 启动独立换包任务: ${LABEL}"
  echo "等待 ${DELAY_SECONDS}s 后开始执行；日志路径: ${LOG_FILE}"
  exit 0
fi

mkdir -p "$BACKUP_DIR"
if [[ -z "$LAUNCHD_LABEL" ]]; then
  exec > >(tee -a "$LOG_FILE") 2>&1
fi

MOUNT_DIR=""
REPLACED_APP=0
OLD_APP_BACKUP="$BACKUP_DIR/$(basename "$APP_PATH")"

cleanup() {
  local exit_code=$?
  if [[ -n "$MOUNT_DIR" && -d "$MOUNT_DIR" ]]; then
    hdiutil detach "$MOUNT_DIR" -force >/dev/null 2>&1 || true
  fi
  if [[ "$exit_code" -ne 0 ]]; then
    log "换包失败（exit=$exit_code），尝试回滚..."
    if [[ "$REPLACED_APP" -eq 1 && -d "$OLD_APP_BACKUP" ]]; then
      rm -rf "$APP_PATH"
      clone_dir "$OLD_APP_BACKUP" "$APP_PATH" || true
      log "已回滚旧应用: $APP_PATH"
    fi
    notify "T3 Code 换包失败" "已回滚旧版本，详见日志: $LOG_FILE"
  fi
  if [[ -n "$LAUNCHD_LABEL" ]]; then
    rm -f "/tmp/${LAUNCHD_LABEL}.plist" || true
    # 启动独立子 shell 延迟 1s 执行 bootout，避免自身尚未退出时被中断。
    nohup /bin/bash -c "sleep 1; launchctl bootout 'gui/$(id -u)/${LAUNCHD_LABEL}' >/dev/null 2>&1 || true" >/dev/null 2>&1 &
  fi
}
trap cleanup EXIT

if [[ "$DELAY_SECONDS" -gt 0 ]]; then
  log "等待 ${DELAY_SECONDS}s 以便调用会话收尾..."
  sleep "$DELAY_SECONDS"
fi

log "开始换包: DMG=$DMG_PATH -> APP=$APP_PATH"

# 1. 优雅退出旧应用并等待相关进程完全退出
# 在 launchd 上下文中 osascript 可能缺少自动化授权，因此优先向主进程发送 SIGTERM 触发 Electron 优雅关闭。
if [[ -n "$(find_pids_with_prefix "${APP_PATH}/Contents/")" ]]; then
  log "请求优雅退出运行中的应用: $APP_NAME"
  MAIN_PIDS="$(find_main_app_pids)"
  if [[ -n "$MAIN_PIDS" ]]; then
    kill_pids TERM "$MAIN_PIDS"
  else
    osascript -e "tell application \"${APP_NAME}\" to quit" >/dev/null 2>&1 || true
  fi
  waited=0
  while [[ -n "$(find_pids_with_prefix "${APP_PATH}/Contents/")" ]]; do
    if [[ "$waited" -ge "$QUIT_TIMEOUT" ]]; then
      log "等待 ${QUIT_TIMEOUT}s 后仍有残留进程，发送 SIGTERM..."
      kill_pids TERM "$(find_pids_with_prefix "${APP_PATH}/Contents/")"
      sleep 3
      if [[ -n "$(find_pids_with_prefix "${APP_PATH}/Contents/")" ]]; then
        log "仍有残留进程，发送 SIGKILL..."
        kill_pids KILL "$(find_pids_with_prefix "${APP_PATH}/Contents/")"
        sleep 1
      fi
      break
    fi
    sleep 1
    waited=$((waited + 1))
  done
  log "旧应用与后台服务已停止。"
fi

# 2. 在服务停止状态下完整备份旧应用与资料目录
if [[ -d "$APP_PATH" ]]; then
  log "备份旧应用 -> $OLD_APP_BACKUP"
  clone_dir "$APP_PATH" "$OLD_APP_BACKUP"
fi
if [[ -d "$T3_HOME" ]]; then
  log "备份 T3 home（跳过 worktrees/caches/tools/scratch）-> $BACKUP_DIR/t3-home"
  backup_t3_home "$T3_HOME" "$BACKUP_DIR/t3-home"
fi
if [[ -d "$ELECTRON_DATA_DIR" ]]; then
  log "备份 Electron 资料目录 -> $BACKUP_DIR/electron-user-data"
  clone_dir "$ELECTRON_DATA_DIR" "$BACKUP_DIR/electron-user-data"
fi

# 3. 挂载 DMG 并查找内部 .app
MOUNT_DIR="$(mktemp -d "/tmp/t3code-dmg-mount.XXXXXX")"
log "挂载 DMG -> $MOUNT_DIR"
hdiutil attach "$DMG_PATH" -nobrowse -readonly -mountpoint "$MOUNT_DIR" >/dev/null

SOURCE_APP="$(find "$MOUNT_DIR" -maxdepth 1 -name '*.app' -print -quit)"
if [[ -z "$SOURCE_APP" || ! -d "$SOURCE_APP" ]]; then
  log "错误：DMG 内未找到 .app 文件"
  exit 1
fi

NEW_VER="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$SOURCE_APP/Contents/Info.plist" 2>/dev/null || echo 'unknown')"
log "发现新包: $(basename "$SOURCE_APP") (version=$NEW_VER)"

# 4. 原子化替换目标 .app
STAGING_APP="${APP_PARENT}/.$(basename "$APP_PATH").staging.${STAMP}"
rm -rf "$STAGING_APP"
cp -a "$SOURCE_APP" "$STAGING_APP"
xattr -dr com.apple.quarantine "$STAGING_APP" >/dev/null 2>&1 || true

REPLACED_APP=1
rm -rf "$APP_PATH"
mv "$STAGING_APP" "$APP_PATH"

hdiutil detach "$MOUNT_DIR" >/dev/null 2>&1 || hdiutil detach "$MOUNT_DIR" -force >/dev/null 2>&1 || true
MOUNT_DIR=""

INSTALLED_VER="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$APP_PATH/Contents/Info.plist" 2>/dev/null || echo 'unknown')"
if [[ "$INSTALLED_VER" != "$NEW_VER" ]]; then
  log "错误：替换后版本校验不匹配（期望=${NEW_VER}，实际=${INSTALLED_VER}）"
  exit 1
fi
log "已替换完成: $APP_PATH (version=$INSTALLED_VER)"

# 5. 重新启动新版应用并核对主进程与内置服务端进程
log "启动新版应用: $APP_PATH"
open -a "$APP_PATH"

main_started=""
for _ in $(seq 1 20); do
  main_started="$(find_main_app_pids)"
  if [[ -n "$main_started" ]]; then
    break
  fi
  sleep 1
done

if [[ -z "$main_started" ]]; then
  log "错误：启动后 20s 内未检测到新应用主进程。"
  exit 1
fi

server_started=""
for _ in $(seq 1 20); do
  server_started="$(find_server_pids)"
  if [[ -n "$server_started" ]]; then
    break
  fi
  sleep 1
done

if [[ -n "$server_started" ]]; then
  log "已检测到新版主进程 (PID=${main_started//$'\n'/,}) 与内置后端服务 (PID=${server_started//$'\n'/,})。"
else
  log "警告：已检测到新版主进程 (PID=${main_started//$'\n'/,})，20s 内未观测到内置后端 bin.mjs 进程（可能已配置为外部后端）。"
fi

# 6. 升级成功后再按数量上限清理最旧的历史备份
prune_old_backups

log "新版应用已启动并运行正常 (version=$INSTALLED_VER)；备份保存在: $BACKUP_DIR"
notify "T3 Code 换包完成" "已升级至 ${INSTALLED_VER} 并重启，备份位于 ${BACKUP_DIR}"

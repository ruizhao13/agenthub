#!/bin/zsh
set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
OUT_APP="$REPO_ROOT/release/ClaudeSidebarSync.app"
MACOS_DIR="$OUT_APP/Contents/MacOS"
CTL_SCRIPT="$SCRIPT_DIR/bridge-ctl.sh"

rm -rf "$OUT_APP"
mkdir -p "$MACOS_DIR"

cat > "$OUT_APP/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key>
  <string>ClaudeSidebarSync</string>
  <key>CFBundleIdentifier</key>
  <string>app.agenthub.desktop.sidebarsync</string>
  <key>CFBundleName</key>
  <string>ClaudeSidebarSync</string>
  <key>CFBundleDisplayName</key>
  <string>Claude侧边栏同步</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>1.0.0</string>
  <key>LSUIElement</key>
  <true/>
</dict>
</plist>
EOF

cat > "$MACOS_DIR/ClaudeSidebarSync" <<EOF
#!/bin/zsh
CHOICE=\$(/usr/bin/osascript -e 'button returned of (display dialog "在官方 Claude.app 切换登录新账号后，点击下方按钮即可将全部历史会话（含项目分组与父子会话缩进）一键双向同步到所有账号分区。" with title "Claude 官方 App 侧边栏互通插件" buttons {"取消", "⚡ 一键同步侧边栏"} default button "⚡ 一键同步侧边栏")' 2>/dev/null || true)

if [ "\$CHOICE" = "⚡ 一键同步侧边栏" ]; then
  RAW_JSON=\$("$CTL_SCRIPT" sync)
  MSG=\$(/usr/bin/python3 -c 'import sys, json
d = json.loads(sys.stdin.read())
accts = len(d.get("accountTargets", []))
cnt = d.get("canonicalSessionCount", 0)
print(f"已双向打通 {accts} 个账号分区，共 {cnt} 条历史会话（含全部缩进结构）！\n\n若官方 Claude.app 正处于打开状态，切回窗口按 Cmd+R 即可立即显示完整侧边栏。")
' <<< "\$RAW_JSON")
  /usr/bin/osascript -e "display dialog \"\$MSG\" with title \"侧边栏同步完成 ✅\" buttons {\"完成\"} default button \"完成\"" >/dev/null 2>&1 || true
fi
EOF

chmod +x "$MACOS_DIR/ClaudeSidebarSync"
echo "✓ Built standalone native macOS plugin app: $OUT_APP"

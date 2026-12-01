#!/bin/zsh
set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SYNC_SCRIPT="$SCRIPT_DIR/claude-sidebar-bridge.mjs"
STATUS_FILE="$HOME/Library/Application Support/AgentHub/claude-desktop-bridge/bridge-status.json"

NODE_BIN=""
for candidate in \
  "$HOME/.local/opt/node/bin/node" \
  "$HOME/.local/bin/node" \
  "/opt/homebrew/bin/node" \
  "/usr/local/bin/node" \
  "$(command -v node 2>/dev/null || true)"; do
  if [ -n "$candidate" ] && [ -x "$candidate" ]; then
    NODE_BIN="$candidate"
    break
  fi
done

if [ -z "$NODE_BIN" ]; then
  echo "Error: Node.js binary not found." >&2
  exit 1
fi

case "${1:-sync}" in
  sync)
    "$NODE_BIN" "$SYNC_SCRIPT"
    ;;
  status)
    [ -f "$STATUS_FILE" ] && cat "$STATUS_FILE" || echo '{"canonicalSessionCount":0,"accountTargets":[]}'
    ;;
  *)
    echo "用法: $0 {sync|status}"
    exit 1
    ;;
esac

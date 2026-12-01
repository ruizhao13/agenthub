#!/bin/zsh
set -e
cd "$(dirname "$0")"
export PATH="$HOME/.local/opt/node/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

if [ -d "./release/mac-arm64/AgentHub.app" ]; then
  open "./release/mac-arm64/AgentHub.app"
else
  npm run dev
fi

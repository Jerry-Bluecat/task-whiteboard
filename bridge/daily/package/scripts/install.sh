#!/bin/sh
# Find a supported local Node runtime for the macOS connector installer.
here=$(cd "$(dirname "$0")" && pwd)
for node in "$(command -v node 2>/dev/null)" /opt/homebrew/bin/node /usr/local/bin/node "$HOME/.local/bin/node" \
  /Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node /Applications/Codex.app/Contents/Resources/cua_node/bin/node; do
  if [ -x "$node" ] && "$node" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 18 ? 0 : 1)' 2>/dev/null; then
    WB_NODE="$node" exec "$node" "$here/setup.cjs" "$@"
  fi
done
echo 'Node 18 or later is required. Install it from https://nodejs.org and try again.' >&2
exit 1

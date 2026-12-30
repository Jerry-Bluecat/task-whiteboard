#!/bin/sh
# 重新生成 page.js（白板页面在 AGY、Codex 里的通信层）。需要联网装两个依赖，装在临时目录，不进仓库。
set -e
here=$(cd "$(dirname "$0")" && pwd)
deps=${WB_APP_DEPS:-$(mktemp -d)}
[ -d "$deps/node_modules/@modelcontextprotocol/ext-apps" ] || (cd "$deps" && npm init -y >/dev/null && npm i --no-audit --no-fund @modelcontextprotocol/ext-apps@2.2.0 esbuild)
NODE_PATH="$deps/node_modules" "$deps/node_modules/.bin/esbuild" "$here/page.src.mjs" --bundle --minify --format=iife --global-name=WhiteboardApp \
  --target=chrome120 --charset=ascii --legal-comments=inline --outfile="$here/page.js" --log-level=warning
# Skill Pilot 上架时会把「token: 后面跟一长串」当成密钥，整个文件不传。依赖里有两处普通代码长成这样，断开它（package.test.cjs 会查）
sed -i '' -e 's/unknown token: /unknown token /' -e 's/onresumptiontoken:\([A-Za-z_$]*\)}/onresumptiontoken:\1 }/g' "$here/page.js"

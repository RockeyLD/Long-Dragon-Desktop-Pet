#!/bin/bash
# 启动桌面宠物。某些环境会带着 ELECTRON_RUN_AS_NODE=1，
# 那会让 Electron 退化成纯 Node 直接崩掉，这里统一清掉。
cd "$(dirname "$0")/.." || exit 1
unset ELECTRON_RUN_AS_NODE
exec npx electron . "$@"

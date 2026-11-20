#!/bin/bash
# 把刚构建出来的 app 装到 ~/Applications（覆盖旧的），装完打印版本 + asar 指纹。
# 用法：bin/install-local.sh [源 .app 路径]
#   不带参数时按顺序找：installer/mac-arm64/*.app → installer/ 里最新的 zip 解压
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEST="$HOME/Applications/Long Dragon Desktop Pet.app"
APP_NAME="Long Dragon Desktop Pet.app"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

SRC="${1:-}"
if [ -z "$SRC" ]; then
  if [ -d "$ROOT/installer/mac-arm64/$APP_NAME" ]; then
    SRC="$ROOT/installer/mac-arm64/$APP_NAME"
  else
    ZIP="$(ls -t "$ROOT"/installer/*arm64-mac.zip 2>/dev/null | head -1)"
    [ -n "$ZIP" ] || { echo "找不到构建产物（installer/ 里没有 .app 也没有 zip）"; exit 1; }
    echo "▸ 解压 $(basename "$ZIP")"
    unzip -q "$ZIP" -d "$TMP"
    SRC="$TMP/$APP_NAME"
  fi
fi

[ -d "$SRC" ] || { echo "源 app 不存在：$SRC"; exit 1; }

# 正在跑就先退掉，否则替换的是个正在被占用的包
if pgrep -f "MacOS/Long Dragon Desktop Pet" >/dev/null 2>&1; then
  echo "▸ 关闭正在运行的龙宠"
  osascript -e 'tell application "Long Dragon Desktop Pet" to quit' >/dev/null 2>&1 || true
  for _ in $(seq 1 20); do
    pgrep -f "MacOS/Long Dragon Desktop Pet" >/dev/null 2>&1 || break
    sleep 0.25
  done
  pkill -f "MacOS/Long Dragon Desktop Pet" >/dev/null 2>&1 || true
  sleep 0.4
fi

# 先把新版拷到临时位置，成功后再替换，避免中途失败把旧版删没了
# 必须用 ditto：app.asar 带 com.apple.provenance 扩展属性，cp 会被系统拒绝（Operation not permitted）
ditto "$SRC" "$TMP/stage.app"
xattr -dr com.apple.quarantine "$TMP/stage.app" 2>/dev/null || true

mkdir -p "$HOME/Applications"
rm -rf "$DEST.old"
[ -d "$DEST" ] && mv "$DEST" "$DEST.old"
mv "$TMP/stage.app" "$DEST"
rm -rf "$DEST.old"

VER="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$DEST/Contents/Info.plist")"
SHA="$(shasum -a 256 "$DEST/Contents/Resources/app.asar" | cut -d' ' -f1)"
SRC_SHA="$(shasum -a 256 "$SRC/Contents/Resources/app.asar" | cut -d' ' -f1)"
echo "✓ 已安装 $DEST"
echo "  版本 $VER   asar ${SHA:0:16}…"
if [ "$SHA" != "$SRC_SHA" ]; then
  echo "✗ 指纹和源不一致，装进去的可能不是最新代码"; exit 1
fi
echo "  （与构建产物一致：${SRC_SHA:0:16}…）"

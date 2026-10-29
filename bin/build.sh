#!/bin/bash
# 组装 macOS .app（不用 electron-packager，避免临时目录被限制）
set -euo pipefail

cd "$(dirname "$0")/.."
ROOT="$PWD"
APP_NAME="Long Dragon"
APP="dist/${APP_NAME}.app"
ELECTRON_APP="node_modules/electron/dist/Electron.app"

if [ ! -d "$ELECTRON_APP" ]; then
  echo "找不到 $ELECTRON_APP，请先 npm install" >&2
  exit 1
fi
if [ ! -f "build/icon.icns" ]; then
  echo "缺少 build/icon.icns" >&2
  exit 1
fi

rm -rf dist
/bin/mkdir -p dist
cp -R "$ELECTRON_APP" "$APP"
rm -f "$APP/Contents/Resources/default_app.asar"

# 应用代码
/bin/mkdir -p "$APP/Contents/Resources/app"
cp -R "$ROOT/package.json" "$ROOT/src" "$ROOT/assets" "$APP/Contents/Resources/app/"

# 图标
cp "$ROOT/build/icon.icns" "$APP/Contents/Resources/icon.icns"

PLIST="$APP/Contents/Info.plist"
PB=/usr/libexec/PlistBuddy
$PB -c "Set :CFBundleName ${APP_NAME}" "$PLIST" 2>/dev/null || $PB -c "Add :CFBundleName string ${APP_NAME}" "$PLIST"
$PB -c "Set :CFBundleDisplayName ${APP_NAME}" "$PLIST" 2>/dev/null || $PB -c "Add :CFBundleDisplayName string ${APP_NAME}" "$PLIST"
$PB -c "Set :CFBundleIdentifier cn.rockeyld.longdragon" "$PLIST" 2>/dev/null || $PB -c "Add :CFBundleIdentifier string cn.rockeyld.longdragon" "$PLIST"
$PB -c "Set :CFBundleShortVersionString 0.1.0" "$PLIST" 2>/dev/null || $PB -c "Add :CFBundleShortVersionString string 0.1.0" "$PLIST"
$PB -c "Set :CFBundleVersion 0.1.0" "$PLIST" 2>/dev/null || $PB -c "Add :CFBundleVersion string 0.1.0" "$PLIST"
$PB -c "Set :CFBundleIconFile icon.icns" "$PLIST" 2>/dev/null || $PB -c "Add :CFBundleIconFile string icon.icns" "$PLIST"
# LSUIElement = 纯后台程序，不在 Dock 出现
$PB -c "Add :LSUIElement bool true" "$PLIST" 2>/dev/null || $PB -c "Set :LSUIElement true" "$PLIST"
$PB -c "Add :LSApplicationCategoryType string public.app-category.entertainment" "$PLIST" 2>/dev/null || true

# ad-hoc 签名（没有开发者证书也能本机运行）
codesign --force --deep --sign - "$APP" 2>&1 | grep -v "replacing existing signature" || true

echo "built: $ROOT/$APP"
du -sh "$APP"

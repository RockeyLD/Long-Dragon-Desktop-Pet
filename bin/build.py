#!/usr/bin/env python3
"""组装 macOS .app 包。

不走 electron-packager：它依赖临时目录解压，而本机环境的临时目录不可用。
直接拿 node_modules 里的 Electron.app，塞进我们的代码，改 Info.plist，再 ad-hoc 签名。
"""

import os
import shutil
import plistlib
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
APP_NAME = "Long Dragon"
OUT_DIR = Path(sys.argv[sys.argv.index("--out") + 1]) if "--out" in sys.argv else ROOT / "dist"
APP = OUT_DIR / f"{APP_NAME}.app"
SRC_APP = ROOT / "node_modules" / "electron" / "dist" / "Electron.app"

# 让后续子进程有个可写的临时目录
_tmp = ROOT / ".tmp"
_tmp.mkdir(parents=True, exist_ok=True)
os.environ["TMPDIR"] = str(_tmp)


def fail(msg: str) -> None:
    print(f"ERROR: {msg}", file=sys.stderr)
    sys.exit(1)


def main() -> None:
    if not SRC_APP.is_dir():
        fail(f"找不到 {SRC_APP}，先跑 npm install")
    icon = ROOT / "build" / "icon.icns"
    if not icon.is_file():
        fail("缺少 build/icon.icns")

    reuse = APP.exists()
    if reuse:
        print("已有 bundle，原地更新代码（不重建 Electron 框架）")
    else:
        APP.parent.mkdir(parents=True, exist_ok=True)
        print("复制 Electron.app ...")
        shutil.copytree(SRC_APP, APP, symlinks=True)

    res = APP / "Contents" / "Resources"
    # default_app.asar 只是 Electron 的欢迎页占位，有 Resources/app 时不会被加载；
    # 某些环境不允许删它，删不掉就留着，不影响运行。
    default_asar = res / "default_app.asar"
    if default_asar.exists():
        try:
            default_asar.unlink()
        except OSError:
            print("  （default_app.asar 无法删除，已跳过，不影响运行）")

    print("写入应用代码 ...")
    app_dir = res / "app"
    app_dir.mkdir(parents=True, exist_ok=True)
    shutil.copy2(ROOT / "package.json", app_dir / "package.json")
    # 逐文件覆盖而不是先删目录 —— 某些环境不允许删除，但允许覆盖写入
    for sub in ("src", "assets"):
        src_dir = ROOT / sub
        dst_dir = app_dir / sub
        dst_dir.mkdir(parents=True, exist_ok=True)
        for f in src_dir.rglob("*"):
            if f.is_file():
                target = dst_dir / f.relative_to(src_dir)
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(f, target)

    shutil.copy2(icon, res / "icon.icns")

    # 可执行文件改名：活动监视器里显示 "Long Dragon" 而不是 "Electron"
    macos_dir = APP / "Contents" / "MacOS"
    exe_src = macos_dir / "Electron"
    exe_dst = macos_dir / APP_NAME
    if exe_src.exists() and not exe_dst.exists():
        shutil.copy2(exe_src, exe_dst)
        os.chmod(exe_dst, 0o755)

    print("改写 Info.plist ...")
    plist_path = APP / "Contents" / "Info.plist"
    with open(plist_path, "rb") as f:
        info = plistlib.load(f)

    info.update({
        "CFBundleName": APP_NAME,
        "CFBundleDisplayName": APP_NAME,
        "CFBundleExecutable": APP_NAME,
        "CFBundleIdentifier": "cn.rockeyld.longdragon",
        "CFBundleShortVersionString": "0.1.0",
        "CFBundleVersion": "0.1.0",
        "CFBundleIconFile": "icon.icns",
        # 纯后台程序：不在 Dock 里占位
        "LSUIElement": True,
        "LSApplicationCategoryType": "public.app-category.entertainment",
        "NSHumanReadableCopyright": "RockeyLD",
    })
    info.pop("ElectronAsarIntegrity", None)

    with open(plist_path, "wb") as f:
        plistlib.dump(info, f, fmt=plistlib.FMT_BINARY)

    print("ad-hoc 签名 ...")
    subprocess.run(
        ["codesign", "--force", "--deep", "--sign", "-", str(APP)],
        check=False,
        capture_output=True,
        env=os.environ,
    )

    total = sum(p.stat().st_size for p in APP.rglob("*") if p.is_file())
    print(f"完成: {APP}  ({total / 1024 / 1024:.0f} MB)")


if __name__ == "__main__":
    main()

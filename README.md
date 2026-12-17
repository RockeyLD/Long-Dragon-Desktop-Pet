# Long Dragon — Desktop Pet Dragon
[![en](https://img.shields.io/badge/docs-English-blue.svg)](README.md)
[![zh-CN](https://img.shields.io/badge/docs-%E4%B8%AD%E6%96%87-red.svg)](README.zh-CN.md)

A little dragon that lives on your screen: it walks, flies, breathes fire, climbs walls — and you can grab it and fling it around!

**⬇️ Download the installer: [Releases · Latest](https://github.com/RockeyLD/long-dragon-desktop-pet/releases/latest)**

---

## Install

| Your computer | File | How |
| --- | --- | --- |
| 🪟 Windows | `Long-Dragon-Desktop-Pet-Setup-x.x.x.exe` | Double-click → done. A shortcut appears on your desktop. |
| 🍎 macOS | `Long-Dragon-Desktop-Pet-x.x.x-arm64-mac.zip` | Unzip, drag the dragon into Applications. (Apple Silicon; Intel Macs use Rosetta or run from source.) |

> **Where is the download?** Open the Releases link above, scroll to the **Assets** section at the bottom of the release, and click the file name.
>
> **Windows:** can't see the dragon? Check the **system tray** (bottom-right, maybe under the `^` overflow) for the dragon icon — right-click it for all options.
>
> **macOS:** "Apple cannot verify Long Dragon Desktop Pet"? Click **Done** (don't trash it), then open **System Settings → Privacy & Security** — scroll to the bottom and click **Open Anyway**. Only needed the first time (the build is ad-hoc signed, no paid Apple certificate).

## ✨ What it does

- 🚶 Roams the bottom of your screen on its own — walks, looks around, naps, dashes
- 🔥 Breathes fire (poke it for a small puff)
- 🪽 Takes off and flies around, sometimes circling in the air
- 🧗 Fling it at the left/right screen edge or the **ceiling** — it sticks and climbs (upside-down included)
- 🖐 Grab and throw it — the harder you fling, the further it flies; it sticks to walls on impact
- 🐲 Keep up to 8 dragons at once, line them all up in a row
- 🌙 Sleepy mode: everyone lies down at half size, out of the way
- 🌐 UI in English or 中文 (switch in the menu)
- 🧊 3D model mode — switch in the menu under **Style** (defaults to the 2D sprite)

## 🛠 Run from source

```bash
npm install
npm start          # run directly
npm run dist       # build macOS zip + Windows exe installers (output in installer/)
```

## ⚠️ Disclaimer

This software is provided "as is", without warranty of any kind. The author is **not liable for any loss or damage** arising from any inappropriate or improper use of this software.

## 📄 License

MIT © RockeyLD

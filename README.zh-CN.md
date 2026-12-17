# Long Dragon Desktop Pet — 桌面宠物龙
[![en](https://img.shields.io/badge/docs-English-blue.svg)](README.md)
[![zh-CN](https://img.shields.io/badge/docs-%E4%B8%AD%E6%96%87-red.svg)](README.zh-CN.md)

一条养在屏幕上的小龙：会走、会飞、会喷火、会爬墙，还能被你抓起来甩出去！

**⬇️ 下载安装包：[Releases · 最新版](https://github.com/RockeyLD/long-dragon-desktop-pet/releases/latest)**

---

## 安装

| 你的电脑 | 下载哪个文件 | 怎么装 |
| --- | --- | --- |
| 🪟 Windows | `Long-Dragon-Desktop-Pet-Setup-x.x.x.exe` | 双击安装，装完自动启动，桌面会有图标 |
| 🍎 macOS | `Long-Dragon-Desktop-Pet-x.x.x-arm64-mac.zip` | 解压 zip，把龙拖进 Applications（Apple Silicon 芯片） |

> **找不到下载入口？** 打开上面的 Releases 链接，页面底部 **Assets** 一栏里就是安装包，点文件名即可下载。
>
> **Windows 装完没看到龙？** 看一眼屏幕**右下角任务栏**（可能收进 ^ 折叠区了），那里有个龙形小图标，右键它是全部功能菜单；龙本体会自己出现在屏幕上。
>
> **macOS 提示"Apple 无法验证"？** 点"**完成**"（别点"移到废纸篓"），然后打开 **系统设置 → 隐私与安全性**，拉到最底下点"**仍要打开**"。仅第一次需要（安装包是 ad-hoc 签名，没有付费的 Apple 证书）。

## ✨ 它会干什么

- 🚶 自己在屏幕底部散步、张望、打盹、冲刺
- 🔥 站定喷火（戳它一下也会喷一小口）
- 🪽 张开翅膀飞上天，还会空中绕圈圈
- 🧗 甩到屏幕左/右边缘或**天花板**会吸附爬墙，倒挂也可以
- 🖐 抓起来随便甩 —— 手速越快飞得越远，撞墙就吸上去
- 🐲 最多同时养 8 条，还能让它们站成一排
- 🌙 哄睡模式：集体趴下缩小一半，不挡屏幕
- 🌐 界面支持中 / 英文切换（菜单里 Language / 语言）
- 🧊 3D 模型模式 —— 菜单里 **模式** 切换（默认是 2D 平面）

## 🛠 从源码运行

```bash
npm install
npm start          # 直接跑
npm run dist       # 打出 macOS zip + Windows exe 安装包（在 installer/ 目录）
```

## ⚠️ 免责声明

本软件按“现状”提供，不作任何形式的保证。对于因任何不合适、不当的使用方式造成的任何损失或损害，作者**概不负责**。

## 📄 License

MIT © RockeyLD

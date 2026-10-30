// 打包后给 mac app 补 ad-hoc 签名。
// 没有 Apple 开发者账号时 electron-builder 跳过签名，但 arm64 mac 要求至少 ad-hoc；
// 只靠链接器自带的主程序签名，bundle 资源签名对不上，下载后（带隔离标记）会被 Gatekeeper 判“已损坏”。
// --deep 会把嵌套的 framework/helper 一起签掉，让 codesign --verify 通过。
const { execSync } = require('child_process');
const path = require('path');

exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin') return;
  const appPath = path.join(
    context.appOutDir,
    `${context.packager.appInfo.productFilename}.app`
  );
  execSync(`codesign --force --deep --sign - "${appPath}"`, { stdio: 'inherit' });
  // 签完必须自验：签名坏了比不签更糟（“已损坏”就是这么来的）
  execSync(`codesign --verify --deep "${appPath}"`, { stdio: 'inherit' });
  console.log(`  • ad-hoc signed + verified: ${appPath}`);
};

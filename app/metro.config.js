// Expo Metro 配置
//
// 加这一份配置是为了让 Web 版能解析 expo-sqlite 依赖的 .wasm 文件。
// 原生（iOS）构建不使用 wasm，所以这份配置只影响 web 打包与本地调试。
const { getDefaultConfig } = require('expo/metro-config');

const config = getDefaultConfig(__dirname);

// 让 Metro 把 .wasm 当作静态资源而不是 JS 源码
config.resolver.assetExts = [...(config.resolver.assetExts ?? []), 'wasm'];

module.exports = config;

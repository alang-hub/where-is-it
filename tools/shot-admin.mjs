/**
 * Web 管理页截图（含服务状态页签）
 * 用法：BASE=http://127.0.0.1:3412 node tools/shot-admin.mjs
 */
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';

const OUT = './shots';
mkdirSync(OUT, { recursive: true });
const BASE = process.env.BASE ?? 'http://127.0.0.1:3412';

const browser = await chromium.launch({
  executablePath: 'C:/Users/10059/AppData/Local/ms-playwright/chromium-1254/chrome-win64/chrome.exe',
  args: ['--no-sandbox'],
});

const errs = [];

// 桌面宽屏
const ctx = await browser.newContext({
  viewport: { width: 900, height: 900 },
  deviceScaleFactor: 2,
  locale: 'zh-CN',
  colorScheme: 'light',
});
const page = await ctx.newPage();
page.on('pageerror', (e) => errs.push('[light] ' + e.message));
page.on('console', (m) => { if (m.type() === 'error') errs.push('[console] ' + m.text()); });

await page.goto(BASE, { waitUntil: 'networkidle' });
await page.waitForTimeout(800);
await page.screenshot({ path: `${OUT}/14-管理页登录.png` });
console.log('📸 登录页');

await page.locator('#u').fill('管理员');
await page.locator('#p').fill('1234');
await page.locator('#loginBtn').click();
await page.waitForTimeout(2000);
await page.screenshot({ path: `${OUT}/15-管理页找东西.png` });
console.log('📸 找东西');

// 服务状态页签
await page.locator('#tabSys').click();
await page.waitForTimeout(2000);
await page.screenshot({ path: `${OUT}/16-管理页服务状态.png`, fullPage: true });
console.log('📸 服务状态');

// 验证关键数字确实渲染出来了，而不是「—」
const kvText = await page.locator('#sysContent').innerText();
const checks = [
  ['磁盘', /剩余/],
  ['数据目录可写', /数据目录可写/],
  ['AI 状态', /AI/],
  ['Node 版本', /v\d+\.\d+/],
  ['SQLite', /3\.\d+\.\d+/],
];
for (const [name, re] of checks) {
  if (re.test(kvText)) console.log(`  ✅ ${name} 有真实数据`);
  else { console.log(`  ❌ ${name} 没渲染`); errs.push('missing: ' + name); }
}
if (/undefined|NaN|\[object/.test(kvText)) errs.push('页面出现 undefined/NaN/[object]');

await ctx.close();

// 手机窄屏 + 深色
const ctx2 = await browser.newContext({
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 2,
  locale: 'zh-CN',
  colorScheme: 'dark',
  isMobile: true,
  hasTouch: true,
});
const page2 = await ctx2.newPage();
page2.on('pageerror', (e) => errs.push('[dark] ' + e.message));
await page2.goto(BASE, { waitUntil: 'networkidle' });
await page2.locator('#u').fill('管理员');
await page2.locator('#p').fill('1234');
await page2.locator('#loginBtn').click();
await page2.waitForTimeout(1800);
await page2.locator('#tabSys').click();
await page2.waitForTimeout(1800);
await page2.screenshot({ path: `${OUT}/17-管理页深色手机.png`, fullPage: true });
console.log('📸 深色手机');

await browser.close();

if (errs.length) {
  console.log('\n⚠️ 问题:');
  for (const e of errs) console.log('  - ' + e);
  process.exit(1);
}
console.log('\n✅ 无脚本错误、无缺失渲染');

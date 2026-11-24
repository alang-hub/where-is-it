import { chromium } from 'playwright';
const BASE = 'http://192.168.6.66:8090';
const browser = await chromium.launch({
  executablePath: 'C:/Users/10059/AppData/Local/ms-playwright/chromium-1254/chrome-win64/chrome.exe',
  args: ['--no-sandbox'],
});
const errs = [];
const ctx = await browser.newContext({ viewport: { width: 900, height: 950 }, deviceScaleFactor: 2, locale: 'zh-CN' });
const page = await ctx.newPage();
page.on('pageerror', e => errs.push(e.message));
page.on('console', m => { if (m.type()==='error') errs.push('console: '+m.text()); });

await page.goto(BASE, { waitUntil: 'networkidle' });
await page.screenshot({ path: 'shots/nas-01-登录.png' });
console.log('📸 登录页');

await page.fill('#u', '蔡浪');
await page.fill('#p', 'Clzs199801..');
await page.click('#loginBtn');
await page.waitForTimeout(2500);
await page.screenshot({ path: 'shots/nas-02-首页.png' });
console.log('📸 首页');

await page.click('#tabSys');
await page.waitForTimeout(2000);
await page.screenshot({ path: 'shots/nas-03-服务状态.png', fullPage: true });
console.log('📸 服务状态');

const txt = await page.locator('#sysContent').innerText();
if (/正常/.test(txt)) console.log('  ✅ 数据目录可写 = 正常');
else console.log('  ❌ 数据目录可写 异常');

await browser.close();
if (errs.length) { console.log('\n⚠️', errs.join('\n')); process.exit(1); }
console.log('\n✅ 无脚本错误');

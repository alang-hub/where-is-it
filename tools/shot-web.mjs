import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';

mkdirSync('./shots4', { recursive: true });
const BASE = process.env.BASE ?? 'http://127.0.0.1:4501';

const browser = await chromium.launch({
  executablePath: 'C:/Users/10059/AppData/Local/ms-playwright/chromium-1254/chrome-win64/chrome.exe',
  args: ['--no-sandbox'],
});
const ctx = await browser.newContext({
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 2,
  locale: 'zh-CN',
});
const page = await ctx.newPage();
const errs = [];
page.on('pageerror', (e) => errs.push(e.message));

await page.goto(BASE, { waitUntil: 'networkidle' });
await page.waitForTimeout(1500);
await page.screenshot({ path: './shots4/01-web-登录.png' });
console.log('📸 登录页');

await page.locator('#u').fill('管理员');
await page.locator('#p').fill('1234');
await page.locator('#loginBtn').click();
await page.waitForTimeout(2800);
await page.screenshot({ path: './shots4/02-web-首页.png' });
console.log('📸 主界面');

// 进一个位置
const placeItem = page.locator('[data-place]').first();
if (await placeItem.count() > 0) {
  await placeItem.click();
  await page.waitForTimeout(1800);
  await page.screenshot({ path: './shots4/03-web-位置.png' });
  console.log('📸 位置页');
}

// 搜索
await page.locator('#q').fill('护照');
await page.locator('#searchBtn').click();
await page.waitForTimeout(2800);
await page.screenshot({ path: './shots4/04-web-搜索.png' });
console.log('📸 搜索结果');

console.log('\n错误:', errs.length ? errs.slice(0, 5) : '（无）');
await browser.close();

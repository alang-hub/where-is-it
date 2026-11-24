/**
 * 内置 Web 管理页的语法校验
 *
 * 这个页面是纯字符串拼接的，一旦引号写错整个 JS 都会失效——
 * 页面看起来正常（HTML 还在），但所有按钮都没反应。
 * 那种 bug 单测抓不到，只能靠语法检查。
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN_HTML } from '../src/lib/webui.ts';

describe('内置 Web 管理页', () => {
  test('返回的是完整 HTML 文档', () => {
    assert.ok(ADMIN_HTML.trim().startsWith('<!DOCTYPE html>'));
    assert.ok(ADMIN_HTML.includes('</html>'));
  });

  test('内嵌脚本语法正确', () => {
    const m = ADMIN_HTML.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(m, '应该有一段内嵌脚本');
    const code = m![1]!;
    // 用 Function 构造器做语法检查（不执行）
    assert.doesNotThrow(() => {
      // eslint-disable-next-line no-new-func
      new Function(code);
    }, '内嵌脚本存在语法错误');
  });

  test('关键元素都在', () => {
    for (const id of [
      'login', 'app', 'u', 'p', 'loginBtn', 'q', 'searchBtn', 'content', 'toast',
      // 页签与系统页
      'tabFind', 'tabSys', 'paneFind', 'paneSys', 'sysContent', 'backupBtn', 'cleanupBtn',
    ]) {
      assert.ok(ADMIN_HTML.includes(`id="${id}"`), `缺少 id="${id}"`);
    }
  });

  test('每个 JS 里引用的 id 都真的存在于 HTML', () => {
    // 这是 $("x") 最常见的坑：改了 id 忘了改脚本，运行时才 null 崩，
    // 而单测只检查「某个 id 存在」时抓不到。
    const referenced = new Set<string>();
    for (const m of ADMIN_HTML.matchAll(/\$\("([A-Za-z0-9_]+)"\)/g)) referenced.add(m[1]!);
    for (const id of referenced) {
      assert.ok(ADMIN_HTML.includes(`id="${id}"`), `脚本引用 id="${id}"，但 HTML 里没有`);
    }
  });

  test('不含外部资源依赖（离线也能用）', () => {
    assert.ok(!/<script[^>]+src=/i.test(ADMIN_HTML), '不该引用外部脚本');
    assert.ok(!/<link[^>]+href="http/i.test(ADMIN_HTML), '不该引用外部样式');
  });

  test('没有未闭合的模板字面量残留', () => {
    // 源码里用反引号包模板，内部不该出现裸的 ${ 造成意外插值
    assert.ok(!ADMIN_HTML.includes('${'), '内嵌 HTML 里有未处理的插值占位符');
  });

  test('深色模式与安全区适配都在', () => {
    assert.ok(ADMIN_HTML.includes('prefers-color-scheme: dark'));
    assert.ok(ADMIN_HTML.includes('safe-area-inset-top'));
  });
});

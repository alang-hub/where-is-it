import type { Context } from 'hono';
import { readFile } from 'node:fs/promises';
import { join, normalize, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AppEnv } from './middleware.ts';

const MIME: Record<string, string> = {
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.heic': 'image/heic',
};

/**
 * 服务 /data/photos 下的图片。
 *
 * 安全要点：只允许「纯文件名」。
 * 早期版本用 startsWith 判断前缀，但 /data/photos-evil/x 也以 /data/photos 开头，
 * 能越过校验。正确做法是：
 *   1. 拒绝含路径分隔符或 .. 的输入（只允许单层文件名）
 *   2. 再解析出的绝对路径必须严格位于 root 之下
 */
export function serveStatic() {
  return async (c: Context<AppEnv>) => {
    const dataDir = c.get('dataDir');
    const raw = c.req.path.replace(/^\/photos\//, '');

    // 解码可能失败（如 %25zz 一次解码后残留 %zz），两次都要包在 try 里。
    // 之前第二次 decodeURIComponent(decoded) 直接写在 if 条件中，
    // 遇到残留的非法百分号就抛 URIError → 500「服务器内部错误」。
    // 图片服务免认证，任何人都能用 /photos/%25zz 稳定触发，应返回 4xx。
    const safeDecode = (s: string): string | null => {
      try {
        return decodeURIComponent(s);
      } catch {
        return null;
      }
    };

    const decoded = safeDecode(raw);
    if (decoded === null) return c.json({ error: '非法路径' }, 400);
    const twice = safeDecode(decoded);

    // 只接受单层文件名：图片都是内容哈希命名，不需要任何子目录。
    // twice === null 说明二次解码失败（残留非法百分号），也当非法路径处理。
    if (
      decoded.length === 0 ||
      twice === null ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      decoded.includes('..') ||
      decoded.includes('\0') ||
      decoded !== twice
    ) {
      return c.json({ error: '非法路径' }, 403);
    }

    const root = normalize(join(dataDir, 'photos'));
    const full = normalize(join(root, decoded));

    // 双保险：解析后必须严格是 root 的直接子项
    // 只接受单层文件名，且解析后必须落在 photos 目录内。
    // `full !== join(root, decoded)` 曾在这里，但它永远为假（full 本来就是那样拼的），
    // 真正的边界是下面的 startsWith(root + sep)。
    if (!full.startsWith(root + sep)) {
      return c.json({ error: '非法路径' }, 403);
    }

    try {
      const buf = await readFile(full);
      const type = MIME[extname(full).toLowerCase()] ?? 'application/octet-stream';
      return new Response(new Uint8Array(buf), {
        headers: {
          'content-type': type,
          // 防内容嗅探：即使上传的图片头部后面拼了 HTML/脚本，
          // 浏览器也会按这里的 content-type 当图片处理，不会当 HTML 执行。
          // /photos 是免认证的（App 显示图片不需要 token），这层头很关键。
          'x-content-type-options': 'nosniff',
          // 文件名带内容哈希，可以长期缓存
          'cache-control': 'public, max-age=31536000, immutable',
        },
      });
    } catch {
      return c.json({ error: '图片不存在' }, 404);
    }
  };
}

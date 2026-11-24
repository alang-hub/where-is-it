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

    let decoded: string;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      return c.json({ error: '非法路径' }, 400);
    }

    // 只接受单层文件名：图片都是内容哈希命名，不需要任何子目录
    if (
      decoded.length === 0 ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      decoded.includes('..') ||
      decoded.includes('\0') ||
      decoded !== decodeURIComponent(decoded)
    ) {
      return c.json({ error: '非法路径' }, 403);
    }

    const root = normalize(join(dataDir, 'photos'));
    const full = normalize(join(root, decoded));

    // 双保险：解析后必须严格是 root 的直接子项
    if (full !== join(root, decoded) || !full.startsWith(root + sep)) {
      return c.json({ error: '非法路径' }, 403);
    }

    try {
      const buf = await readFile(full);
      const type = MIME[extname(full).toLowerCase()] ?? 'application/octet-stream';
      return new Response(new Uint8Array(buf), {
        headers: {
          'content-type': type,
          // 文件名带内容哈希，可以长期缓存
          'cache-control': 'public, max-age=31536000, immutable',
        },
      });
    } catch {
      return c.json({ error: '图片不存在' }, 404);
    }
  };
}

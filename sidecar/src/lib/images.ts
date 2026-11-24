import { writeFile, mkdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { sha256 } from './auth.ts';
import { HttpError } from './places.ts';

const MAX_BYTES = 12 * 1024 * 1024; // 12MB 上限，客户端已压缩到 1600px

/**
 * 通过文件头判断真实图片类型。
 *
 * 只信客户端给的 Content-Type 不安全：任何人都能把 HTML 或可执行文件
 * 声明成 image/webp 传上来。这里校验 magic bytes，只放行真正的图片。
 * 同时这也防止了「上传后被当成同源 HTML 执行」这类问题
 * （虽然响应头已带 nosniff，双重保险不亏）。
 */
function sniffImageType(buf: Buffer): { mime: string; ext: string } | null {
  if (buf.length < 12) return null;

  // WebP: "RIFF" .... "WEBP"
  if (
    buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
    buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
  ) {
    return { mime: 'image/webp', ext: '.webp' };
  }

  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mime: 'image/jpeg', ext: '.jpg' };
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    return { mime: 'image/png', ext: '.png' };
  }

  // HEIC/HEIF: 第 4-8 字节是 "ftyp"，brand 里含 heic/heix/mif1/msf1
  if (
    buf[4] === 0x66 && buf[5] === 0x74 && buf[6] === 0x79 && buf[7] === 0x70
  ) {
    const brand = buf.subarray(8, 12).toString('ascii');
    if (['heic', 'heix', 'hevc', 'mif1', 'msf1', 'heim', 'heis'].includes(brand)) {
      return { mime: 'image/heic', ext: '.heic' };
    }
  }

  return null;
}

/**
 * 保存图片。文件名用内容哈希，天然去重：
 * 同一张抽屉照片被多次上传只占一份磁盘。
 */
export async function saveImage(
  dataDir: string,
  buf: Buffer,
  _declaredMime?: string,
): Promise<{ photo: string; thumb: string; deduped: boolean }> {
  if (buf.length === 0) throw new HttpError(400, '图片为空');
  if (buf.length > MAX_BYTES) throw new HttpError(413, '图片太大了，请重新拍摄');

  // 以实际内容为准，忽略客户端声明的类型
  const sniffed = sniffImageType(buf);
  if (!sniffed) {
    throw new HttpError(400, '这不是有效的图片文件');
  }

  const hash = sha256(buf).slice(0, 32);
  const dir = join(dataDir, 'photos');
  await mkdir(dir, { recursive: true });

  const filename = `${hash}${sniffed.ext}`;
  const full = join(dir, filename);

  let deduped = false;
  try {
    await stat(full);
    deduped = true; // 已存在，直接复用
  } catch {
    await writeFile(full, buf);
  }

  // 缩略图目前与主图同文件；客户端按需缩放。
  // 将来若接入 sharp/libvips，这里替换为独立缩略图路径。
  return { photo: filename, thumb: filename, deduped };
}

/** 取照片的绝对路径 */
export function photoPath(dataDir: string, filename: string): string {
  return join(dataDir, 'photos', filename);
}

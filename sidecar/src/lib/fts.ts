/**
 * 中文友好的 FTS5 分词
 *
 * FTS5 的 unicode61 tokenizer 会把一整串中文当成一个 token，
 * 导致「硬盘」搜不到「移动硬盘」。解决办法是入库和查询时
 * 都给中文字符之间插空格，让每个汉字成为一个 token，
 * 查询时再用短语（"硬 盘"）要求相邻，避免误命中。
 */

const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

/** 把中文逐字拆开、英文按原样保留 */
export function tokenizeForFts(text: string | null | undefined): string {
  if (!text) return '';
  let out = '';
  for (const ch of text) {
    if (CJK_RE.test(ch)) out += ` ${ch} `;
    else out += ch;
  }
  return out.replace(/\s+/g, ' ').trim();
}

/**
 * 把用户输入转成 FTS5 查询串。
 * 多个词之间用 AND；每个词整体作为短语，保证中文相邻匹配。
 */
export function buildFtsQuery(q: string): string {
  const parts = q.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '';
  return parts
    .map((p) => {
      const tok = tokenizeForFts(p).replace(/"/g, '""');
      return tok ? `"${tok}"` : '';
    })
    .filter(Boolean)
    .join(' AND ');
}

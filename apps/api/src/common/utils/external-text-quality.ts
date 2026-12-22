const parameterPrompt =
  /\b(invalid|missing|required) (?:[\w-]+ ){0,3}(?:code|parameter|argument|identifier|request|input)\b(.{0,90}?)\bplease (?:go back|return|try again|select|enter)\b/gi;

/** A parameter error followed by recovery instructions can precede a long site menu. */
export function isParameterErrorPage(text: string): boolean {
  const lead = text.slice(0, 600).normalize('NFKC').replace(/\s+/g, ' ');
  for (const [, kind, detail] of lead.matchAll(parameterPrompt)) {
    // A required-field label needs an explicit failure before the prompt.
    if (
      kind.toLowerCase() !== 'required' ||
      /\b(?:missing|invalid|not (?:provided|supplied))\b/i.test(detail)
    )
      return true;
  }
  return /(?:参数(?:错误|无效|缺失)|无效的?(?:代码|参数|请求)).{0,60}?请(?:返回|重新|重试|选择)/.test(
    lead,
  );
}

/** Encoding damage must not be treated as searchable evidence. */
export function hasEncodingDamage(text: string): boolean {
  const compact = text.replace(/\s/g, '');
  if (!compact) return false;
  const replacements = (compact.match(/\uFFFD/g) ?? []).length;
  const controls = (compact.match(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g) ?? []).length;
  return (replacements >= 3 && replacements / compact.length >= 0.01) ||
    (controls >= 3 && controls / compact.length >= 0.01);
}

/** Government archives often declare GB2312/GBK in HTTP headers or HTML meta. */
export function decodeExternalHtml(bytes: ArrayBuffer, contentType: string): string {
  const header = new TextDecoder('latin1').decode(bytes.slice(0, 8192));
  const charset = contentType.match(/charset\s*=\s*["']?([\w-]+)/i)?.[1] ??
    header.match(/<meta\b[^>]*charset\s*=\s*["']?([\w-]+)/i)?.[1];
  const encoding = charset && /^(?:gb2312|gbk|gb18030|x-gbk)$/i.test(charset)
    ? 'gb18030' : charset ?? 'utf-8';
  try {
    return new TextDecoder(encoding).decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

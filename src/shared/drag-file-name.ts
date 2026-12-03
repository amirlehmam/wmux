/**
 * The name a file leaving the explorer gets on this machine: what a remote host's file system may hold
 * and Windows will not take (separators, `:`, wildcards, control characters, a trailing dot or space)
 * becomes `_`. Shared by the window, which puts it in a drag's `DownloadURL` (where a colon would end the
 * name early), and main, which puts it in the URL and the response — one rule, so the two cannot disagree.
 */
const REJECTED = new Set(['<', '>', ':', '"', '/', '\\', '|', '?', '*']);

export function dragFileName(name: string): string {
  let cleaned = '';
  for (const ch of name) cleaned += REJECTED.has(ch) || ch.charCodeAt(0) < 32 ? '_' : ch;
  cleaned = cleaned.replace(/[ .]+$/, '');
  return cleaned === '' || cleaned === '.' || cleaned === '..' ? 'download' : cleaned.slice(0, 200);
}

/**
 * The name a file of a remote host gets when it is written to this machine (a drag out, Download to…): what
 * the remote file system may hold and Windows will not take (separators, `:`, wildcards, control characters, a
 * trailing dot or space) becomes `_`, and a name whose stem is a Windows device (`nul`, `con.txt`, `COM1.log`),
 * which would open the device instead of a file, gets a `_` in front.
 */
const REJECTED = new Set(['<', '>', ':', '"', '/', '\\', '|', '?', '*']);
const DEVICE_STEM = /^(CON|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³])$/i;

export function dragFileName(name: string): string {
  let cleaned = '';
  for (const ch of name) cleaned += REJECTED.has(ch) || ch.charCodeAt(0) < 32 ? '_' : ch;
  cleaned = cleaned.replace(/[ .]+$/, '');
  if (cleaned === '' || cleaned === '.' || cleaned === '..') return 'download';
  if (DEVICE_STEM.test(cleaned.split('.')[0].trimEnd())) cleaned = `_${cleaned}`;
  return cleaned.slice(0, 200);
}

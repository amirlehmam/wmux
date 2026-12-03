import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { rawFs } from '../../src/main/raw-fs';

describe('raw-fs', () => {
  it('is a working file system module outside Electron, where plain fs is already the raw one', () => {
    expect(typeof rawFs.promises.lstat).toBe('function');
    expect(typeof rawFs.createReadStream).toBe('function');
    expect(rawFs.existsSync(__filename)).toBe(true);
  });
});

/**
 * Electron patches `fs` so a `.asar` file is a folder; copying code must not see that. The patch cannot be
 * run here, so what is pinned is the thing that avoids it: the modules that copy a user's files take `fs`
 * from raw-fs and nowhere else.
 */
describe('the copying code uses the raw file system', () => {
  const read = (rel: string): string => fs.readFileSync(path.resolve(__dirname, '../..', rel), 'utf8');

  it.each([
    'src/main/explorer-transfer.ts',
    'src/main/explorer-download.ts',
    'src/main/explorer-drag-out.ts',
    'src/main/ssh-explorer.ts',
  ])('%s imports fs from raw-fs, not from fs', (file) => {
    const source = read(file);
    expect(source).toContain("from './raw-fs'");
    expect(source).not.toMatch(/from 'fs'|from "fs"|require\('fs'\)/);
  });
});

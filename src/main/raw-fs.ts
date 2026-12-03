/**
 * raw-fs.ts — the file system as it is, for the code that copies a user's files.
 *
 * Electron patches Node's `fs` in the main process so that a path ending in `.asar` is read as a
 * folder: `lstat` says directory, `readdir` lists the archive's virtual contents, and a malformed
 * archive throws "Invalid package". That is right for loading an app and wrong for copying a file,
 * where a dropped `app.asar` (or a folder holding one) would be walked INTO and its contents
 * written out as a folder. `original-fs` is Electron's unpatched module; outside Electron it does
 * not exist and plain `fs` is already the raw one.
 */

import type * as FsModule from 'fs';

export type { Stats } from 'fs';
export type FileHandle = import('fs/promises').FileHandle;

function load(): typeof FsModule {
  try {
    return require('original-fs') as typeof FsModule;
  } catch {
    return require('fs') as typeof FsModule;
  }
}

export const rawFs: typeof FsModule = load();

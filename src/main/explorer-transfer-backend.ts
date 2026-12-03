/**
 * explorer-transfer-backend.ts — what the copy engine (explorer-transfer.ts) needs of a place
 * it copies INTO, so one engine serves a Windows folder, a WSL folder and an ssh workspace.
 *
 * Every folder is named by a RELATIVE path under the explorer's root, the same way every other
 * explorer call names one; a backend turns that into its own jailed path and nothing it is given
 * is ever an absolute path of the destination.
 */

import type { ExplorerListError } from '../shared/types';

/** What a folder already holds, by name. `other` is a link or anything that is neither file nor folder. */
export type ExistingKind = 'file' | 'dir' | 'other';

/** A put that stopped for a reason that is not an error. */
export type PutResult = { ok: true } | { skipped: true } | { cancelled: true } | ExplorerListError;

export interface PutOptions {
  /** Absolute path of the local file, from the user's drop; main-side only, never the destination. */
  srcPath: string;
  /** The folder to put it in, relative to the explorer root. */
  dirRel: string;
  /** The name it gets there. Already checked by the engine; the backend checks again. */
  name: string;
  /** True only once the user answered Replace for this name. */
  replace: boolean;
  signal: AbortSignal;
  /** Called with the bytes of each piece as it is written, so progress follows the wire. */
  onBytes: (bytes: number) => void;
  /**
   * The name turned out to exist at the moment of putting (it appeared since the folder was
   * listed, or the listing was cut short). Answers with the name and mode to finish under, or null
   * to skip. Called only for a put that was not a replace.
   */
  clash: (name: string) => Promise<{ name: string; replace: boolean } | null>;
}

export interface TransferBackend {
  /** Whether a source's base name may be created here at all (device names, separators, length). */
  isNameAllowed(name: string): boolean;
  /** What the folder holds, or `not_found` when it does not exist yet. */
  list(dirRel: string): Promise<Map<string, ExistingKind> | ExplorerListError>;
  /** Make a folder inside `parentRel`; one that exists already is fine, a file by that name is a conflict. */
  mkdir(parentRel: string, name: string): Promise<{ ok: true } | ExplorerListError>;
  put(options: PutOptions): Promise<PutResult>;
  /** Something was written under this root: let caches that describe it (git views) start over. */
  changed(): void;
}

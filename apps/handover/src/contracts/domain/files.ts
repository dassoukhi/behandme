import { InvalidInputError } from "@lib/kernel";
import type { Category } from "./contract.js";

// Files kept with an envelope: encrypted on the owner's phone and sent in parts. The server knows how many there are and
// their padded, encrypted size; never their name, type or content (the app's docs/crypto-protocol.md, "Files").

const KIB = 1024;
export const MIB = 1024 * KIB;

/** Every part of a file is this long once encrypted, except the last, which holds the rest. */
export const FILE_PART_BYTES = 4 * MIB;
/** Files per envelope. */
export const MAX_FILES = 10;
/** 25 MiB a file and 100 MiB an envelope, plus what encrypting each part adds (29 bytes). */
export const MAX_FILE_BYTES = 25 * MIB + KIB;
export const MAX_ENVELOPE_FILES_BYTES = 100 * MIB + 10 * KIB;
/** A part is at least its format byte, nonce, tag, and one byte. */
const MIN_FILE_BYTES = 30;
/** A file reserved but never sealed is erased after a day. */
export const ABANDONED_FILE_MS = 24 * 60 * 60 * 1000;

/** The only category that holds files. */
export const FILES_CATEGORY: Category = "memories";

export interface EnvelopeFile {
  id: string;
  contractId: string;
  ownerId: string;
  /** Encrypted bytes, every part together. */
  size: number;
  parts: number;
  /** The parts received so far. */
  uploadedParts: number[];
  attached: boolean;
  deleted: boolean;
}

export const partCount = (size: number): number =>
  Math.ceil(size / FILE_PART_BYTES);

/** Exact length of part `n` (1 to the file's number of parts). */
export function partBytes(file: { size: number; parts: number }, n: number) {
  return n < file.parts
    ? FILE_PART_BYTES
    : file.size - (file.parts - 1) * FILE_PART_BYTES;
}

/** Where a part is kept. The envelope's id is not in it: the bucket alone links no file to anyone. */
export const partKey = (fileId: string, n: number): string => `${fileId}/${n}`;

export function partKeys(file: { id: string; parts: number }): string[] {
  return Array.from({ length: file.parts }, (_, i) => partKey(file.id, i + 1));
}

/** The sizes of the files one sealing adds, or of all those it lists. */
export function assertFileSizes(sizes: number[]): void {
  if (sizes.length > MAX_FILES) {
    throw new InvalidInputError(`An envelope holds at most ${MAX_FILES} files`);
  }
  for (const size of sizes) {
    if (
      !Number.isInteger(size) ||
      size < MIN_FILE_BYTES ||
      size > MAX_FILE_BYTES
    ) {
      throw new InvalidInputError("A file is at most 25 MB");
    }
  }
  if (sizes.reduce((sum, size) => sum + size, 0) > MAX_ENVELOPE_FILES_BYTES) {
    throw new InvalidInputError("An envelope holds at most 100 MB of files");
  }
}

export function assertHoldsFiles(category: Category): void {
  if (category !== FILES_CATEGORY) {
    throw new InvalidInputError(
      `Only a ${FILES_CATEGORY} contract holds files`,
    );
  }
}

export const isComplete = (file: EnvelopeFile): boolean =>
  file.uploadedParts.length === file.parts;

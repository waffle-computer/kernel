/**
 * Where the tables are, as enums: Bun puts their numbers into the code, while an imported `const` stays a variable.
 * The layout files are the source, and `sameAsLayout` compares with them.
 */
import { INLINE_NAME_WORDS, LOCK_OWNER, LOCK_WAITERS, LONGEST_NAME, NAME_LENGTH, OVERFLOW_WORDS, PAGE, PAGE_WORDS } from "../../files/src/shared/layout.ts"
import { ROOT_INO } from "../../files/src/store.ts"
import { FD_CLOEXEC, FD_FILE, FILE_ACCESS, FILE_BASE, FILE_FLAGS, FILE_PATH_ONLY, MAX_FDS, MAX_FILES, PROC_BASE } from "../kernel/layout.ts"
import { STORE_BASE, storeLayout } from "../kernel/memory.ts"

/** In words of the whole memory. */
export enum At {
  PROCS = 64,
  FILES = 12352,
  HEAD = 3055616,
  LOG = 3057984,
  BUCKETS = 3074368,
  INODES = 3082560,
  DENTRIES = 3213632,
  HANDLES = 3344704,
}
export enum Of {
  BUCKET_MASK = 8191,
  INODES = 4096,
  DENTRIES = 8192,
  HANDLES = 1024,
  FILES = 1024,
  FDS = 64,
  ROOT = 1,
  PAGE = 4096,
  PAGE_WORDS = 1024,
  INLINE_NAME_WORDS = 7,
  OVERFLOW_WORDS = 14,
  NAME_LENGTH = 0xffff,
  LONGEST_NAME = 255,
  LOCK_WAITERS = 0x40000000,
  LOCK_OWNER = 0x3fffffff,
  FD_FILE = 0xffff,
  FD_CLOEXEC = 0x10000,
  FILE_ACCESS = 8,
  FILE_FLAGS = 0xff,
  FILE_PATH_ONLY = 0x1000,
}

export function sameAsLayout(): void {
  const at = storeLayout()
  const pairs: readonly (readonly [number, number])[] = [
    [At.PROCS, PROC_BASE], [At.FILES, FILE_BASE], [At.HEAD, STORE_BASE], [At.LOG, STORE_BASE + at.undo], [At.BUCKETS, STORE_BASE + at.buckets],
    [At.INODES, STORE_BASE + at.inode], [At.DENTRIES, STORE_BASE + at.dentry], [At.HANDLES, STORE_BASE + at.handle],
    [Of.BUCKET_MASK, at.bucketMask], [Of.INODES, at.inodes], [Of.DENTRIES, at.dentries], [Of.HANDLES, at.handles], [Of.FILES, MAX_FILES], [Of.FDS, MAX_FDS], [Of.ROOT, ROOT_INO],
    [Of.PAGE, PAGE], [Of.PAGE_WORDS, PAGE_WORDS], [Of.INLINE_NAME_WORDS, INLINE_NAME_WORDS], [Of.OVERFLOW_WORDS, OVERFLOW_WORDS], [Of.NAME_LENGTH, NAME_LENGTH],
    [Of.LONGEST_NAME, LONGEST_NAME], [Of.LOCK_WAITERS, LOCK_WAITERS], [Of.LOCK_OWNER, LOCK_OWNER], [Of.FD_FILE, FD_FILE], [Of.FD_CLOEXEC, FD_CLOEXEC],
    [Of.FILE_ACCESS, FILE_ACCESS], [Of.FILE_FLAGS, FILE_FLAGS], [Of.FILE_PATH_ONLY, FILE_PATH_ONLY],
  ]
  const wrong = pairs.findIndex(([here, there]) => here !== there)
  if (wrong >= 0) throw new Error(`place ${wrong} in core/at.ts is not ${pairs[wrong]![1]} any more`)
}

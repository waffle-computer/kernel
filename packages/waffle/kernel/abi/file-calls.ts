export const FOLLOW = 1

export const STAT_BYTES = 96

export const MASK_BYTES = 8

/** `signal_mask` was called by libc itself, which does not want handlers to run in it. */
export const NO_DISPATCH = 0x100

export enum DupFlag {
  CLOEXEC = 1,
  /** `target` itself, as `dup2`. Otherwise the first free one from there on. */
  EXACT = 2,
}

/** Bits of the word that says which fields of the longer record hold something. */
export enum StatHas {
  MODE = 1,
  OWNER = 2,
  BLOCKS = 4,
  FIFO = 8,
  RDEV = 16,
}
/** The devices, and what `stat` says of files that are in no volume. */
export enum Device {
  NULL = 0x103,
  ZERO = 0x105,
  FULL = 0x107,
  RANDOM = 0x108,
  URANDOM = 0x109,
  TTY = 0x500,
}

/** What `st_dev` says. Numbers of files and of pipes have nothing to do with each other, and programs compare them. */
export enum FileSystem {
  PIPES = 1,
  TERMINALS = 2,
  /** Sockets and whatever else has no file. */
  OTHERS = 3,
  /** The first volume of the store. The other volumes follow it. */
  FILES = 4,
}

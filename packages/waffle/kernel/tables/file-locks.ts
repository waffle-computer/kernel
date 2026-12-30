/** Whose a lock is. The first kind knows only the others of its kind, and the other two know each other. */
export enum LockKind {
  FLOCK = 1,
  PROCESS = 2,
  FILE = 3,
}

/** As in `struct flock` of the C library. */
export enum LockMode {
  READ = 0,
  WRITE = 1,
  NONE = 2,
}

export enum LockErrno {
  AGAIN = 6,
  DEADLK = 16,
  NOLCK = 46,
}

/** The last byte of a range without an end. */
export const NO_END = Number.MAX_SAFE_INTEGER

export interface LockRequest {
  readonly kind: LockKind
  readonly inode: number
  readonly mode: LockMode
  readonly start: number
  readonly end: number
}

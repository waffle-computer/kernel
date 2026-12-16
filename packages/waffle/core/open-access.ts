import { objectFreeze } from "../proc/intrinsics/core.ts"
/**
 * How an open file description may be used; `search` opens a directory for traversal only, and
 * `path` names an inode of any kind without opening it (Linux `O_PATH`).
 */
export const OpenAccess = objectFreeze({
  READ: "read",
  WRITE: "write",
  READWRITE: "readwrite",
  SEARCH: "search",
  PATH: "path",
} as const)

export type OpenAccessValue = (typeof OpenAccess)[keyof typeof OpenAccess]

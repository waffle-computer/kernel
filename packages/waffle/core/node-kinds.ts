import { objectFreeze } from "../proc/intrinsics/core.js"
/** The kind names shared by inodes, stat results and open resources, plus the stream kinds a
 * descriptor can hold that have no inode. */
export const NodeKinds = objectFreeze({
  FILE: "file",
  DIRECTORY: "directory",
  SYMLINK: "symlink",
  SOCKET: "socket",
  FIFO: "fifo",
  DEVICE: "device",
  PIPE: "pipe",
  TERMINAL: "terminal",
  /** A path-only descriptor (`O_PATH`): it names an inode of any kind and opens none. */
  PATH: "path",
} as const)

/** What a path-only descriptor names, as far as the operations it allows care. */
export const PathTarget = objectFreeze({
  /** A directory: the descriptor serves as a `*at` directory and for `fchdir`. */
  DIRECTORY: NodeKinds.DIRECTORY,
  /** A symbolic link opened without following: `readlinkat(fd, "")` reads it. */
  SYMLINK: NodeKinds.SYMLINK,
  /** Any other inode. */
  OTHER: "other",
} as const)
export type PathTargetValue = (typeof PathTarget)[keyof typeof PathTarget]

/**
 * The resource a filesystem descriptor token names across spawn, exec and fork: an open file, an
 * open directory, or a path-only description. Listed in wire order.
 */
export const FILESYSTEM_RESOURCES = objectFreeze([
  NodeKinds.FILE,
  NodeKinds.DIRECTORY,
  NodeKinds.PATH,
] as const)
export type FilesystemResource = (typeof FILESYSTEM_RESOURCES)[number]

export function isFilesystemResource(value: unknown): value is FilesystemResource {
  return value === NodeKinds.FILE || value === NodeKinds.DIRECTORY || value === NodeKinds.PATH
}

/** Whether a descriptor of `resource` keeps inheriting rights to grant to what it opens. */
export function keepsInheritingRights(resource: string): boolean {
  return resource === NodeKinds.DIRECTORY || resource === NodeKinds.PATH
}

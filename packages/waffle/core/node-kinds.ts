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

/**
 * The kind of inode a path-only descriptor names, as the kernel reports it. It decides the
 * descriptor's filetype and which operations it serves: a directory serves as a `*at` directory
 * and for `fchdir`, and a symbolic link opened without following is what `readlinkat(fd, "")`
 * reads.
 */
export const PathTarget = objectFreeze({
  FILE: NodeKinds.FILE,
  DIRECTORY: NodeKinds.DIRECTORY,
  SYMLINK: NodeKinds.SYMLINK,
  SOCKET: NodeKinds.SOCKET,
  FIFO: NodeKinds.FIFO,
  DEVICE: NodeKinds.DEVICE,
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

import { objectFreeze } from "../../proc/intrinsics/core.js"

// Kept apart from ofd.ts so page code can name drop kinds without loading the kernel tables.
/** Which kind of backing an open file description holds. */
export const OfdResourceKind = objectFreeze({
  VFS: "vfs",
  PIPE_END: "pipe-end",
  SOCKET_END: "socket-end",
  TTY: "tty",
  DEVICE: "device",
  EVENTFD: "eventfd",
  TIMERFD: "timerfd",
  SIGNALFD: "signalfd",
  EPOLL: "epoll",
  /** A path-only description (`O_PATH`): a retained inode that serves no data. */
  PATH: "path",
} as const)

export type KernelEventResourceKind =
  | typeof OfdResourceKind.EVENTFD
  | typeof OfdResourceKind.TIMERFD
  | typeof OfdResourceKind.SIGNALFD
  | typeof OfdResourceKind.EPOLL

/** True iff `resource` is a kernel-owned event FD (`eventfd`, `timerfd`, `signalfd`, `epoll`). */
export function isKernelEventResource<T extends { readonly kind: string }>(
  resource: T,
): resource is Extract<T, { readonly kind: KernelEventResourceKind }> {
  return (
    resource.kind === OfdResourceKind.EVENTFD ||
    resource.kind === OfdResourceKind.TIMERFD ||
    resource.kind === OfdResourceKind.SIGNALFD ||
    resource.kind === OfdResourceKind.EPOLL
  )
}

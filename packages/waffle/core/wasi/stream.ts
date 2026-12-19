// What a pipe end, terminal, device or socket offers the calls that read, write and poll it.
import type { FileHandle, FileStat, KernelEndpoint } from "../filesystem.js"
import type { StreamReceive } from "../sock-flags.js"
import type { SyntheticFileName } from "../synthetic-files.ts"

export interface Readiness {
  readable: boolean
  writable: boolean
  hangup: boolean
  /**
   * Bytes a read would return now. A pipe stream must set it while readable: `poll_oneoff`
   * reports a hung-up pipe with `nbytes` 0 as drained (`POLLHUP` without `POLLIN`).
   * See docs/host-abi.md#poll-state.
   */
  nbytes?: number
  error?: number
  /**
   * The stream's whole state as Linux's poll(2) reports it, in `PollEvent` bits, for a stream
   * whose state the other fields cannot say, such as a pseudoterminal end. Without it
   * `poll_oneoff` derives the state from them (core/wasi/poll-state.ts).
   */
  poll?: number
}

/** A synthetic regular file as one open description reads it. */
export interface VirtualFileState {
  readonly ino: number
  /** The table entry (core/synthetic-files.ts) and the text this description serves. */
  readonly file: SyntheticFileName
  readonly text: string
  readonly data: Uint8Array
  offset: number
}

/** Runs the rest of a transfer, sleeps included, while something keeps its stream open. */
export type HoldWhile = (wait: () => number) => number

/** Pipe and terminal services supply I/O and level-triggered readiness, never guest pointers.
 * I/O returns a byte count or negative WASI errno. Preview1 adapters may block inside read/write.
 */
export interface Stream {
  kind: "pipe" | "terminal" | "device" | "socket"
  device?: "null" | "synthetic-file"
  /** Present on read-only synthetic regular files backed by a Stream (such as `/etc/hosts`). */
  readonly virtualFile?: VirtualFileState
  /** Supported fdflags share open-description state across duplication and endpoint transfer. */
  fdflags?: number
  /**
   * The stream ends when its descriptor's slot goes, also while a call uses it: a pipe end or a
   * terminal endpoint of this image, whose transfers do not tell the kernel about themselves.
   */
  readonly endsWithSlot?: boolean
  /** A call that sleeps for long does so inside `held`, which keeps the stream open meanwhile. */
  read(chunks: readonly Uint8Array[], held?: HoldWhile): number
  write(chunks: readonly Uint8Array[], held?: HoldWhile): number
  /**
   * A first attempt that moves every byte or none, or fails. `undefined` moved nothing because the
   * write may go in parts, so its caller keeps the stream open first.
   */
  writeWhole?(chunks: readonly Uint8Array[]): number | undefined
  /**
   * What a blocking read returns at once, or `-EAGAIN` when it has to wait. Only for a stream whose
   * blocking read can wait although `tryRead` has bytes, as a terminal's does for `VMIN`.
   */
  readReady?(chunks: readonly Uint8Array[]): number
  /** Explicit immediate operations for async guests; never fall back to blocking preview1 I/O. */
  tryRead?(chunks: readonly Uint8Array[]): number
  tryWrite?(chunks: readonly Uint8Array[]): number
  readiness(): Readiness
  /** `FIONREAD` on either end of a pipe: the bytes nobody has read yet, or a negative WASI errno. */
  unreadBytes?(): number
  /** Optional cleanup hook called when a poll loop finishes observing this stream. */
  unwatchReadiness?(): void
  /** Shared sequence incremented and notified after readiness changes. */
  readonly notification?: Int32Array
  /** Direct-socket `NET_WORD_POLL_NOTIFY` sequence word (sampled before probes on `park`). */
  readonly pollNotify?: Int32Array
  /** Lock-free local pending check run after sampling `park` (e.g. `signalfd` with main-claim guard, TTY). */
  hasLocalPending?(): boolean
  /** Optional shared wake registration for poll loops waiting on a different word (e.g. directory wake or thread park). */
  registerWake?(wake: Int32Array): (() => void) | void
  /** `sock_recv` with WASI riflags: the bytes copied and truncation, or a negative errno. */
  recv?(chunks: readonly Uint8Array[], riflags: number): StreamReceive | number
  shutdown?(how: number): number
  /** Listener-only operation. Returns a new owned socket or negative WASI errno. */
  accept?(flags: number): Stream | number
  /** WASI filetype of a socket stream; `SOCKET_STREAM` when absent. */
  filetype?(): number
  /** Optional live metadata for character-device streams (matches devfs stat). */
  stat?(): FileStat
  /** Optional best-effort controlling-terminal acquisition after descriptor install succeeds. */
  acquireControllingTty?(): void
  /** Optional local teardown when exiting fork child mode after owner-side hold release. */
  discardForkChild?(): void
  close?(): void
  /** Present on kernel-backed streams (such as sockets) owned by the fs-kernel slot table. */
  readonly kernelHandle?: FileHandle
  /** A FIFO end: its status flags and `fstat` are its kernel description's (`kernelHandle`). */
  readonly fifo?: boolean
  /** Preview 1 launch sockets return documented `EPIPE` rather than raising `SIGPIPE`. */
  readonly suppressSigpipe?: boolean
  /** Return a per-binding view bound to `handle` while sharing the underlying stream transport. */
  withHandle?(handle: FileHandle): Stream
  /** A process gets independent capabilities; dup within one process keeps its description. */
  forProcess?(pid: number): Stream
  /** Freeze shared I/O before releasing references or requesting physical termination. */
  revoke?(): void
  /** The kernel slot this stream is installed as; a host-backed device when absent. */
  readonly kernelEndpoint?: KernelEndpoint
}

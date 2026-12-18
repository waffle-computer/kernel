import { allocateSharedControl } from "../memory/allocator.ts"
import {
  atomicsCompareExchange,
  atomicsLoad,
  atomicsStore,
  Int32ArrayConstructor,
  reflectApply,
} from "../proc/intrinsics/core.ts"
import type { Resource } from "./descriptors.js"
import type { FileHandle, FileStat, FileSystem, KernelEndpoint } from "./filesystem.js"
import type { VfsIdentity as FilesystemIdentity } from "../vfs/runtime-bridge.js"
import { NodeKinds } from "./node-kinds.js"
import type { StreamReceive } from "./sock-flags.js"
import type { SyntheticFileName } from "./synthetic-files.ts"
import { ErrorConstructor, objectFreeze } from "../proc/intrinsics/core.js"

const atomicsOr = Atomics.or
const bigintConstructor = BigInt
const numberConstructor = Number
const BigUint64ArrayConstructor = BigUint64Array
const WeakMapConstructor = WeakMap
const weakMapGet = WeakMap.prototype.get
const weakMapSet = WeakMap.prototype.set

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
  /** A call that sleeps for long does so inside `held`, which keeps the stream open meanwhile. */
  read(chunks: readonly Uint8Array[], held?: HoldWhile): number
  write(chunks: readonly Uint8Array[], held?: HoldWhile): number
  /** Explicit immediate operations for async guests; never fall back to blocking preview1 I/O. */
  tryRead?(chunks: readonly Uint8Array[]): number
  tryWrite?(chunks: readonly Uint8Array[]): number
  readiness(): Readiness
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

type FileResource = Extract<Resource, { kind: "file" }>
type DirectoryResource = Extract<Resource, { kind: "directory" }>
type LockableResource = FileResource | DirectoryResource

interface LocalOfd {
  readonly id: string
  readonly originOwner: number
  readonly originSeq: number
  locked: boolean
}
interface SharedOfdCells {
  readonly buffer: SharedArrayBuffer
  readonly cells: Int32Array<SharedArrayBuffer>
  readonly idPair: BigUint64Array<SharedArrayBuffer>
  readonly identity: FilesystemIdentity
}

const OFD_FLAG_LOCKED = 1
const OFD_FLAG_ORIGIN_CLOSED = 2

/** Int32 word indexes of one shared open-file-description cell buffer. */
const OfdCell = objectFreeze({
  /** In-flight lock operations. */
  IN_FLIGHT: 6,
  /** `OFD_FLAG_*` bits. */
  FLAGS: 7,
} as const)
const OFD_IN_FLIGHT_NONE = 0
const OFD_ID_PAIR_UNSET = 0n
const OFD_ID_PAIR_INDEX = 0

const sharedOfds = new WeakMapConstructor<LockableResource, SharedOfdCells>()
const localOfds = new WeakMapConstructor<LockableResource, LocalOfd>()
let nextLocalOfdSeq = 1

function getSharedOfd(resource: LockableResource): SharedOfdCells | undefined {
  return reflectApply(weakMapGet, sharedOfds, [resource]) as SharedOfdCells | undefined
}

function getLocalOfd(resource: LockableResource): LocalOfd | undefined {
  return reflectApply(weakMapGet, localOfds, [resource]) as LocalOfd | undefined
}

function formatOfdId(owner: number, seq: number): string {
  return `${owner}:${seq}`
}

function packOfdPair(owner: number, seq: number): bigint {
  return (bigintConstructor(seq >>> 0) << 32n) | bigintConstructor(owner >>> 0)
}

function unpackOfdPair(packed: bigint): { readonly owner: number; readonly seq: number } | null {
  const seq = numberConstructor((packed >> 32n) & 0xffffffffn)
  if (seq === 0) return null
  return { owner: numberConstructor(packed & 0xffffffffn), seq }
}

function initOfdCells(
  buffer: SharedArrayBuffer,
  resource: LockableResource,
  identity: FilesystemIdentity,
): { cells: Int32Array<SharedArrayBuffer>; idPair: BigUint64Array<SharedArrayBuffer> } {
  const cells = new Int32ArrayConstructor(buffer)
  const idPair = new BigUint64ArrayConstructor(buffer, 16, 1)
  const local = getLocalOfd(resource)
  const originOwner = local ? local.originOwner || identity.owner : identity.owner
  const originSeq = local ? local.originSeq : nextLocalOfdSeq++
  atomicsStore(idPair, OFD_ID_PAIR_INDEX, packOfdPair(originOwner, originSeq))
  atomicsStore(cells, OfdCell.IN_FLIGHT, OFD_IN_FLIGHT_NONE)
  if (local?.locked) atomicsStore(cells, OfdCell.FLAGS, OFD_FLAG_LOCKED)
  return { cells, idPair }
}

function sharedOfdId(shared: SharedOfdCells, sessionOwner: number): string {
  const existing = unpackOfdPair(atomicsLoad(shared.idPair, OFD_ID_PAIR_INDEX))
  if (existing) return formatOfdId(existing.owner, existing.seq)
  const owner = sessionOwner || shared.identity.owner
  const seq = nextLocalOfdSeq++
  const packed = packOfdPair(owner, seq)
  const prev = atomicsCompareExchange(shared.idPair, OFD_ID_PAIR_INDEX, OFD_ID_PAIR_UNSET, packed)
  const winner = unpackOfdPair(prev === OFD_ID_PAIR_UNSET ? packed : prev)!
  return formatOfdId(winner.owner, winner.seq)
}

/** Return (and lazily assign) the open-file-description lock ID for a file or directory resource. */
export function resourceOfdId(resource: LockableResource, sessionOwner = 0): string {
  const shared = getSharedOfd(resource)
  if (shared) return sharedOfdId(shared, sessionOwner)
  let local = getLocalOfd(resource)
  if (!local) {
    const seq = nextLocalOfdSeq++
    local = {
      id: formatOfdId(sessionOwner, seq),
      originOwner: sessionOwner,
      originSeq: seq,
      locked: false,
    }
    reflectApply(weakMapSet, localOfds, [resource, local])
  }
  return local.id
}

export function markResourceOfdLocked(resource: LockableResource, sessionOwner = 0): string {
  const id = resourceOfdId(resource, sessionOwner)
  const shared = getSharedOfd(resource)
  if (shared) {
    atomicsOr(shared.cells, OfdCell.FLAGS, OFD_FLAG_LOCKED)
    return id
  }
  const local = getLocalOfd(resource)
  if (local) local.locked = true
  return id
}

function markOriginOfdClosed(resource: LockableResource): void {
  const shared = getSharedOfd(resource)
  if (shared) atomicsOr(shared.cells, OfdCell.FLAGS, OFD_FLAG_ORIGIN_CLOSED)
}

function resourceOfdLockState(
  resource: LockableResource,
): { readonly id: string; readonly shared: boolean; readonly inFlight: boolean } | undefined {
  const shared = getSharedOfd(resource)
  if (shared) {
    if ((atomicsLoad(shared.cells, OfdCell.FLAGS) & OFD_FLAG_LOCKED) === 0) return undefined
    const pair = unpackOfdPair(atomicsLoad(shared.idPair, OFD_ID_PAIR_INDEX))
    if (!pair) return undefined
    return {
      id: formatOfdId(pair.owner, pair.seq),
      shared: true,
      inFlight: atomicsLoad(shared.cells, OfdCell.IN_FLIGHT) > OFD_IN_FLIGHT_NONE,
    }
  }
  const local = getLocalOfd(resource)
  if (!local || !local.locked) return undefined
  return { id: local.id, shared: false, inFlight: false }
}

/** Teardown helper shared by Wasi and fd-reopen for originating file/directory descriptions. */
export function releaseOriginOfd(fs: FileSystem, resource: LockableResource): void {
  markOriginOfdClosed(resource)
  const lock = resourceOfdLockState(resource)
  if (lock) fs.locks?.releaseOfd(resource.handle, lock.id, lock.inFlight)
  fs.release(resource.handle)
}

/** Promote a directory description so inherited copies share one OFD identity and lock lifetime. */
export function shareDirectoryOfd(
  resource: DirectoryResource,
  identity: FilesystemIdentity,
  buffer?: SharedArrayBuffer,
): SharedArrayBuffer {
  const existing = getSharedOfd(resource)
  if (existing) return existing.buffer
  const shared = buffer ?? allocateSharedControl(32)
  const { cells, idPair } = buffer
    ? {
        cells: new Int32ArrayConstructor(shared),
        idPair: new BigUint64ArrayConstructor(shared, 16, 1),
      }
    : initOfdCells(shared, resource, identity)
  reflectApply(weakMapSet, sharedOfds, [resource, { buffer: shared, cells, idPair, identity }])
  return shared
}

export function describeResource(resource: Resource, release?: () => void): OpenDescription {
  return new OpenDescription(
    resource,
    release ??
      (resource.kind === NodeKinds.FILE ||
      resource.kind === NodeKinds.DIRECTORY ||
      resource.kind === NodeKinds.PATH
        ? undefined
        : () => resource.close?.()),
  )
}

/** POSIX open description: offset, flags and lifetime shared by all descriptor references. */
export class OpenDescription {
  private count = 0
  get references(): number {
    return this.count
  }
  private released = false
  constructor(
    public readonly resource: Resource,
    private readonly release?: () => void,
  ) {}
  retain(): void {
    if (this.released) throw new ErrorConstructor("open description is closed")
    this.count++
  }
  drop(): void {
    if (this.count === 0) throw new ErrorConstructor("open description has no references")
    if (--this.count === 0) {
      this.released = true
      this.release?.()
    }
  }
}

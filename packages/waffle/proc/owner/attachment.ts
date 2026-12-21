import {
  CellKind,
  type CellPublisher,
  type DescriptionCell,
} from "../../core/relay/description-cell.js"
import { DIRECTORY_OFD_BYTES } from "../../core/open-file.js"
import { allocateSharedControl } from "../../memory/allocator.js"
import {
  arrayAppend,
  atomicsStore,
  cryptoRandomUUID,
  Int32ArrayConstructor,
  isSharedArrayBuffer,
  sharedArrayBufferByteLength,
  objectGetOwnPropertyDescriptor,
  objectGetPrototypeOf,
  objectHasOwn,
  objectFreeze,
  objectKeys,
  SetConstructor,
  setAdd,
  setHas,
  stringIsWellFormed,
  WeakMapConstructor,
  weakMapGet,
  weakMapHas,
  weakMapSet,
} from "../intrinsics.ts"
import type { PipeDirection } from "../../core/slot-kind.js"
import type { PipeEndpoint, PipeEndpointHandle, PipeReservation } from "../pipes.js"
import type { TtyRole } from "../tty/table.js"
import { ProcessErrno, ProcessError } from "../types.js"
import { NodeKinds, type FilesystemResource } from "../../core/node-kinds.js"
import { SyntheticKind } from "../../core/synthetic-names.js"
import { ResourceKind } from "./resource-kind.js"
import type { SyntheticFileName } from "../../core/synthetic-files.js"

/** A worker's transfer token for an open synthetic `/etc` file: the file, the text it serves,
 * and the description's shared offset. */
export interface SyntheticFileToken {
  readonly kind: typeof ResourceKind.SYNTHETIC_FILE
  readonly file: SyntheticFileName
  readonly text: string
  readonly fdflags: number
  readonly offset: SharedArrayBuffer
}

/**
 * A spawn's descriptors split in two. The request names each one as plain data, so it holds no
 * shared memory and the owner can check it; the shared cells a child's description needs and
 * the executor's launch data travel to the page as the request's launch attachment, on the
 * image's own attachment port. The page joins the two at receipt.
 */

/** A pipe end as a spawn names it: the parent's process-level hold of one ring. */
export interface WirePipe {
  readonly pipeId: string
  readonly mode: PipeDirection
  readonly slot: number
  readonly incarnation: number
  /** Stable open-description id carried across spawn so the child reuses the exact pipe OFD. */
  readonly descriptionId?: string
}

/** Why an exact-spawn descriptor slot cannot be transferred to the child if it survives. */
export const UntransferableReason = objectFreeze({
  SOCKET: "socket",
  DROPPED: "dropped",
} as const)
export type UntransferableReason = (typeof UntransferableReason)[keyof typeof UntransferableReason]

export type WireResource =
  | {
      readonly kind: typeof ResourceKind.VFS
      readonly resource: FilesystemResource
      readonly kernelFd: number
      readonly slotIncarnation?: number
    }
  | {
      readonly kind: typeof ResourceKind.SOCKET
      readonly kernelFd: number
      readonly slotIncarnation?: number
    }
  /** A kernel-backed endpoint by its slot, such as a pipe end another lane holds the ring of. */
  | {
      readonly kind: typeof ResourceKind.ENDPOINT
      readonly kernelFd: number
      readonly slotIncarnation?: number
    }
  | ({ readonly kind: typeof ResourceKind.PIPE } & WirePipe)
  | {
      readonly kind: typeof ResourceKind.TTY
      readonly slot: number
      readonly generation: number
      readonly endpointId: number
      readonly role: TtyRole
      readonly viaCtty?: boolean
      readonly hostTerminalSlave?: boolean
    }
  /** A synthetic `/etc` file by its table entry: the owner regenerates the text from the root. */
  | {
      readonly kind: typeof ResourceKind.SYNTHETIC_FILE
      readonly file: SyntheticFileName
      readonly fdflags: number
    }
  /** A description with no shared state, such as a terminal or the null device. */
  | { readonly kind: typeof ResourceKind.PLAIN; readonly token: unknown }
  /** A cloneable opaque token carried in the request's launch attachment. */
  | { readonly kind: typeof ResourceKind.PLAIN_ATTACHED }
  /** A placeholder for a slot kept only through ordered file actions (never transferred). */
  | { readonly kind: typeof ResourceKind.UNTRANSFERABLE; readonly reason: UntransferableReason }

/** Shared offset cell reference carried for a sibling-opened synthetic file in a fork snapshot. */
export interface StagedCellRef {
  readonly id: string
  readonly installer: number
}

/** A wire resource after the owner's turn: the child's reservations and cloned kernel fds. */
export type CommittedResource =
  | {
      readonly kind: typeof ResourceKind.VFS
      readonly resource: FilesystemResource
      readonly kernelFd: number
    }
  | { readonly kind: typeof ResourceKind.SOCKET; readonly kernelFd: number }
  | { readonly kind: typeof ResourceKind.ENDPOINT; readonly kernelFd: number }
  | {
      readonly kind: typeof ResourceKind.VFS_STAGED
      readonly resource:
        | FilesystemResource
        | typeof ResourceKind.SOCKET
        | typeof ResourceKind.ENDPOINT
      readonly kernelFd: number
      readonly fdflags?: number
      /** Original attachment entry index carrying a shared directory cursor (`ofd`). */
      readonly ofdFrom?: number
    }
  | { readonly kind: typeof ResourceKind.NULL_DEVICE_STAGED; readonly fdflags: number }
  | {
      readonly kind: typeof ResourceKind.SYNTHETIC_FILE_STAGED
      readonly file: SyntheticFileName
      readonly text: string
      readonly fdflags: number
      /** Shared offset cell published by the opening lane; absent allocates a fresh offset. */
      readonly cursor?: StagedCellRef
    }
  | {
      readonly kind: typeof ResourceKind.TTY_STAGED
      readonly transferId: number
      readonly slot: number
      readonly generation: number
      readonly endpointId: number
      readonly role: TtyRole
      readonly viaCtty?: boolean
      readonly fdflags: number
      /** Shared fdflags cell published by the opening lane; absent allocates a fresh cell. */
      readonly flags?: StagedCellRef
    }
  | {
      readonly kind: typeof ResourceKind.RUNTIME_TERMINAL_STAGED
      readonly target: HostTerminalTarget
      readonly pipe?: true
    }
  | {
      readonly kind: typeof ResourceKind.PIPE
      readonly reservation: PipeReservation
      readonly descriptionId?: string
    }
  | {
      readonly kind: typeof ResourceKind.TTY
      readonly transferId: number
      readonly slot: number
      readonly generation: number
      readonly endpointId: number
      readonly role: TtyRole
      readonly viaCtty?: boolean
    }
  | {
      readonly kind: typeof ResourceKind.SYNTHETIC_FILE
      readonly file: SyntheticFileName
      readonly text: string
      readonly fdflags: number
    }
  | { readonly kind: typeof ResourceKind.PLAIN; readonly token: unknown }
  | { readonly kind: typeof ResourceKind.PLAIN_ATTACHED }
  | { readonly kind: typeof ResourceKind.UNTRANSFERABLE; readonly reason: UntransferableReason }
  /** Original resource slot dropped by close-on-exec or file actions; consumes its attachment entry. */
  | { readonly kind: typeof ResourceKind.DROPPED }

/** A resource the child takes as one of its own kernel slots, which the owner clones for it. */
export type KernelSlotResource<R extends { readonly kind: string }> = Extract<
  R,
  {
    readonly kind:
      | typeof ResourceKind.VFS
      | typeof ResourceKind.SOCKET
      | typeof ResourceKind.ENDPOINT
  }
>

/**
 * Whether `resource` travels as a kernel slot the owner clones into the child: a file or
 * directory, a kernel socket, or a kernel-backed endpoint. They share one path through staging.
 */
export function isKernelSlotResource<R extends { readonly kind: string }>(
  resource: R | undefined,
): resource is KernelSlotResource<R> {
  const kind = resource?.kind
  return kind === ResourceKind.VFS || kind === ResourceKind.SOCKET || kind === ResourceKind.ENDPOINT
}

/** The shared part of one description, by the same reference index as the request. */
export type AttachmentEntry =
  | {
      readonly kind: typeof ResourceKind.VFS
      readonly fdflags?: number
      readonly ofd?: SharedArrayBuffer
    }
  | { readonly kind: typeof ResourceKind.PIPE; readonly fdflags: SharedArrayBuffer }
  | { readonly kind: typeof ResourceKind.TTY; readonly fdflags: SharedArrayBuffer }
  | { readonly kind: typeof ResourceKind.SYNTHETIC_FILE; readonly offset: SharedArrayBuffer }
  | { readonly kind: typeof ResourceKind.PLAIN; readonly token: unknown }

export interface SpawnAttachment {
  /** One per request resource; null where the description shares nothing. */
  readonly entries: readonly (AttachmentEntry | null)[]
  /** The executor's launch data, carried to the child unchanged. */
  readonly data?: Record<string, unknown>
}

/** The `type` of each message on an image's attachment port. */
export const AttachmentPortType = objectFreeze({
  ATTACH: "attach",
  WITHDRAWN: "withdrawn",
  PIPE: "pipe",
  CELL: "cell",
  CELL_WITHDRAWN: "cell-withdrawn",
})

interface CellPost {
  readonly cellId: string
  readonly cell: DescriptionCell
}

/** Guest to page, on the image's attachment port, in the order the guest posted them. */
export type AttachmentPortMessage =
  | {
      readonly type: typeof AttachmentPortType.ATTACH
      readonly id: number
      readonly attachment: SpawnAttachment
    }
  | { readonly type: typeof AttachmentPortType.WITHDRAWN; readonly id: number }
  | {
      readonly type: typeof AttachmentPortType.PIPE
      readonly handle: unknown
      readonly flags?: readonly [CellPost, CellPost]
    }
  | {
      readonly type: typeof AttachmentPortType.CELL
      readonly cellId: string
      readonly cell: DescriptionCell
    }
  | { readonly type: typeof AttachmentPortType.CELL_WITHDRAWN; readonly cellId: string }

/** The guest's end of its image's attachment port. */
export class OwnerAttachmentPort {
  constructor(
    private readonly port: { postMessage(message: AttachmentPortMessage): void },
    private readonly announce: () => void,
  ) {}
  postAttach(id: number, attachment: SpawnAttachment): void {
    this.port.postMessage({ type: AttachmentPortType.ATTACH, id, attachment })
  }
  postWithdrawn(id: number): void {
    this.port.postMessage({ type: AttachmentPortType.WITHDRAWN, id })
  }
  /**
   * Post a new pipe's notice, then count it. A stop between the two leaves a posted notice
   * that was never counted, never a count with no notice behind it.
   */
  postPipe(handle: PipeEndpointHandle): void {
    this.port.postMessage({ type: AttachmentPortType.PIPE, handle })
    this.announce()
  }
  /** Only the guest's paired install publishes both words. A command may keep one end locally. */
  postPipePair(reader: PipeEndpoint, writer: PipeEndpoint): void {
    try {
      const read = cryptoRandomUUID()
      const write = cryptoRandomUUID()
      const readFlags = reader.kernelEndpoint.pipeFlags!
      const writeFlags = writer.kernelEndpoint.pipeFlags!
      this.port.postMessage({
        type: AttachmentPortType.PIPE,
        handle: reader.handle(),
        flags: [
          {
            cellId: read,
            cell: {
              kind: CellKind.PIPE_FLAGS,
              buffer: readFlags.buffer,
              ...(readFlags.allocationId !== undefined
                ? { allocationId: readFlags.allocationId }
                : {}),
            },
          },
          {
            cellId: write,
            cell: {
              kind: CellKind.PIPE_FLAGS,
              buffer: writeFlags.buffer,
              ...(writeFlags.allocationId !== undefined
                ? { allocationId: writeFlags.allocationId }
                : {}),
            },
          },
        ],
      })
      readFlags.posted = read
      writeFlags.posted = write
      this.announce()
    } catch (error) {
      reader.close()
      writer.close()
      throw error
    }
  }

  /** Count individual description posts and withdrawals on the same port as pipe notices. */
  readonly cells: CellPublisher = {
    post: (cell) => {
      const cellId = cryptoRandomUUID()
      this.port.postMessage({ type: AttachmentPortType.CELL, cellId, cell })
      this.announce()
      return cellId
    },
    withdraw: (cellId) => {
      this.port.postMessage({ type: AttachmentPortType.CELL_WITHDRAWN, cellId })
      this.announce()
    },
  }
}

/** A pure function of the request, so the producer and the owner agree on it. */
export function requestNeedsAttachment(request: {
  readonly resources: readonly unknown[]
  readonly launchData?: boolean
}): boolean {
  if (request.launchData === true) return true
  for (let index = 0; index < request.resources.length; index++) {
    const resource = request.resources[index] as { readonly kind?: unknown } | null
    if (
      resource?.kind !== ResourceKind.PLAIN &&
      resource?.kind !== NodeKinds.SOCKET &&
      resource?.kind !== ResourceKind.ENDPOINT &&
      resource?.kind !== ResourceKind.UNTRANSFERABLE
    )
      return true
  }
  return false
}

interface DescribedPipe {
  readonly id: string
  readonly mode: PipeDirection
  readonly slot: number
  readonly incarnation: number
  readonly fdflags: SharedArrayBuffer
  readonly descriptionId?: string
}

function wirePipe(endpoint: DescribedPipe): WirePipe {
  return {
    pipeId: endpoint.id,
    mode: endpoint.mode,
    slot: endpoint.slot,
    incarnation: endpoint.incarnation,
    ...(endpoint.descriptionId !== undefined ? { descriptionId: endpoint.descriptionId } : {}),
  }
}

function kindOf(token: unknown): unknown {
  if (typeof token !== "object" || token === null) return null
  const desc = objectGetOwnPropertyDescriptor(token, "kind")
  return desc && objectHasOwn(desc, "value") ? desc.value : null
}

interface SplitToken {
  readonly resource: WireResource
  readonly entry: AttachmentEntry | null
}

/** Nesting bound for inline plain data carried directly in the request body. */
export const MAX_INLINE_VALUE_DEPTH = 32

export function isPlainObject(value: unknown): value is object {
  if (typeof value !== "object" || value === null || isSharedArrayBuffer(value)) return false
  const prototype = objectGetPrototypeOf(value)
  return prototype === null || objectGetPrototypeOf(prototype) === null
}

const objectPrototype = objectGetPrototypeOf({})
const inlinePlainTokens = new WeakMapConstructor<object, true>()
const untransferableTokens = new WeakMapConstructor<object, UntransferableReason>()

/** The standard descriptor a host terminal token delivers to. */
export const HostTerminalTarget = objectFreeze({ STDIN: 0, STDOUT: 1, STDERR: 2 } as const)
export type HostTerminalTarget = (typeof HostTerminalTarget)[keyof typeof HostTerminalTarget]

/** Mark a built-in scalar-only descriptor token emitted by the runtime terminal codec. */
export function markInlinePlainToken<T extends object>(token: T): T {
  weakMapSet(inlinePlainTokens, token, true)
  return token
}

/** Create a private sentinel token representing a non-transferred exact-spawn descriptor slot. */
export function createUntransferableToken(reason: UntransferableReason): object {
  const token = { __proto__: null }
  weakMapSet(untransferableTokens, token, reason)
  return token
}

function ownDataProperty(
  target: object,
  key: string,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  const desc = objectGetOwnPropertyDescriptor(target, key)
  if (!desc || !objectHasOwn(desc, "value")) return { ok: false }
  if (!desc.enumerable || !desc.writable || !desc.configurable) return { ok: false }
  return { ok: true, value: desc.value }
}

function isBuiltInPlainToken(value: unknown): boolean {
  if (typeof value !== "object" || value === null || !weakMapHas(inlinePlainTokens, value))
    return false
  if (objectGetPrototypeOf(value) !== objectPrototype) return false
  const keys = objectKeys(value)
  const kind = ownDataProperty(value, "kind")
  if (!kind.ok) return false
  if (kind.value === "web-terminal") {
    if (keys.length !== 2 && keys.length !== 3) return false
    const target = ownDataProperty(value, "target")
    if (
      !target.ok ||
      (target.value !== HostTerminalTarget.STDIN &&
        target.value !== HostTerminalTarget.STDOUT &&
        target.value !== HostTerminalTarget.STDERR)
    )
      return false
    if (keys.length === 2) return true
    const pipe = ownDataProperty(value, "pipe")
    return pipe.ok && pipe.value === true
  }
  if (kind.value !== SyntheticKind.NULL_DEVICE || keys.length !== 2) return false
  const fdflags = ownDataProperty(value, "fdflags")
  return fdflags.ok && typeof fdflags.value === "number"
}

function isSharedBuiltInKind(kind: unknown): boolean {
  return (
    kind === "filesystem" ||
    kind === NodeKinds.SOCKET ||
    kind === ResourceKind.ENDPOINT ||
    kind === NodeKinds.PIPE ||
    kind === ResourceKind.TTY ||
    kind === ResourceKind.SYNTHETIC_FILE
  )
}

function isLosslessInlineScalar(value: unknown): boolean {
  if (
    value === undefined ||
    value === null ||
    typeof value === "boolean" ||
    typeof value === "number"
  )
    return true
  return typeof value === "string" && stringIsWellFormed(value)
}

/**
 * True only when `value` round-trips identically to structured clone without an attachment:
 * scalars (excluding lone-surrogate strings) and unaliased built-in terminal/null tokens.
 */
function isLosslessInlineToken(value: unknown, allowInlineObject: boolean): boolean {
  if (isLosslessInlineScalar(value)) return true
  return allowInlineObject && isBuiltInPlainToken(value)
}

function hasOpaqueToken(tokens: readonly unknown[]): boolean {
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]
    if (isLosslessInlineScalar(token)) continue
    if (typeof token === "object" && token !== null && weakMapHas(untransferableTokens, token))
      continue
    if (isSharedBuiltInKind(kindOf(token))) continue
    if (isBuiltInPlainToken(token)) continue
    return true
  }
  return false
}

function repeatedObjects(tokens: readonly unknown[]): ReadonlySet<object> | undefined {
  if (tokens.length < 2) return undefined
  const seen = new SetConstructor<object>()
  let repeated: Set<object> | undefined
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]
    if (typeof token !== "object" || token === null) continue
    if (!setHas(seen, token)) {
      setAdd(seen, token)
      continue
    }
    repeated ??= new SetConstructor()
    setAdd(repeated, token)
  }
  return repeated
}

/** Split one described token into what the request names and what the attachment carries. */
function splitToken(token: unknown, allowInlineObject: boolean): SplitToken {
  if (typeof token === "object" && token !== null) {
    const untransferable = weakMapGet(untransferableTokens, token)
    if (untransferable !== undefined) {
      return {
        resource: { kind: ResourceKind.UNTRANSFERABLE, reason: untransferable },
        entry: null,
      }
    }
  }
  const kind = kindOf(token)
  if (kind === "filesystem") {
    const file = token as {
      resource: FilesystemResource
      kernelFd: number
      slotIncarnation?: number
      fdflags?: number
      ofd?: SharedArrayBuffer
    }
    return {
      resource: {
        kind: ResourceKind.VFS,
        resource: file.resource,
        kernelFd: file.kernelFd,
        ...(file.slotIncarnation !== undefined ? { slotIncarnation: file.slotIncarnation } : {}),
      },
      entry: {
        kind: ResourceKind.VFS,
        ...(file.fdflags !== undefined ? { fdflags: file.fdflags } : {}),
        ...(file.ofd ? { ofd: file.ofd } : {}),
      },
    }
  }
  if (kind === NodeKinds.SOCKET || kind === ResourceKind.ENDPOINT) {
    const slot = token as { kernelFd: number; slotIncarnation?: number }
    return {
      resource: {
        kind,
        kernelFd: slot.kernelFd,
        ...(slot.slotIncarnation !== undefined ? { slotIncarnation: slot.slotIncarnation } : {}),
      },
      entry: null,
    }
  }
  if (kind === NodeKinds.PIPE) {
    const endpoint = (token as { endpoint: DescribedPipe }).endpoint
    return {
      resource: { kind: NodeKinds.PIPE, ...wirePipe(endpoint) },
      entry: { kind: NodeKinds.PIPE, fdflags: endpoint.fdflags },
    }
  }
  if (kind === ResourceKind.TTY) {
    const tty = token as {
      slot: number
      generation: number
      endpointId: number
      role: TtyRole
      viaCtty?: boolean
      hostTerminalSlave?: boolean
      fdflags: SharedArrayBuffer
    }
    return {
      resource: {
        kind: ResourceKind.TTY,
        slot: tty.slot,
        generation: tty.generation,
        endpointId: tty.endpointId,
        role: tty.role,
        ...(tty.viaCtty ? { viaCtty: true } : {}),
        ...(tty.hostTerminalSlave ? { hostTerminalSlave: true } : {}),
      },
      entry: { kind: ResourceKind.TTY, fdflags: tty.fdflags },
    }
  }
  if (kind === ResourceKind.SYNTHETIC_FILE) {
    const synthetic = token as SyntheticFileToken
    return {
      resource: {
        kind: ResourceKind.SYNTHETIC_FILE,
        file: synthetic.file,
        fdflags: synthetic.fdflags,
      },
      entry: { kind: ResourceKind.SYNTHETIC_FILE, offset: synthetic.offset },
    }
  }
  if (isLosslessInlineToken(token, allowInlineObject))
    return { resource: { kind: ResourceKind.PLAIN, token }, entry: null }
  return {
    resource: { kind: ResourceKind.PLAIN_ATTACHED },
    entry: { kind: ResourceKind.PLAIN, token },
  }
}

/**
 * The guest's described tokens as the owner request names them, and their launch attachment.
 * The attachment is present exactly when `requestNeedsAttachment` holds for the result.
 */
export function splitSpawnResources(
  tokens: readonly unknown[],
  data: Record<string, unknown> | undefined,
): {
  readonly resources: WireResource[]
  readonly launchData: boolean
  readonly attachment?: SpawnAttachment
} {
  const launchData = data !== undefined
  const inlineObjectsAllowed = !launchData && !hasOpaqueToken(tokens)
  const repeated = inlineObjectsAllowed ? repeatedObjects(tokens) : undefined
  const resources: WireResource[] = []
  const entries: (AttachmentEntry | null)[] = []
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]
    const allowInlineObject =
      inlineObjectsAllowed &&
      (repeated === undefined ||
        typeof token !== "object" ||
        token === null ||
        !setHas(repeated, token))
    const split = splitToken(token, allowInlineObject)
    resources[index] = split.resource
    entries[index] = split.entry
  }
  if (!requestNeedsAttachment({ resources, launchData })) return { resources, launchData }
  return { resources, launchData, attachment: { entries, ...(launchData ? { data } : {}) } }
}

const malformed = (message: string) => new ProcessError(ProcessErrno.INVAL, message)

function checkedCell(value: unknown, bytes: number, label: string): SharedArrayBuffer {
  if (!isSharedArrayBuffer(value) || value.byteLength < bytes)
    throw malformed(`malformed launch attachment: ${label}`)
  return value
}

function checkedFdflags(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 0xffff)
    throw malformed("malformed launch attachment: fdflags")
  return value
}

function isOwnerSynthesized(resource: CommittedResource): boolean {
  return (
    resource.kind === ResourceKind.VFS_STAGED ||
    resource.kind === ResourceKind.NULL_DEVICE_STAGED ||
    resource.kind === ResourceKind.SYNTHETIC_FILE_STAGED ||
    resource.kind === ResourceKind.TTY_STAGED ||
    resource.kind === ResourceKind.RUNTIME_TERMINAL_STAGED
  )
}

function countAttachedResources(committed: readonly CommittedResource[]): {
  readonly attachedCount: number
  readonly hasDropped: boolean
} {
  let attachedCount = 0
  let hasDropped = false
  for (let index = 0; index < committed.length; index++) {
    const resource = committed[index]!
    if (!isOwnerSynthesized(resource)) attachedCount++
    if (resource.kind === ResourceKind.DROPPED) hasDropped = true
  }
  return { attachedCount, hasDropped }
}

function stagedTtyFdflags(initial: number): SharedArrayBuffer {
  const buffer = allocateSharedControl(Int32ArrayConstructor.BYTES_PER_ELEMENT)
  atomicsStore(new Int32ArrayConstructor(buffer, 0, 1), 0, initial | 0)
  return buffer
}

function appendSynthesizedResource(
  tokens: unknown[],
  resource: CommittedResource,
  entries: readonly (AttachmentEntry | null)[] | undefined,
  resolveCursor: ((cursor: StagedCellRef) => SharedArrayBuffer | undefined) | undefined,
): boolean {
  if (resource.kind === ResourceKind.VFS_STAGED) {
    arrayAppend(tokens, stagedSlotToken(resource, entries))
    return true
  }
  if (resource.kind === ResourceKind.NULL_DEVICE_STAGED) {
    arrayAppend(tokens, { kind: SyntheticKind.NULL_DEVICE, fdflags: resource.fdflags })
    return true
  }
  if (resource.kind === ResourceKind.SYNTHETIC_FILE_STAGED) {
    let offset: SharedArrayBuffer
    if (resource.cursor) {
      const resolved = resolveCursor?.(resource.cursor)
      if (!resolved) {
        throw new ProcessError(
          ProcessErrno.NOTSUP,
          "staged synthetic file cursor cell is unavailable",
        )
      }
      offset = checkedCell(resolved, BigInt64Array.BYTES_PER_ELEMENT, "synthetic file offset")
    } else {
      offset = allocateSharedControl(BigInt64Array.BYTES_PER_ELEMENT)
    }
    arrayAppend(tokens, {
      kind: ResourceKind.SYNTHETIC_FILE,
      file: resource.file,
      text: resource.text,
      fdflags: resource.fdflags,
      offset,
    } satisfies SyntheticFileToken)
    return true
  }
  if (resource.kind === ResourceKind.TTY_STAGED) {
    let fdflags: SharedArrayBuffer
    if (resource.flags) {
      const resolved = resolveCursor?.(resource.flags)
      if (!resolved) {
        throw new ProcessError(ProcessErrno.NOTSUP, "staged terminal flags cell is unavailable")
      }
      fdflags = checkedCell(resolved, Int32ArrayConstructor.BYTES_PER_ELEMENT, "tty fdflags")
    } else {
      fdflags = stagedTtyFdflags(resource.fdflags)
    }
    arrayAppend(tokens, {
      kind: ResourceKind.TTY,
      slot: resource.slot,
      generation: resource.generation,
      endpointId: resource.endpointId,
      role: resource.role,
      ...(resource.viaCtty ? { viaCtty: true } : {}),
      transferId: resource.transferId,
      fdflags,
    })
    return true
  }
  if (resource.kind === ResourceKind.RUNTIME_TERMINAL_STAGED) {
    arrayAppend(
      tokens,
      markInlinePlainToken({
        kind: "web-terminal",
        target: resource.target,
        ...(resource.pipe ? { pipe: true as const } : {}),
      }),
    )
    return true
  }
  return false
}

/** The child's token for a kernel slot staging left at `kernelFd`. */
function stagedSlotToken(
  resource: Extract<CommittedResource, { kind: typeof ResourceKind.VFS_STAGED }>,
  entries: readonly (AttachmentEntry | null)[] | undefined,
): unknown {
  if (resource.resource === NodeKinds.SOCKET || resource.resource === ResourceKind.ENDPOINT) {
    return { kind: resource.resource, kernelFd: resource.kernelFd }
  }
  const fdflags = resource.fdflags === undefined ? undefined : checkedFdflags(resource.fdflags)
  let ofd: SharedArrayBuffer | undefined
  if (resource.ofdFrom !== undefined) {
    const source = requireEntry(entries?.[resource.ofdFrom] ?? null, ResourceKind.VFS)
    ofd = source.ofd
    if (!isSharedArrayBuffer(ofd) || sharedArrayBufferByteLength(ofd) !== DIRECTORY_OFD_BYTES)
      throw malformed("malformed launch attachment: directory OFD")
  }
  return {
    kind: "filesystem",
    resource: resource.resource,
    kernelFd: resource.kernelFd,
    ...(fdflags !== undefined ? { fdflags } : {}),
    ...(ofd ? { ofd } : {}),
  }
}

function remapBindingReferences(bindings: { reference: number }[], remap: readonly number[]): void {
  for (let index = 0; index < bindings.length; index++) {
    const binding = bindings[index]!
    if (binding.reference < 0 || binding.reference >= remap.length) continue
    const mapped = remap[binding.reference]!
    if (mapped < 0)
      throw malformed("malformed launch attachment: binding references dropped resource")
    binding.reference = mapped
  }
}

/**
 * Join a committed resource list with its attachment, one entry per reference, of the right
 * kind and shape. `bind` turns one reservation into the child's endpoint handle; the caller
 * owns releasing what is still unbound if this throws.
 */
export function joinSpawnResources(
  committed: readonly CommittedResource[],
  attachment: SpawnAttachment | undefined,
  bind: (
    reservation: PipeReservation,
    fdflags: SharedArrayBuffer,
    descriptionId?: string,
  ) => PipeEndpointHandle,
  bindings?: { reference: number }[],
  resolveCursor?: (cursor: StagedCellRef) => SharedArrayBuffer | undefined,
): unknown[] {
  const entries = attachment?.entries
  const { attachedCount, hasDropped } = countAttachedResources(committed)
  if (entries !== undefined && (!Array.isArray(entries) || entries.length !== attachedCount))
    throw malformed("malformed launch attachment: entry count")
  const tokens: unknown[] = []
  const remap: number[] | undefined = hasDropped && bindings ? [] : undefined
  let entryIndex = 0
  for (let index = 0; index < committed.length; index++) {
    const resource = committed[index]!
    if (resource.kind === ResourceKind.DROPPED) {
      if (remap) remap[index] = -1
      entryIndex++
      continue
    }
    if (remap) remap[index] = tokens.length
    if (appendSynthesizedResource(tokens, resource, entries, resolveCursor)) continue
    arrayAppend(
      tokens,
      joinResource(
        resource as Exclude<
          CommittedResource,
          {
            readonly kind:
              | typeof ResourceKind.VFS_STAGED
              | typeof ResourceKind.NULL_DEVICE_STAGED
              | typeof ResourceKind.SYNTHETIC_FILE_STAGED
              | typeof ResourceKind.TTY_STAGED
              | typeof ResourceKind.RUNTIME_TERMINAL_STAGED
              | typeof ResourceKind.DROPPED
          }
        >,
        entries?.[entryIndex++] ?? null,
        bind,
      ),
    )
  }
  if (bindings && remap) remapBindingReferences(bindings, remap)
  return tokens
}

function requireEntry<K extends AttachmentEntry["kind"]>(
  entry: AttachmentEntry | null,
  kind: K,
): Extract<AttachmentEntry, { kind: K }> {
  if (!entry || typeof entry !== "object" || entry.kind !== kind)
    throw malformed(`malformed launch attachment: missing ${kind} entry`)
  return entry as Extract<AttachmentEntry, { kind: K }>
}

function joinResource(
  resource: Exclude<
    CommittedResource,
    {
      readonly kind:
        | typeof ResourceKind.VFS_STAGED
        | typeof ResourceKind.NULL_DEVICE_STAGED
        | typeof ResourceKind.SYNTHETIC_FILE_STAGED
        | typeof ResourceKind.TTY_STAGED
        | typeof ResourceKind.RUNTIME_TERMINAL_STAGED
        | typeof ResourceKind.DROPPED
    }
  >,
  entry: AttachmentEntry | null,
  bind: (
    reservation: PipeReservation,
    fdflags: SharedArrayBuffer,
    descriptionId?: string,
  ) => PipeEndpointHandle,
): unknown {
  if (resource.kind === ResourceKind.PLAIN) {
    if (entry !== null) throw malformed("malformed launch attachment: unexpected entry")
    return resource.token
  }
  if (resource.kind === ResourceKind.PLAIN_ATTACHED) {
    const plain = requireEntry(entry, ResourceKind.PLAIN)
    if (!objectHasOwn(plain, "token"))
      throw malformed("malformed launch attachment: missing plain token")
    return plain.token
  }
  if (resource.kind === ResourceKind.UNTRANSFERABLE) {
    throw malformed("malformed launch attachment: unexpected untransferable resource")
  }
  if (resource.kind === NodeKinds.SOCKET || resource.kind === ResourceKind.ENDPOINT) {
    if (entry !== null) throw malformed("malformed launch attachment: unexpected entry")
    return { kind: resource.kind, kernelFd: resource.kernelFd }
  }
  if (resource.kind === ResourceKind.VFS) {
    const vfs = requireEntry(entry, ResourceKind.VFS)
    const fdflags = vfs.fdflags === undefined ? undefined : checkedFdflags(vfs.fdflags)
    const ofd =
      vfs.ofd === undefined ? undefined : checkedCell(vfs.ofd, Int32Array.BYTES_PER_ELEMENT, "ofd")
    return {
      kind: "filesystem",
      resource: resource.resource,
      kernelFd: resource.kernelFd,
      ...(fdflags !== undefined ? { fdflags } : {}),
      ...(ofd ? { ofd } : {}),
    }
  }
  if (resource.kind === ResourceKind.SYNTHETIC_FILE) {
    const shared = requireEntry(entry, ResourceKind.SYNTHETIC_FILE)
    return {
      kind: ResourceKind.SYNTHETIC_FILE,
      file: resource.file,
      text: resource.text,
      fdflags: resource.fdflags,
      offset: checkedCell(shared.offset, BigInt64Array.BYTES_PER_ELEMENT, "synthetic file offset"),
    } satisfies SyntheticFileToken
  }
  if (resource.kind === NodeKinds.PIPE) {
    const pipe = requireEntry(entry, ResourceKind.PIPE)
    const fdflags = checkedCell(pipe.fdflags, Int32Array.BYTES_PER_ELEMENT, "pipe flags")
    return {
      kind: NodeKinds.PIPE,
      endpoint: bind(resource.reservation, fdflags, resource.descriptionId),
    }
  }
  const tty = requireEntry(entry, ResourceKind.TTY)
  const fdflags = checkedCell(tty.fdflags, Int32Array.BYTES_PER_ELEMENT, "tty flags")
  return {
    kind: ResourceKind.TTY,
    slot: resource.slot,
    generation: resource.generation,
    endpointId: resource.endpointId,
    role: resource.role,
    ...(resource.viaCtty ? { viaCtty: true } : {}),
    transferId: resource.transferId,
    fdflags,
  }
}

/** Every pipe reservation a committed resource list holds, in order. */
export function committedReservations(committed: readonly CommittedResource[]): PipeReservation[] {
  const reservations: PipeReservation[] = []
  for (const resource of committed) {
    if (resource.kind === NodeKinds.PIPE) reservations.push(resource.reservation)
  }
  return reservations
}

/** Every TTY transfer hold id a committed resource list holds, in order. */
export function committedTtyTransfers(committed: readonly CommittedResource[]): number[] {
  const transfers: number[] = []
  for (const resource of committed) {
    if (resource.kind === ResourceKind.TTY || resource.kind === ResourceKind.TTY_STAGED) {
      transfers.push(resource.transferId)
    }
  }
  return transfers
}

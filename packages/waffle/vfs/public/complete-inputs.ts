import { Errno, VfsErrnoError } from "../errno.js"
import type { BytePath, EntryVersion } from "../types.js"
import { Durability, MAX_BATCH_STAT_PATHS, type OperationId } from "./types.js"

const LONE_SURROGATE = /\p{Surrogate}/u
const MAX_OPERATION_ID_LENGTH = 256
const MAX_FILE_MODE = 0o7777
/** An operation receipt binds `ifSize` as an unsigned 64-bit number. */
const MAX_IF_SIZE = 0xffff_ffff_ffff_ffffn

interface RawPublishOptions {
  readonly operation?: unknown
  readonly durability?: unknown
  readonly exclusive?: unknown
  readonly ifVersion?: unknown
  readonly ifSize?: unknown
  readonly ifSingleLink?: unknown
  readonly followFinalSymlink?: unknown
  readonly mode?: unknown
}

export interface SnapshottedPublishOptions<D extends Durability = Durability> {
  readonly operation: OperationId
  readonly durability: D
  readonly exclusive?: boolean
  readonly ifVersion?: EntryVersion
  readonly ifSize?: bigint
  readonly ifSingleLink?: boolean
  readonly followFinalSymlink?: boolean
  readonly mode?: number
}

export interface PreparedStatMany {
  readonly paths: readonly BytePath[]
  readonly follow: boolean
}

let trustingWireBuffers = false

/** True only during synchronous argument ingestion of a Worker-transferred `OBJECT_CALL`. */
export function isTrustingWireBuffers(): boolean {
  return trustingWireBuffers
}

/** Run the synchronous entry of a Worker `OBJECT_CALL` without re-copying transferred buffers. */
export function runWithTrustedWireBuffers<T>(fn: () => T): T {
  const prev = trustingWireBuffers
  trustingWireBuffers = true
  try {
    return fn()
  } finally {
    trustingWireBuffers = prev
  }
}

export function assertValidOperationId(operation: unknown): asserts operation is OperationId {
  if (
    typeof operation !== "string" ||
    operation.length === 0 ||
    operation.length > MAX_OPERATION_ID_LENGTH ||
    LONE_SURROGATE.test(operation)
  ) {
    throw new VfsErrnoError(
      Errno.EINVAL,
      "operation must be a well-formed non-empty string (<= 256 chars)",
    )
  }
}

function assertNonSharedArrayBuffer(bytes: Uint8Array, label: string): void {
  if (!(bytes.buffer instanceof ArrayBuffer)) {
    throw new VfsErrnoError(Errno.EINVAL, `SharedArrayBuffer-backed ${label} is not supported`)
  }
}

export function validateBytePathType(raw: unknown): asserts raw is BytePath {
  if (typeof raw === "string") return
  if (raw instanceof Uint8Array) {
    assertNonSharedArrayBuffer(raw, "path")
    return
  }
  throw new VfsErrnoError(Errno.EINVAL, "Path must be a string or Uint8Array")
}

export function snapshotBytePath(raw: unknown, trustWire: boolean): BytePath {
  validateBytePathType(raw)
  if (typeof raw === "string") return raw
  if (trustWire && raw.byteOffset === 0 && raw.byteLength === raw.buffer.byteLength) {
    return raw
  }
  const copy = new Uint8Array(raw.byteLength)
  copy.set(raw)
  return copy
}

export function validateOwnedBytesType(raw: Uint8Array): void {
  assertNonSharedArrayBuffer(raw, "Uint8Array")
}

export function snapshotOwnedBytes(raw: Uint8Array, trustWire: boolean): Uint8Array<ArrayBuffer> {
  assertNonSharedArrayBuffer(raw, "Uint8Array")
  if (trustWire && raw.byteOffset === 0 && raw.byteLength === raw.buffer.byteLength) {
    return raw as Uint8Array<ArrayBuffer>
  }
  const copy = new Uint8Array(raw.byteLength)
  copy.set(raw)
  return copy
}

function snapshotEntryVersion(raw: unknown): EntryVersion {
  if (typeof raw !== "object" || raw === null) {
    throw new VfsErrnoError(Errno.EINVAL, "ifVersion must be an EntryVersion object")
  }
  const v = raw as Partial<Record<keyof EntryVersion, unknown>>
  const file = v.file
  const entry = v.entry
  const content = v.content
  const metadata = v.metadata
  if (
    typeof file !== "string" ||
    typeof entry !== "string" ||
    typeof content !== "string" ||
    typeof metadata !== "string"
  ) {
    throw new VfsErrnoError(Errno.EINVAL, "ifVersion fields must all be strings")
  }
  return { file, entry, content, metadata }
}

function validateModeOption(
  mode: unknown,
  isReplaceContent: boolean,
  allowMode: boolean,
): number | undefined {
  if (mode === undefined) return undefined
  if (isReplaceContent) {
    throw new VfsErrnoError(Errno.EINVAL, "replaceContent does not accept mode")
  }
  if (!allowMode) {
    throw new VfsErrnoError(Errno.EINVAL, "replaceFile does not accept mode with a FileStage")
  }
  if (typeof mode !== "number" || !Number.isInteger(mode) || mode < 0 || mode > MAX_FILE_MODE) {
    throw new VfsErrnoError(Errno.EINVAL, "mode must be an integer between 0 and 0o7777")
  }
  return mode
}

function validateOptionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "boolean") {
    throw new VfsErrnoError(Errno.EINVAL, `${field} must be a boolean`)
  }
  return value
}

function validateOptionalIfSize(value: unknown): bigint | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "bigint" || value < 0n || value > MAX_IF_SIZE) {
    throw new VfsErrnoError(Errno.EINVAL, "ifSize must be a bigint between 0 and 2^64 - 1")
  }
  return value
}

/**
 * Synchronously read and validate every publication option (including all four nested
 * `EntryVersion` fields) exactly once into a plain object before any `await`.
 */
export function snapshotPublishOptions<D extends Durability>(
  raw: unknown,
  isReplaceContent: boolean,
  allowMode: boolean,
): SnapshottedPublishOptions<D> {
  if (typeof raw !== "object" || raw === null) {
    throw new VfsErrnoError(Errno.EINVAL, "Publish options must be an object")
  }
  const opts = raw as RawPublishOptions
  const operation = opts.operation
  const durability = opts.durability
  const exclusiveRaw = opts.exclusive
  const ifVersionRaw = opts.ifVersion
  const ifSizeRaw = opts.ifSize
  const ifSingleLinkRaw = opts.ifSingleLink
  const followFinalRaw = opts.followFinalSymlink
  const modeRaw = opts.mode

  assertValidOperationId(operation)
  if (durability !== Durability.VISIBLE && durability !== Durability.DURABLE) {
    throw new VfsErrnoError(Errno.EINVAL, "Unknown durability")
  }
  if (isReplaceContent && exclusiveRaw !== undefined) {
    throw new VfsErrnoError(Errno.EINVAL, "replaceContent does not accept exclusive")
  }
  const exclusive = validateOptionalBoolean(exclusiveRaw, "exclusive")
  if (ifVersionRaw !== undefined && exclusive !== undefined) {
    throw new VfsErrnoError(
      Errno.EINVAL,
      "EntryCondition forbids combining ifVersion with exclusive",
    )
  }
  const ifVersion = ifVersionRaw !== undefined ? snapshotEntryVersion(ifVersionRaw) : undefined
  const ifSize = validateOptionalIfSize(ifSizeRaw)
  const ifSingleLink = validateOptionalBoolean(ifSingleLinkRaw, "ifSingleLink")
  const followFinalSymlink = validateOptionalBoolean(followFinalRaw, "followFinalSymlink")
  const mode = validateModeOption(modeRaw, isReplaceContent, allowMode)

  return {
    operation,
    durability: durability as D,
    ...(exclusive !== undefined ? { exclusive } : {}),
    ...(ifVersion !== undefined ? { ifVersion } : {}),
    ...(ifSize !== undefined ? { ifSize } : {}),
    ...(ifSingleLink !== undefined ? { ifSingleLink } : {}),
    ...(followFinalSymlink !== undefined ? { followFinalSymlink } : {}),
    ...(mode !== undefined ? { mode } : {}),
  }
}

/**
 * Synchronously validate and snapshot `statMany` paths and options before any `await`.
 */
export function prepareStatManyCall(
  paths: unknown,
  options: unknown,
  trustWire: boolean,
): PreparedStatMany {
  if (!Array.isArray(paths)) {
    throw new VfsErrnoError(Errno.EINVAL, "statMany paths must be an array")
  }
  const len = paths.length
  if (len > MAX_BATCH_STAT_PATHS) {
    throw new VfsErrnoError(Errno.EINVAL, `statMany accepts at most ${MAX_BATCH_STAT_PATHS} paths`)
  }
  const copied: BytePath[] = []
  for (let i = 0; i < len; i++) {
    copied.push(snapshotBytePath(paths[i], trustWire))
  }
  let follow = true
  if (options !== undefined) {
    if (typeof options !== "object" || options === null) {
      throw new VfsErrnoError(Errno.EINVAL, "statMany options must be an object")
    }
    const rawFollow = (options as { readonly follow?: unknown }).follow
    follow = validateOptionalBoolean(rawFollow, "follow") ?? true
  }
  return { paths: copied, follow }
}

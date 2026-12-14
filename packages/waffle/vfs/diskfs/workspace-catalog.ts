import { bytesEqual } from "../bytes.js"
import { Errno, VfsErrnoError, type ErrnoCode } from "../errno.js"
import type { WorkspaceId, WorkspaceInfo } from "../public/types.js"
import { UnsupportedFormatError } from "../runtime-error.js"
import { StorageBackend } from "../types.js"
import { crc32 } from "./crc32.js"
import { CorruptDiskError } from "./format.js"
import { WORKSPACE_CATALOG_DIR, workspaceCatalogSlotName } from "./opfs-layout.js"
import {
  classifySyncAccessHandleError,
  classifyWebLockError,
  isStorageUnavailableError,
  requireOpfsRoot,
  requireWebLocks,
} from "./storage-availability.js"

export const WORKSPACE_CATALOG_LOCK_NAME = "waffle-workspace-catalog-lock"

const CATALOG_MAGIC = new Uint8Array([0x57, 0x46, 0x43, 0x41, 0x54, 0x30, 0x30, 0x31]) // "WFCAT001"
const CATALOG_VERSION_V1 = 1
const CATALOG_HEADER_BYTES = 24 // 8 magic + 4 version + 8 seq + 4 payloadLen
const CATALOG_TRAILER_BYTES = 4 // 4 crc32
const CATALOG_OVERHEAD_BYTES = CATALOG_HEADER_BYTES + CATALOG_TRAILER_BYTES

const catalogEncoder = new TextEncoder()
const catalogDecoder = new TextDecoder("utf-8", { fatal: true })

export const CatalogRowState = {
  DRAFT: "draft",
  ACTIVE: "active",
  DELETING: "deleting",
  DELETED: "deleted",
} as const
export type CatalogRowState = (typeof CatalogRowState)[keyof typeof CatalogRowState]

/**
 * One catalog row per issued workspace.
 * - `draft`: workspace is being created or imported; invisible to readers until published.
 * - `active`: published workspace visible to `list`, `inspect`, `open`, `export`, and mounts.
 * - `deleting`: hidden from readers, metadata stripped; `authorized: true` durably proves the
 *   exclusive physical `meta` SAH was acquired and format-checked before any directory removal.
 * - `deleted`: physical directory removed; ID anchor retained permanently in both catalog slots.
 */
export type CatalogRow =
  | { readonly state: typeof CatalogRowState.DRAFT; readonly info: WorkspaceInfo }
  | { readonly state: typeof CatalogRowState.ACTIVE; readonly info: WorkspaceInfo }
  | {
      readonly state: typeof CatalogRowState.DELETING
      readonly authorized: boolean
      readonly info: WorkspaceInfo
    }
  | { readonly state: typeof CatalogRowState.DELETED; readonly info: WorkspaceInfo }

/** `row`'s workspace info with OPFS backend and normalized metadata fields. */
export const rowInfo = ({ info }: CatalogRow): WorkspaceInfo => ({
  ...info,
  backend: StorageBackend.OPFS,
  metadata: info.metadata ?? {},
  metadataVersion: info.metadataVersion ?? 1,
})

/** A row `list`, `open`, `export` and mounts may use: published and never removed. */
export const isVisibleRow = (
  row: CatalogRow | undefined,
): row is Extract<CatalogRow, { state: typeof CatalogRowState.ACTIVE }> =>
  row?.state === CatalogRowState.ACTIVE

/** True when `id` is still mid-removal across the two catalog slots. */
export function isRowPendingRemoval(
  id: WorkspaceId,
  row: CatalogRow,
  otherRows: ReadonlyMap<WorkspaceId, CatalogRow> | undefined,
): boolean {
  if (row.state === CatalogRowState.DELETING) return true
  if (row.state !== CatalogRowState.DELETED) return false
  return otherRows?.get(id)?.state !== CatalogRowState.DELETED
}

/** True when BOTH catalog slots durably record `state === "deleted"` for `id`. */
export function isRowDeletedInBothSlots(id: WorkspaceId, snapshot: CatalogSnapshot): boolean {
  if (snapshot.kind !== "ready") return false
  const active = snapshot.rows.get(id)
  if (active?.state !== CatalogRowState.DELETED) return false
  return snapshot.otherRows?.get(id)?.state === CatalogRowState.DELETED
}

export type OpfsCatalogSlotRead =
  | { readonly kind: "present"; readonly bytes: Uint8Array }
  | { readonly kind: "missing" }

export interface OpfsCatalogWriter {
  writeSlot(slot: 0 | 1, bytes: Uint8Array): Promise<void>
  flushSlot(slot: 0 | 1, expectedBytes: Uint8Array): Promise<void>
}

export interface OpfsCatalogStorage {
  /** Read both physical slots without creating directories or files. */
  readSlots(): Promise<readonly [OpfsCatalogSlotRead, OpfsCatalogSlotRead] | undefined>
  /** Run `body` under the origin-wide exclusive `waffle-workspace-catalog-lock`. */
  withCatalogLock<T>(body: () => Promise<T>): Promise<T>
  /** Open a transient OPFS catalog worker (or test backing) to verify/flush and write slots. */
  withWriter<T>(run: (writer: OpfsCatalogWriter) => Promise<T>): Promise<T>
}

export type DecodedCatalogSlot =
  | {
      readonly kind: "valid"
      readonly seq: bigint
      readonly rows: Map<WorkspaceId, CatalogRow>
      readonly raw: Uint8Array
    }
  | {
      readonly kind: "unsupported"
      readonly version: number
      readonly seq: bigint
      readonly raw: Uint8Array
    }
  | { readonly kind: "torn" }

export type CatalogSnapshot =
  | {
      readonly kind: "uninitialized"
      readonly activeSeq: 0n
      readonly rows: ReadonlyMap<WorkspaceId, CatalogRow>
      readonly interruptedBootstrap: boolean
    }
  | {
      readonly kind: "ready"
      readonly activeSlot: 0 | 1
      readonly activeSeq: bigint
      readonly activeRaw: Uint8Array
      readonly rows: ReadonlyMap<WorkspaceId, CatalogRow>
      readonly otherRows: ReadonlyMap<WorkspaceId, CatalogRow> | undefined
      readonly otherSeq: bigint | undefined
    }

export type CatalogMutation<T> =
  | { readonly kind: "noop"; readonly result: T }
  | { readonly kind: "set"; readonly id: WorkspaceId; readonly row: CatalogRow; readonly result: T }
  | { readonly kind: "delete"; readonly id: WorkspaceId; readonly result: T }

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function decodeCatalogRow(value: unknown): CatalogRow | undefined {
  if (!isPlainObject(value)) return undefined
  const state = value["state"]
  const info = value["info"]
  if (!isPlainObject(info)) return undefined
  if (typeof info["id"] !== "string" || typeof info["name"] !== "string") return undefined
  const normalized: WorkspaceInfo = {
    id: info["id"],
    name: info["name"],
    backend: StorageBackend.OPFS,
    format: "waffle-diskfs-v1",
    retention:
      info["retention"] === "persistent" || info["retention"] === "best-effort"
        ? info["retention"]
        : "unknown",
    metadata: isPlainObject(info["metadata"])
      ? (info["metadata"] as WorkspaceInfo["metadata"])
      : {},
    metadataVersion: typeof info["metadataVersion"] === "number" ? info["metadataVersion"] : 1,
  }
  if (state === CatalogRowState.DRAFT) return { state: CatalogRowState.DRAFT, info: normalized }
  if (state === CatalogRowState.ACTIVE) return { state: CatalogRowState.ACTIVE, info: normalized }
  if (state === CatalogRowState.DELETED) {
    return { state: CatalogRowState.DELETED, info: { ...normalized, metadata: {} } }
  }
  if (state === CatalogRowState.DELETING) {
    if (typeof value["authorized"] !== "boolean") return undefined
    return {
      state: CatalogRowState.DELETING,
      authorized: value["authorized"],
      info: { ...normalized, metadata: {} },
    }
  }
  return undefined
}

function decodeRowsMap(payload: Uint8Array): Map<WorkspaceId, CatalogRow> | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(catalogDecoder.decode(payload))
  } catch {
    return undefined
  }
  if (!isPlainObject(parsed) || parsed["version"] !== CATALOG_VERSION_V1) return undefined
  const rawRows = parsed["rows"]
  if (!isPlainObject(rawRows)) return undefined
  const map = new Map<WorkspaceId, CatalogRow>()
  for (const [key, entry] of Object.entries(rawRows)) {
    if (!Object.hasOwn(rawRows, key)) continue
    const row = decodeCatalogRow(entry)
    if (!row) return undefined
    map.set(key, row)
  }
  return map
}

/** Encode one binary catalog slot (`WFCAT001` header + UTF-8 JSON payload + CRC-32). */
export function encodeCatalogSlot(
  seq: bigint,
  rows: ReadonlyMap<WorkspaceId, CatalogRow>,
): Uint8Array {
  if (seq < 1n) throw new VfsErrnoError(Errno.EINVAL, "Catalog sequence must be >= 1")
  const rawRows: Record<string, CatalogRow> = Object.create(null) as Record<string, CatalogRow>
  for (const [id, row] of rows) rawRows[id] = row
  const payload = catalogEncoder.encode(
    JSON.stringify({ version: CATALOG_VERSION_V1, rows: rawRows }),
  )
  const out = new Uint8Array(CATALOG_OVERHEAD_BYTES + payload.byteLength)
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength)
  out.set(CATALOG_MAGIC, 0)
  view.setUint32(8, CATALOG_VERSION_V1, true)
  view.setBigUint64(12, seq, true)
  view.setUint32(20, payload.byteLength, true)
  out.set(payload, CATALOG_HEADER_BYTES)
  const checksum = crc32(out, 0, CATALOG_HEADER_BYTES + payload.byteLength)
  view.setUint32(CATALOG_HEADER_BYTES + payload.byteLength, checksum, true)
  return out
}

/** Decode and CRC-verify one catalog slot image. Exact file length must equal `28 + payloadLen`. */
export function decodeCatalogSlot(bytes: Uint8Array): DecodedCatalogSlot {
  if (bytes.byteLength < CATALOG_OVERHEAD_BYTES) return { kind: "torn" }
  for (let i = 0; i < CATALOG_MAGIC.byteLength; i++) {
    if (bytes[i] !== CATALOG_MAGIC[i]) return { kind: "torn" }
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const payloadLen = view.getUint32(20, true)
  if (bytes.byteLength !== CATALOG_OVERHEAD_BYTES + payloadLen) return { kind: "torn" }
  const expectedCrc = crc32(bytes, 0, CATALOG_HEADER_BYTES + payloadLen)
  const storedCrc = view.getUint32(CATALOG_HEADER_BYTES + payloadLen, true)
  if (storedCrc !== expectedCrc) return { kind: "torn" }
  const seq = view.getBigUint64(12, true)
  if (seq < 1n) return { kind: "torn" }
  const version = view.getUint32(8, true)
  if (version === 0) return { kind: "torn" }
  if (version > CATALOG_VERSION_V1) {
    return { kind: "unsupported", version, seq, raw: bytes }
  }
  const payload = bytes.subarray(CATALOG_HEADER_BYTES, CATALOG_HEADER_BYTES + payloadLen)
  const rows = decodeRowsMap(payload)
  if (!rows) return { kind: "torn" }
  return { kind: "valid", seq, rows, raw: bytes }
}

type ValidOrUnsupported = Exclude<DecodedCatalogSlot, { kind: "torn" }>

function unwrapWinner(
  activeSlot: 0 | 1,
  winner: ValidOrUnsupported,
  other: ValidOrUnsupported | undefined,
): CatalogSnapshot {
  if (winner.kind === "unsupported") {
    throw new UnsupportedFormatError(
      `Workspace catalog uses unsupported format version ${winner.version}`,
    )
  }
  return {
    kind: "ready",
    activeSlot,
    activeSeq: winner.seq,
    activeRaw: winner.raw,
    rows: winner.rows,
    otherRows: other?.kind === "valid" ? other.rows : undefined,
    otherSeq: other?.seq,
  }
}

/** Exhaustive two-slot selection per Design §6.3 #2. */
export function selectCatalogSlots(
  reads: readonly [OpfsCatalogSlotRead, OpfsCatalogSlotRead] | undefined,
): CatalogSnapshot {
  if (!reads) {
    return { kind: "uninitialized", activeSeq: 0n, rows: new Map(), interruptedBootstrap: false }
  }
  const [r0, r1] = reads
  if (r0.kind === "missing" && r1.kind === "missing") {
    return { kind: "uninitialized", activeSeq: 0n, rows: new Map(), interruptedBootstrap: false }
  }
  const d0: DecodedCatalogSlot | undefined =
    r0.kind === "present" ? decodeCatalogSlot(r0.bytes) : undefined
  const d1: DecodedCatalogSlot | undefined =
    r1.kind === "present" ? decodeCatalogSlot(r1.bytes) : undefined
  const v0 = d0 && d0.kind !== "torn" ? d0 : undefined
  const v1 = d1 && d1.kind !== "torn" ? d1 : undefined

  // Interrupted first bootstrap before slot-1.bin was ever created (zero rows ever issued).
  if (!v0 && !v1 && r0.kind === "present" && r1.kind === "missing") {
    return { kind: "uninitialized", activeSeq: 0n, rows: new Map(), interruptedBootstrap: true }
  }
  // Established catalog corrupted: (torn, torn) or (missing, torn) -> fail closed!
  if (!v0 && !v1) {
    throw new CorruptDiskError("CORRUPT_DISK", "Workspace catalog slots are corrupted")
  }
  if (v0 && !v1) return unwrapWinner(0, v0, undefined)
  if (!v0 && v1) return unwrapWinner(1, v1, undefined)
  // Both slots valid or unsupported: higher seq wins; equal seq must match byte-for-byte.
  const both0 = v0!
  const both1 = v1!
  if (both0.seq === both1.seq) {
    if (!bytesEqual(both0.raw, both1.raw)) {
      throw new CorruptDiskError(
        "CORRUPT_DISK",
        "Workspace catalog slots have equal sequence with differing bytes",
      )
    }
    return unwrapWinner(0, both0, both1)
  }
  return both0.seq > both1.seq ? unwrapWinner(0, both0, both1) : unwrapWinner(1, both1, both0)
}

const STORAGE_ERRNO: ReadonlyMap<string, ErrnoCode> = new Map([
  ["QuotaExceededError", Errno.ENOSPC],
])

/**
 * Map a catalog storage failure to an errno while preserving typed capability, format,
 * corruption, and cancellation failures intact.
 */
function catalogFailure(error: unknown): Error {
  if (
    isStorageUnavailableError(error) ||
    error instanceof UnsupportedFormatError ||
    error instanceof CorruptDiskError ||
    error instanceof VfsErrnoError
  ) {
    return error
  }
  const unavailable = classifySyncAccessHandleError(error, "OPFS workspace catalog is unavailable")
  if (unavailable) return unavailable
  const errno = error instanceof DOMException ? STORAGE_ERRNO.get(error.name) : undefined
  return new VfsErrnoError(errno ?? Errno.EIO, `Workspace catalog storage failed: ${String(error)}`)
}

async function readSlotFile(
  dir: FileSystemDirectoryHandle,
  slot: 0 | 1,
): Promise<OpfsCatalogSlotRead> {
  try {
    const fh = await dir.getFileHandle(workspaceCatalogSlotName(slot), { create: false })
    const file = await fh.getFile()
    return { kind: "present", bytes: new Uint8Array(await file.arrayBuffer()) }
  } catch (error) {
    if (error instanceof DOMException && error.name === "NotFoundError") {
      return { kind: "missing" }
    }
    throw error
  }
}

export async function readOpfsCatalogSlots(): Promise<
  readonly [OpfsCatalogSlotRead, OpfsCatalogSlotRead] | undefined
> {
  const root = await requireOpfsRoot("OPFS workspace catalog is unavailable")
  let dir: FileSystemDirectoryHandle
  try {
    dir = await root.getDirectoryHandle(WORKSPACE_CATALOG_DIR, { create: false })
  } catch (error) {
    if (error instanceof DOMException && error.name === "NotFoundError") return undefined
    throw error
  }
  const [slot0, slot1] = await Promise.all([readSlotFile(dir, 0), readSlotFile(dir, 1)])
  return [slot0, slot1]
}

export async function withOriginCatalogLock<T>(body: () => Promise<T>): Promise<T> {
  const locks = requireWebLocks("Web Locks API is unavailable for workspace catalog")
  try {
    return await locks.request(WORKSPACE_CATALOG_LOCK_NAME, { mode: "exclusive" }, () => body())
  } catch (error) {
    const unavailable = classifyWebLockError(error, "Workspace catalog Web Lock is unavailable")
    if (unavailable) throw unavailable
    throw error
  }
}

/**
 * Single owner of crash-atomic two-slot OPFS catalog reads, Step 0 durable re-flush barriers,
 * recoverable bootstrap, and serialized single-row transactions.
 */
export class OpfsWorkspaceCatalog {
  /** Process-local durable sequence proof; cleared on any write/flush error or external advance. */
  private verifiedDurableSeq: bigint | undefined

  constructor(private readonly storage: OpfsCatalogStorage) {}

  /** Reset process-local durability cache (used by crash-recovery tests). */
  resetDurabilityProof(): void {
    this.verifiedDurableSeq = undefined
  }

  /** Lock-free read of the current catalog snapshot (never creates or writes files). */
  async readSnapshot(): Promise<CatalogSnapshot> {
    try {
      return selectCatalogSlots(await this.storage.readSlots())
    } catch (error) {
      throw catalogFailure(error)
    }
  }

  /**
   * Read the catalog under exclusive `waffle-workspace-catalog-lock` and run the Step 0 durable
   * re-flush barrier whenever the winning slot's `seq !== verifiedDurableSeq`.
   */
  async readDurableSnapshot(): Promise<CatalogSnapshot> {
    try {
      return await this.storage.withCatalogLock(async () => {
        const snapshot = selectCatalogSlots(await this.storage.readSlots())
        if (snapshot.kind !== "ready" || snapshot.activeSeq === this.verifiedDurableSeq) {
          return snapshot
        }
        await this.reverifyWinningSlot(snapshot)
        return snapshot
      })
    } catch (error) {
      throw catalogFailure(error)
    }
  }

  /**
   * Execute one atomic read -> Step 0 durable check -> validate -> single-row merge -> sequence
   * allocation -> inactive-slot write+flush transaction inside ONE exclusive catalog lock.
   */
  async transact<T>(
    mutate: (rows: ReadonlyMap<WorkspaceId, CatalogRow>) => CatalogMutation<T>,
  ): Promise<T> {
    try {
      return await this.storage.withCatalogLock(() => this.runLockedTransaction(mutate))
    } catch (error) {
      throw catalogFailure(error)
    }
  }

  private async runLockedTransaction<T>(
    mutate: (rows: ReadonlyMap<WorkspaceId, CatalogRow>) => CatalogMutation<T>,
  ): Promise<T> {
    const snapshot = selectCatalogSlots(await this.storage.readSlots())
    const change = mutate(snapshot.rows)
    if (change.kind === "noop") return change.result

    const nextRows = new Map(snapshot.rows)
    if (change.kind === "set") nextRows.set(change.id, change.row)
    else nextRows.delete(change.id)

    await this.storage.withWriter(async (writer) => {
      try {
        if (snapshot.kind === "uninitialized") {
          await this.bootstrapAndWrite(writer, nextRows)
          return
        }
        if (snapshot.activeSeq !== this.verifiedDurableSeq) {
          await writer.flushSlot(snapshot.activeSlot, snapshot.activeRaw)
          this.verifiedDurableSeq = snapshot.activeSeq
        }
        const nextSeq = snapshot.activeSeq + 1n
        const targetSlot: 0 | 1 = snapshot.activeSlot === 0 ? 1 : 0
        await writer.writeSlot(targetSlot, encodeCatalogSlot(nextSeq, nextRows))
        this.verifiedDurableSeq = nextSeq
      } catch (error) {
        this.verifiedDurableSeq = undefined
        throw error
      }
    })
    return change.result
  }

  private async bootstrapAndWrite(
    writer: OpfsCatalogWriter,
    nextRows: ReadonlyMap<WorkspaceId, CatalogRow>,
  ): Promise<void> {
    const empty = new Map<WorkspaceId, CatalogRow>()
    await writer.writeSlot(0, encodeCatalogSlot(1n, empty))
    await writer.writeSlot(1, encodeCatalogSlot(2n, empty))
    this.verifiedDurableSeq = 2n
    await writer.writeSlot(0, encodeCatalogSlot(3n, nextRows))
    this.verifiedDurableSeq = 3n
  }

  private async reverifyWinningSlot(
    snapshot: Extract<CatalogSnapshot, { kind: "ready" }>,
  ): Promise<void> {
    await this.storage.withWriter(async (writer) => {
      try {
        await writer.flushSlot(snapshot.activeSlot, snapshot.activeRaw)
        this.verifiedDurableSeq = snapshot.activeSeq
      } catch (error) {
        this.verifiedDurableSeq = undefined
        throw error
      }
    })
  }
}

/**
 * `id`'s catalog row from OPFS, or undefined where the origin has no catalog or no row for `id`.
 * Never creates or writes files. Storage capability, corruption, and newer-format errors propagate.
 */
export async function readCatalogRow(id: WorkspaceId): Promise<CatalogRow | undefined> {
  try {
    const snapshot = selectCatalogSlots(await readOpfsCatalogSlots())
    return snapshot.rows.get(id)
  } catch (error) {
    throw catalogFailure(error)
  }
}

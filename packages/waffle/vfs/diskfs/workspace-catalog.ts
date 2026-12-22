import { bytesEqual } from "../bytes.js"
import { Errno, VfsErrnoError, type ErrnoCode } from "../errno.js"
import type { WorkspaceId, WorkspaceInfo } from "../public/types.js"
import { UnretiredCatalogWorkerError, UnsupportedFormatError, VfsError } from "../runtime-error.js"
import { VfsErrorCode } from "../shared/error-code.js"
import { VfsOwnerLostError } from "../shared/owner-lost.js"
import { StorageBackend } from "../types.js"
import { crc32 } from "./crc32.js"
import { CorruptDiskError } from "./format.js"
import { admitOnly } from "./lock-root.js"
import {
  findOpfsRoot,
  findStorageRoot,
  workspaceCatalogSlotName,
  type RootAdmission,
} from "./opfs-layout.js"
import { abortError, raceAbort } from "./opfs-probe.js"
import {
  classifySyncAccessHandleError,
  classifyWebLockError,
  isStorageUnavailableError,
  listed,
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

export const CatalogRowState = Object.freeze({
  DRAFT: "draft",
  ACTIVE: "active",
  DELETING: "deleting",
  DELETED: "deleted",
} as const)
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

/**
 * True when the winning catalog slot records `state === "active"` while the valid sibling slot
 * still records `state === "draft"`. Such a workspace must finish publication to `(active, active)`
 * before any reader lists, opens, mounts, or mutates it.
 */
export function isIncompletePublication(id: WorkspaceId, snapshot: CatalogSnapshot): boolean {
  if (snapshot.kind !== "ready") return false
  if (snapshot.rows.get(id)?.state !== CatalogRowState.ACTIVE) return false
  return snapshot.otherRows?.get(id)?.state === CatalogRowState.DRAFT
}

export type OpfsCatalogSlotRead =
  | { readonly kind: "present"; readonly bytes: Uint8Array }
  | { readonly kind: "missing" }

export interface OpfsCatalogWriter {
  writeSlot(slot: 0 | 1, bytes: Uint8Array): Promise<void>
  flushSlot(slot: 0 | 1, expectedBytes: Uint8Array): Promise<void>
}

/** Throws once the page has learned that it no longer holds the catalog lock. */
export type AssertLockHeld = () => void

export interface OpfsCatalogStorage {
  /** Read both physical slots without creating directories or files. */
  readSlots(): Promise<readonly [OpfsCatalogSlotRead, OpfsCatalogSlotRead] | undefined>
  /** Retry stopping any previously unretired catalog OPFS I/O Worker before taking the lock. */
  retirePending?(): Promise<void>
  /**
   * Run `body` under the origin-wide exclusive `waffle-workspace-catalog-lock`. `signal` withdraws
   * a request still waiting for the lock, and never interrupts `body`. The browser can take the lock
   * back while `body` runs, as WebKit does from a suspended page: `assertHeld` throws from then on.
   */
  withCatalogLock<T>(
    body: (assertHeld: AssertLockHeld) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T>
  /**
   * Open a transient OPFS catalog worker (or test backing) to verify/flush and write slots.
   * `signal` ends the wait for its handle, and never interrupts `run`.
   */
  withWriter<T>(run: (writer: OpfsCatalogWriter) => Promise<T>, signal?: AbortSignal): Promise<T>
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
      readonly otherRaw: Uint8Array | undefined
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

type ValidCatalogSlot = Extract<DecodedCatalogSlot, { kind: "valid" }>

function readySnapshot(
  activeSlot: 0 | 1,
  winner: ValidCatalogSlot,
  other: ValidCatalogSlot | undefined,
): CatalogSnapshot {
  return {
    kind: "ready",
    activeSlot,
    activeSeq: winner.seq,
    activeRaw: winner.raw,
    rows: winner.rows,
    otherRows: other?.rows,
    otherSeq: other?.seq,
    otherRaw: other?.raw,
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
  // Reject ANY CRC-valid future format version BEFORE selecting a winner so a higher-seq v1 slot
  // can never overwrite a v2 slot.
  if (d0?.kind === "unsupported") {
    throw new UnsupportedFormatError(
      `Workspace catalog uses unsupported format version ${d0.version}`,
    )
  }
  if (d1?.kind === "unsupported") {
    throw new UnsupportedFormatError(
      `Workspace catalog uses unsupported format version ${d1.version}`,
    )
  }
  const v0 = d0?.kind === "valid" ? d0 : undefined
  const v1 = d1?.kind === "valid" ? d1 : undefined

  // Interrupted first bootstrap before slot-1.bin was ever created (zero rows ever issued).
  if (!v0 && !v1 && r0.kind === "present" && r1.kind === "missing") {
    return { kind: "uninitialized", activeSeq: 0n, rows: new Map(), interruptedBootstrap: true }
  }
  // Established catalog corrupted: (torn, torn) or (missing, torn) -> fail closed!
  if (!v0 && !v1) {
    throw new CorruptDiskError(VfsErrorCode.CorruptDisk, "Workspace catalog slots are corrupted")
  }
  if (v0 && !v1) return readySnapshot(0, v0, undefined)
  if (!v0 && v1) return readySnapshot(1, v1, undefined)
  // Both slots valid: higher seq wins; equal seq must match byte-for-byte.
  const both0 = v0!
  const both1 = v1!
  if (both0.seq === both1.seq) {
    if (!bytesEqual(both0.raw, both1.raw)) {
      throw new CorruptDiskError(
        VfsErrorCode.CorruptDisk,
        "Workspace catalog slots have equal sequence with differing bytes",
      )
    }
    return readySnapshot(0, both0, both1)
  }
  return both0.seq > both1.seq ? readySnapshot(0, both0, both1) : readySnapshot(1, both1, both0)
}

const STORAGE_ERRNO: ReadonlyMap<string, ErrnoCode> = new Map([
  ["QuotaExceededError", Errno.ENOSPC],
])

/**
 * Map a catalog storage failure to an errno while preserving typed failures intact: capability,
 * format, corruption and cancellation, a browser that must restart (`VfsError`), and storage that
 * is gone (`OWNER_LOST`). The reason `signal` aborted with stays as it is too.
 */
function catalogFailure(error: unknown, signal?: AbortSignal): Error {
  if (signal?.aborted && error === signal.reason) return error as Error
  if (error instanceof UnretiredCatalogWorkerError) {
    return catalogFailure(error.cause)
  }
  if (
    isStorageUnavailableError(error) ||
    error instanceof VfsError ||
    error instanceof VfsOwnerLostError ||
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

async function assertCatalogDirectoryEmpty(dir: FileSystemDirectoryHandle): Promise<void> {
  const entries = listed(dir)[Symbol.asyncIterator]()
  try {
    const first = await entries.next()
    if (!first.done) {
      throw new CorruptDiskError(
        VfsErrorCode.CorruptDisk,
        `Workspace catalog directory is non-empty without slot files (found "${first.value.name}")`,
      )
    }
  } finally {
    void entries.return?.()?.catch(() => {})
  }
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

export async function readOpfsCatalogSlots(
  admit?: RootAdmission,
): Promise<readonly [OpfsCatalogSlotRead, OpfsCatalogSlotRead] | undefined> {
  const root = await findStorageRoot("OPFS workspace catalog is unavailable", admit)
  if (!root) return undefined
  let dir: FileSystemDirectoryHandle
  try {
    dir = await root.openCatalog(false)
  } catch (error) {
    if (error instanceof DOMException && error.name === "NotFoundError") return undefined
    throw error
  }
  const [slot0, slot1] = await Promise.all([readSlotFile(dir, 0), readSlotFile(dir, 1)])
  if (slot0.kind === "missing" && slot1.kind === "missing") {
    await assertCatalogDirectoryEmpty(dir)
  }
  return [slot0, slot1]
}

export async function withOriginCatalogLock<T>(
  body: (assertHeld: AssertLockHeld) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const locks = requireWebLocks("Web Locks API is unavailable for workspace catalog")
  const outcome = Promise.withResolvers<T>()
  let refused: { readonly error: unknown } | undefined
  const assertHeld = (): void => {
    if (refused) throw refused.error
  }
  const lockPromise = locks.request(
    WORKSPACE_CATALOG_LOCK_NAME,
    { mode: "exclusive", ...(signal ? { signal } : {}) },
    async () => {
      try {
        outcome.resolve(await body(assertHeld))
      } catch (error) {
        if (error instanceof UnretiredCatalogWorkerError) {
          // Reject caller promptly while holding the exclusive catalog Web Lock until the
          // unstopped catalog OPFS worker's exit is proven (e.g. via retirement retry).
          outcome.reject(error.cause)
          await error.untilRetired
          return
        }
        outcome.reject(error)
      }
    },
  )
  void lockPromise.catch((error: unknown) => {
    const reason = signal?.aborted
      ? abortError(signal, "Catalog lock wait cancelled")
      : (classifyWebLockError(error, "Workspace catalog Web Lock is unavailable") ?? error)
    refused = { error: reason }
    outcome.reject(reason)
  })
  return outcome.promise
}

/**
 * Read the catalog without its lock. Another page can write between the reads of this one and make
 * a healthy catalog look damaged, most easily while it makes the first one. So damage counts only
 * once a second read, which holds the lock, finds it too. `signal` ends the wait for that lock.
 *
 * Two kinds of write can still overlap the second read. One was sent before its page knew that it had
 * lost the lock. The other comes after a clear of the site's data in Chromium: a page from before the
 * clear has other Web Locks than the new page that writes. A start that compares its storage root
 * notices that.
 */
async function readCatalogSnapshot(
  storage: Pick<OpfsCatalogStorage, "readSlots" | "withCatalogLock">,
  signal: AbortSignal | undefined,
): Promise<CatalogSnapshot> {
  const read = async () => selectCatalogSlots(await storage.readSlots())
  try {
    return await read()
  } catch (error) {
    if (!(error instanceof CorruptDiskError)) throw error
  }
  return storage.withCatalogLock(read, signal)
}

/**
 * `writer` for as long as the page knows that it holds the lock. A write it sent before it learned of
 * the loss still lands. It replaces a whole slot, so it can undo a change another page was told is saved.
 */
function whileHeld(writer: OpfsCatalogWriter, assertHeld: AssertLockHeld): OpfsCatalogWriter {
  return {
    flushSlot: (slot, expectedBytes) => writer.flushSlot(slot, expectedBytes),
    async writeSlot(slot, bytes) {
      assertHeld()
      await writer.writeSlot(slot, bytes)
    },
  }
}

/**
 * Single owner of crash-atomic two-slot OPFS catalog reads, unconditional Step 0 durable re-flush
 * barriers, recoverable bootstrap, and serialized single-row transactions.
 *
 * An operation's `signal` ends its waits for the catalog lock and for an OPFS handle, and rejects
 * with the abort's reason. Once its writer runs, the operation ignores the signal and finishes: a
 * transaction that rejects with the reason wrote nothing.
 */
export class OpfsWorkspaceCatalog {
  constructor(private readonly storage: OpfsCatalogStorage) {}

  /**
   * Read the current catalog snapshot (never creates or writes files). Takes the catalog lock only
   * to confirm apparent damage.
   */
  async readSnapshot(signal?: AbortSignal): Promise<CatalogSnapshot> {
    try {
      return await readCatalogSnapshot(this.storage, signal)
    } catch (error) {
      throw catalogFailure(error, signal)
    }
  }

  /**
   * Read the catalog under exclusive `waffle-workspace-catalog-lock` and unconditionally verify
   * and `flush()` the winning physical slot (Step 0) before returning.
   */
  async readDurableSnapshot(signal?: AbortSignal): Promise<CatalogSnapshot> {
    return this.locked(async () => {
      const snapshot = selectCatalogSlots(await this.storage.readSlots())
      if (snapshot.kind !== "ready") return snapshot
      await this.storage.withWriter(
        (writer) => writer.flushSlot(snapshot.activeSlot, snapshot.activeRaw),
        signal,
      )
      return snapshot
    }, signal)
  }

  /** Run `body` under the catalog lock, once no earlier catalog Worker waits to be retired. */
  private async locked<T>(
    body: (assertHeld: AssertLockHeld) => Promise<T>,
    signal: AbortSignal | undefined,
  ): Promise<T> {
    try {
      await raceAbort(Promise.resolve(this.storage.retirePending?.()), signal)
      return await this.storage.withCatalogLock(body, signal)
    } catch (error) {
      throw catalogFailure(error, signal)
    }
  }

  /**
   * Execute one atomic read -> unconditional Step 0 durable flush -> validate -> single-row merge
   * -> sequence allocation -> inactive-slot write+flush transaction inside ONE exclusive lock.
   */
  async transact<T>(
    mutate: (
      rows: ReadonlyMap<WorkspaceId, CatalogRow>,
      snapshot: CatalogSnapshot,
    ) => CatalogMutation<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    return this.locked(
      (assertHeld) => this.runLockedTransaction(mutate, assertHeld, signal),
      signal,
    )
  }

  /**
   * Unconditionally establish durable dual-slot publication for `id` under
   * `waffle-workspace-catalog-lock` (zero no-op short-circuit):
   * - If `id` is not `state === "active"` in the winning slot, returns `undefined`.
   * - If BOTH physical slots are valid and visibly record `id` as `"active"`, unconditionally
   *   verify and `flush()` BOTH physical slots via `SyncAccessHandle` so an earlier failed
   *   second-slot `flush()` can never leave a durable `"draft"` behind.
   * - Otherwise (sibling is `"draft"`, missing `id`, or torn/invalid), execute Step 0 (`flush()`
   *   the winning slot), write a rotated snapshot with `id` as `"active"` to the sibling slot,
   *   and `flush()` it.
   */
  async ensureDurablePublication(
    id: WorkspaceId,
    signal?: AbortSignal,
  ): Promise<WorkspaceInfo | undefined> {
    return this.locked(async (assertHeld) => {
      const snapshot = selectCatalogSlots(await this.storage.readSlots())
      if (snapshot.kind !== "ready") return undefined
      const existing = snapshot.rows.get(id)
      if (!isVisibleRow(existing)) return undefined
      const siblingSlot: 0 | 1 = snapshot.activeSlot === 0 ? 1 : 0
      const siblingIsActive =
        snapshot.otherRaw !== undefined &&
        snapshot.otherRows?.get(id)?.state === CatalogRowState.ACTIVE
      await this.storage.withWriter(async (unguarded) => {
        const writer = whileHeld(unguarded, assertHeld)
        await writer.flushSlot(snapshot.activeSlot, snapshot.activeRaw)
        if (siblingIsActive && snapshot.otherRaw) {
          await writer.flushSlot(siblingSlot, snapshot.otherRaw)
          return
        }
        const nextRows = new Map(snapshot.rows)
        nextRows.set(id, { state: CatalogRowState.ACTIVE, info: existing.info })
        await writer.writeSlot(siblingSlot, encodeCatalogSlot(snapshot.activeSeq + 1n, nextRows))
      }, signal)
      return rowInfo(existing)
    }, signal)
  }

  private async runLockedTransaction<T>(
    mutate: (
      rows: ReadonlyMap<WorkspaceId, CatalogRow>,
      snapshot: CatalogSnapshot,
    ) => CatalogMutation<T>,
    assertHeld: AssertLockHeld,
    signal: AbortSignal | undefined,
  ): Promise<T> {
    const snapshot = selectCatalogSlots(await this.storage.readSlots())
    const change = mutate(snapshot.rows, snapshot)
    if (change.kind === "noop") return change.result

    const nextRows = new Map(snapshot.rows)
    if (change.kind === "set") nextRows.set(change.id, change.row)
    else nextRows.delete(change.id)

    await this.storage.withWriter(async (unguarded) => {
      const writer = whileHeld(unguarded, assertHeld)
      if (snapshot.kind === "uninitialized") {
        await this.bootstrapAndWrite(writer, nextRows)
        return
      }
      // Step 0: unconditionally verify and flush the winning slot before overwriting its sibling.
      await writer.flushSlot(snapshot.activeSlot, snapshot.activeRaw)
      const nextSeq = snapshot.activeSeq + 1n
      const targetSlot: 0 | 1 = snapshot.activeSlot === 0 ? 1 : 0
      await writer.writeSlot(targetSlot, encodeCatalogSlot(nextSeq, nextRows))
    }, signal)
    return change.result
  }

  private async bootstrapAndWrite(
    writer: OpfsCatalogWriter,
    nextRows: ReadonlyMap<WorkspaceId, CatalogRow>,
  ): Promise<void> {
    const empty = new Map<WorkspaceId, CatalogRow>()
    await writer.writeSlot(0, encodeCatalogSlot(1n, empty))
    await writer.writeSlot(1, encodeCatalogSlot(2n, empty))
    await writer.writeSlot(0, encodeCatalogSlot(3n, nextRows))
  }
}

export interface CatalogRowEntry {
  readonly row: CatalogRow
  readonly incompletePublication: boolean
}

/**
 * Notes the present OPFS root, and refuses any other from then on. Call it before the first Web Lock.
 * The lookup fails as a catalog read does.
 */
export async function admitPresentRoot(): Promise<RootAdmission> {
  try {
    return admitOnly(await findOpfsRoot("OPFS workspace catalog is unavailable"))
  } catch (error) {
    throw catalogFailure(error)
  }
}

/**
 * `id`'s catalog row and dual-slot publication state from OPFS, or undefined where absent.
 * Never creates or writes files. Storage capability, corruption, and newer-format errors propagate.
 * `admit` sees the root of every read, so damage in storage made since a clear is never reported.
 * `signal` ends a wait for the catalog lock.
 */
export async function readCatalogEntry(
  id: WorkspaceId,
  admit?: RootAdmission,
  signal?: AbortSignal,
): Promise<CatalogRowEntry | undefined> {
  try {
    const snapshot = await readCatalogSnapshot(
      { readSlots: () => readOpfsCatalogSlots(admit), withCatalogLock: withOriginCatalogLock },
      signal,
    )
    const row = snapshot.rows.get(id)
    if (!row) return undefined
    return { row, incompletePublication: isIncompletePublication(id, snapshot) }
  } catch (error) {
    throw catalogFailure(error, signal)
  }
}

/**
 * `id`'s catalog row from OPFS, or undefined where the origin has no catalog or no row for `id`.
 * Never creates or writes files. Storage capability, corruption, and newer-format errors propagate.
 */
export async function readCatalogRow(id: WorkspaceId): Promise<CatalogRow | undefined> {
  return (await readCatalogEntry(id))?.row
}

import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { crc32 } from "../vfs/diskfs/crc32.js"
import { CorruptDiskError } from "../vfs/diskfs/format.js"
import {
  DISKFS_OPFS_META,
  DISKFS_OPFS_ROOT,
  WORKSPACE_CATALOG_DIR,
  workspaceCatalogSlotName,
} from "../vfs/diskfs/opfs-layout.js"
import { OpfsIoHost, runtimeOpfsIoHost } from "../vfs/diskfs/opfs-io-host.js"
import { workspaceLockName } from "../vfs/diskfs/workspace-lock.js"
import {
  OpfsWorkspaceCatalog,
  WORKSPACE_CATALOG_LOCK_NAME,
  decodeCatalogSlot,
  encodeCatalogSlot,
  readCatalogRow,
  selectCatalogSlots,
  type CatalogRow,
  type OpfsCatalogSlotRead,
  type OpfsCatalogStorage,
} from "../vfs/diskfs/workspace-catalog.js"
import { Errno, VfsErrnoError } from "../vfs/errno.js"
import {
  createBrowserCatalogStorage,
  createOpfsWorkspacesApi,
} from "../vfs/public/browser-workspaces.js"
import type { WorkspaceInfo } from "../vfs/public/types.js"
import { UnsupportedFormatError } from "../vfs/worker/protocol.js"
import {
  installFakeBrowserStorage,
  ROOT_LOOKUP,
  type FakeBrowserStorage,
} from "./fixtures/fake-browser-storage.js"
import { TestOpfsWorker, testOpfsWorker } from "./fixtures/opfs-worker.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"

const encoder = new TextEncoder()

/**
 * Faulting two-slot OPFS catalog backing with separate visible (unflushed) and durable (flushed)
 * byte images per slot. Simulates OS/OPFS page-cache visibility before flush and crash rollback to
 * durable bytes on restart.
 */
class FaultingOpfsCatalog implements OpfsCatalogStorage {
  dirExists = false
  visible: [Uint8Array | undefined, Uint8Array | undefined] = [undefined, undefined]
  durable: [Uint8Array | undefined, Uint8Array | undefined] = [undefined, undefined]
  flushCalls: (0 | 1)[] = []
  writeCalls: (0 | 1)[] = []
  failNextWrite:
    | { readonly kind: "before-write" | "torn" | "after-write-before-flush"; readonly error: Error }
    | undefined
  failNextFlush: Error | undefined
  failFlushSlot: ((slot: 0 | 1) => Error | undefined) | undefined
  private locked = false
  private readonly waiters: (() => void)[] = []

  crash(): void {
    this.visible = [this.durable[0]?.slice(), this.durable[1]?.slice()]
  }

  async readSlots(): Promise<readonly [OpfsCatalogSlotRead, OpfsCatalogSlotRead] | undefined> {
    if (!this.dirExists) return undefined
    return [
      this.visible[0] ? { kind: "present", bytes: this.visible[0].slice() } : { kind: "missing" },
      this.visible[1] ? { kind: "present", bytes: this.visible[1].slice() } : { kind: "missing" },
    ]
  }

  async withCatalogLock<T>(body: (assertHeld: () => void) => Promise<T>): Promise<T> {
    if (this.locked) {
      await new Promise<void>((resolve) => this.waiters.push(resolve))
    }
    this.locked = true
    try {
      return await body(() => {})
    } finally {
      const next = this.waiters.shift()
      if (next) next()
      else this.locked = false
    }
  }

  async withWriter<T>(
    run: (writer: {
      writeSlot(slot: 0 | 1, bytes: Uint8Array): Promise<void>
      flushSlot(slot: 0 | 1, expectedBytes: Uint8Array): Promise<void>
    }) => Promise<T>,
  ): Promise<T> {
    return run({
      writeSlot: async (slot, bytes) => {
        this.dirExists = true
        this.writeCalls.push(slot)
        const fault = this.failNextWrite
        this.failNextWrite = undefined
        if (fault?.kind === "before-write") throw fault.error
        if (fault?.kind === "torn") {
          this.visible[slot] = bytes.slice(0, Math.max(1, Math.floor(bytes.byteLength / 2)))
          this.durable[slot] = this.visible[slot]!.slice()
          throw fault.error
        }
        this.visible[slot] = bytes.slice()
        if (fault?.kind === "after-write-before-flush") throw fault.error
        this.durable[slot] = bytes.slice()
      },
      flushSlot: async (slot, expectedBytes) => {
        this.flushCalls.push(slot)
        const slotErr = this.failFlushSlot?.(slot)
        if (slotErr) throw slotErr
        if (this.failNextFlush) {
          const err = this.failNextFlush
          this.failNextFlush = undefined
          throw err
        }
        const current = this.visible[slot]
        if (!current || !bytesEqual(current, expectedBytes)) {
          throw new VfsErrnoError(Errno.EIO, "Winning catalog slot diverged before flush")
        }
        this.durable[slot] = current.slice()
      },
    })
  }
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function sampleInfo(id: string, name = "ws"): WorkspaceInfo {
  return {
    id,
    name,
    backend: "opfs",
    format: "waffle-diskfs-v1",
    retention: "persistent",
    metadata: {},
    metadataVersion: 1,
  }
}

function futureVersionSlot(seq: bigint): Uint8Array {
  const payload = encoder.encode('{"rows":{}}')
  const buf = new Uint8Array(28 + payload.byteLength)
  const view = new DataView(buf.buffer)
  buf.set(encoder.encode("WFCAT001"), 0)
  view.setUint32(8, 2, true)
  view.setBigUint64(12, seq, true)
  view.setUint32(20, payload.byteLength, true)
  buf.set(payload, 24)
  view.setUint32(24 + payload.byteLength, crc32(buf, 0, 24 + payload.byteLength), true)
  return buf
}

async function rejection(work: Promise<unknown>): Promise<unknown> {
  return work.then(
    () => new Error("expected rejection"),
    (error: unknown) => error,
  )
}

async function collect(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

describe("two-slot OPFS workspace catalog format and selection", () => {
  test("exhaustive 2-slot selection: uninitialized, interrupted bootstrap, lone valid, tie-break, dual corruption, future version, prototype keys", () => {
    // Missing dir & empty dir -> uninitialized
    expect(selectCatalogSlots(undefined)).toMatchObject({ kind: "uninitialized", activeSeq: 0n })
    expect(selectCatalogSlots([{ kind: "missing" }, { kind: "missing" }])).toMatchObject({
      kind: "uninitialized",
      activeSeq: 0n,
    })

    // Interrupted first bootstrap: (torn/zero slot-0, missing slot-1) -> uninitialized
    expect(
      selectCatalogSlots([{ kind: "present", bytes: new Uint8Array(12) }, { kind: "missing" }]),
    ).toMatchObject({ kind: "uninitialized", activeSeq: 0n })

    // Prototype-safe keys ("constructor", "__proto__") round-trip inside a Map
    const protoRows = new Map<string, CatalogRow>([
      ["constructor", { state: "active", info: sampleInfo("constructor", "ctor") }],
      ["__proto__", { state: "active", info: sampleInfo("__proto__", "proto") }],
    ])
    const s5 = encodeCatalogSlot(5n, protoRows)
    const decoded = decodeCatalogSlot(s5)
    expect(decoded.kind).toBe("valid")
    if (decoded.kind !== "valid") throw new Error("expected valid")
    expect(decoded.rows.get("constructor")?.info.name).toBe("ctor")
    expect(decoded.rows.get("__proto__")?.info.name).toBe("proto")
    expect(decoded.rows.get("toString")).toBeUndefined()

    // Lone valid wins without renumbering seq > 1
    const lone0 = selectCatalogSlots([
      { kind: "present", bytes: s5 },
      { kind: "present", bytes: new Uint8Array([1, 2, 3]) },
    ])
    expect(lone0).toMatchObject({ kind: "ready", activeSlot: 0, activeSeq: 5n })
    const lone1 = selectCatalogSlots([{ kind: "missing" }, { kind: "present", bytes: s5 }])
    expect(lone1).toMatchObject({ kind: "ready", activeSlot: 1, activeSeq: 5n })

    // Higher seq wins
    const s6 = encodeCatalogSlot(6n, new Map())
    expect(
      selectCatalogSlots([
        { kind: "present", bytes: s5 },
        { kind: "present", bytes: s6 },
      ]),
    ).toMatchObject({ kind: "ready", activeSlot: 1, activeSeq: 6n })

    // Equal seq with identical bytes is valid; differing bytes fails closed with CorruptDiskError
    expect(
      selectCatalogSlots([
        { kind: "present", bytes: s5 },
        { kind: "present", bytes: s5.slice() },
      ]),
    ).toMatchObject({ kind: "ready", activeSeq: 5n })
    const s5Different = encodeCatalogSlot(5n, new Map())
    expect(() =>
      selectCatalogSlots([
        { kind: "present", bytes: s5 },
        { kind: "present", bytes: s5Different },
      ]),
    ).toThrow(CorruptDiskError)

    // Established corruption: (torn, torn) and (missing, torn) fail closed (NEVER empty)
    expect(() =>
      selectCatalogSlots([
        { kind: "present", bytes: new Uint8Array(8) },
        { kind: "present", bytes: new Uint8Array(8) },
      ]),
    ).toThrow(CorruptDiskError)
    expect(() =>
      selectCatalogSlots([{ kind: "missing" }, { kind: "present", bytes: new Uint8Array(8) }]),
    ).toThrow(CorruptDiskError)

    // Trailing garbage past exact 28 + payloadLen makes a slot torn
    const trailing = new Uint8Array(s5.byteLength + 1)
    trailing.set(s5)
    expect(decodeCatalogSlot(trailing)).toEqual({ kind: "torn" })

    // Future version > 1 with valid magic & CRC throws UnsupportedFormatError even beside a higher-seq v1 slot
    expect(() =>
      selectCatalogSlots([
        { kind: "present", bytes: s5 },
        { kind: "present", bytes: futureVersionSlot(7n) },
      ]),
    ).toThrow(UnsupportedFormatError)
    expect(() =>
      selectCatalogSlots([
        { kind: "present", bytes: futureVersionSlot(2n) },
        { kind: "present", bytes: s5 },
      ]),
    ).toThrow(UnsupportedFormatError)
    expect(() =>
      selectCatalogSlots([
        { kind: "present", bytes: s5 },
        { kind: "present", bytes: futureVersionSlot(2n) },
      ]),
    ).toThrow(UnsupportedFormatError)
  })
})

describe("FaultingOpfsCatalog Step 0 durable re-flush barrier & bootstrap recovery", () => {
  test("failed flush after complete write -> Step 0 re-flush on retry -> torn sibling write + crash recovers seq cleanly", async () => {
    const backing = new FaultingOpfsCatalog()
    const catalog = new OpfsWorkspaceCatalog(backing)

    // Initial bootstrap + row A at seq 3 (slot 0 = seq 3, slot 1 = seq 2)
    await catalog.transact(() => ({
      kind: "set",
      id: "ws-a",
      row: { state: "active", info: sampleInfo("ws-a", "A") },
      result: undefined,
    }))
    expect((await catalog.readSnapshot()).activeSeq).toBe(3n)

    // Next write (seq 4 to slot 1) writes complete bytes visibly, then flush FAILS!
    backing.failNextWrite = {
      kind: "after-write-before-flush",
      error: new DOMException("flush failed", "UnknownError"),
    }
    await expect(
      catalog.transact(() => ({
        kind: "set",
        id: "ws-b",
        row: { state: "active", info: sampleInfo("ws-b", "B") },
        result: undefined,
      })),
    ).rejects.toThrow()

    // Visible slot 1 now holds seq 4, durable slot 1 still holds seq 2!
    expect(decodeCatalogSlot(backing.visible[1]!)).toMatchObject({ kind: "valid", seq: 4n })
    expect(decodeCatalogSlot(backing.durable[1]!)).toMatchObject({ kind: "valid", seq: 2n })

    // If Step 0 flush itself fails, sibling slot 0 MUST NOT be touched!
    const slot0Before = backing.visible[0]!.slice()
    backing.failNextFlush = new DOMException("step0 flush failed", "UnknownError")
    await expect(
      catalog.transact(() => ({
        kind: "set",
        id: "ws-c",
        row: { state: "active", info: sampleInfo("ws-c", "C") },
        result: undefined,
      })),
    ).rejects.toThrow()
    expect(backing.visible[0]).toEqual(slot0Before)

    // Now retry: Step 0 re-flushes winning slot 1 (seq 4 -> durable!), THEN seq 5 write to slot 0 TEARS!
    backing.flushCalls.length = 0
    backing.failNextWrite = {
      kind: "torn",
      error: new DOMException("power loss mid-write", "UnknownError"),
    }
    await expect(
      catalog.transact(() => ({
        kind: "set",
        id: "ws-c",
        row: { state: "active", info: sampleInfo("ws-c", "C") },
        result: undefined,
      })),
    ).rejects.toThrow()
    expect(backing.flushCalls).toEqual([1])

    // Simulate full crash (discard unflushed visible bytes, keep only durable bytes):
    // Because Step 0 flushed slot 1 (seq 4) before slot 0 tore, seq 4 survives!
    backing.crash()
    const restarted = new OpfsWorkspaceCatalog(backing)
    const recovered = await restarted.readSnapshot()
    expect(recovered.kind).toBe("ready")
    expect(recovered.activeSeq).toBe(4n)
    expect(recovered.rows.has("ws-a")).toBe(true)
    expect(recovered.rows.has("ws-b")).toBe(true)
    expect(recovered.rows.has("ws-c")).toBe(false)
  })

  test("interrupted first bootstrap (torn slot-0, missing slot-1) recovers cleanly on next create", async () => {
    const backing = new FaultingOpfsCatalog()
    const catalog = new OpfsWorkspaceCatalog(backing)

    backing.failNextWrite = {
      kind: "torn",
      error: new DOMException("bootstrap torn", "UnknownError"),
    }
    await expect(
      catalog.transact(() => ({
        kind: "set",
        id: "ws-1",
        row: { state: "active", info: sampleInfo("ws-1", "one") },
        result: undefined,
      })),
    ).rejects.toThrow()

    // Interrupted bootstrap reads as empty/uninitialized (zero rows ever issued)
    backing.crash()
    const restarted = new OpfsWorkspaceCatalog(backing)
    expect(await restarted.readSnapshot()).toMatchObject({ kind: "uninitialized", activeSeq: 0n })

    // Next transaction re-bootstraps slot-0 (seq=1), slot-1 (seq=2), then writes row at seq=3!
    await restarted.transact(() => ({
      kind: "set",
      id: "ws-2",
      row: { state: "active", info: sampleInfo("ws-2", "two") },
      result: undefined,
    }))
    const after = await restarted.readSnapshot()
    expect(after.kind).toBe("ready")
    expect(after.activeSeq).toBe(3n)
    expect(after.rows.get("ws-2")?.info.name).toBe("two")
  })

  test("P0 #3: sequence reuse with differing bytes by another tab triggers Step 0 re-flush before slot rotation", async () => {
    const backing = new FaultingOpfsCatalog()
    const tabA = new OpfsWorkspaceCatalog(backing)
    const tabB = new OpfsWorkspaceCatalog(backing)

    // Bootstrap + seq 3 in slot 0, then seq 4 (bytes X) in slot 1 flushed by tabA
    await tabA.transact(() => ({
      kind: "set",
      id: "ws-a",
      row: { state: "active", info: sampleInfo("ws-a", "A") },
      result: undefined,
    }))
    await tabA.transact(() => ({
      kind: "set",
      id: "ws-b",
      row: { state: "active", info: sampleInfo("ws-b", "B-from-A") },
      result: undefined,
    }))
    expect((await tabA.readSnapshot()).activeSeq).toBe(4n)

    // Damage slot 1 (seq 4); tabB recovers from slot 0 (seq 3), writes DIFFERENT bytes Y at seq 4,
    // and fails flush() so Y is visible in slot 1 but NOT yet durable!
    backing.visible[1] = new Uint8Array(12)
    backing.durable[1] = new Uint8Array(12)
    backing.failNextWrite = {
      kind: "after-write-before-flush",
      error: new VfsErrnoError(Errno.EIO, "tabB flush failed"),
    }
    const tabBErr = await rejection(
      tabB.transact(() => ({
        kind: "set",
        id: "ws-c",
        row: { state: "active", info: sampleInfo("ws-c", "C-from-B") },
        result: undefined,
      })),
    )
    expect(tabBErr).toBeInstanceOf(VfsErrnoError)

    // tabA now enters transact() while its cached proof is still (slot 1, seq 4, bytes X).
    // Even though slot 1 has seq 4 again, bytes Y !== X, so tabA MUST Step 0 re-flush slot 1
    // BEFORE overwriting slot 0 (which tears and crashes)!
    backing.flushCalls.length = 0
    backing.failNextWrite = {
      kind: "torn",
      error: new VfsErrnoError(Errno.EIO, "tabA torn write on slot 0"),
    }
    expect(
      await rejection(
        tabA.transact(() => ({
          kind: "set",
          id: "ws-d",
          row: { state: "active", info: sampleInfo("ws-d", "D") },
          result: undefined,
        })),
      ),
    ).toBeInstanceOf(VfsErrnoError)
    expect(backing.flushCalls).toEqual([1])

    // Simulate power loss: durable slot 1 (Y from tabB) survives even though slot 0 tore!
    backing.crash()
    const recovered = await new OpfsWorkspaceCatalog(backing).readSnapshot()
    expect(recovered.kind).toBe("ready")
    expect(recovered.activeSeq).toBe(4n)
    expect(recovered.rows.get("ws-c")?.info.name).toBe("C-from-B")
    expect(recovered.rows.has("ws-b")).toBe(false)
  })

  test("R2 P0 #2: identical byte rewrite by another tab after slot damage still triggers unconditional Step 0 flush", async () => {
    const backing = new FaultingOpfsCatalog()
    const clientA = new OpfsWorkspaceCatalog(backing)
    const clientB = new OpfsWorkspaceCatalog(backing)

    // Client A bootstraps seq 3 in slot 0 and flushes metadata update at seq 4 in slot 1
    await clientA.transact(() => ({
      kind: "set",
      id: "ws-a",
      row: { state: "active", info: sampleInfo("ws-a", "A") },
      result: undefined,
    }))
    const updatedInfo = {
      ...sampleInfo("ws-a", "A"),
      metadata: { note: "v2" },
      metadataVersion: 2,
    }
    await clientA.transact(() => ({
      kind: "set",
      id: "ws-a",
      row: { state: "active", info: updatedInfo },
      result: undefined,
    }))
    expect((await clientA.readSnapshot()).activeSeq).toBe(4n)

    // Damage slot 1 in BOTH visible and durable images; client B replays the IDENTICAL metadata
    // update from seq 3 and fails BEFORE flush() so visible slot 1 matches A's old bytes byte-for-byte
    // while durable slot 1 is still torn!
    backing.visible[1] = new Uint8Array(12)
    backing.durable[1] = new Uint8Array(12)
    backing.failNextWrite = {
      kind: "after-write-before-flush",
      error: new VfsErrnoError(Errno.EIO, "clientB flush failed"),
    }
    expect(
      await rejection(
        clientB.transact(() => ({
          kind: "set",
          id: "ws-a",
          row: { state: "active", info: updatedInfo },
          result: undefined,
        })),
      ),
    ).toBeInstanceOf(VfsErrnoError)

    // Client A now runs its next write which tears slot 0. Because Step 0 runs unconditionally,
    // client A flushes slot 1 BEFORE tearing slot 0, so crash() recovers seq 4 (NOT CORRUPT_DISK)!
    backing.flushCalls.length = 0
    backing.failNextWrite = {
      kind: "torn",
      error: new VfsErrnoError(Errno.EIO, "clientA tore slot 0"),
    }
    expect(
      await rejection(
        clientA.transact(() => ({
          kind: "set",
          id: "ws-b",
          row: { state: "active", info: sampleInfo("ws-b", "B") },
          result: undefined,
        })),
      ),
    ).toBeInstanceOf(VfsErrnoError)
    expect(backing.flushCalls).toEqual([1])

    backing.crash()
    const recovered = await new OpfsWorkspaceCatalog(backing).readSnapshot()
    expect(recovered.kind).toBe("ready")
    expect(recovered.activeSeq).toBe(4n)
    expect(recovered.rows.get("ws-a")?.info.metadataVersion).toBe(2)
    expect(recovered.rows.has("ws-b")).toBe(false)
  })
})

/**
 * I/O Workers that run on after `terminate()`, as a browser's may. Those stopped while `id` has a
 * catalog row exit at once; the first one stopped after that waits for the test.
 */
class LingeringWorkers {
  private lingering = true
  private readonly workers: TestOpfsWorker[] = []
  private readonly last = Promise.withResolvers<TestOpfsWorker>()

  constructor(private readonly id: string) {
    this.last.promise.catch(() => {})
  }

  readonly launch = (): Worker => {
    const worker = new TestOpfsWorker()
    worker.delayExit = this.lingering
    this.workers.push(worker)
    worker.stopping.promise.then(() => this.stopped(worker)).catch(this.last.reject)
    return worker.asWorker()
  }

  /** The Worker that deleted the row, stopped and still running. */
  afterDelete(): Promise<TestOpfsWorker> {
    return this.last.promise
  }

  /** Every Worker exits: a stopped one now, any other as soon as it is stopped. */
  exitAll(): void {
    this.lingering = false
    for (const worker of this.workers) {
      worker.delayExit = false
      if (worker.terminated) worker.exit()
    }
  }

  private async stopped(worker: TestOpfsWorker): Promise<void> {
    if (await readCatalogRow(this.id)) worker.exit()
    else this.last.resolve(worker)
  }
}

/** Leave `id` in the catalog as a draft whose creator is gone. */
async function abandonDraft(id: string): Promise<void> {
  await new OpfsWorkspaceCatalog(createBrowserCatalogStorage()).transact(() => ({
    kind: "set",
    id,
    row: { state: "draft", info: sampleInfo(id, "abandoned") },
    result: undefined,
  }))
}

/** Start `storage.retire()`, and answer with what it first waits for: nothing if it never waits. */
async function retireWaiting(storage: FakeBrowserStorage) {
  const waiting = Promise.withResolvers<readonly string[]>()
  const retired = storage.retire(waiting.resolve)
  const work = await Promise.race([waiting.promise, retired.then(() => [])])
  return { work, retired }
}

describe("continuous creator lock, draft sweeps, and concurrent cross-page catalog mutations", () => {
  let storage: FakeBrowserStorage

  beforeEach(() => {
    storage = installFakeBrowserStorage()
  })
  /** What a test holds back, let go before its storage retires, even if the test failed. */
  const releases: (() => void)[] = []
  afterEach(async () => {
    for (const release of releases.splice(0)) release()
    await storage.retire()
  }, SUBPROCESS_TEST_MS)

  test("continuous creator lock blocks competing list() sweep at both after-draft-row and after-format gaps", async () => {
    const stagesSeen: string[] = []
    let expectedIds: string[] = []
    const peer = createOpfsWorkspacesApi()
    const creator = createOpfsWorkspacesApi({
      onDraftStage: async (stage, id) => {
        stagesSeen.push(stage)
        // Creator MUST already hold the exclusive workspace lock at BOTH stages!
        expect(storage.locks.held(`waffle-diskfs-lock-${id}`)).toBe(true)
        if (stage !== "between-publish-slots") {
          // A competing page running list() sees the draft row and launches an abandoned-draft sweep,
          // which tries ifAvailable lock, gets EBUSY, and leaves the live draft untouched!
          expect((await peer.list()).map((w) => w.id)).toEqual(expectedIds)
          await new Promise((resolve) => setTimeout(resolve, 10))
          expect((await readCatalogRow(id))?.state).toBe("draft")
        }
      },
    })

    const created = await creator.create({ name: "continuous-create" })
    expect(stagesSeen).toEqual(["after-draft-row", "after-format", "between-publish-slots"])
    expect(await peer.list()).toEqual([created])

    // Same continuous-lock check for import()!
    const archive = await collect(creator.export(created.id))
    stagesSeen.length = 0
    expectedIds = [created.id]
    const imported = await creator.import(new Blob([new Uint8Array(archive)]).stream(), {
      name: "continuous-import",
    })
    expect(stagesSeen).toEqual(["after-draft-row", "after-format", "between-publish-slots"])
    expect((await peer.list()).map((w) => w.name).toSorted()).toEqual([
      "continuous-create",
      "continuous-import",
    ])
    expect(storage.locks.held(`waffle-diskfs-lock-${imported.id}`)).toBe(false)
  })

  test("P0 #1: create and import publish active to BOTH slots; corrupting either slot never deletes saved files, and 2nd-slot failure rejects without deleting active data", async () => {
    const api = createOpfsWorkspacesApi()
    const created = await api.create({ name: "dual-slot-create" })
    const catDir = storage.opfs.peekDirectory(WORKSPACE_CATALOG_DIR)!
    for (const slot of [0, 1] as const) {
      const decoded = decodeCatalogSlot(catDir.peekFile(workspaceCatalogSlotName(slot))!)
      expect(decoded.kind).toBe("valid")
      if (decoded.kind === "valid") expect(decoded.rows.get(created.id)?.state).toBe("active")
    }

    // Write a file, close, corrupt CRC of the higher-seq slot, call list() from a fresh API -> survives!
    const session = await api.open(created.id)
    const fh = await session.filesystem.open("saved.txt", {
      access: "write",
      create: true,
      truncate: true,
    })
    await fh.write(encoder.encode("survives-single-slot-corruption"))
    await fh.close()
    await session.close()

    const archive = await collect(api.export(created.id))
    const s0 = decodeCatalogSlot(catDir.peekFile(workspaceCatalogSlotName(0))!)
    const s1 = decodeCatalogSlot(catDir.peekFile(workspaceCatalogSlotName(1))!)
    const activeSlot: 0 | 1 = s0.kind === "valid" && s1.kind === "valid" && s0.seq > s1.seq ? 0 : 1
    const corrupted = catDir.peekFile(workspaceCatalogSlotName(activeSlot))!.slice()
    corrupted[corrupted.byteLength - 1]! ^= 0xff
    catDir.setFile(workspaceCatalogSlotName(activeSlot), corrupted)

    const fresh = createOpfsWorkspacesApi()
    expect((await fresh.list()).map((w) => w.id)).toEqual([created.id])
    await new Promise((resolve) => setTimeout(resolve, 20))
    const reopened = await fresh.open(created.id, { writable: false })
    expect(new TextDecoder().decode((await reopened.filesystem.readFile("saved.txt")).bytes)).toBe(
      "survives-single-slot-corruption",
    )
    await reopened.close()

    // Same dual-slot proof for import()
    const imported = await fresh.import(new Blob([new Uint8Array(archive)]).stream(), {
      name: "dual-slot-import",
    })
    for (const slot of [0, 1] as const) {
      const decoded = decodeCatalogSlot(catDir.peekFile(workspaceCatalogSlotName(slot))!)
      expect(decoded.kind).toBe("valid")
      if (decoded.kind === "valid") expect(decoded.rows.get(imported.id)?.state).toBe("active")
    }
    const imp0 = decodeCatalogSlot(catDir.peekFile(workspaceCatalogSlotName(0))!)
    const imp1 = decodeCatalogSlot(catDir.peekFile(workspaceCatalogSlotName(1))!)
    const impActive: 0 | 1 =
      imp0.kind === "valid" && imp1.kind === "valid" && imp0.seq > imp1.seq ? 0 : 1
    const badImp = catDir.peekFile(workspaceCatalogSlotName(impActive))!.slice()
    badImp[badImp.byteLength - 1]! ^= 0xff
    catDir.setFile(workspaceCatalogSlotName(impActive), badImp)
    expect((await createOpfsWorkspacesApi().list()).map((w) => w.id)).toContain(imported.id)
    await new Promise((resolve) => setTimeout(resolve, 20))
    const reopenedImp = await createOpfsWorkspacesApi().open(imported.id, { writable: false })
    expect(
      new TextDecoder().decode((await reopenedImp.filesystem.readFile("saved.txt")).bytes),
    ).toBe("survives-single-slot-corruption")
    await reopenedImp.close()

    // Failure during the 2nd publication write with persistent QuotaExceededError rejects for both
    // create() and import(), hides the unsafe (active, draft) row from list()/inspect(), refuses
    // writable open/export/setMetadata with ENOSPC, and once quota clears recovers to (active, active)
    // so a subsequent single-slot CRC flip NEVER deletes saved files!
    const verifyIncompletePublicationGuard = async (
      kind: "create" | "import",
      label: string,
    ): Promise<void> => {
      const baseStorage = createBrowserCatalogStorage()
      let quotaExceeded = false
      let halfPublishedId: string | undefined
      const quotaStorage: OpfsCatalogStorage = {
        readSlots: () => baseStorage.readSlots(),
        retirePending: () => baseStorage.retirePending?.() ?? Promise.resolve(),
        withCatalogLock: (body) => baseStorage.withCatalogLock(body),
        withWriter: (run) =>
          baseStorage.withWriter((writer) =>
            run({
              flushSlot: (slot, bytes) => writer.flushSlot(slot, bytes),
              writeSlot: (slot, bytes) => {
                if (quotaExceeded) {
                  return Promise.reject(new DOMException("Quota exceeded", "QuotaExceededError"))
                }
                return writer.writeSlot(slot, bytes)
              },
            }),
          ),
      }
      const guardedApi = createOpfsWorkspacesApi({
        catalogStorage: quotaStorage,
        onDraftStage: (stage, id) => {
          if (stage === "between-publish-slots") {
            halfPublishedId = id
            quotaExceeded = true
          }
        },
      })
      const createOrImport =
        kind === "create"
          ? guardedApi.create({ name: label })
          : guardedApi.import(new Blob([new Uint8Array(archive)]).stream(), { name: label })
      expect(await rejection(createOrImport)).toMatchObject({ errno: Errno.ENOSPC })
      expect(halfPublishedId).toBeDefined()
      const id = halfPublishedId!
      expect((await readCatalogRow(id))?.state).toBe("active")
      expect(storage.opfs.peekDirectory(DISKFS_OPFS_ROOT)?.hasDirectory(id)).toBe(true)

      // (a) While quota remains exceeded: fresh client omits row from list(), never sweeps it,
      // and refuses open/setMetadata/export with ENOSPC (inspect -> ENOENT).
      const freshBlocked = createOpfsWorkspacesApi({ catalogStorage: quotaStorage })
      expect((await freshBlocked.list()).some((w) => w.id === id)).toBe(false)
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(storage.opfs.peekDirectory(DISKFS_OPFS_ROOT)?.hasDirectory(id)).toBe(true)
      expect(await rejection(freshBlocked.inspect(id))).toMatchObject({ errno: Errno.ENOENT })
      expect(await rejection(freshBlocked.open(id))).toMatchObject({ errno: Errno.ENOSPC })
      expect(await rejection(freshBlocked.setMetadata(id, { k: "v" }))).toMatchObject({
        errno: Errno.ENOSPC,
      })
      expect(await rejection(collect(freshBlocked.export(id)))).toMatchObject({
        errno: Errno.ENOSPC,
      })

      // (b) Once quota clears: fresh client recovers (active, draft) -> (active, active),
      // saves a file, closes, flips 1 CRC byte in the active slot, and list() preserves it!
      quotaExceeded = false
      const freshRecovered = createOpfsWorkspacesApi({ catalogStorage: quotaStorage })
      expect((await freshRecovered.list()).some((w) => w.id === id)).toBe(true)
      for (const slot of [0, 1] as const) {
        const decoded = decodeCatalogSlot(catDir.peekFile(workspaceCatalogSlotName(slot))!)
        expect(decoded.kind).toBe("valid")
        if (decoded.kind === "valid") expect(decoded.rows.get(id)?.state).toBe("active")
      }
      const ws = await freshRecovered.open(id)
      const f = await ws.filesystem.open("post-recovery.txt", {
        access: "write",
        create: true,
        truncate: true,
      })
      await f.write(encoder.encode(`recovered-${kind}`))
      await f.close()
      await ws.close()

      const r0 = decodeCatalogSlot(catDir.peekFile(workspaceCatalogSlotName(0))!)
      const r1 = decodeCatalogSlot(catDir.peekFile(workspaceCatalogSlotName(1))!)
      const winSlot: 0 | 1 = r0.kind === "valid" && r1.kind === "valid" && r0.seq > r1.seq ? 0 : 1
      const flipped = catDir.peekFile(workspaceCatalogSlotName(winSlot))!.slice()
      flipped[flipped.byteLength - 1]! ^= 0xff
      catDir.setFile(workspaceCatalogSlotName(winSlot), flipped)

      const afterFlip = createOpfsWorkspacesApi()
      expect((await afterFlip.list()).some((w) => w.id === id)).toBe(true)
      await new Promise((resolve) => setTimeout(resolve, 20))
      const check = await afterFlip.open(id, { writable: false })
      expect(
        new TextDecoder().decode((await check.filesystem.readFile("post-recovery.txt")).bytes),
      ).toBe(`recovered-${kind}`)
      await check.close()
    }

    await verifyIncompletePublicationGuard("create", "half-published-create")
    await verifyIncompletePublicationGuard("import", "half-published-import")
  })

  test("R3 P0 #1: failed 2nd-slot flush (visible active/active, durable draft/active) blocks writable open until flushed, then survives crash + CRC flip", async () => {
    const verifyUnflushedSecondSlot = async (
      kind: "create" | "import",
      label: string,
    ): Promise<void> => {
      const backing = new FaultingOpfsCatalog()
      let archive: Uint8Array | undefined
      if (kind === "import") {
        const seedApi = createOpfsWorkspacesApi({ catalogStorage: backing })
        const seed = await seedApi.create({ name: "r3-seed" })
        archive = await collect(seedApi.export(seed.id))
      }

      let targetId: string | undefined
      let secondSlot: 0 | 1 | undefined
      const quotaErr = () => new DOMException("Quota exceeded", "QuotaExceededError")
      const api = createOpfsWorkspacesApi({
        catalogStorage: backing,
        onDraftStage: (stage, id) => {
          if (stage !== "between-publish-slots") return
          targetId = id
          const d0 = backing.visible[0] ? decodeCatalogSlot(backing.visible[0]) : undefined
          const d1 = backing.visible[1] ? decodeCatalogSlot(backing.visible[1]) : undefined
          if (d0?.kind === "valid" && d0.rows.get(id)?.state === "draft") secondSlot = 0
          else if (d1?.kind === "valid" && d1.rows.get(id)?.state === "draft") secondSlot = 1
          else secondSlot = undefined
          backing.failNextWrite = { kind: "after-write-before-flush", error: quotaErr() }
          backing.failFlushSlot = (slot) => (slot === secondSlot ? quotaErr() : undefined)
        },
      })

      const op =
        kind === "create"
          ? api.create({ name: label })
          : api.import(new Blob([new Uint8Array(archive!)]).stream(), { name: label })
      expect(await rejection(op)).toMatchObject({ errno: Errno.ENOSPC })
      expect(targetId).toBeDefined()
      expect(secondSlot).toBeDefined()
      const id = targetId!
      const unflushedSlot = secondSlot!
      const otherSlot: 0 | 1 = unflushedSlot === 0 ? 1 : 0

      // Confirm exact fault state: visible slots are (active, active) while durable slots
      // are (draft, active) because the 2nd slot's flush failed!
      const vis0 = decodeCatalogSlot(backing.visible[0]!)
      const vis1 = decodeCatalogSlot(backing.visible[1]!)
      expect(vis0.kind === "valid" && vis0.rows.get(id)?.state).toBe("active")
      expect(vis1.kind === "valid" && vis1.rows.get(id)?.state).toBe("active")
      const durUnflushed = decodeCatalogSlot(backing.durable[unflushedSlot]!)
      const durOther = decodeCatalogSlot(backing.durable[otherSlot]!)
      expect(durUnflushed.kind === "valid" && durUnflushed.rows.get(id)?.state).toBe("draft")
      expect(durOther.kind === "valid" && durOther.rows.get(id)?.state).toBe("active")

      // While flushing the unflushed slot still fails, a fresh client's writable open MUST fail ENOSPC!
      const blockedFresh = createOpfsWorkspacesApi({ catalogStorage: backing })
      expect(await rejection(blockedFresh.open(id))).toMatchObject({ errno: Errno.ENOSPC })

      // Clear flush fault -> fresh client's writable open MUST flush BOTH slots before granting writes!
      backing.failFlushSlot = undefined
      backing.flushCalls.length = 0
      const recoveredFresh = createOpfsWorkspacesApi({ catalogStorage: backing })
      const session = await recoveredFresh.open(id)
      expect(backing.flushCalls).toContain(unflushedSlot)
      expect(backing.flushCalls).toContain(otherSlot)
      const fh = await session.filesystem.open("saved-r3.txt", {
        access: "write",
        create: true,
        truncate: true,
      })
      await fh.write(encoder.encode(`durable-${kind}`))
      await fh.close()
      await session.close()

      // Crash (discard unflushed visible bytes), flip 1 CRC byte in the other slot, call list():
      // because open() flushed unflushedSlot before writing, durable unflushedSlot is active -> survives!
      backing.crash()
      const corrupted = backing.durable[otherSlot]!.slice()
      corrupted[corrupted.byteLength - 1]! ^= 0xff
      backing.visible[otherSlot] = corrupted
      backing.durable[otherSlot] = corrupted.slice()

      const afterCrash = createOpfsWorkspacesApi({ catalogStorage: backing })
      expect((await afterCrash.list()).some((w) => w.id === id)).toBe(true)
      await new Promise((resolve) => setTimeout(resolve, 20))
      const check = await afterCrash.open(id, { writable: false })
      expect(
        new TextDecoder().decode((await check.filesystem.readFile("saved-r3.txt")).bytes),
      ).toBe(`durable-${kind}`)
      await check.close()
    }

    await verifyUnflushedSecondSlot("create", "r3-unflushed-create")
    await verifyUnflushedSecondSlot("import", "r3-unflushed-import")
  })

  test("dropped reply after real import() catalog flush: draft.abort() sees active row and preserves imported data", async () => {
    const api = createOpfsWorkspacesApi()
    const seed = await api.create({ name: "seed" })
    const s = await api.open(seed.id)
    const f = await s.filesystem.open("kept.txt", {
      access: "write",
      create: true,
      truncate: true,
    })
    await f.write(encoder.encode("precious-import"))
    await f.close()
    await s.close()
    const archive = await collect(api.export(seed.id))

    // Wrap catalogStorage so the 1st active publication flushes to OPFS, then throws a synthetic
    // dropped-reply error inside a REAL import() call!
    const baseStorage = createBrowserCatalogStorage()
    let dropPublishReply = true
    let publishedId: string | undefined
    const flakyApi = createOpfsWorkspacesApi({
      catalogStorage: {
        readSlots: () => baseStorage.readSlots(),
        retirePending: () => baseStorage.retirePending?.() ?? Promise.resolve(),
        withCatalogLock: (body) => baseStorage.withCatalogLock(body),
        withWriter: (run) =>
          baseStorage.withWriter((writer) =>
            run({
              flushSlot: (slot, bytes) => writer.flushSlot(slot, bytes),
              async writeSlot(slot, bytes) {
                await writer.writeSlot(slot, bytes)
                const decoded = decodeCatalogSlot(bytes)
                if (dropPublishReply && decoded.kind === "valid") {
                  for (const [id, row] of decoded.rows) {
                    if (id !== seed.id && row.state === "active") {
                      dropPublishReply = false
                      publishedId = id
                      throw new VfsErrnoError(Errno.EIO, "dropped publish reply")
                    }
                  }
                }
              },
            }),
          ),
      },
    })

    expect(
      await rejection(
        flakyApi.import(new Blob([new Uint8Array(archive)]).stream(), {
          name: "lost-reply-import",
        }),
      ),
    ).toMatchObject({ errno: Errno.EIO })
    expect(publishedId).toBeDefined()
    expect((await readCatalogRow(publishedId!))?.state).toBe("active")
    const reopened = await api.open(publishedId!, { writable: false })
    expect(new TextDecoder().decode((await reopened.filesystem.readFile("kept.txt")).bytes)).toBe(
      "precious-import",
    )
    await reopened.close()
  })

  test("P0 #2: timed-out catalog write with throwing terminate() keeps catalog lock & handle permit held until retirement retry succeeds", async () => {
    // No handoff budget, so a hung catalog request times out after the 30 ms queue wait.
    const host = new OpfsIoHost(4, 30, 0)
    const rootGate = Promise.withResolvers<void>()
    let getDirCalls = 0
    storage.setGetDirectory(async () => {
      getDirCalls++
      // Call 1 is readOpfsCatalogSlots(); call 2 is the catalog worker's openCatalogHandle() during writeSlot!
      if (getDirCalls === 2) {
        await rootGate.promise
      }
      return storage.opfs
    })

    let refuseTerminate = true
    let terminateAttempts = 0
    const trackedSource = {
      opfsIo: () => {
        const w = testOpfsWorker()
        const realTerminate = w.terminate.bind(w)
        w.terminate = () => {
          terminateAttempts++
          if (refuseTerminate) throw new Error("terminate refused")
          return realTerminate()
        }
        return w
      },
    }
    const catalog = new OpfsWorkspaceCatalog(createBrowserCatalogStorage(host, trackedSource))

    const err = await rejection(
      catalog.transact(() => ({
        kind: "set",
        id: "ws-timeout",
        row: { state: "active", info: sampleInfo("ws-timeout", "timed-out") },
        result: undefined,
      })),
    )
    expect(err).toBeInstanceOf(VfsErrnoError)
    expect(terminateAttempts).toBe(1)
    // BOTH the origin catalog Web Lock AND the catalog handle permit MUST remain held!
    expect(storage.locks.held(WORKSPACE_CATALOG_LOCK_NAME)).toBe(true)
    expect(host.reservedHandles).toBe(1)

    // Subsequent transaction while terminate() still throws retries retirement, rejects,
    // and keeps lock + permit held without admitting a new worker!
    const retryErr = await rejection(
      catalog.transact(() => ({
        kind: "set",
        id: "ws-next",
        row: { state: "active", info: sampleInfo("ws-next", "next") },
        result: undefined,
      })),
    )
    expect(retryErr).toBeInstanceOf(Error)
    expect(terminateAttempts).toBeGreaterThanOrEqual(2)
    expect(storage.locks.held(WORKSPACE_CATALOG_LOCK_NAME)).toBe(true)
    expect(host.reservedHandles).toBe(1)

    // Allow terminate() to succeed -> retirement retry stops the old worker, releases lock & permit,
    // and admits the new transaction cleanly!
    refuseTerminate = false
    rootGate.resolve()
    await catalog.transact(() => ({
      kind: "set",
      id: "ws-recovered",
      row: { state: "active", info: sampleInfo("ws-recovered", "recovered") },
      result: undefined,
    }))
    expect(terminateAttempts).toBeGreaterThanOrEqual(4)
    expect(storage.locks.held(WORKSPACE_CATALOG_LOCK_NAME)).toBe(false)
    expect(host.reservedHandles).toBe(0)
    expect((await readCatalogRow("ws-recovered"))?.state).toBe("active")
  })

  test("R2 P1 #3: queued catalog transaction unblocks automatically after transient terminate() failure without manual retry", async () => {
    // No handoff budget, so a hung catalog request times out after the 30 ms queue wait.
    const host = new OpfsIoHost(4, 30, 0)
    const rootGate = Promise.withResolvers<void>()
    const enteredWorkerRoot = Promise.withResolvers<void>()
    let getDirCalls = 0
    storage.setGetDirectory(async () => {
      getDirCalls++
      if (getDirCalls === 2) {
        enteredWorkerRoot.resolve()
        await rootGate.promise
      }
      return storage.opfs
    })

    let terminateAttempts = 0
    const trackedSource = {
      opfsIo: () => {
        const w = testOpfsWorker()
        const realTerminate = w.terminate.bind(w)
        w.terminate = () => {
          terminateAttempts++
          // Throw ONLY on the very first terminate() attempt.
          if (terminateAttempts === 1) throw new Error("transient terminate failure")
          return realTerminate()
        }
        return w
      },
    }
    const catalog = new OpfsWorkspaceCatalog(createBrowserCatalogStorage(host, trackedSource))

    const txA = catalog.transact(() => ({
      kind: "set",
      id: "ws-a-timeout",
      row: { state: "active", info: sampleInfo("ws-a-timeout", "A") },
      result: undefined,
    }))
    await enteredWorkerRoot.promise

    // Queue txB while txA is paused in root lookup (txB passes retirePending() BEFORE A times out).
    const txB = catalog.transact(() => ({
      kind: "set",
      id: "ws-b-queued",
      row: { state: "active", info: sampleInfo("ws-b-queued", "B") },
      result: "ok-B",
    }))

    const errA = await rejection(txA)
    expect(errA).toBeInstanceOf(VfsErrnoError)
    // Fence holds immediately after A rejects while worker retirement is still pending.
    expect(storage.locks.held(WORKSPACE_CATALOG_LOCK_NAME)).toBe(true)
    expect(host.reservedHandles).toBe(1)

    // Resume root lookup; do NOT call retirePendingCatalog() or start a 3rd transaction.
    // Automatic retirement retry finishes stopping A's worker and unblocks queued txB!
    rootGate.resolve()
    expect(await txB).toBe("ok-B")
    expect(terminateAttempts).toBeGreaterThanOrEqual(3)
    expect(storage.locks.held(WORKSPACE_CATALOG_LOCK_NAME)).toBe(false)
    expect(host.reservedHandles).toBe(0)
    expect((await readCatalogRow("ws-b-queued"))?.state).toBe("active")
  })

  test("P1 #4: non-empty catalog directory missing both slot files fails closed with CorruptDiskError", async () => {
    const catDir = await storage.opfs.getDirectoryHandle(WORKSPACE_CATALOG_DIR, { create: true })
    catDir.setFile("unexpected.tmp", encoder.encode("foreign"))
    const api = createOpfsWorkspacesApi()
    expect(await rejection(api.list())).toBeInstanceOf(CorruptDiskError)
    expect(await rejection(api.create({ name: "blocked-by-nonempty-dir" }))).toBeInstanceOf(
      CorruptDiskError,
    )
  })

  test("killed creator before and after meta creation is cleaned up by list() abandoned-draft sweep", async () => {
    const api = createOpfsWorkspacesApi()
    // Seed an established catalog first
    const keep = await api.create({ name: "keep" })
    const catalog = new OpfsWorkspaceCatalog(createBrowserCatalogStorage())

    // Case 1: creator died right after inserting draft row, BEFORE creating volume dir or meta
    const beforeMetaId = crypto.randomUUID()
    await catalog.transact(() => ({
      kind: "set",
      id: beforeMetaId,
      row: { state: "draft", info: sampleInfo(beforeMetaId, "killed-before-meta") },
      result: undefined,
    }))

    // Case 2: creator died AFTER creating volume dir + torn/empty meta
    const afterMetaId = crypto.randomUUID()
    const disks = await storage.opfs.getDirectoryHandle(DISKFS_OPFS_ROOT, { create: true })
    const tornDir = await disks.getDirectoryHandle(afterMetaId, { create: true })
    tornDir.setFile(DISKFS_OPFS_META, new Uint8Array(128))
    await catalog.transact(() => ({
      kind: "set",
      id: afterMetaId,
      row: { state: "draft", info: sampleInfo(afterMetaId, "killed-after-meta") },
      result: undefined,
    }))

    expect(await api.list()).toEqual([keep])
    for (let i = 0; i < 100; i++) {
      const r1 = await readCatalogRow(beforeMetaId)
      const r2 = await readCatalogRow(afterMetaId)
      if (!r1 && !r2) break
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(await readCatalogRow(beforeMetaId)).toBeUndefined()
    expect(await readCatalogRow(afterMetaId)).toBeUndefined()
    expect(storage.opfs.peekDirectory(DISKFS_OPFS_ROOT)?.hasDirectory(afterMetaId)).toBe(false)
  })

  /**
   * A `list()` whose background sweep has deleted an abandoned draft's row, but whose last I/O
   * Worker exits only once the test says so. Until then it keeps the catalog lock and permit.
   */
  async function sweepHoldingCatalog(): Promise<{ readonly finish: () => void }> {
    const id = crypto.randomUUID()
    await abandonDraft(id)
    const workers = new LingeringWorkers(id)
    releases.push(() => workers.exitAll())
    const api = createOpfsWorkspacesApi({ opfsSource: { opfsIo: workers.launch } })
    expect(await api.list()).toEqual([])
    const last = await workers.afterDelete()
    expect(storage.locks.held(WORKSPACE_CATALOG_LOCK_NAME)).toBe(true)
    expect(runtimeOpfsIoHost.reservedHandles).toBe(1)
    return { finish: () => last.exit() }
  }

  test("a create waits its turn while a background sweep still holds the catalog", async () => {
    const sweep = await sweepHoldingCatalog()
    const creating = createOpfsWorkspacesApi().create({ name: "waits" })
    await storage.locks.whenQueued(WORKSPACE_CATALOG_LOCK_NAME)
    expect(runtimeOpfsIoHost.reservedHandles).toBe(1)
    sweep.finish()
    expect(await creating).toMatchObject({ name: "waits" })
  })

  test("a fake browser goes away only once its background sweep has let go of the shared host", async () => {
    const sweep = await sweepHoldingCatalog()
    const { work, retired } = await retireWaiting(storage)
    const locksWhileWaiting: unknown = navigator.locks
    const { locks } = storage
    sweep.finish()
    await retired
    storage = installFakeBrowserStorage()
    expect(work).toContain(WORKSPACE_CATALOG_LOCK_NAME)
    expect(locksWhileWaiting).toBe(locks)
    expect(runtimeOpfsIoHost.reservedHandles).toBe(0)
    expect(await createOpfsWorkspacesApi().create({ name: "next" })).toMatchObject({
      name: "next",
    })
  })

  test("a fake browser goes away only once the scan a create() started has read the catalog", async () => {
    const id = crypto.randomUUID()
    const first = storage
    await abandonDraft(id)
    const scanning = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    releases.push(gate.resolve)
    // `create()` holds its workspace's lock throughout, so the first lookup under no lock is the scan's.
    first.setGetDirectory(async () => {
      if (first.locks.heldNames().length > 0) return first.opfs
      scanning.resolve()
      await gate.promise
      return first.opfs
    })
    await createOpfsWorkspacesApi().create({ name: "created" })
    await scanning.promise
    const { work, retired } = await retireWaiting(first)
    gate.resolve()
    await retired
    storage = installFakeBrowserStorage()
    expect(work).toEqual([ROOT_LOOKUP])
    // The scan went on to sweep the draft in the browser it read, under that browser's locks.
    expect(first.locks.requested).toContain(workspaceLockName(id))
    expect(first.locks.heldNames()).toEqual([])
  })

  test("interleaved cross-page removals and concurrent ifVersion metadata updates serialize cleanly", async () => {
    const pageA = createOpfsWorkspacesApi()
    const pageB = createOpfsWorkspacesApi()
    const a = await pageA.create({ name: "alpha" })
    const b = await pageA.create({ name: "beta" })
    const c = await pageA.create({ name: "gamma" })

    const outcomes = await Promise.allSettled([
      pageA.remove(a.id),
      pageB.setMetadata(b.id, { writer: "B1" }, { ifVersion: 1 }),
      pageA.setMetadata(b.id, { writer: "A1" }, { ifVersion: 1 }),
      pageB.remove(c.id),
    ])

    expect(outcomes[0]).toEqual({ status: "fulfilled", value: { status: "deleted" } })
    expect(outcomes[3]).toEqual({ status: "fulfilled", value: { status: "deleted" } })
    const metaOutcomes = [outcomes[1]!, outcomes[2]!]
    expect(metaOutcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1)
    expect(metaOutcomes.filter((o) => o.status === "rejected")).toEqual([
      expect.objectContaining({ reason: expect.objectContaining({ errno: Errno.ESTALE }) }),
    ])
    expect(await pageA.list()).toEqual([expect.objectContaining({ id: b.id, metadataVersion: 2 })])
    expect(storage.locks.held(WORKSPACE_CATALOG_LOCK_NAME)).toBe(false)
    // Both deleted anchors stay durable across both catalog slots
    const catDir = storage.opfs.peekDirectory(WORKSPACE_CATALOG_DIR)!
    for (const slot of [0, 1] as const) {
      const decoded = decodeCatalogSlot(catDir.peekFile(workspaceCatalogSlotName(slot))!)
      expect(decoded.kind).toBe("valid")
      if (decoded.kind !== "valid") continue
      expect(decoded.rows.get(a.id)?.state).toBe("deleted")
      expect(decoded.rows.get(c.id)?.state).toBe("deleted")
      expect(decoded.rows.get(b.id)?.state).toBe("active")
    }
    expect(await rejection(pageB.setMetadata(a.id, { late: true }))).toMatchObject({
      errno: Errno.ENOENT,
    })
  })
})

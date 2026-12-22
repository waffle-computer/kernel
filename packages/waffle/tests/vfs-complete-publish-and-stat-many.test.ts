import { describe, expect, test } from "bun:test"
import { connectRuntimeView } from "../index.js"
import { createTestFilesystem, type TestFilesystem } from "../testing/filesystem.js"
import { memoryDisks } from "../testing/memory-disks.js"
import { COMPLETE_FILE_DIRECT_MAX_BYTES } from "../vfs/shared/staged-publish.js"
import { DiskfsDriver } from "../vfs/diskfs/index.js"
import { VfsEngine } from "../vfs/engine.js"
import { Errno, isVfsErrnoError, type ErrnoCode, type VfsErrnoError } from "../vfs/errno.js"
import { PublicRootedHandle } from "../vfs/public/handles.js"
import {
  Durability,
  MAX_BATCH_STAT_PATHS,
  StatManyStatus,
  type EntryVersion,
  type OperationReceipt,
  type Publication,
  type RootedFilesystem,
} from "../vfs/public/types.js"
import { openWorkspaceSession } from "../vfs/public/workspace-session.js"
import type { AcceptedWritePressure } from "../vfs/shared/engine-sync.js"
import { TmpfsBudget, TmpfsDriver } from "../vfs/tmpfs.js"
import { BLOCK_SIZE, type RootOptions, type WatchChange } from "../vfs/types.js"
import { VfsWorkerHostClient } from "../vfs/worker/host-client.js"
import { VfsKernelWorkerHost } from "../vfs/worker/kernel-worker.js"
import type { KernelWorkerRequest } from "../vfs/worker/protocol.js"
import { PublicationDisk } from "./fixtures/diskfs-publication.js"

const enc = new TextEncoder()
const dec = new TextDecoder()

type SessionMode = "proxy-tmpfs" | "proxy-diskfs" | "direct-tmpfs" | "direct-diskfs"

const ALL_MODES: readonly SessionMode[] = [
  "proxy-tmpfs",
  "proxy-diskfs",
  "direct-tmpfs",
  "direct-diskfs",
]

interface TestRootHarness {
  readonly mode: SessionMode
  readonly isDiskfs: boolean
  readonly isProxy: boolean
  readonly root: RootedFilesystem
  openRoot(path: string, options?: RootOptions): Promise<RootedFilesystem>
  close(): Promise<void>
}

async function expectErrno(promise: Promise<unknown>, expected: ErrnoCode): Promise<void> {
  const err = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  )
  expect(isVfsErrnoError(err)).toBe(true)
  expect((err as VfsErrnoError).errno).toBe(expected)
}

async function expectRejection(promise: Promise<unknown>, expected: unknown): Promise<void> {
  const err = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  )
  expect(err).toBe(expected)
}

async function openHarness(mode: SessionMode): Promise<TestRootHarness> {
  if (mode === "proxy-tmpfs" || mode === "proxy-diskfs") {
    const fs: TestFilesystem = await createTestFilesystem({
      storage: mode === "proxy-diskfs" ? "disk" : "memory",
    })
    const root = await fs.root("/")
    return {
      mode,
      isDiskfs: mode === "proxy-diskfs",
      isProxy: true,
      root,
      openRoot: (path, options) => fs.root(path, options),
      async close() {
        await root.close().catch(() => {})
        await fs.dispose()
      },
    }
  }

  const isDiskfs = mode === "direct-diskfs"
  const disk = isDiskfs ? new PublicationDisk() : undefined
  const driver = isDiskfs
    ? await DiskfsDriver.open(disk!, {
        formatIfEmpty: true,
        volumeId: `direct-${crypto.randomUUID()}`,
        rootMode: 0o755,
      })
    : new TmpfsDriver({ budget: new TmpfsBudget(32 * 1024 * 1024), rootMode: 0o755 })

  const engine = new VfsEngine()
  await engine.mount({ at: "/", driver })
  const ownerId = Symbol("direct-session")
  const receipts = new Map<string, OperationReceipt>()
  const openDirectRoot = async (path: string, options?: RootOptions): Promise<RootedFilesystem> => {
    const inner = await engine.openRoot(path, options)
    return new PublicRootedHandle(ownerId, engine, inner, driver, receipts)
  }
  const root = await openDirectRoot("/")
  return {
    mode,
    isDiskfs,
    isProxy: false,
    root,
    openRoot: openDirectRoot,
    async close() {
      await root.close().catch(() => {})
      await driver.release()
    },
  }
}

async function openDirectDiskfs() {
  const disk = new PublicationDisk()
  const driver = await DiskfsDriver.open(disk, {
    formatIfEmpty: true,
    volumeId: `direct-disk-${crypto.randomUUID()}`,
    rootMode: 0o755,
  })
  const session = await openWorkspaceSession(
    Symbol("ws-direct"),
    {
      id: driver.volumeId,
      name: "direct",
      backend: "opfs",
      format: "waffle-diskfs-v1",
      retention: "best-effort",
      metadata: {},
      metadataVersion: 1,
    },
    {
      volumeId: driver.volumeId,
      driver,
      syncBeforeRelease: async () => {
        const receipt = await driver.sync(0n)
        return receipt.kind === "durable" ? receipt.commit : 0n
      },
      releaseLease: async () => {
        await driver.release()
      },
    },
    false,
  )
  return { disk, driver, session }
}

function patternedBytes(length: number, seed: number): Uint8Array {
  const out = new Uint8Array(length)
  for (let i = 0; i < length; i++) {
    out[i] = (seed + i * 31 + (i >>> 8)) & 0xff
  }
  return out
}

async function publishViaStage<D extends Durability>(
  root: RootedFilesystem,
  method: "replaceFile" | "replaceContent",
  path: string,
  bytes: Uint8Array,
  operation: string,
  durability: D,
  mode?: number,
): Promise<Publication<D>> {
  const stage = await root.stageFile(mode !== undefined ? { mode } : undefined)
  try {
    if (bytes.byteLength > 0) await stage.write(bytes)
    await stage.finish()
    if (method === "replaceFile") {
      return await root.replaceFile(path, stage, { operation, durability })
    }
    return await root.replaceContent(path, stage, { operation, durability })
  } catch (error) {
    await stage.abort().catch(() => {})
    throw error
  }
}

async function openKernelClient(mounts: Parameters<typeof VfsWorkerHostClient.open>[0]["mounts"]) {
  const channel = new MessageChannel()
  const kernel = new VfsKernelWorkerHost((event) => channel.port1.postMessage(event), memoryDisks())
  channel.port1.onmessage = (event: MessageEvent) => {
    void kernel.handleRequest(event.data as KernelWorkerRequest).then(({ response, transfer }) => {
      channel.port1.postMessage(response, transfer ?? [])
    })
  }
  const closePorts = () => {
    channel.port1.onmessage = null
    channel.port1.close()
    channel.port2.close()
  }
  const client = await VfsWorkerHostClient.open(
    { mounts },
    { worker: channel.port2 as unknown as Worker },
  )
  return {
    client,
    async dispose() {
      await client.dispose()
      closePorts()
    },
  }
}

describe("RootedFilesystem complete-file Uint8Array overloads and statMany", () => {
  test("DiskFS boundary sizes: < 256 KiB takes 0 stage opens and >= 256 KiB takes 1 stage open, surviving reopen", async () => {
    const { disk, driver, session } = await openDirectDiskfs()
    let stageOpens = 0
    const origOpen = driver.openFileStage.bind(driver)
    driver.openFileStage = (...args) => {
      stageOpens++
      return origOpen(...args)
    }

    const cases = [
      { name: "zero.bin", size: 0, expectStages: 0 },
      { name: "inline-max.bin", size: 256, expectStages: 0 },
      { name: "first-paged.bin", size: 257, expectStages: 0 },
      { name: "one-block.bin", size: BLOCK_SIZE, expectStages: 0 },
      { name: "direct-max.bin", size: COMPLETE_FILE_DIRECT_MAX_BYTES - 1, expectStages: 0 },
      { name: "exact-256k.bin", size: COMPLETE_FILE_DIRECT_MAX_BYTES, expectStages: 1 },
      { name: "over-256k.bin", size: COMPLETE_FILE_DIRECT_MAX_BYTES + 1, expectStages: 1 },
      { name: "one-mib.bin", size: 1024 * 1024, expectStages: 1 },
    ] as const

    const payloads = new Map<string, Uint8Array>()
    try {
      for (let i = 0; i < cases.length; i++) {
        const c = cases[i]!
        const bytes = patternedBytes(c.size, i + 7)
        payloads.set(c.name, bytes)
        stageOpens = 0
        const pub = await session.filesystem.replaceFile(c.name, bytes, {
          operation: `op-create-${c.name}`,
          durability: Durability.DURABLE,
          mode: 0o640,
        })
        expect(stageOpens).toBe(c.expectStages)
        expect(pub.durability).toBe(Durability.DURABLE)
        const st = await session.filesystem.stat(c.name)
        expect(st.size).toBe(BigInt(c.size))
        expect(st.mode & 0o7777).toBe(0o640)
        expect(st.uid).toBe(0)
        expect(st.gid).toBe(0)
        expect((await session.filesystem.readFile(c.name)).bytes).toEqual(bytes)

        const updated = patternedBytes(c.size, i + 99)
        payloads.set(c.name, updated)
        stageOpens = 0
        const replaced = await session.filesystem.replaceContent(c.name, updated, {
          operation: `op-replace-${c.name}`,
          ifVersion: pub.version,
          durability: Durability.VISIBLE,
        })
        expect(stageOpens).toBe(c.expectStages)
        expect(replaced.version.file).toBe(pub.version.file)
        expect((await session.filesystem.readFile(c.name)).bytes).toEqual(updated)
      }
      await session.filesystem.sync()
    } finally {
      await session.close()
    }

    const reopened = await DiskfsDriver.open(disk.cloneAfterCrash(), {
      formatIfEmpty: false,
      volumeId: driver.volumeId,
    })
    const engine = new VfsEngine()
    await engine.mount({ at: "/", driver: reopened })
    const root = await engine.openRoot("/")
    try {
      for (const c of cases) {
        const expected = payloads.get(c.name)!
        expect((await root.readFile(c.name)).bytes).toEqual(expected)
      }
    } finally {
      await root.close()
      await reopened.release()
    }
  })

  test("DiskFS FileStage <-> Uint8Array operation replay parity, conflict checks, and zero watch/pressure on replay", async () => {
    const disk = new PublicationDisk()
    const driver = await DiskfsDriver.open(disk, {
      formatIfEmpty: true,
      volumeId: "interop-vol",
      rootMode: 0o755,
    })
    const engine = new VfsEngine()
    await engine.mount({ at: "/", driver })
    const root = new PublicRootedHandle(
      Symbol("interop"),
      engine,
      await engine.openRoot("/"),
      driver,
      new Map(),
    )

    const pressures: (AcceptedWritePressure | undefined)[] = []
    const stopPressure = engine.onDriverChange((_d, _free, pressure) => {
      pressures.push(pressure)
    })
    const watchAbort = new AbortController()
    const changes: WatchChange[] = []
    const watchDone = (async () => {
      for await (const batch of root.watch({ signal: watchAbort.signal })) {
        if (batch.kind === "changes") changes.push(...batch.changes)
      }
    })()

    try {
      // 1. Committed with FileStage -> replayed with Uint8Array (< 256 KiB direct).
      const small = enc.encode("small-interop-body")
      const p1 = await publishViaStage(
        root,
        "replaceFile",
        "from-stage.txt",
        small,
        "op-stage-to-bytes",
        Durability.DURABLE,
        0o640,
      )
      const watchCountBefore = changes.length
      const pressureCountBefore = pressures.length

      const replayDirect = await root.replaceFile("from-stage.txt", small, {
        operation: "op-stage-to-bytes",
        durability: Durability.DURABLE,
        mode: 0o640,
      })
      expect(replayDirect.version).toEqual(p1.version)
      expect(replayDirect.receipt).toEqual(p1.receipt)
      expect(changes.length).toBe(watchCountBefore)
      expect(pressures.length).toBe(pressureCountBefore)

      // Mismatched content or mode must fail EINVAL (RECEIPT_CONFLICT).
      await expectErrno(
        root.replaceFile("from-stage.txt", enc.encode("different"), {
          operation: "op-stage-to-bytes",
          durability: Durability.DURABLE,
          mode: 0o640,
        }),
        Errno.EINVAL,
      )
      await expectErrno(
        root.replaceFile("from-stage.txt", small, {
          operation: "op-stage-to-bytes",
          durability: Durability.DURABLE,
          mode: 0o600,
        }),
        Errno.EINVAL,
      )

      // 2. Committed with Uint8Array (< 256 KiB direct) -> replayed with FileStage.
      const directBytes = enc.encode("direct-to-stage-body")
      const p2 = await root.replaceFile("from-bytes.txt", directBytes, {
        operation: "op-bytes-to-stage",
        durability: Durability.DURABLE,
        mode: 0o600,
      })
      const watchBefore2 = changes.length
      const replayStage = await publishViaStage(
        root,
        "replaceFile",
        "from-bytes.txt",
        directBytes,
        "op-bytes-to-stage",
        Durability.DURABLE,
        0o600,
      )
      expect(replayStage.version).toEqual(p2.version)
      expect(replayStage.receipt).toEqual(p2.receipt)
      expect(changes.length).toBe(watchBefore2)

      // 3. Committed with Uint8Array (>= 256 KiB staged) -> replayed with FileStage.
      const large = patternedBytes(COMPLETE_FILE_DIRECT_MAX_BYTES, 41)
      const p3 = await root.replaceFile("large.bin", large, {
        operation: "op-large-interop",
        durability: Durability.DURABLE,
      })
      const replayLarge = await publishViaStage(
        root,
        "replaceFile",
        "large.bin",
        large,
        "op-large-interop",
        Durability.DURABLE,
      )
      expect(replayLarge.version).toEqual(p3.version)
      expect(replayLarge.receipt).toEqual(p3.receipt)

      // 4. Visible replaceFile emits write pressure; repeating it while unsaved emits nothing.
      const pressureBeforeVis = pressures.length
      const vis = await root.replaceFile("vis-only.txt", enc.encode("visible-1"), {
        operation: "op-vis-dup",
        durability: Durability.VISIBLE,
      })
      expect(pressures.length).toBe(pressureBeforeVis + 1)
      expect(pressures[pressures.length - 1]?.unfrozenBlocks).toBeGreaterThan(0)

      const watchBeforeVisReplay = changes.length
      const visReplay = await root.replaceFile("vis-only.txt", enc.encode("visible-1"), {
        operation: "op-vis-dup",
        durability: Durability.VISIBLE,
      })
      expect(visReplay).toEqual(vis)
      expect(changes.length).toBe(watchBeforeVisReplay)
      expect(pressures.length).toBe(pressureBeforeVis + 1)

      // 5. replaceContent working & committed replay parity between Uint8Array and FileStage.
      const rcBody = enc.encode("rc-body-v2")
      const rcVis = await root.replaceContent("vis-only.txt", rcBody, {
        operation: "op-rc-working",
        durability: Durability.VISIBLE,
      })
      const watchBeforeRc = changes.length
      const pressureBeforeRc = pressures.length

      // Working replay via FileStage succeeds visibly with zero watch or pressure emissions.
      const rcVisReplay = await publishViaStage(
        root,
        "replaceContent",
        "vis-only.txt",
        rcBody,
        "op-rc-working",
        Durability.VISIBLE,
      )
      expect(rcVisReplay.version).toEqual(rcVis.version)
      expect(changes.length).toBe(watchBeforeRc)
      expect(pressures.length).toBe(pressureBeforeRc)

      // Durable retry of working replaceContent freezes the working epoch and returns receipt.
      const rcDur = await root.replaceContent("vis-only.txt", rcBody, {
        operation: "op-rc-working",
        durability: Durability.DURABLE,
      })
      expect(rcDur.durability).toBe(Durability.DURABLE)
      expect(rcDur.version).toEqual(rcVis.version)
      expect(changes.length).toBe(watchBeforeRc)

      // Committed replay via FileStage returns the same version and receipt.
      const rcCommittedReplay = await publishViaStage(
        root,
        "replaceContent",
        "vis-only.txt",
        rcBody,
        "op-rc-working",
        Durability.DURABLE,
      )
      expect(rcCommittedReplay.version).toEqual(rcDur.version)
      expect(rcCommittedReplay.receipt).toEqual(rcDur.receipt)
    } finally {
      stopPressure()
      watchAbort.abort()
      await watchDone
      await root.close()
      await driver.release()
    }
  })

  test.each(ALL_MODES)(
    "subview non-detachment, post-call mutation isolation, raw byte paths, and synchronous option/getter validation (%s)",
    async (mode) => {
      const h = await openHarness(mode)
      try {
        // 1. Subview of large ArrayBuffer + immediate post-call mutation.
        const largeBacking = new Uint8Array(512 * 1024).fill(0xee)
        const expected = enc.encode("slice-payload-bytes")
        largeBacking.set(expected, 12345)
        const subview = largeBacking.subarray(12345, 12345 + expected.byteLength)

        const rawPathBacking = new Uint8Array(64)
        const rawPathSlice = new Uint8Array([0x72, 0x61, 0x77, 0x2d, 0xff, 0xfe])
        rawPathBacking.set(rawPathSlice, 8)
        const pathView = rawPathBacking.subarray(8, 8 + rawPathSlice.byteLength)

        const pending = h.root.replaceFile(pathView, subview, {
          operation: "op-subview",
          durability: Durability.VISIBLE,
          mode: 0o755,
        })
        // Mutate both caller views immediately before awaiting.
        subview.fill(0x00)
        pathView.fill(0x41)

        await pending
        expect(largeBacking.buffer.byteLength).toBe(512 * 1024)
        expect(rawPathBacking.buffer.byteLength).toBe(64)
        expect((await h.root.readFile(rawPathSlice)).bytes).toEqual(expected)
        expect((await h.root.stat(rawPathSlice)).mode & 0o7777).toBe(0o755)

        // 2. SharedArrayBuffer-backed payload and path rejected EINVAL.
        const sab = new SharedArrayBuffer(16)
        const sabBytes = new Uint8Array(sab)
        await expectErrno(
          h.root.replaceFile("sab-body.txt", sabBytes, {
            operation: "op-sab-body",
            durability: Durability.VISIBLE,
          }),
          Errno.EINVAL,
        )
        await expectErrno(
          h.root.replaceFile(sabBytes, enc.encode("ok"), {
            operation: "op-sab-path",
            durability: Durability.VISIBLE,
          }),
          Errno.EINVAL,
        )

        // 3. Throwing and mutating getters on options and all 4 EntryVersion fields.
        const seed = await h.root.replaceFile("getters.txt", enc.encode("v0"), {
          operation: "op-getter-seed",
          durability: Durability.VISIBLE,
        })
        const getterCounts = {
          operation: 0,
          durability: 0,
          mode: 0,
          file: 0,
          entry: 0,
          content: 0,
          metadata: 0,
        }
        const mutatingVersion = {
          get file() {
            getterCounts.file++
            return getterCounts.file === 1 ? seed.version.file : "corrupted"
          },
          get entry() {
            getterCounts.entry++
            return getterCounts.entry === 1 ? seed.version.entry : "corrupted"
          },
          get content() {
            getterCounts.content++
            return getterCounts.content === 1 ? seed.version.content : "corrupted"
          },
          get metadata() {
            getterCounts.metadata++
            return getterCounts.metadata === 1 ? seed.version.metadata : "corrupted"
          },
        } as EntryVersion
        const mutatingOpts = {
          get operation() {
            getterCounts.operation++
            return getterCounts.operation === 1 ? "op-getter-ok" : "corrupted"
          },
          get durability() {
            getterCounts.durability++
            return Durability.VISIBLE
          },
          get mode() {
            getterCounts.mode++
            return getterCounts.mode === 1 ? 0o600 : 0o777
          },
          ifVersion: mutatingVersion,
        }
        await h.root.replaceFile("getters.txt", enc.encode("v1"), mutatingOpts)
        expect(getterCounts).toEqual({
          operation: 1,
          durability: 1,
          mode: 1,
          file: 1,
          entry: 1,
          content: 1,
          metadata: 1,
        })
        expect((await h.root.stat("getters.txt")).mode & 0o7777).toBe(0o600)

        const boom = new Error("getter-boom")
        const throwingOpts = {
          get operation(): string {
            throw boom
          },
          durability: Durability.VISIBLE,
        }
        await expectRejection(h.root.replaceFile("boom.txt", enc.encode("x"), throwingOpts), boom)

        // 4. Lone-surrogate operation IDs rejected EINVAL; valid surrogate pair accepted.
        for (const badOp of ["\uD800", "\uDC00", "op-\uD800-tail", "\uDC00\uD800"]) {
          await expectErrno(
            h.root.replaceFile("surrogate.txt", enc.encode("x"), {
              operation: badOp,
              durability: Durability.VISIBLE,
            }),
            Errno.EINVAL,
          )
        }
        await h.root.replaceFile("emoji-op.txt", enc.encode("ok"), {
          operation: "op-\u{1F600}",
          durability: Durability.VISIBLE,
        })

        // 5. Invalid mode values, mode on FileStage, mode on replaceContent, invalid source.
        for (const badMode of [-1, 0.5, Number.NaN, 0o10000, "0644" as unknown as number]) {
          await expectErrno(
            h.root.replaceFile("bad-mode.txt", enc.encode("x"), {
              operation: `op-mode-${String(badMode)}`,
              durability: Durability.VISIBLE,
              mode: badMode,
            }),
            Errno.EINVAL,
          )
        }
        const stage = await h.root.stageFile()
        await stage.write(enc.encode("s"))
        await stage.finish()
        try {
          await expectErrno(
            h.root.replaceFile("stage-mode.txt", stage, {
              operation: "op-stage-mode",
              durability: Durability.VISIBLE,
              mode: 0o600,
            } as never),
            Errno.EINVAL,
          )
        } finally {
          await stage.abort()
        }
        await expectErrno(
          h.root.replaceContent("getters.txt", enc.encode("x"), {
            operation: "op-rc-mode",
            durability: Durability.VISIBLE,
            mode: 0o600,
          } as never),
          Errno.EINVAL,
        )

        for (const badSource of [null, undefined, 42, "str", {}]) {
          await expectErrno(
            h.root.replaceFile("bad-src.txt", badSource as never, {
              operation: "op-bad-src",
              durability: Durability.VISIBLE,
            }),
            Errno.EINVAL,
          )
        }

        // 6. Creation credentials ignore extra uid/gid properties and remain 0:0.
        await h.root.replaceFile("creds.txt", enc.encode("root-owned"), {
          operation: "op-creds",
          durability: Durability.VISIBLE,
          uid: 1000,
          gid: 1000,
        } as never)
        const credsStat = await h.root.stat("creds.txt")
        expect(credsStat.uid).toBe(0)
        expect(credsStat.gid).toBe(0)
      } finally {
        await h.close()
      }
    },
  )

  test.each(ALL_MODES)(
    "preconditions, hard links, open victim reads, symlink policies, durability, and TreeStage FIFO (%s)",
    async (mode) => {
      const h = await openHarness(mode)
      try {
        // 1. exclusive, ifVersion, ifSize, ifSingleLink, hard links, and open victim fd.
        const p0 = await h.root.replaceFile("target.txt", enc.encode("hello"), {
          operation: "op-p0",
          exclusive: true,
          durability: Durability.VISIBLE,
        })
        await expectErrno(
          h.root.replaceFile("target.txt", enc.encode("dup"), {
            operation: "op-p0-dup",
            exclusive: true,
            durability: Durability.VISIBLE,
          }),
          Errno.EEXIST,
        )

        await h.root.link("target.txt", "hardlink.txt")
        await expectErrno(
          h.root.replaceContent("target.txt", enc.encode("single-only"), {
            operation: "op-single-fail",
            ifSingleLink: true,
            durability: Durability.VISIBLE,
          }),
          Errno.EAGAIN,
        )
        await expectErrno(
          h.root.replaceContent("target.txt", enc.encode("size-only"), {
            operation: "op-size-fail",
            ifSize: 99n,
            durability: Durability.VISIBLE,
          }),
          Errno.EAGAIN,
        )

        // The largest size a receipt can hold is a condition like any other. A larger one is invalid.
        const sizeOnly = enc.encode("size-only")
        for (const [ifSize, errno] of [
          [(1n << 64n) - 1n, Errno.EAGAIN],
          [1n << 64n, Errno.EINVAL],
        ] as const) {
          const options = { operation: "op-size-limit", ifSize, durability: Durability.VISIBLE }
          await expectErrno(h.root.replaceFile("target.txt", sizeOnly, options), errno)
          await expectErrno(h.root.replaceContent("target.txt", sizeOnly, options), errno)
        }

        // Adding a hardlink bumped metadataVersion; stat the current version before CAS replace.
        const linkedVersion = (await h.root.stat("target.txt")).version
        // replaceContent preserves inode identity and updates hardlink sibling in place.
        const rc = await h.root.replaceContent("target.txt", enc.encode("in-place"), {
          operation: "op-rc-ok",
          ifVersion: linkedVersion,
          ifSize: 5n,
          durability: Durability.VISIBLE,
        })
        expect(rc.version.file).toBe(p0.version.file)
        expect(dec.decode((await h.root.readFile("hardlink.txt")).bytes)).toBe("in-place")

        // Stale ifVersion fails ESTALE.
        await expectErrno(
          h.root.replaceContent("target.txt", enc.encode("stale"), {
            operation: "op-stale",
            ifVersion: linkedVersion,
            durability: Durability.VISIBLE,
          }),
          Errno.ESTALE,
        )

        // Open fd on victim keeps reading old bytes after replaceFile swaps a fresh inode.
        const victimFd = await h.root.open("target.txt", { access: "read" })
        try {
          const swapped = await h.root.replaceFile("target.txt", enc.encode("fresh-inode"), {
            operation: "op-swap",
            ifVersion: rc.version,
            durability: Durability.VISIBLE,
          })
          expect(swapped.version.file).not.toBe(rc.version.file)
          expect(dec.decode((await h.root.readFile("target.txt")).bytes)).toBe("fresh-inode")
          expect(dec.decode((await h.root.readFile("hardlink.txt")).bytes)).toBe("in-place")
          const oldBuf = new Uint8Array(8)
          const n = await victimFd.read(oldBuf, { offset: 0n })
          expect(dec.decode(oldBuf.subarray(0, n))).toBe("in-place")
        } finally {
          await victimFd.close()
        }

        // 2. durability: "durable" rejected ENOTSUP on tmpfs, accepted on diskfs.
        if (h.isDiskfs) {
          const dur = await h.root.replaceFile("dur.txt", enc.encode("persisted"), {
            operation: "op-dur",
            durability: Durability.DURABLE,
          })
          expect(dur.receipt.effect).toBe("published")
        } else {
          await expectErrno(
            h.root.replaceFile("dur.txt", enc.encode("nope"), {
              operation: "op-dur-tmp",
              durability: Durability.DURABLE,
            }),
            Errno.ENOTSUP,
          )
        }

        // 3. Symlink policies: symlinks: "reject" (ELOOP) and absoluteSymlinks: "reject" (EACCES).
        await h.root.mkdir("realdir")
        await h.root.replaceFile("realdir/item.txt", enc.encode("v0"), {
          operation: "op-sym-seed",
          durability: Durability.VISIBLE,
        })
        await h.root.symlink("realdir", "dirlink")
        await h.root.symlink("/realdir/item.txt", "abslink")
        await h.root.symlink("realdir/item.txt", "rellink")

        const noSymRoot = await h.openRoot("/", { symlinks: "reject" })
        const noAbsRoot = await h.openRoot("/", { absoluteSymlinks: "reject" })
        try {
          await expectErrno(
            noSymRoot.replaceFile("dirlink/new.txt", enc.encode("x"), {
              operation: "op-nosym-inter",
              durability: Durability.VISIBLE,
            }),
            Errno.ELOOP,
          )
          await expectErrno(
            noSymRoot.replaceContent("rellink", enc.encode("x"), {
              operation: "op-nosym-final",
              durability: Durability.VISIBLE,
            }),
            Errno.ELOOP,
          )
          await expectErrno(
            noSymRoot.replaceFile("rellink", enc.encode("x"), {
              operation: "op-nosym-excl",
              exclusive: true,
              durability: Durability.VISIBLE,
            }),
            Errno.EEXIST,
          )
          await expectErrno(
            noAbsRoot.replaceContent("abslink", enc.encode("x"), {
              operation: "op-noabs",
              durability: Durability.VISIBLE,
            }),
            Errno.EACCES,
          )
        } finally {
          await noSymRoot.close()
          await noAbsRoot.close()
        }

        // 4. TreeStage.root FIFO admission, seal(), abort(), and external-link statMany parity.
        const sealedStage = await h.root.stageFile()
        await sealedStage.write(enc.encode("sealed-ext"))
        await sealedStage.finish()
        await sealedStage.seal()
        await h.root.replaceFile("sealed-src.txt", sealedStage, {
          operation: "op-sealed-src",
          durability: Durability.VISIBLE,
        })

        const tree = await h.root.stageTree()
        const stagedBuf = new Uint8Array(enc.encode("staged-bytes"))
        const queuedWrite = tree.root.replaceFile("queued.txt", stagedBuf, {
          operation: "op-tree-1",
          durability: Durability.VISIBLE,
        })
        // Mutating caller buffer immediately must not leak into the queued TreeStage op.
        stagedBuf.fill(0x00)
        const queuedReplace = tree.root.replaceContent("queued.txt", enc.encode("staged-v2"), {
          operation: "op-tree-2",
          durability: Durability.VISIBLE,
        })
        await tree.root.linkFrom(h.root, "sealed-src.txt", "ext-link.txt")
        const directStat = await tree.root.stat("ext-link.txt")
        const queuedStatMany = tree.root.statMany(["queued.txt", "ext-link.txt", "missing.txt"])
        const sealedTree = await tree.seal()
        await queuedWrite
        await queuedReplace
        const treeStats = await queuedStatMany
        expect(treeStats[0]?.status).toBe(StatManyStatus.OK)
        expect(treeStats[1]).toEqual({ status: StatManyStatus.OK, stat: directStat })
        expect(treeStats[2]).toEqual({ status: StatManyStatus.MISSING })

        // Post-seal calls on TreeStage.root fail EBADF.
        await expectErrno(
          tree.root.replaceFile("late.txt", enc.encode("late"), {
            operation: "op-tree-late",
            durability: Durability.VISIBLE,
          }),
          Errno.EBADF,
        )
        await expectErrno(tree.root.statMany([]), Errno.EBADF)

        await h.root.publishTree("published-tree", sealedTree, {
          operation: "op-pub-tree",
          exclusive: true,
          durability: Durability.VISIBLE,
        })
        expect(dec.decode((await h.root.readFile("published-tree/queued.txt")).bytes)).toBe(
          "staged-v2",
        )
        expect(dec.decode((await h.root.readFile("published-tree/ext-link.txt")).bytes)).toBe(
          "sealed-ext",
        )
        await sealedTree.release()

        const abortedTree = await h.root.stageTree()
        await abortedTree.abort()
        await expectErrno(abortedTree.root.statMany(["x"]), Errno.EBADF)
      } finally {
        await h.close()
      }
    },
  )

  test("mapped tmpfs target rejects complete-file replaceContent with EBUSY", async () => {
    const driver = new TmpfsDriver({ budget: new TmpfsBudget(1024 * 1024), rootMode: 0o755 })
    const engine = new VfsEngine()
    await engine.mount({ at: "/", driver })
    const root = new PublicRootedHandle(
      Symbol("mapped"),
      engine,
      await engine.openRoot("/"),
      driver,
      new Map(),
    )
    try {
      await root.replaceFile("mapped.bin", enc.encode("initial"), {
        operation: "op-map-init",
        durability: Durability.VISIBLE,
      })
      const st = await root.stat("mapped.bin")
      driver.setActiveMapping(st.ino, {
        id: 1,
        producer: 1,
        addr: 0,
        length: 4096,
        generation: 1,
        pinned: false,
        readBytes: () => {},
        writeBytes: () => {},
        zeroRange: () => {},
        waitUnpinned: () => Promise.resolve(),
      })
      await expectErrno(
        root.replaceContent("mapped.bin", enc.encode("blocked"), {
          operation: "op-map-blocked",
          durability: Durability.VISIBLE,
        }),
        Errno.EBUSY,
      )
      driver.setActiveMapping(st.ino, undefined)
      await root.replaceContent("mapped.bin", enc.encode("allowed"), {
        operation: "op-map-ok",
        durability: Durability.VISIBLE,
      })
      expect(dec.decode((await root.readFile("mapped.bin")).bytes)).toBe("allowed")
    } finally {
      await root.close()
      await driver.release()
    }
  })

  test("unsupported drivers (procfs/devfs) reject rooted complete-file writes with ENOTSUP before allocation", async () => {
    const env = await openKernelClient([
      { at: "/", type: "tmpfs", rootMode: 0o755 },
      { at: "/proc", type: "procfs", createMountPoint: true },
      { at: "/dev", type: "devfs", createMountPoint: true },
    ])
    try {
      const procRoot = await env.client.root("/proc")
      const devRoot = await env.client.root("/dev")
      try {
        await expectErrno(
          procRoot.replaceFile("nope", enc.encode("x"), {
            operation: "op-proc-rf",
            durability: Durability.VISIBLE,
          }),
          Errno.ENOTSUP,
        )
        await expectErrno(
          devRoot.replaceContent("null", enc.encode("x"), {
            operation: "op-dev-rc",
            durability: Durability.VISIBLE,
          }),
          Errno.ENOTSUP,
        )
      } finally {
        await procRoot.close()
        await devRoot.close()
      }
    } finally {
      await env.dispose()
    }

    // Direct PublicRootedHandle rejects ENOTSUP before copying bytes even on huge views.
    const engine = new VfsEngine()
    const tmp = new TmpfsDriver({ rootMode: 0o755 })
    await engine.mount({ at: "/", driver: tmp })
    const customDriver = { ...tmp, kind: "host" as const }
    const directUnsupported = new PublicRootedHandle(
      Symbol("unsupported"),
      engine,
      await engine.openRoot("/"),
      customDriver as never,
      new Map(),
    )
    class GuardedBytes extends Uint8Array {
      byteLengthReads = 0
      override get byteLength(): number {
        this.byteLengthReads++
        return super.byteLength
      }
    }
    const guardBuf = new GuardedBytes(16)
    try {
      await expectErrno(
        directUnsupported.replaceFile("x", guardBuf, {
          operation: "op-notsup-alloc",
          durability: Durability.VISIBLE,
        }),
        Errno.ENOTSUP,
      )
      expect(guardBuf.byteLengthReads).toBe(0)
    } finally {
      await directUnsupported.close()
      await tmp.release()
    }
  })

  test.each(ALL_MODES)(
    "statMany outcomes (ok, missing, error with revived VfsErrnoError), follow option, limits, and liveness (%s)",
    async (mode) => {
      const h = await openHarness(mode)
      try {
        await h.root.mkdir("dir")
        await h.root.replaceFile("dir/file.txt", enc.encode("abc"), {
          operation: "op-sm-file",
          durability: Durability.VISIBLE,
        })
        await h.root.symlink("dir/file.txt", "good-link")
        await h.root.symlink("no-such-target", "dangling-link")
        await h.root.symlink("loop-b", "loop-a")
        await h.root.symlink("loop-a", "loop-b")
        await h.root.symlink("/dir/file.txt", "abs-link")

        // Duplicate Uint8Array reference in paths must transfer without DataCloneError.
        const rawPath = enc.encode("dir/file.txt")
        const outcomes = await h.root.statMany([
          "dir",
          rawPath,
          rawPath,
          "good-link",
          "dangling-link",
          "missing.txt",
          "",
          "bad\0name",
          new Uint8Array([0x61, 0x00, 0x62]),
          "dir/file.txt/child",
          "loop-a",
        ])

        expect(outcomes).toHaveLength(11)
        expect(outcomes[0]?.status).toBe(StatManyStatus.OK)
        if (outcomes[0]?.status === StatManyStatus.OK)
          expect(outcomes[0].stat.kind).toBe("directory")

        expect(outcomes[1]?.status).toBe(StatManyStatus.OK)
        expect(outcomes[2]).toEqual(outcomes[1])
        if (outcomes[1]?.status === StatManyStatus.OK) expect(outcomes[1].stat.size).toBe(3n)

        expect(outcomes[3]?.status).toBe(StatManyStatus.OK)
        if (outcomes[3]?.status === StatManyStatus.OK) expect(outcomes[3].stat.kind).toBe("file")

        // Dangling symlink (follow: true), missing path, and empty path all report missing.
        expect(outcomes[4]).toEqual({ status: StatManyStatus.MISSING })
        expect(outcomes[5]).toEqual({ status: StatManyStatus.MISSING })
        expect(outcomes[6]).toEqual({ status: StatManyStatus.MISSING })

        // Per-path errors revive as real VfsErrnoError instances with exact errno.
        const expectedErrnos = [
          { index: 7, errno: Errno.EINVAL },
          { index: 8, errno: Errno.EINVAL },
          { index: 9, errno: Errno.ENOTDIR },
          { index: 10, errno: Errno.ELOOP },
        ] as const
        for (const { index, errno } of expectedErrnos) {
          const entry = outcomes[index]
          expect(entry?.status).toBe(StatManyStatus.ERROR)
          if (entry?.status === StatManyStatus.ERROR) {
            expect(isVfsErrnoError(entry.error)).toBe(true)
            expect((entry.error as VfsErrnoError).errno).toBe(errno)
          }
        }

        // follow: false returns symlink stats for both live and dangling symlinks.
        const noFollow = await h.root.statMany(["good-link", "dangling-link"], { follow: false })
        expect(noFollow[0]?.status).toBe(StatManyStatus.OK)
        if (noFollow[0]?.status === StatManyStatus.OK) expect(noFollow[0].stat.kind).toBe("symlink")
        expect(noFollow[1]?.status).toBe(StatManyStatus.OK)
        if (noFollow[1]?.status === StatManyStatus.OK) expect(noFollow[1].stat.kind).toBe("symlink")

        // Root policy errors (ELOOP / EACCES) appear as revived per-path errors.
        const noAbsRoot = await h.openRoot("/", { absoluteSymlinks: "reject" })
        const noSymRoot = await h.openRoot("/", { symlinks: "reject" })
        try {
          const absRes = await noAbsRoot.statMany(["abs-link"])
          expect(absRes[0]?.status).toBe(StatManyStatus.ERROR)
          if (absRes[0]?.status === StatManyStatus.ERROR) {
            expect(isVfsErrnoError(absRes[0].error)).toBe(true)
            expect((absRes[0].error as VfsErrnoError).errno).toBe(Errno.EACCES)
          }
          const symRes = await noSymRoot.statMany(["good-link"])
          expect(symRes[0]?.status).toBe(StatManyStatus.ERROR)
          if (symRes[0]?.status === StatManyStatus.ERROR) {
            expect(isVfsErrnoError(symRes[0].error)).toBe(true)
            expect((symRes[0].error as VfsErrnoError).errno).toBe(Errno.ELOOP)
          }
        } finally {
          await noAbsRoot.close()
          await noSymRoot.close()
        }

        // Exact 256 limit succeeds; 257 fails EINVAL; SAB path fails EINVAL.
        const maxPaths = Array.from({ length: MAX_BATCH_STAT_PATHS }, (_, i) => `missing-${i}`)
        const maxOut = await h.root.statMany(maxPaths)
        expect(maxOut).toHaveLength(MAX_BATCH_STAT_PATHS)
        expect(maxOut.every((o) => o.status === StatManyStatus.MISSING)).toBe(true)

        const overPaths = maxPaths.concat(["one-too-many"])
        await expectErrno(h.root.statMany(overPaths), Errno.EINVAL)
        await expectErrno(h.root.statMany([new Uint8Array(new SharedArrayBuffer(4))]), Errno.EINVAL)
        await expectErrno(h.root.statMany("not-an-array" as never), Errno.EINVAL)

        // Empty array checks real root liveness (EBADF on released proxy, ESTALE on closed direct / expired entry-bound).
        expect(await h.root.statMany([])).toEqual([])
        await h.root.mkdir("bound")
        const boundRoot = await h.openRoot("/bound", { binding: "entry" })
        expect(await boundRoot.statMany([])).toEqual([])
        await h.root.rmdir("bound")
        await expectErrno(boundRoot.statMany([]), Errno.ESTALE)
        await boundRoot.close().catch(() => {})

        const disposableRoot = await h.openRoot("/")
        await disposableRoot.close()
        await expectErrno(disposableRoot.statMany([]), h.isProxy ? Errno.EBADF : Errno.ESTALE)
      } finally {
        await h.close()
      }
    },
  )

  test("statMany reports EXDEV across child mounts and scoped RuntimeView refuses statMany with ENOTSUP", async () => {
    const env = await openKernelClient([
      { at: "/", type: "tmpfs", rootMode: 0o755 },
      { at: "/sub", type: "tmpfs", rootMode: 0o755, createMountPoint: true },
    ])
    try {
      const root = await env.client.root("/")
      try {
        const res = await root.statMany(["sub/inside"])
        expect(res[0]?.status).toBe(StatManyStatus.ERROR)
        if (res[0]?.status === StatManyStatus.ERROR) {
          expect(isVfsErrnoError(res[0].error)).toBe(true)
          expect((res[0].error as VfsErrnoError).errno).toBe(Errno.EXDEV)
        }

        const viewPort = env.client.createViewPort({ filesystem: { root, writable: true } })
        const view = await connectRuntimeView(viewPort)
        try {
          await expectErrno(view.filesystem!.statMany(["a"]), Errno.ENOTSUP)
          await expectErrno(
            view.filesystem!.replaceFile("a", enc.encode("x"), {
              operation: "op-view",
              durability: Durability.VISIBLE,
            }),
            Errno.ENOTSUP,
          )
          await expectErrno(
            view.filesystem!.replaceContent("a", enc.encode("x"), {
              operation: "op-view-rc",
              durability: Durability.VISIBLE,
            }),
            Errno.ENOTSUP,
          )
        } finally {
          view.disconnect()
        }
      } finally {
        await root.close()
      }
    } finally {
      await env.dispose()
    }
  })

  test("direct openWorkspaceSession supports complete-file Uint8Array overloads and statMany end-to-end", async () => {
    const { disk, driver, session } = await openDirectDiskfs()
    try {
      const pub = await session.filesystem.replaceFile("note.txt", enc.encode("hello-ws"), {
        operation: "ws-op-1",
        durability: Durability.DURABLE,
        mode: 0o644,
      })
      expect(pub.receipt.effect).toBe("published")
      const stats = await session.filesystem.statMany(["note.txt", "absent.txt", "bad\0path"])
      expect(stats[0]?.status).toBe(StatManyStatus.OK)
      expect(stats[1]).toEqual({ status: StatManyStatus.MISSING })
      expect(stats[2]?.status).toBe(StatManyStatus.ERROR)
      if (stats[2]?.status === StatManyStatus.ERROR) {
        expect(isVfsErrnoError(stats[2].error)).toBe(true)
        expect((stats[2].error as VfsErrnoError).errno).toBe(Errno.EINVAL)
      }
    } finally {
      await session.close()
    }

    const reopened = await DiskfsDriver.open(disk.cloneAfterCrash(), {
      formatIfEmpty: false,
      volumeId: driver.volumeId,
    })
    try {
      const rec = await reopened.reconcile("ws-op-1", new Uint8Array(0))
      expect(rec).toBeDefined()
    } finally {
      await reopened.release()
    }
  })
})

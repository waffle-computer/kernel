import { afterEach, expect, test } from "bun:test"
import { createRuntime, type Runtime } from "../index.js"
import { SharedFilesystem } from "../browser/shared-fs.js"
import { OpenAccess } from "../core/open-access.js"
import { createRegistryExecAccessBroker, MAX_ACTIVE_EXEC_ACCESS } from "../proc/exec-access.js"
import {
  WorkerProcessClient,
  createWorkerProcessTransport,
  workerProcessDirectoryId,
  workerProcessState,
  type WorkerProcessMessage,
} from "../proc/worker-client.js"
import { DescriptorTable } from "../core/descriptors.js"
import { ProcOperation } from "../proc/owner/proc-operation.js"
import { ProcessErrno, Signal } from "../proc/types.js"
import { createExecutableLeaseHandle, ExecutableRegistry } from "../proc/registry.js"
import { ExecutableBindingStore } from "../proc/bindings.js"
import { Errno } from "../vfs/errno.js"
import { VfsEngine } from "../vfs/engine.js"
import { TmpfsBudget, TmpfsDriver } from "../vfs/tmpfs.js"
import { VfsRuntimeClient } from "../vfs/runtime-bridge.js"
import {
  LANE_TOTAL_BYTES,
  ProbeFlagBit,
  StatFlagBit,
  VfsOpcode,
  WORD_NAMESPACE_EPOCH,
  WORD_OWNER_EPOCH,
  ReplyFlagBit,
  ProbeStatus,
} from "../vfs/transport/lane-layout.js"
import {
  normalizeLazyPath,
  normalizeLazyPrefix,
  type LazyPathLookup,
  type LazyPathMatch,
} from "../vfs/transport/kernel-lazy-paths.js"
import { encodeProbePayload } from "../vfs/wasi/errno-map.js"
import { decodePathStat } from "../vfs/transport/codec.js"
import { LazyPathsHost } from "../vfs/worker/lazy-paths-host.js"
import { LazyPathEventType, type PageAnswer } from "../vfs/worker/protocol.js"
import { VfsKernelDispatcher } from "../vfs/transport/kernel-dispatcher.js"
import { FsContextTable } from "../vfs/kernel/process-table.js"
import { LaneSupervisor } from "../vfs/transport/supervisor.js"
import { VfsGuestClient } from "../vfs/transport/guest-client.js"
import { encodeBytePath } from "../vfs/bytes.js"
import { ROOT_CALLER } from "../vfs/types.js"
import { wasiCat } from "./fixtures/wasi-cat.js"
import { linkChain, watchedEngine } from "./fixtures/watched-volume.js"
import { createPreview1Runtime } from "./fixtures/preview1-runtime.js"
import { compileLazySigintGuest } from "./fixtures/lazy-sigint-guest.js"

const encoder = new TextEncoder()
const decoder = new TextDecoder()

const PATH_PTR_A = 1024
const PATH_PTR_B = 1536
const STAT_PTR = 4096
const EXT_BYTES = 96
const FOLLOW_FLAG = 1
const ACCESS_R_OK = 4
const PREOPEN_ROOT_FD = 3
const WASM_I32 = 0x7f

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const stop of cleanups.splice(0).toReversed()) await stop()
})

function deferred<T = void>() {
  return Promise.withResolvers<T>()
}

function neverSettles(): Promise<void> {
  return new Promise<void>(() => {})
}

function trackAbort(signal: AbortSignal, onFired: () => void): void {
  signal.addEventListener("abort", onFired, { once: true })
}

function makeRuntime(): Runtime {
  const runtime = createRuntime({ filesystem: { storage: "memory" } })
  cleanups.push(() => runtime.dispose())
  return runtime
}

function makeSharedFs(): SharedFilesystem {
  const fs = new SharedFilesystem({ storage: "memory" })
  cleanups.push(() => fs.dispose())
  return fs
}

function connectGuestClient(fs: SharedFilesystem) {
  const identity = fs.createIdentity()
  const conn = fs.connect(identity)
  const runtimeClient = new VfsRuntimeClient(conn)
  cleanups.push(async () => {
    runtimeClient.close()
    await fs.revoke(identity)
    fs.reap(identity)
  })
  return { identity, client: runtimeClient.client, adapter: runtimeClient }
}

async function connectSiblingPair(fs: SharedFilesystem) {
  const identity = fs.createIdentity()
  const conn1 = fs.connect(identity)
  const rc1 = new VfsRuntimeClient(conn1)
  // Settle primary lane attach so the context record exists before attaching a sibling thread lane.
  await rc1.client.stat("/")
  const conn2 = fs.connectSibling(identity)
  const rc2 = new VfsRuntimeClient(conn2)
  cleanups.push(async () => {
    rc2.close()
    rc1.close()
    await fs.revoke(identity)
    fs.reap(identity)
  })
  await rc2.client.stat("/")
  return { identity, client1: rc1.client, client2: rc2.client }
}

async function readGuestFdText(client: VfsGuestClient, fd: number): Promise<string> {
  const buf = new Uint8Array(128)
  try {
    const n = await client.read(fd, buf)
    return decoder.decode(buf.subarray(0, n))
  } finally {
    await client.closeFd(fd)
  }
}

function connectInProcessDispatcher(
  engine: VfsEngine,
  lazyPaths: LazyPathLookup,
  closeExtra: () => Promise<void>,
) {
  const processTable = new FsContextTable(engine)
  const supervisor = new LaneSupervisor()
  const dispatcher = new VfsKernelDispatcher(engine, supervisor, { processTable, lazyPaths })
  const sab = new SharedArrayBuffer(LANE_TOTAL_BYTES)
  Atomics.store(new Int32Array(sab), WORD_OWNER_EPOCH, 1)
  const { port1, port2 } = new MessageChannel()
  const admitted = supervisor.registerExternalLane(1, sab)
  dispatcher.attachLane(admitted.view, port1, { caller: { ...ROOT_CALLER, contextKey: 1 } })
  const client = new VfsGuestClient({
    laneId: 1,
    sab,
    doorbellPort: port2,
    caller: { ...ROOT_CALLER, contextKey: 1 },
    ownerEpoch: 1,
  })
  cleanups.push(async () => {
    client.close()
    await dispatcher.close()
    await closeExtra()
  })
  return { client, supervisor }
}

function probeRaw(client: VfsGuestClient, paths: readonly string[], dirFd = -1) {
  return client.invokeAsync(
    VfsOpcode.PROBE,
    ProbeFlagBit.ROOTED | ProbeFlagBit.ALLOW_ABSOLUTE,
    BigInt(dirFd),
    0n,
    0n,
    encodeProbePayload(paths),
  )
}

function encodeUleb(value: number): number[] {
  const out: number[] = []
  let v = value >>> 0
  do {
    let byte = v & 0x7f
    v >>>= 7
    if (v !== 0) byte |= 0x80
    out.push(byte)
  } while (v !== 0)
  return out
}

function encodeSleb(value: number): number[] {
  const out: number[] = []
  let v = value | 0
  for (;;) {
    const byte = v & 0x7f
    v >>= 7
    const done = (v === 0 && (byte & 0x40) === 0) || (v === -1 && (byte & 0x40) !== 0)
    out.push(done ? byte : byte | 0x80)
    if (done) return out
  }
}

function encodeWasmStr(text: string): number[] {
  const bytes = Array.from(encoder.encode(text))
  return encodeUleb(bytes.length).concat(bytes)
}

function encodeWasmSection(id: number, body: readonly number[]): number[] {
  return [id].concat(encodeUleb(body.length), body)
}

/**
 * Build a minimal Wasm guest that calls `runtime_fs.path_filestat_ext` on `extPath` (verifying
 * errno === 0 and size === expectedSize) and `runtime_fs.path_access` on `accessPath` (verifying
 * errno === 0), exiting 0 on success or a non-zero diagnostic code on failure.
 */
function buildExtGuestWasm(
  extPath: string,
  expectedSize: number,
  accessPath: string,
): Uint8Array<ArrayBuffer> {
  const extBytes = Array.from(encoder.encode(extPath))
  const accessBytes = Array.from(encoder.encode(accessPath))
  const i32Const = (n: number) => [0x41].concat(encodeSleb(n))
  const body = ([] as number[]).concat(
    i32Const(PREOPEN_ROOT_FD),
    i32Const(FOLLOW_FLAG),
    i32Const(PATH_PTR_A),
    i32Const(extBytes.length),
    i32Const(STAT_PTR),
    i32Const(EXT_BYTES),
    [0x10, 0],
    [0x04, 0x40],
    i32Const(11),
    [0x10, 2],
    [0x0b],
    i32Const(STAT_PTR + 32),
    [0x28, 2, 0],
    i32Const(expectedSize),
    [0x47],
    [0x04, 0x40],
    i32Const(12),
    [0x10, 2],
    [0x0b],
    i32Const(PREOPEN_ROOT_FD),
    i32Const(PATH_PTR_B),
    i32Const(accessBytes.length),
    i32Const(ACCESS_R_OK),
    i32Const(FOLLOW_FLAG),
    [0x10, 1],
    [0x04, 0x40],
    i32Const(13),
    [0x10, 2],
    [0x0b],
    [0x0b],
  )
  const types = [
    [0x60, 6, WASM_I32, WASM_I32, WASM_I32, WASM_I32, WASM_I32, WASM_I32, 1, WASM_I32],
    [0x60, 5, WASM_I32, WASM_I32, WASM_I32, WASM_I32, WASM_I32, 1, WASM_I32],
    [0x60, 1, WASM_I32, 0],
    [0x60, 0, 0],
  ]
  const imports = [
    encodeWasmStr("runtime_fs").concat(encodeWasmStr("path_filestat_ext"), [0x00, 0]),
    encodeWasmStr("runtime_fs").concat(encodeWasmStr("path_access"), [0x00, 1]),
    encodeWasmStr("wasi_snapshot_preview1").concat(encodeWasmStr("proc_exit"), [0x00, 2]),
  ]
  const exports = [
    encodeWasmStr("memory").concat([0x02, 0]),
    encodeWasmStr("_start").concat([0x00, 3]),
  ]
  const codeEntry = [0x00].concat(body)
  const dataSegments = [
    [0x00].concat(i32Const(PATH_PTR_A), [0x0b], encodeUleb(extBytes.length), extBytes),
    [0x00].concat(i32Const(PATH_PTR_B), [0x0b], encodeUleb(accessBytes.length), accessBytes),
  ]
  return Uint8Array.from(
    [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00].concat(
      encodeWasmSection(1, encodeUleb(types.length).concat(...types)),
      encodeWasmSection(2, encodeUleb(imports.length).concat(...imports)),
      encodeWasmSection(3, [1, 3]),
      encodeWasmSection(5, [1, 0x00, 1]),
      encodeWasmSection(7, encodeUleb(exports.length).concat(...exports)),
      encodeWasmSection(10, [1].concat(encodeUleb(codeEntry.length), codeEntry)),
      encodeWasmSection(11, encodeUleb(dataSegments.length).concat(...dataSegments)),
    ),
  )
}

test("normalizes exact paths and prefixes cleanly", () => {
  expect(normalizeLazyPath("usr//bin/../bin/./jq")).toBe("/usr/bin/jq")
  expect(normalizeLazyPath("/../../etc/hosts")).toBe("/etc/hosts")
  expect(normalizeLazyPrefix("/Lib")).toBe("/Lib/")
  expect(normalizeLazyPrefix("/Lib/")).toBe("/Lib/")
  expect(normalizeLazyPrefix("/")).toBe("/")
})

test("deduplicates concurrent misses and only aborts materializer when the last waiter cancels", async () => {
  const answers = new Map<number, PageAnswer>()
  const unregistered: number[] = []
  const host = new LazyPathsHost({
    register() {},
    markMaterialized() {},
    unregister(id) {
      unregistered.push(id)
    },
    answer(request, answer) {
      answers.set(request, answer)
    },
  })
  const gate = deferred<void>()
  const signals: AbortSignal[] = []
  let calls = 0
  const reg = host.register({ prefixes: ["/bin/tool"] }, async (_path, signal) => {
    calls++
    signals.push(signal)
    await gate.promise
  })

  // Two concurrent waiters on the same path -> single materialize invocation.
  host.handleEvent({
    type: LazyPathEventType.MATERIALIZE,
    request: 1,
    registrationId: 1,
    path: "/bin/tool",
  })
  host.handleEvent({
    type: LazyPathEventType.MATERIALIZE,
    request: 2,
    registrationId: 1,
    path: "/bin/tool",
  })
  expect(calls).toBe(1)
  expect(signals[0]!.aborted).toBe(false)

  // Cancelling waiter 1 must NOT abort the shared materializer while waiter 2 is still waiting.
  host.handleEvent({ type: LazyPathEventType.CANCEL, request: 1 })
  expect(signals[0]!.aborted).toBe(false)

  gate.resolve()
  await Promise.resolve()
  await Promise.resolve()
  expect(answers.has(1)).toBe(false)
  expect(answers.get(2)).toEqual({ ok: true, value: undefined })

  // A single waiter cancelling DOES abort the materializer signal.
  const gate2 = deferred<void>()
  host.handleEvent({
    type: LazyPathEventType.MATERIALIZE,
    request: 3,
    registrationId: 1,
    path: "/bin/tool",
  })
  expect(calls).toBe(2)
  expect(signals[1]!.aborted).toBe(false)
  host.handleEvent({ type: LazyPathEventType.CANCEL, request: 3 })
  expect(signals[1]!.aborted).toBe(true)
  gate2.resolve()

  reg.dispose()
  expect(unregistered).toEqual([1])
})

test("materializes lazy STAT_AT, ACCESS_AT, and OPENAT (absolute and dirfd-relative)", async () => {
  const fs = makeSharedFs()
  await fs.ready()
  await fs.mkdirp("/workspace")

  const materialized: string[] = []
  const reg = fs.registerLazyPaths(
    {
      prefixes: [
        "/lazy/stat-file.txt",
        "/lazy/access-file.txt",
        "/lazy/open-abs.txt",
        "/workspace/sub/open-rel.txt",
      ],
    },
    async (path) => {
      materialized.push(path)
      const dir = path.slice(0, path.lastIndexOf("/")) || "/"
      await fs.mkdirp(dir)
      await fs.writeFile(path, `content:${path}`)
    },
  )
  await fs.stat("/")

  const { client } = connectGuestClient(fs)
  // 1. STAT_AT
  const stat = await client.stat("/lazy/stat-file.txt")
  expect(Number(stat.size)).toBe("content:/lazy/stat-file.txt".length)

  // 2. ACCESS_AT
  const accessReply = await client.invokeAsync(
    VfsOpcode.ACCESS_AT,
    StatFlagBit.FOLLOW | StatFlagBit.ROOTED,
    -1n,
    BigInt(ACCESS_R_OK),
    0n,
    encodeBytePath("/lazy/access-file.txt"),
  )
  expect(accessReply.errno).toBe(0)

  // 3. OPENAT absolute
  const absFd = await client.open("/lazy/open-abs.txt", { access: OpenAccess.READ })
  const absBuf = new Uint8Array(64)
  const absRead = await client.read(absFd, absBuf)
  await client.closeFd(absFd)
  expect(decoder.decode(absBuf.subarray(0, absRead))).toBe("content:/lazy/open-abs.txt")

  // 4. OPENAT dirfd-relative (preserving original dirfd)
  const dirFd = await client.open("/workspace", { access: OpenAccess.READ, directory: true })
  const relFd = await client.openAt(dirFd, "sub/open-rel.txt", { access: OpenAccess.READ })
  const relBuf = new Uint8Array(64)
  const relRead = await client.read(relFd, relBuf)
  await client.closeFd(relFd)
  await client.closeFd(dirFd)
  expect(decoder.decode(relBuf.subarray(0, relRead))).toBe("content:/workspace/sub/open-rel.txt")

  expect(materialized).toEqual([
    "/lazy/stat-file.txt",
    "/lazy/access-file.txt",
    "/lazy/open-abs.txt",
    "/workspace/sub/open-rel.txt",
  ])
  reg.dispose()
})

test("preserves strict $PATH order in PROBE and avoids caching negative lazy misses", async () => {
  const fs = makeSharedFs()
  await fs.ready()
  await fs.mkdirp("/second/bin")
  await fs.writeFile("/second/bin/tool", "fallback")
  await fs.writeFile("/second/bin/ghost", "fallback-ghost")

  const materialized: string[] = []
  const reg = fs.registerLazyPaths(
    { prefixes: ["/first/bin/tool", "/first/bin/ghost"] },
    async (path) => {
      materialized.push(path)
      if (path === "/first/bin/tool") {
        await fs.mkdirp("/first/bin")
        await fs.writeFile(path, "preferred")
      }
      // Leave /first/bin/ghost absent to verify non-cacheable fallback behavior.
    },
  )
  await fs.stat("/")

  const { client } = connectGuestClient(fs)
  // Candidate 0 is lazy, candidate 1 already exists -> MUST materialize index 0 and return 0!
  const probeReply = await client.invokeAsync(
    VfsOpcode.PROBE,
    ProbeFlagBit.ROOTED | ProbeFlagBit.ALLOW_ABSOLUTE,
    -1n,
    0n,
    0n,
    encodeProbePayload(["/first/bin/tool", "/second/bin/tool"]),
  )
  expect(probeReply.errno).toBe(0)
  expect(Number(probeReply.res)).toBe(0)
  expect(probeReply.payload[0]).toBe(ProbeStatus.FILE)
  expect(materialized).toEqual(["/first/bin/tool"])

  // Candidate 0 remains absent and still registered -> returns index 1, NOT cacheable!
  const ghostReply = await client.invokeAsync(
    VfsOpcode.PROBE,
    ProbeFlagBit.ROOTED | ProbeFlagBit.ALLOW_ABSOLUTE,
    -1n,
    0n,
    0n,
    encodeProbePayload(["/first/bin/ghost", "/second/bin/ghost"]),
  )
  expect(ghostReply.errno).toBe(0)
  expect(Number(ghostReply.res)).toBe(1)
  expect(ghostReply.replyFlags & ReplyFlagBit.CACHEABLE).toBe(0)

  // Same non-cacheable check on STAT_AT for a still-lazy missing path.
  const statMissing = await client.invokeAsync(
    VfsOpcode.STAT_AT,
    StatFlagBit.FOLLOW | StatFlagBit.ROOTED,
    -1n,
    0n,
    0n,
    encodeBytePath("/first/bin/ghost"),
  )
  expect(statMissing.errno).toBe(Errno.ENOENT)
  expect(statMissing.replyFlags & ReplyFlagBit.CACHEABLE).toBe(0)

  reg.dispose()
})

test("matches arbitrary subpaths under prefixes without matching sibling prefixes", async () => {
  const fs = makeSharedFs()
  await fs.ready()
  const calls: string[] = []
  const reg = fs.registerLazyPaths({ prefixes: ["/Lib"] }, async (path) => {
    calls.push(path)
    const dir = path.slice(0, path.lastIndexOf("/")) || "/"
    await fs.mkdirp(dir)
    await fs.writeFile(path, `py:${path}`)
  })
  await fs.stat("/")

  const { client } = connectGuestClient(fs)
  const fd = await client.open("/Lib/encodings/utf_8.py", { access: OpenAccess.READ })
  const buf = new Uint8Array(64)
  const n = await client.read(fd, buf)
  await client.closeFd(fd)
  expect(decoder.decode(buf.subarray(0, n))).toBe("py:/Lib/encodings/utf_8.py")
  expect(calls).toEqual(["/Lib/encodings/utf_8.py"])

  // Sibling prefix `/Library/other.py` must NOT trigger materialization.
  await expect(client.stat("/Library/other.py")).rejects.toMatchObject({ errno: Errno.ENOENT })
  expect(calls).toEqual(["/Lib/encodings/utf_8.py"])

  // markMaterialized removes prefix; subsequent misses no longer invoke callback.
  reg.markMaterialized({ prefixes: ["/Lib/"] })
  await expect(client.stat("/Lib/missing.py")).rejects.toMatchObject({ errno: Errno.ENOENT })
  expect(calls).toEqual(["/Lib/encodings/utf_8.py"])
  reg.dispose()
})

test("concurrent readers deduplicate a single materialize call and cancelling one waiter preserves the sibling", async () => {
  const fs = makeSharedFs()
  await fs.ready()

  const started = deferred<void>()
  const release = deferred<void>()
  let calls = 0
  let aborted = false
  const reg = fs.registerLazyPaths({ prefixes: ["/shared/lazy.txt"] }, async (path, signal) => {
    calls++
    trackAbort(signal, () => {
      aborted = true
    })
    started.resolve()
    await release.promise
    await fs.mkdirp("/shared")
    await fs.writeFile(path, "dedup-ok")
  })

  const lane1 = connectGuestClient(fs)
  const lane2 = connectGuestClient(fs)
  // Settle attach on both lanes before issuing concurrent misses.
  await Promise.all([lane1.client.stat("/"), lane2.client.stat("/")])

  const stat1 = lane1.client.stat("/shared/lazy.txt")
  const stat2 = lane2.client.stat("/shared/lazy.txt")
  await started.promise
  // Round-trip through the kernel worker so both lanes' FIFO MATERIALIZE events reach the page.
  await fs.stat("/")
  await fs.stat("/")
  expect(calls).toBe(1)

  // Cancel lane 1 ONLY -> lane 1 fails EINTR, materializer is NOT aborted, lane 2 still succeeds!
  lane1.client.requestCancel()
  await expect(stat1).rejects.toMatchObject({ errno: Errno.EINTR })
  expect(aborted).toBe(false)

  release.resolve()
  const st2 = await stat2
  expect(Number(st2.size)).toBe("dedup-ok".length)
  expect(calls).toBe(1)

  // Second round: two concurrent readers both succeed from one materialize call.
  const started2 = deferred<void>()
  const release2 = deferred<void>()
  let calls2 = 0
  const reg2 = fs.registerLazyPaths({ prefixes: ["/shared/both.txt"] }, async (path) => {
    calls2++
    started2.resolve()
    await release2.promise
    await fs.writeFile(path, "both-ok")
  })
  await fs.stat("/")
  const pA = lane1.client.stat("/shared/both.txt")
  const pB = lane2.client.stat("/shared/both.txt")
  await started2.promise
  await fs.stat("/")
  await fs.stat("/")
  expect(calls2).toBe(1)
  release2.resolve()
  const [stA, stB] = await Promise.all([pA, pB])
  expect(Number(stA.size)).toBe("both-ok".length)
  expect(Number(stB.size)).toBe("both-ok".length)
  expect(calls2).toBe(1)

  reg.dispose()
  reg2.dispose()
})

test("miss racing markMaterialized after publication retries once without calling materialize", async () => {
  const budget = new TmpfsBudget(1 << 20)
  const engine = new VfsEngine({ tmpfsBudget: budget })
  const driver = new TmpfsDriver({ volumeId: "lazy-race", budget, rootMode: 0o755 })
  await engine.mount({ at: "/", driver, type: "tmpfs" })
  const root = await engine.openRoot("/")
  await root.mkdir("app")

  let epoch = 1
  let materializeCalls = 0
  const racingLazyPaths = {
    get isEmpty() {
      return true
    },
    get epoch() {
      return epoch
    },
    match(): LazyPathMatch | undefined {
      return undefined
    },
    async materialize() {
      materializeCalls++
    },
  }

  const file = await engine.openPath("/app/raced.txt", {
    access: OpenAccess.WRITE,
    create: true,
    mode: 0o644,
  })
  await file.write(encoder.encode("raced-bytes"))
  await file.close()

  // Intercept the first lookup of "raced.txt": simulate a pre-commit miss while markMaterialized bumps epoch!
  const origLookup = driver.lookup.bind(driver)
  let firstMiss = true
  driver.lookup = async (context, dirIno, name) => {
    if (firstMiss && decoder.decode(name) === "raced.txt") {
      firstMiss = false
      epoch++
      return undefined
    }
    return origLookup(context, dirIno, name)
  }

  const { client } = connectInProcessDispatcher(engine, racingLazyPaths, () => root.close())

  const st = await client.stat("/app/raced.txt")
  expect(Number(st.size)).toBe("raced-bytes".length)
  expect(materializeCalls).toBe(0)
})

test("materializes lazy executable and lazy file via runtime.filesystem.writeFile during spawn without deadlock", async () => {
  const runtime = makeRuntime()
  await runtime.filesystem.ready()
  const calls: string[] = []
  const reg = runtime.filesystem.registerLazyPaths(
    { prefixes: ["/usr/bin/lazy-cat", "/app/greeting.txt"] },
    async (path) => {
      calls.push(path)
      if (path === "/usr/bin/lazy-cat") {
        await runtime.filesystem.mkdirp("/usr/bin")
        await runtime.filesystem.writeFile(path, wasiCat(), { mode: 0o755 })
        return
      }
      await runtime.filesystem.mkdirp("/app")
      await runtime.filesystem.writeFile(path, "hello from lazy path\n")
    },
  )

  const result = await runtime.run("/usr/bin/lazy-cat", ["/app/greeting.txt"])
  expect(result.exit).toMatchObject({ kind: "exited", code: 0 })
  expect(decoder.decode(result.stdout.bytes)).toBe("hello from lazy path\n")
  expect(calls).toEqual(["/usr/bin/lazy-cat", "/app/greeting.txt"])
  reg.dispose()
})

test("SIGINT cancels one parked guest lazy path_open without cancelling a sibling waiter", async () => {
  const runtime = makeRuntime()
  await runtime.filesystem.ready()
  await runtime.filesystem.mkdirp("/usr/bin")
  await runtime.filesystem.writeFile("/usr/bin/cat", wasiCat(), { mode: 0o755 })

  const enteredA = deferred<void>()
  const enteredB = deferred<void>()
  const releaseB = deferred<void>()
  const abortedA = deferred<void>()
  let abortedB = false
  const reg = runtime.filesystem.registerLazyPaths(
    { prefixes: ["/app/slow-a.txt", "/app/slow-b.txt"] },
    async (path, signal) => {
      if (path === "/app/slow-a.txt") {
        trackAbort(signal, abortedA.resolve)
        enteredA.resolve()
        await neverSettles()
      }
      trackAbort(signal, () => {
        abortedB = true
      })
      enteredB.resolve()
      await releaseB.promise
      await runtime.filesystem.mkdirp("/app")
      await runtime.filesystem.writeFile(path, "sibling-survived\n")
    },
  )

  const childA = runtime.spawn("/usr/bin/cat", ["/app/slow-a.txt"])
  const childB = runtime.spawn("/usr/bin/cat", ["/app/slow-b.txt"])
  await Promise.all([enteredA.promise, enteredB.promise])

  // Send SIGINT to child A only.
  await childA.signal(Signal.SIGINT)
  const resA = await childA.result
  expect(resA.exit).toMatchObject({ kind: "signaled", code: Signal.SIGINT })
  await abortedA.promise
  expect(abortedB).toBe(false)

  // Release sibling materializer -> child B finishes cleanly!
  releaseB.resolve()
  const resB = await childB.result
  expect(resB.exit).toMatchObject({ kind: "exited", code: 0 })
  expect(decoder.decode(resB.stdout.bytes)).toBe("sibling-survived\n")
  reg.dispose()
})

test("cancelling >8 exec_access probes end to end frees MAX_ACTIVE_EXEC_ACCESS slots while a sibling stays parked", async () => {
  const fs = makeSharedFs()
  await fs.ready()

  const siblingEntered = deferred<void>()
  const siblingRelease = deferred<void>()
  let siblingAborted = false
  let cancelStarts = 0
  let cancelAborts = 0
  const cancelGates = new Map<number, ReturnType<typeof deferred<void>>>()
  const cancelAbortGates = new Map<number, ReturnType<typeof deferred<void>>>()

  const reg = fs.registerLazyPaths(
    { prefixes: ["/usr/bin/sibling-tool", "/usr/bin/cancel-tool"] },
    async (path, signal) => {
      if (path === "/usr/bin/sibling-tool") {
        trackAbort(signal, () => {
          siblingAborted = true
        })
        siblingEntered.resolve()
        await siblingRelease.promise
        await fs.mkdirp("/usr/bin")
        await fs.writeFile(path, wasiCat(), { mode: 0o755 })
        return
      }
      const index = ++cancelStarts
      cancelGates.get(index)?.resolve()
      trackAbort(signal, () => {
        cancelAborts++
        cancelAbortGates.get(index)?.resolve()
      })
      await neverSettles()
    },
  )

  const bindings = new ExecutableBindingStore<never>(fs)
  const registry = new ExecutableRegistry({
    bindings,
    rawWasmAdapter: "waffle-preview1",
    rawWasmExecution: {
      kind: "guest",
      launch() {
        throw new Error("unused")
      },
    },
    acquireLease: async (path, cwdContext, signal) => {
      const acquired = await fs.acquireExecutableLease(path, cwdContext, signal)
      if (!acquired) return undefined
      return createExecutableLeaseHandle(
        acquired,
        (id, maxBytes) => fs.readExecutableLease(id, maxBytes),
        (id) => fs.releaseExecutableLease(id),
      )
    },
    probe: (path, cwdContext, signal) => fs.probeExecutable(path, cwdContext, signal),
    compileRawWasm: async () => {
      throw new Error("unused")
    },
  })

  const transport = createWorkerProcessTransport()
  const rootPid = workerProcessState(transport).pid
  const broker = createRegistryExecAccessBroker({
    registry,
    active: () => true,
    commandPrograms: () => "byte-backed",
    filesystemContextKey: () => 1,
  })
  cleanups.push(() => {
    broker.dispose()
  })

  const messages: WorkerProcessMessage[] = []
  const client = new WorkerProcessClient({
    transport,
    descriptors: new DescriptorTable(),
    codec: {
      export() {
        throw new Error("unused")
      },
      import() {
        throw new Error("unused")
      },
      discard() {},
    },
    prepareExec: () => ({}),
    registerRevocation: () => () => {},
    postMessage: (msg) => messages.push(structuredClone(msg)),
  })

  // Park 1 sibling query on /usr/bin/sibling-tool.
  const siblingTicket = client.requestExecAccess(rootPid, "/usr/bin/sibling-tool", "/")
  const siblingMsg = messages.shift()!
  if (siblingMsg.operation !== ProcOperation.EXEC_ACCESS) throw new Error("expected exec-access")
  const siblingDone = broker.handle(siblingMsg, transport)
  await siblingEntered.promise

  // Run MAX_ACTIVE_EXEC_ACCESS + 2 (10) queries on /usr/bin/cancel-tool and cancel each one!
  const totalCancelled = MAX_ACTIVE_EXEC_ACCESS + 2
  for (let i = 1; i <= totalCancelled; i++) {
    const started = deferred<void>()
    const aborted = deferred<void>()
    cancelGates.set(i, started)
    cancelAbortGates.set(i, aborted)
    const ticket = client.requestExecAccess(rootPid, "/usr/bin/cancel-tool", "/")
    const msg = messages.shift()!
    if (msg.operation !== ProcOperation.EXEC_ACCESS) throw new Error("expected exec-access")
    const queryDone = broker.handle(msg, transport)
    await started.promise

    expect(ticket.cancel()).toBeUndefined()
    const cancelMsg = messages.shift()!
    expect(cancelMsg.operation).toBe(ProcOperation.EXEC_ACCESS_CANCEL)
    broker.cancelCancelled(
      workerProcessState(transport).pid,
      workerProcessDirectoryId(transport),
      transport.generation,
    )
    await Promise.all([queryDone, aborted.promise])
    expect(ticket.poll()).not.toBe(-ProcessErrno.AGAIN)
  }

  expect(cancelStarts).toBe(totalCancelled)
  expect(cancelAborts).toBe(totalCancelled)
  expect(siblingAborted).toBe(false)

  // Release sibling -> finishes cleanly with 0!
  siblingRelease.resolve()
  await siblingDone
  expect(siblingTicket.poll()).toBe(0)
  reg.dispose()
})

test("runtime.dispose() completes cleanly without hanging when a lazy materializer never resolves", async () => {
  const runtime = createRuntime({ filesystem: { storage: "memory" } })
  await runtime.filesystem.ready()
  const entered = deferred<void>()
  let aborted = false
  runtime.filesystem.registerLazyPaths(
    { prefixes: ["/usr/bin/hung-tool"] },
    async (_path, signal) => {
      trackAbort(signal, () => {
        aborted = true
      })
      entered.resolve()
      await neverSettles()
    },
  )

  // Trigger both a host executable spawn and leave the materializer completely unresolved.
  const spawned = runtime.spawn("/usr/bin/hung-tool")
  const exited = spawned.result.catch(() => undefined)
  await entered.promise

  await runtime.dispose()
  await exited
  expect(aborted).toBe(true)
})

test("guest worker materializes lazy PATH_FILESTAT_EXT and ACCESS_AT via runtime_fs imports", async () => {
  const runtime = makeRuntime()
  await runtime.filesystem.ready()
  const extContent = "extended-stat-payload"
  const guestWasm = buildExtGuestWasm(
    "lazy/ext-file.txt",
    extContent.length,
    "lazy/access-file.txt",
  )
  await runtime.filesystem.mkdirp("/usr/bin")
  await runtime.filesystem.writeFile("/usr/bin/ext-guest", guestWasm, { mode: 0o755 })

  const calls: string[] = []
  const reg = runtime.filesystem.registerLazyPaths(
    { prefixes: ["/lazy/ext-file.txt", "/lazy/access-file.txt"] },
    async (path) => {
      calls.push(path)
      await runtime.filesystem.mkdirp("/lazy")
      await runtime.filesystem.writeFile(path, extContent, { mode: 0o644 })
    },
  )

  const result = await runtime.run("/usr/bin/ext-guest", [])
  expect(result.exit).toMatchObject({ kind: "exited", code: 0 })
  expect(calls).toEqual(["/lazy/ext-file.txt", "/lazy/access-file.txt"])
  reg.dispose()
})

test("registration.dispose() stops intercepting subsequent ENOENTs", async () => {
  const fs = makeSharedFs()
  await fs.ready()
  let calls = 0
  const reg = fs.registerLazyPaths({ prefixes: ["/gone/file.txt"] }, async () => {
    calls++
  })
  reg.dispose()
  const { client } = connectGuestClient(fs)
  await expect(client.stat("/gone/file.txt")).rejects.toMatchObject({ errno: Errno.ENOENT })
  expect(calls).toBe(0)
})

test("registerLazyPaths advances namespace epoch and invalidates cached guest misses and probes", async () => {
  const fs = makeSharedFs()
  await fs.ready()
  await fs.mkdirp("/a")
  await fs.mkdirp("/b")
  await fs.writeFile("/b/tool", "from-b")
  await fs.writeFile("/b/tool2", "from-b-2")

  const { identity, client } = connectGuestClient(fs)
  const ctrl = new Int32Array(identity.sab)

  // Cache negative STAT_AT for /a/tool and cacheable PROBE selecting index 1 for /b/tool2.
  await expect(client.stat("/a/tool")).rejects.toMatchObject({ errno: Errno.ENOENT })
  const hitsBefore = client.cacheStats.hits
  await expect(client.stat("/a/tool")).rejects.toMatchObject({ errno: Errno.ENOENT })
  expect(client.cacheStats.hits).toBeGreaterThan(hitsBefore)

  const cachedProbe = await probeRaw(client, ["/a/tool2", "/b/tool2"])
  expect(cachedProbe.errno).toBe(0)
  expect(cachedProbe.res).toBe(1n)
  expect(cachedProbe.replyFlags & ReplyFlagBit.CACHEABLE).toBe(ReplyFlagBit.CACHEABLE)
  const epochBeforeRegister = Atomics.load(ctrl, WORD_NAMESPACE_EPOCH)
  expect(cachedProbe.replyEpoch).toBe(epochBeforeRegister)

  // Register lazy paths and synchronize with one host stat round trip.
  const calls: string[] = []
  const reg = fs.registerLazyPaths({ prefixes: ["/a/tool", "/a/tool2"] }, async (path) => {
    calls.push(path)
    await fs.writeFile(path, `lazy:${path}`)
  })
  await fs.stat("/")

  // Namespace epoch must advance so existing guest stat & probe caches immediately invalidate.
  expect(Atomics.load(ctrl, WORD_NAMESPACE_EPOCH)).toBeGreaterThan(epochBeforeRegister)

  const st = await client.stat("/a/tool")
  expect(Number(st.size)).toBe("lazy:/a/tool".length)

  const afterProbe = await probeRaw(client, ["/a/tool2", "/b/tool2"])
  expect(afterProbe.errno).toBe(0)
  expect(afterProbe.res).toBe(0n)
  expect(Array.from(afterProbe.payload)).toEqual([ProbeStatus.FILE])
  expect(calls).toEqual(["/a/tool", "/a/tool2"])
  reg.dispose()
})

test("relative open/stat/access/probe/lease preserve original cwd when a sibling chdirs while parked", async () => {
  const fs = makeSharedFs()
  await fs.ready()
  await fs.mkdirp("/a")
  await fs.mkdirp("/b")
  await fs.writeFile("/b/tool", "wrong-from-b", { mode: 0o644 })
  await fs.mkdirp("/b/probe-dir")
  await fs.writeFile("/b/exec-bin", wasiCat(), { mode: 0o755 })

  const { identity, client1, client2 } = await connectSiblingPair(fs)

  // 1. Relative OPENAT via cwd: park in /a, sibling chdirs to /b while parked -> reads /a/tool.
  await client1.chdir("/a")
  const openEntered = deferred<void>()
  const openRelease = deferred<void>()
  const regOpen = fs.registerLazyPaths({ prefixes: ["/a/tool"] }, async (path) => {
    openEntered.resolve()
    await openRelease.promise
    await fs.writeFile(path, "right-from-a", { mode: 0o755 })
  })
  await fs.stat("/")
  const openPending = client1.openAt(-1, "tool", { access: OpenAccess.READ })
  await openEntered.promise
  await client2.chdir("/b")
  openRelease.resolve()
  const openedFd = await openPending
  expect(await readGuestFdText(client1, openedFd)).toBe("right-from-a")
  regOpen.dispose()

  // 2. Relative STAT_AT & ACCESS_AT via cwd: park in /a, sibling chdirs to /b -> sees /a/stat-x.
  await fs.writeFile("/b/stat-x", "b", { mode: 0o644 })
  await client1.chdir("/a")
  const statEntered = deferred<void>()
  const statRelease = deferred<void>()
  const regStat = fs.registerLazyPaths({ prefixes: ["/a/stat-x"] }, async (path) => {
    statEntered.resolve()
    await statRelease.promise
    await fs.writeFile(path, "from-a-stat-payload", { mode: 0o755 })
  })
  await fs.stat("/")
  const statPending = client1.stat("stat-x")
  await statEntered.promise
  await client2.chdir("/b")
  statRelease.resolve()
  const st = await statPending
  expect(Number(st.size)).toBe("from-a-stat-payload".length)
  regStat.dispose()

  await fs.writeFile("/b/acc-x", "nonexec", { mode: 0o644 })
  await client1.chdir("/a")
  const accEntered = deferred<void>()
  const accRelease = deferred<void>()
  const regAcc = fs.registerLazyPaths({ prefixes: ["/a/acc-x"] }, async (path) => {
    accEntered.resolve()
    await accRelease.promise
    await fs.writeFile(path, "exec-a", { mode: 0o755 })
  })
  await fs.stat("/")
  const accPending = client1.invokeAsync(
    VfsOpcode.ACCESS_AT,
    StatFlagBit.FOLLOW | StatFlagBit.ROOTED,
    -1n,
    1n, // X_OK: /a/acc-x is 0o755, /b/acc-x is 0o644 (EACCES)
    0n,
    encodeBytePath("acc-x"),
  )
  await accEntered.promise
  await client2.chdir("/b")
  accRelease.resolve()
  expect((await accPending).errno).toBe(0)
  regAcc.dispose()

  // 3. Relative PROBE via cwd: /a/probe-dir is file, /b/probe-dir is directory.
  await client1.chdir("/a")
  const probeEntered = deferred<void>()
  const probeRelease = deferred<void>()
  const regProbe = fs.registerLazyPaths({ prefixes: ["/a/probe-dir"] }, async (path) => {
    probeEntered.resolve()
    await probeRelease.promise
    await fs.writeFile(path, "regular-file-in-a")
  })
  await fs.stat("/")
  const probePending = probeRaw(client1, ["probe-dir"])
  await probeEntered.promise
  await client2.chdir("/b")
  probeRelease.resolve()
  const probeReply = await probePending
  expect(probeReply.errno).toBe(0)
  expect(probeReply.res).toBe(0n)
  expect(Array.from(probeReply.payload)).toEqual([ProbeStatus.FILE])
  regProbe.dispose()

  // 4. Relative ExecutableLeaseTable acquire & probe: park in /a, sibling chdirs to /b -> /a/exec-bin.
  await client1.chdir("/a")
  const execEntered = deferred<void>()
  const execRelease = deferred<void>()
  const regExec = fs.registerLazyPaths({ prefixes: ["/a/exec-bin"] }, async (path) => {
    execEntered.resolve()
    await execRelease.promise
    await fs.writeFile(path, wasiCat(), { mode: 0o755 })
  })
  const leasePending = fs.acquireExecutableLease("exec-bin", { contextKey: identity.contextKey })
  await execEntered.promise
  await client2.chdir("/b")
  execRelease.resolve()
  const lease = await leasePending
  expect(lease?.path).toBe("/a/exec-bin")
  if (lease) await fs.releaseExecutableLease(lease.leaseId)
  regExec.dispose()

  await fs.writeFile("/b/probe-exec", wasiCat(), { mode: 0o755 })
  await client1.chdir("/a")
  const probeExecEntered = deferred<void>()
  const probeExecRelease = deferred<void>()
  const regProbeExec = fs.registerLazyPaths({ prefixes: ["/a/probe-exec"] }, async (path) => {
    probeExecEntered.resolve()
    await probeExecRelease.promise
    await fs.writeFile(path, wasiCat(), { mode: 0o755 })
  })
  const execProbePending = fs.probeExecutable("probe-exec", { contextKey: identity.contextKey })
  await probeExecEntered.promise
  await client2.chdir("/b")
  probeExecRelease.resolve()
  const execProbe = await execProbePending
  expect(execProbe?.path).toBe("/a/probe-exec")
  regProbeExec.dispose()
})

test("relative openAt/statAt/accessAt bind original dirFd even when a sibling closes and reuses that FD slot", async () => {
  const fs = makeSharedFs()
  await fs.ready()
  await fs.mkdirp("/a")
  await fs.mkdirp("/b")
  await fs.writeFile("/b/fd-tool", "wrong-from-b", { mode: 0o644 })

  const { client1, client2 } = await connectSiblingPair(fs)

  const dirFd = await client1.open("/a", { access: OpenAccess.READ, directory: true })
  const entered = deferred<void>()
  const release = deferred<void>()
  const reg = fs.registerLazyPaths({ prefixes: ["/a/fd-tool"] }, async (path) => {
    entered.resolve()
    await release.promise
    await fs.writeFile(path, "right-from-original-dirfd", { mode: 0o755 })
  })
  await fs.stat("/")

  const openPending = client1.openAt(dirFd, "fd-tool", { access: OpenAccess.READ })
  await entered.promise
  // Close dirFd and open /b from sibling, verifying the exact FD slot number is reused!
  await client2.closeFd(dirFd)
  const reusedFd = await client2.open("/b", { access: OpenAccess.READ, directory: true })
  expect(reusedFd).toBe(dirFd)

  release.resolve()
  const openedFd = await openPending
  expect(await readGuestFdText(client1, openedFd)).toBe("right-from-original-dirfd")
  await client2.closeFd(reusedFd)
  reg.dispose()

  // Same check for STAT_AT with closed+reused dirFd.
  await fs.writeFile("/b/fd-stat", "b")
  const dirFd2 = await client1.open("/a", { access: OpenAccess.READ, directory: true })
  const entered2 = deferred<void>()
  const release2 = deferred<void>()
  const reg2 = fs.registerLazyPaths({ prefixes: ["/a/fd-stat"] }, async (path) => {
    entered2.resolve()
    await release2.promise
    await fs.writeFile(path, "right-stat-from-a")
  })
  await fs.stat("/")
  const statPending = client1.invokeAsync(
    VfsOpcode.STAT_AT,
    StatFlagBit.FOLLOW | StatFlagBit.ROOTED,
    BigInt(dirFd2),
    0n,
    0n,
    encodeBytePath("fd-stat"),
  )
  await entered2.promise
  await client2.closeFd(dirFd2)
  const reusedFd2 = await client2.open("/b", { access: OpenAccess.READ, directory: true })
  expect(reusedFd2).toBe(dirFd2)
  release2.resolve()
  const statReply = await statPending
  expect(statReply.errno).toBe(0)
  expect(Number(decodePathStat(statReply.payload).size)).toBe("right-stat-from-a".length)
  await client2.closeFd(reusedFd2)
  reg2.dispose()

  // Same check for ACCESS_AT with closed+reused dirFd (/a/fd-acc is 0o755, /b/fd-acc is 0o644).
  await fs.writeFile("/b/fd-acc", "nonexec", { mode: 0o644 })
  const dirFd3 = await client1.open("/a", { access: OpenAccess.READ, directory: true })
  const entered3 = deferred<void>()
  const release3 = deferred<void>()
  const reg3 = fs.registerLazyPaths({ prefixes: ["/a/fd-acc"] }, async (path) => {
    entered3.resolve()
    await release3.promise
    await fs.writeFile(path, "exec-a", { mode: 0o755 })
  })
  await fs.stat("/")
  const accPending = client1.invokeAsync(
    VfsOpcode.ACCESS_AT,
    StatFlagBit.FOLLOW | StatFlagBit.ROOTED,
    BigInt(dirFd3),
    1n,
    0n,
    encodeBytePath("fd-acc"),
  )
  await entered3.promise
  await client2.closeFd(dirFd3)
  const reusedFd3 = await client2.open("/b", { access: OpenAccess.READ, directory: true })
  expect(reusedFd3).toBe(dirFd3)
  release3.resolve()
  expect((await accPending).errno).toBe(0)
  await client2.closeFd(reusedFd3)
  reg3.dispose()
})

test("markMaterialized wakes already-parked prefix waits immediately while unrelated waits stay parked", async () => {
  const fs = makeSharedFs()
  await fs.ready()
  await fs.mkdirp("/pub")
  await fs.mkdirp("/pub-pref")

  const enteredExact = deferred<void>()
  const enteredPref = deferred<void>()
  const enteredOther = deferred<void>()
  const exactCallback = deferred<void>()
  const otherAborted = deferred<void>()
  let exactSignal: AbortSignal | undefined
  let prefSignal: AbortSignal | undefined
  let otherSignal: AbortSignal | undefined
  let otherWasAborted = false

  const reg = fs.registerLazyPaths(
    { prefixes: ["/pub/fast.txt", "/pub/other.txt", "/pub-pref"] },
    async (path, signal) => {
      if (path === "/pub/fast.txt") {
        exactSignal = signal
        enteredExact.resolve()
        await exactCallback.promise
        return
      }
      if (path === "/pub-pref/item.txt") {
        prefSignal = signal
        enteredPref.resolve()
        await neverSettles()
      }
      otherSignal = signal
      trackAbort(signal, () => {
        otherWasAborted = true
        otherAborted.resolve()
      })
      enteredOther.resolve()
      await neverSettles()
    },
  )

  const lane1 = connectGuestClient(fs)
  const lane2 = connectGuestClient(fs)
  const lane3 = connectGuestClient(fs)
  await Promise.all([lane1.client.stat("/"), lane2.client.stat("/"), lane3.client.stat("/")])

  const pExact = lane1.client.stat("/pub/fast.txt")
  const pPref = lane2.client.stat("/pub-pref/item.txt")
  const pOther = lane3.client.stat("/pub/other.txt")
  await Promise.all([enteredExact.promise, enteredPref.promise, enteredOther.promise])

  // Write files independently, publish via markMaterialized, and reject the old exact callback!
  await fs.writeFile("/pub/fast.txt", "published-exact-body")
  await fs.writeFile("/pub-pref/item.txt", "published-prefix-body")
  reg.markMaterialized({ prefixes: ["/pub/fast.txt", "/pub-pref"] })
  // Superseded callbacks must be aborted immediately so they cannot overwrite fresh bytes.
  expect(exactSignal?.aborted).toBe(true)
  expect(prefSignal?.aborted).toBe(true)
  expect(otherSignal?.aborted).toBe(false)
  exactCallback.reject(new Error("late failure after publication"))

  const [stExact, stPref] = await Promise.all([pExact, pPref])
  expect(Number(stExact.size)).toBe("published-exact-body".length)
  expect(Number(stPref.size)).toBe("published-prefix-body".length)

  // Unrelated wait must remain parked and cancellable.
  expect(otherWasAborted).toBe(false)
  expect(otherSignal?.aborted).toBe(false)
  lane3.client.requestCancel()
  await expect(pOther).rejects.toMatchObject({ errno: Errno.EINTR })
  await otherAborted.promise
  expect(otherWasAborted).toBe(true)
  expect(otherSignal?.aborted).toBe(true)
  reg.dispose()
})

test("PROBE records failed candidate materializer as non-cacheable ERROR and continues in $PATH order", async () => {
  const fs = makeSharedFs()
  await fs.ready()
  await fs.mkdirp("/a")
  await fs.mkdirp("/b")
  await fs.mkdirp("/c")
  await fs.mkdirp("/slow")
  await fs.writeFile("/b/tool", "present-in-b")

  const slowEntered = deferred<void>()
  const reg = fs.registerLazyPaths(
    { prefixes: ["/a/tool", "/c/tool", "/slow/tool"] },
    async (path) => {
      if (path === "/a/tool") throw new Error("candidate fetch failed")
      if (path === "/c/tool") {
        await fs.writeFile(path, "materialized-in-c")
        return
      }
      slowEntered.resolve()
      await neverSettles()
    },
  )

  const { client } = connectGuestClient(fs)
  await fs.stat("/")

  // 1. Index 0 rejects, index 1 already exists -> probe succeeds at index 1 with [ERROR, FILE], non-cacheable.
  const res1 = await probeRaw(client, ["/a/tool", "/b/tool"])
  expect(res1.errno).toBe(0)
  expect(res1.res).toBe(1n)
  expect(Array.from(res1.payload)).toEqual([ProbeStatus.ERROR, ProbeStatus.FILE])
  expect(res1.replyFlags & ReplyFlagBit.CACHEABLE).toBe(0)

  // 2. Index 0 rejects, index 1 materializes -> probe succeeds at index 1 with [ERROR, FILE], non-cacheable.
  const res2 = await probeRaw(client, ["/a/tool", "/c/tool"])
  expect(res2.errno).toBe(0)
  expect(res2.res).toBe(1n)
  expect(Array.from(res2.payload)).toEqual([ProbeStatus.ERROR, ProbeStatus.FILE])
  expect(res2.replyFlags & ReplyFlagBit.CACHEABLE).toBe(0)

  // 3. Cancellation (EINTR) still aborts the probe instead of converting to ProbeStatus.ERROR.
  const cancelledProbe = probeRaw(client, ["/slow/tool", "/b/tool"])
  await slowEntered.promise
  client.requestCancel()
  expect((await cancelledProbe).errno).toBe(Errno.EINTR)
  reg.dispose()
})

test("PROBE rechecks earlier prefix after materialization so higher-priority candidate wins on first call", async () => {
  const fs = makeSharedFs()
  await fs.ready()
  await fs.mkdirp("/a")
  await fs.mkdirp("/b")
  await fs.mkdirp("/x")
  await fs.mkdirp("/y")

  let xCalls = 0
  const reg = fs.registerLazyPaths(
    { prefixes: ["/b/tool", "/x/tool", "/y/tool"] },
    async (path) => {
      if (path === "/b/tool") {
        // Materializing index 1 also installs index 0 (/a/tool, which was not lazy).
        await fs.writeFile("/a/tool", "higher-priority-a")
        await fs.writeFile("/b/tool", "lower-priority-b")
        return
      }
      if (path === "/x/tool") {
        xCalls++
        return
      }
      await fs.writeFile("/y/tool", "only-y")
    },
  )

  const { client } = connectGuestClient(fs)
  await fs.stat("/")

  // Very first probe must return index 0 (/a/tool), not index 1 (/b/tool)!
  const first = await probeRaw(client, ["/a/tool", "/b/tool"])
  expect(first.errno).toBe(0)
  expect(first.res).toBe(0n)
  expect(Array.from(first.payload)).toEqual([ProbeStatus.FILE])

  // Prefix recheck must stay bounded: /x/tool is NOT re-materialized after /y/tool materializes.
  const bounded = await probeRaw(client, ["/x/tool", "/y/tool"])
  expect(bounded.errno).toBe(0)
  expect(bounded.res).toBe(1n)
  expect(Array.from(bounded.payload)).toEqual([ProbeStatus.ENOENT, ProbeStatus.FILE])
  expect(xCalls).toBe(1)
  reg.dispose()
})

test("handled SIGINT cancels parked lazy path_filestat_get via production supervisePathWaits with EINTR", async () => {
  const runtime = createPreview1Runtime()
  cleanups.push(() => runtime.dispose())
  await runtime.filesystem.ready()
  const wasm = await compileLazySigintGuest("lazy/sigint-target")
  await runtime.filesystem.mkdirp("/bin")
  await runtime.filesystem.writeFile("/bin/lazy-sigint", wasm, { mode: 0o755 })
  runtime.registerProgram("/bin/lazy-sigint", { adapter: "preview1", source: wasm })

  const parked = deferred<void>()
  const aborted = deferred<void>()
  let materializerAborted = false
  const reg = runtime.filesystem.registerLazyPaths(
    { prefixes: ["/lazy/sigint-target"] },
    async (_path, signal) => {
      trackAbort(signal, () => {
        materializerAborted = true
        aborted.resolve()
      })
      parked.resolve()
      await neverSettles()
    },
  )

  const child = runtime.spawn("/bin/lazy-sigint", [])
  await parked.promise
  await child.signal(Signal.SIGINT)
  await aborted.promise
  const result = await child.result
  expect(materializerAborted).toBe(true)
  expect(result.exit).toEqual({ kind: "exited", code: 0, status: 0 })
  expect(decoder.decode(result.stdout.bytes)).toBe("HE\n")
  reg.dispose()
})

test("stat overlapping first registration never caches a miss at the new epoch and materializes cleanly", async () => {
  const budget = new TmpfsBudget(1 << 20)
  const engine = new VfsEngine({ tmpfsBudget: budget })
  const driver = new TmpfsDriver({ volumeId: "lazy-first-reg", budget, rootMode: 0o755 })
  await engine.mount({ at: "/", driver, type: "tmpfs" })
  const root = await engine.openRoot("/")
  await root.mkdir("app")

  const registered = new Set<string>()
  let epoch = 0
  let materializeCalls = 0
  let writeOnMaterialize = false
  const lazyPaths = {
    get isEmpty() {
      return registered.size === 0
    },
    get epoch() {
      return epoch
    },
    match(normalizedPath: string): LazyPathMatch | undefined {
      if (!registered.has(normalizedPath)) return undefined
      return { registrationId: 1, path: normalizedPath }
    },
    async materialize(matched: LazyPathMatch) {
      materializeCalls++
      if (!writeOnMaterialize) return
      const file = await engine.openPath(matched.path, {
        access: OpenAccess.WRITE,
        create: true,
        mode: 0o644,
      })
      await file.write(encoder.encode("materialized-after-race"))
      await file.close()
    },
  }

  const lookupEntered = deferred<void>()
  const lookupRelease = deferred<void>()
  const origLookup = driver.lookup.bind(driver)
  let pauseOnce = true
  driver.lookup = async (context, dirIno, name) => {
    if (pauseOnce && decoder.decode(name) === "tool") {
      pauseOnce = false
      lookupEntered.resolve()
      await lookupRelease.promise
    }
    return origLookup(context, dirIno, name)
  }

  const { client, supervisor } = connectInProcessDispatcher(engine, lazyPaths, () => root.close())

  // Start stat while registry is empty; pause driver lookup, register /app/tool & advance epoch.
  const firstStat = client.stat("/app/tool")
  await lookupEntered.promise
  registered.add("/app/tool")
  epoch++
  supervisor.bumpNamespaceEpoch()
  lookupRelease.resolve()

  // First stat resolves logicalPath against the newly active registry, invokes materialize,
  // and because the file is still absent, returns a NON-CACHEABLE ENOENT.
  await expect(firstStat).rejects.toMatchObject({ errno: Errno.ENOENT })
  expect(materializeCalls).toBe(1)

  // The very next stat must NOT hit the negative cache and must materialize cleanly!
  writeOnMaterialize = true
  const hitsBefore = client.cacheStats.hits
  const secondStat = await client.stat("/app/tool")
  expect(client.cacheStats.hits).toBe(hitsBefore)
  expect(materializeCalls).toBe(2)
  expect(Number(secondStat.size)).toBe("materialized-after-race".length)
})

test("PROBE rechecks scanned prefix after each materialization (including rejection) before advancing to later candidates", async () => {
  const fs = makeSharedFs()
  await fs.ready()
  await fs.mkdirp("/r2a")
  await fs.mkdirp("/r2b")
  await fs.mkdirp("/r2c")
  await fs.mkdirp("/p2a")
  await fs.mkdirp("/p2b")
  await fs.mkdirp("/p2c")

  let parkedCCalls = 0
  const reg = fs.registerLazyPaths(
    { prefixes: ["/r2b/tool", "/p2b/tool", "/p2c/tool"] },
    async (path) => {
      if (path === "/r2b/tool") {
        // Callback for index 1 writes index 0 and index 2, then throws!
        await fs.writeFile("/r2a/tool", "index-0-before-throw")
        await fs.writeFile("/r2c/tool", "index-2-before-throw")
        throw new Error("partial install failed")
      }
      if (path === "/p2b/tool") {
        // Callback for index 1 writes ONLY index 0 and resolves!
        await fs.writeFile("/p2a/tool", "index-0-installed-by-1")
        return
      }
      parkedCCalls++
      await neverSettles()
    },
  )

  const { client } = connectGuestClient(fs)
  await fs.stat("/")

  // (a) Callback 1 wrote index 0 and index 2 then threw -> first probe must select index 0!
  const resA = await probeRaw(client, ["/r2a/tool", "/r2b/tool", "/r2c/tool"])
  expect(resA.errno).toBe(0)
  expect(resA.res).toBe(0n)
  expect(Array.from(resA.payload)).toEqual([ProbeStatus.FILE])
  expect(resA.replyFlags & ReplyFlagBit.CACHEABLE).toBe(0)

  // (b) Callback 1 wrote only index 0 and resolved -> first probe must select index 0 immediately
  // without invoking or parking behind callback 2!
  const resB = await probeRaw(client, ["/p2a/tool", "/p2b/tool", "/p2c/tool"])
  expect(resB.errno).toBe(0)
  expect(resB.res).toBe(0n)
  expect(Array.from(resB.payload)).toEqual([ProbeStatus.FILE])
  expect(parkedCCalls).toBe(0)
  reg.dispose()
})

test("LazyPathsHost ignores stale worker materialize events after markMaterialized", () => {
  const answers: Array<{ request: number; answer: PageAnswer }> = []
  let registeredId = 0
  const host = new LazyPathsHost({
    register(id) {
      registeredId = id
    },
    markMaterialized() {},
    unregister() {},
    answer(request, answer) {
      answers.push({ request, answer })
    },
  })

  const calls: string[] = []
  const reg = host.register({ prefixes: ["/bin/tool", "/Lib"] }, async (path) => {
    calls.push(path)
  })

  reg.markMaterialized({ prefixes: ["/bin/tool", "/Lib/"] })

  host.handleEvent({
    type: LazyPathEventType.MATERIALIZE,
    request: 101,
    registrationId: registeredId,
    path: "/bin/tool",
  })
  host.handleEvent({
    type: LazyPathEventType.MATERIALIZE,
    request: 102,
    registrationId: registeredId,
    path: "/Lib/missing.py",
  })

  expect(calls).toEqual([])
  expect(answers).toEqual([
    { request: 101, answer: { ok: true, value: undefined } },
    { request: 102, answer: { ok: true, value: undefined } },
  ])
  reg.dispose()
})

test("a probe that fetches lazy paths counts every lookup it repeats against one limit", async () => {
  const { volume, engine, root } = await watchedEngine()
  volume.limit = 400_000
  await root.mkdir("d")
  await linkChain(root, 10, 100, "gone")
  let fetches = 0
  const lazyPaths: LazyPathLookup = {
    epoch: 1,
    isEmpty: false,
    match: (path) => ({ registrationId: 1, path }),
    materialize: async () => {
      fetches += 1
    },
  }
  const { client } = connectInProcessDispatcher(engine, lazyPaths, () => root.close())
  const few = await probeRaw(client, ["/hop0", "/hop0"])
  expect(few.errno).toBe(0)
  expect(Number(few.res)).toBe(-1)
  expect(fetches).toBe(2)
  // Each fetch makes the probe look at all earlier paths again.
  let refused: unknown
  const lookups = await volume.lookupsOf(async () => {
    refused = await probeRaw(
      client,
      Array.from({ length: 64 }, () => "/hop0"),
    )
  })
  expect(refused).toMatchObject({ errno: Errno.ELOOP })
  expect(lookups).toBeLessThan(80_000)
})

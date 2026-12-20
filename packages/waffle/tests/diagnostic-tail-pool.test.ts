import { afterEach, expect, test } from "bun:test"
import { BrowserProcessBroker } from "../browser/process-broker.js"
import type { RuntimeWorkerMessage, RuntimeWorkerRequest } from "../browser/worker.js"
import { DescriptorTable } from "../core/descriptors.js"
import { ProcessABI } from "../proc/abi.ts"
import { packedControl } from "../proc/control.ts"
import {
  DIAGNOSTIC_POOL_BYTES,
  DIAGNOSTIC_POOL_CLAIMS_BYTES,
  DIAGNOSTIC_POOL_SLOTS,
  DIAGNOSTIC_POOL_SLOTS_BYTES,
  DiagnosticCellHead,
  DiagnosticPoolClaim,
  DiagnosticSlotState,
  OutcomeTag,
  ProcessRow,
  ROW_FREE,
  RowPhase,
  directoryBytes,
  directoryCapacity,
  directoryDiagnosticPoolClaims,
  directoryDiagnosticPoolOffsets,
  directoryDiagnosticPoolSlot,
  directoryRow,
  directoryWake,
  phaseToken,
} from "../proc/directory/admission.ts"
import { reclaimDiagnosticPoolSlots } from "../proc/directory/diagnostic-pool.ts"
import { freeReturnedProcess } from "../proc/directory/state.ts"
import {
  collectDirectoryProcess,
  confirmDirectoryProcess,
  confirmDirectoryProcessWithPolicy,
  createDirectory,
  directoryState,
  reserveDirectoryProcess,
  returnDirectoryProcess,
  settlePendingDirectoryDiagnostic,
  type DirectoryHandle,
} from "../proc/directory.ts"
import { ProcessIdentityAllocator } from "../proc/identity.js"
import {
  OutcomeCell,
  claimOutcome,
  outcomeWord,
  readOutcome,
  readStartDiagnostic,
  reviveOutcome,
  serializeOutcome,
  type OutcomeCellTransfer,
} from "../proc/outcome.ts"
import { publishHostSpawn } from "../proc/owner/host-spawn.js"
import { ExecutableRegistry } from "../proc/registry.js"
import { SignalClaim } from "../proc/signals.js"
import { START_DIAGNOSTIC_BYTES, START_DIAGNOSTIC_WORDS } from "../proc/start-diagnostic.ts"
import { ProcessTable } from "../proc/table.js"
import { ProcessErrno, ProcessExitKind } from "../proc/types.ts"
import {
  WorkerProcessClient,
  createWorkerProcessTransport,
  workerProcessState,
} from "../proc/worker-client.ts"
import { isolatedProcess } from "./fixtures/isolated-process.ts"
import { testReservations } from "./fixtures/shared-memory-platform.js"
import { spawnDiagnosticGuest } from "./fixtures/spawn-diagnostic-guest.ts"
import { swapGlobalWorker, useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { ownerWorker, spawnableFilesystem } from "./owner-page-helpers.js"
import {
  TestVfs,
  connectTestVfsPair as connectFilesystemIdentity,
  createTestVfsIdentity as createFilesystemIdentity,
} from "./vfs-test-fs.js"

const EXPECTED_CAPACITY_1_BYTES = 136_672
const EXPECTED_CAPACITY_1024_BYTES = 1_364_272
const ERRNO_ENOENT = 2
const ERRNO_EIO = 5
const ERRNO_ENOEXEC = 8
const ERRNO_EACCES = 13

const minimalWasm = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))

useGlobalWorkerRestore(afterEach)

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup()
})

function spawnChild(
  root: ReturnType<typeof createWorkerProcessTransport>,
  pid: number,
): DirectoryHandle {
  const rootState = workerProcessState(root)
  const reserved = reserveDirectoryProcess(
    root,
    pid,
    root.pid,
    rootState.job,
    root.pid,
    rootState.jobSlot,
  )
  return { directory: reserved.directory, slot: reserved.slot, pid: reserved.pid }
}

function claimStartFailedRaw(
  directory: SharedArrayBuffer,
  slot: number,
  errnoCode: number,
): BigInt64Array {
  const raw = directoryRow(directory, slot)
  Atomics.store(raw, ProcessRow.OUTCOME, (BigInt(errnoCode) << 3n) | OutcomeTag.START_FAILED)
  return raw
}

function readGuestSpawnError(
  guest: ReturnType<typeof spawnDiagnosticGuest>,
  memory: WebAssembly.Memory,
  pid: number,
): string | number {
  const length = guest.spawn_error(pid, 0, 0)
  if (length < 0) return length
  if (length === 0) return ""
  expect(guest.spawn_error(pid, 4096, length)).toBe(length)
  return new TextDecoder("utf-8", { fatal: true }).decode(
    new Uint8Array(memory.buffer, 4096, length),
  )
}

function createParentAbi(
  root: ReturnType<typeof createWorkerProcessTransport>,
  owner?: {
    readonly signalClaim: SignalClaim
    readonly processOwner: ReturnType<BrowserProcessBroker["processOwner"]>
  },
) {
  const descriptors = new DescriptorTable()
  const fs = new TestVfs()
  const base = {
    transport: root,
    descriptors,
    codec: {
      export() {
        throw new Error("unused")
      },
      import() {
        throw new Error("unused")
      },
      discard() {},
    },
    postMessage() {},
  }
  const client = new WorkerProcessClient(owner ? { ...base, ...owner } : base)
  const memory = new WebAssembly.Memory({ initial: 1 })
  const abi = new ProcessABI({
    processIdentity: client.processIdentity,
    memory,
    pid: client.pid,
    service: client,
    wake: client.wake,
    descriptors,
    signals: client.signals,
    fs,
  })
  cleanups.push(() => {
    fs.close()
    descriptors.dispose()
  })
  return { client, abi, memory, guest: spawnDiagnosticGuest(abi, memory) }
}

function expectAllSlotWordsCleared(directory: SharedArrayBuffer, slotIndex: number): void {
  const slotRaw = directoryDiagnosticPoolSlot(directory, slotIndex)
  for (let i = 0; i < START_DIAGNOSTIC_WORDS; i++) {
    expect(Atomics.load(slotRaw, i)).toBe(DiagnosticCellHead.CLEARED)
  }
}

test("directoryBytes and directoryCapacity match exact 16-slot tail pool sizes at capacity 1 and 1024", () => {
  expect(DIAGNOSTIC_POOL_SLOTS).toBe(16)
  expect(DIAGNOSTIC_POOL_CLAIMS_BYTES).toBe(128)
  expect(DIAGNOSTIC_POOL_SLOTS_BYTES).toBe(131_200)
  expect(DIAGNOSTIC_POOL_BYTES).toBe(131_328)
  expect(directoryBytes(1)).toBe(EXPECTED_CAPACITY_1_BYTES)
  expect(directoryBytes(1024)).toBe(EXPECTED_CAPACITY_1024_BYTES)

  const dir1 = createDirectory(1)
  const dir1024 = createDirectory(1024)
  expect(dir1.byteLength).toBe(EXPECTED_CAPACITY_1_BYTES)
  expect(dir1024.byteLength).toBe(EXPECTED_CAPACITY_1024_BYTES)
  expect(directoryCapacity(dir1)).toBe(1)
  expect(directoryCapacity(dir1024)).toBe(1024)

  expect(() => directoryCapacity(new SharedArrayBuffer(0))).toThrow(TypeError)
  expect(() => directoryCapacity(new SharedArrayBuffer(EXPECTED_CAPACITY_1_BYTES - 8))).toThrow(
    TypeError,
  )
  expect(() => directoryDiagnosticPoolSlot(dir1, -1)).toThrow(TypeError)
  expect(() => directoryDiagnosticPoolSlot(dir1, DIAGNOSTIC_POOL_SLOTS)).toThrow(TypeError)
})

test("empty diagnostic text publishes completed-empty directly without claiming a tail pool slot", () => {
  const root = createWorkerProcessTransport({ capacity: 4 })
  const child = spawnChild(root, 2)
  const state = directoryState(child)
  claimOutcome(state.signals.outcome, { kind: ProcessExitKind.START_FAILED, code: ERRNO_ENOENT })

  const raw = directoryRow(root.directory, child.slot)
  expect(Atomics.load(raw, ProcessRow.DIAGNOSTIC_SLOT)).toBe(
    packedControl(child.pid, DiagnosticSlotState.COMPLETE_EMPTY),
  )
  const claims = directoryDiagnosticPoolClaims(root.directory)
  for (let i = 0; i < DIAGNOSTIC_POOL_SLOTS; i++) {
    expect(Atomics.load(claims, i)).toBe(DiagnosticPoolClaim.FREE)
  }
  expect(readStartDiagnostic(state.signals.outcome)).toBe("")
  expect(readOutcome(state.signals.outcome)).toEqual({
    kind: ProcessExitKind.START_FAILED,
    code: ERRNO_ENOENT,
    error: "ENOENT",
    status: null,
  })
})

test("16 concurrent start failures occupy the pool and slot-17 overflow publishes completed-empty without harming errno or live slots", () => {
  const root = createWorkerProcessTransport({ capacity: 24 })
  const children: DirectoryHandle[] = []
  const expectedTexts: string[] = []

  for (let index = 0; index < DIAGNOSTIC_POOL_SLOTS; index++) {
    const pid = index + 2
    const child = spawnChild(root, pid)
    children.push(child)
    const text =
      index === 15
        ? `${"底🙂".repeat(700)}tail`
        : `failure-${pid}: startup diagnostic payload #${index}`
    expectedTexts.push(text)
    claimOutcome(
      directoryState(child).signals.outcome,
      { kind: ProcessExitKind.START_FAILED, code: ERRNO_EIO },
      undefined,
      text,
    )
  }

  const claims = directoryDiagnosticPoolClaims(root.directory)
  for (let i = 0; i < DIAGNOSTIC_POOL_SLOTS; i++) {
    expect(Atomics.load(claims, i)).toBe(
      packedControl(children[i]!.pid, DiagnosticPoolClaim.CLAIMED),
    )
  }

  // 17th concurrent startup failure overflows the 16-slot pool -> completed-empty, errno intact.
  const overflowChild = spawnChild(root, 18)
  claimOutcome(
    directoryState(overflowChild).signals.outcome,
    { kind: ProcessExitKind.START_FAILED, code: ERRNO_ENOEXEC },
    undefined,
    "overflow-17 should not overwrite slots 1..16",
  )

  const overflowRaw = directoryRow(root.directory, overflowChild.slot)
  expect(Atomics.load(overflowRaw, ProcessRow.DIAGNOSTIC_SLOT)).toBe(
    packedControl(overflowChild.pid, DiagnosticSlotState.COMPLETE_EMPTY),
  )
  expect(readStartDiagnostic(directoryState(overflowChild).signals.outcome)).toBe("")
  expect(readOutcome(directoryState(overflowChild).signals.outcome)).toEqual({
    kind: ProcessExitKind.START_FAILED,
    code: ERRNO_ENOEXEC,
    error: "ENOEXEC",
    status: null,
  })

  // All 16 occupied diagnostics and claims remain untouched.
  for (let i = 0; i < DIAGNOSTIC_POOL_SLOTS; i++) {
    const diagnostic = readStartDiagnostic(directoryState(children[i]!).signals.outcome)
    expect(diagnostic).not.toBeNull()
    expect(new TextEncoder().encode(diagnostic!).byteLength).toBeLessThanOrEqual(
      START_DIAGNOSTIC_BYTES,
    )
    if (i < 15) expect(diagnostic).toBe(expectedTexts[i]!)
    else expect(diagnostic!.startsWith("底🙂")).toBe(true)
  }

  // Collect and return child #3 (slot index 2); slot 2 is reclaimed and reused by child #19.
  const freedChild = children[2]!
  confirmDirectoryProcess(freedChild)
  collectDirectoryProcess(freedChild)
  returnDirectoryProcess(freedChild)
  expect(Atomics.load(claims, 2)).toBe(DiagnosticPoolClaim.FREE)
  expectAllSlotWordsCleared(root.directory, 2)

  const replacement = spawnChild(root, 19)
  claimOutcome(
    directoryState(replacement).signals.outcome,
    { kind: ProcessExitKind.START_FAILED, code: ERRNO_EACCES },
    undefined,
    "reused slot 2 diagnostic",
  )
  expect(Atomics.load(claims, 2)).toBe(packedControl(replacement.pid, DiagnosticPoolClaim.CLAIMED))
  expect(readStartDiagnostic(directoryState(replacement).signals.outcome)).toBe(
    "reused slot 2 diagnostic",
  )
})

test("serializeOutcome and reviveOutcome transfer diagnosticPool across structuredClone and reject invalid pools", () => {
  const root = createWorkerProcessTransport({ capacity: 4 })
  const child = spawnChild(root, 2)
  const localOutcome = directoryState(child).signals.outcome as OutcomeCell
  const serialized = serializeOutcome(localOutcome) as OutcomeCellTransfer
  expect(serialized.diagnosticPool).toEqual(directoryDiagnosticPoolOffsets(root.directory))

  const revived = reviveOutcome(structuredClone(serialized))
  expect(revived).toBeInstanceOf(OutcomeCell)
  claimOutcome(
    revived,
    { kind: ProcessExitKind.START_FAILED, code: ERRNO_EACCES },
    undefined,
    "cloned outcome diagnostic",
  )
  expect(readStartDiagnostic(localOutcome)).toBe("cloned outcome diagnostic")
  expect(readStartDiagnostic(revived)).toBe("cloned outcome diagnostic")

  // Standalone outcomeWord remains completely intact across serializeOutcome / reviveOutcome.
  const standalone = outcomeWord()
  const standaloneRevived = reviveOutcome(structuredClone(serializeOutcome(standalone)))
  claimOutcome(
    standaloneRevived,
    { kind: ProcessExitKind.START_FAILED, code: ERRNO_EIO },
    undefined,
    "standalone diagnostic",
  )
  expect(readStartDiagnostic(standalone)).toBe("standalone diagnostic")

  // Invalid diagnosticPool descriptors fail closed in reviveOutcome.
  const invalidPools: unknown[] = [
    { buffer: new ArrayBuffer(DIAGNOSTIC_POOL_BYTES), claimsByteOffset: 0, slotsByteOffset: 128 },
    { buffer: root.directory, claimsByteOffset: 4, slotsByteOffset: 128 },
    { buffer: root.directory, claimsByteOffset: -8, slotsByteOffset: 128 },
    {
      buffer: root.directory,
      claimsByteOffset: root.directory.byteLength,
      slotsByteOffset: 0,
    },
    { buffer: root.directory, claimsByteOffset: 64, slotsByteOffset: 64 },
  ]
  for (const badPool of invalidPools) {
    const broken = {
      ...serialized,
      diagnosticPool: badPool as OutcomeCellTransfer["diagnosticPool"],
    }
    expect(() => reviveOutcome(broken)).toThrow(TypeError)
  }
})

for (const interruption of ["before-index", "before-length"] as const) {
  test(`dead producer interrupted ${interruption} settles to completed-empty before waitpid even under auto-reap`, () => {
    const root = createWorkerProcessTransport({ capacity: 2 })
    const { guest, memory } = createParentAbi(root)
    const child = spawnChild(root, 2)
    const errnoCode = interruption === "before-index" ? ERRNO_EIO : ERRNO_EACCES
    const expectedErrnoName = interruption === "before-index" ? "EIO" : "EACCES"
    const raw = claimStartFailedRaw(root.directory, child.slot, errnoCode)

    const poolSlotIndex = 3
    const claims = directoryDiagnosticPoolClaims(root.directory)
    const slotRaw = directoryDiagnosticPoolSlot(root.directory, poolSlotIndex)
    Atomics.store(claims, poolSlotIndex, packedControl(child.pid, DiagnosticPoolClaim.CLAIMED))
    Atomics.store(slotRaw, 0, packedControl(child.pid, DiagnosticCellHead.WRITING))
    Atomics.store(slotRaw, 1, packedControl(child.pid, 0x64656164))
    if (interruption === "before-length") {
      Atomics.store(
        raw,
        ProcessRow.DIAGNOSTIC_SLOT,
        packedControl(child.pid, DiagnosticSlotState.SLOT_INDEX_BASE + poolSlotIndex),
      )
    }

    // Parent querying spawn_error before settlement sees -EAGAIN (-6).
    expect(readGuestSpawnError(guest, memory, child.pid)).toBe(-ProcessErrno.AGAIN)

    // Existing completion path with autoReap enabled must keep START_FAILED un-auto-reaped,
    // settle the pending diagnostic to completed-empty, free the tail slot, and preserve errno.
    const wakeBefore = Atomics.load(directoryWake(root.directory), 0)
    const confirmed = confirmDirectoryProcessWithPolicy(child, { autoReap: true })
    expect(confirmed.autoReaped).toBe(false)
    expect(confirmed.outcome).toEqual({
      kind: ProcessExitKind.START_FAILED,
      code: errnoCode,
      error: expectedErrnoName,
      status: null,
    })
    expect(Atomics.load(directoryWake(root.directory), 0)).toBeGreaterThan(wakeBefore)
    expect(Atomics.load(raw, ProcessRow.DIAGNOSTIC_SLOT)).toBe(
      packedControl(child.pid, DiagnosticSlotState.COMPLETE_EMPTY),
    )
    expect(Atomics.load(claims, poolSlotIndex)).toBe(DiagnosticPoolClaim.FREE)
    expectAllSlotWordsCleared(root.directory, poolSlotIndex)

    // Parent querying spawn_error BEFORE consuming waitpid immediately sees "" (0 bytes).
    expect(readGuestSpawnError(guest, memory, child.pid)).toBe("")
    expect(readOutcome(directoryState(child).signals.outcome)).toEqual(confirmed.outcome)

    // Collect and return, then immediately reuse the directory row and diagnostic pool slot.
    expect(collectDirectoryProcess(child)).toEqual(confirmed.outcome)
    returnDirectoryProcess(child)
    expect(Atomics.load(raw, 0)).toBe(ROW_FREE)

    const nextChild = spawnChild(root, 3)
    expect(nextChild.slot).toBe(child.slot)
    claimOutcome(
      directoryState(nextChild).signals.outcome,
      { kind: ProcessExitKind.START_FAILED, code: ERRNO_ENOEXEC },
      undefined,
      "fresh child after dead producer",
    )
    expect(readGuestSpawnError(guest, memory, nextChild.pid)).toBe(
      "fresh child after dead producer",
    )
  })
}

test("settlement preserves already-published diagnostic text, claim, and errno", () => {
  const root = createWorkerProcessTransport({ capacity: 4 })
  const child = spawnChild(root, 2)
  claimOutcome(
    directoryState(child).signals.outcome,
    { kind: ProcessExitKind.START_FAILED, code: ERRNO_ENOEXEC },
    undefined,
    "published text must survive settlement",
  )

  const confirmed = confirmDirectoryProcessWithPolicy(child, { autoReap: true })
  expect(confirmed.autoReaped).toBe(false)
  expect(settlePendingDirectoryDiagnostic(child)).toBe(false)
  expect(readStartDiagnostic(directoryState(child).signals.outcome)).toBe(
    "published text must survive settlement",
  )
  expect(readOutcome(directoryState(child).signals.outcome)).toEqual({
    kind: ProcessExitKind.START_FAILED,
    code: ERRNO_ENOEXEC,
    error: "ENOEXEC",
    status: null,
  })
  const claims = directoryDiagnosticPoolClaims(root.directory)
  expect(Atomics.load(claims, 0)).toBe(packedControl(child.pid, DiagnosticPoolClaim.CLAIMED))
})

test("readStartDiagnostic handles mid-settlement head transitions and concurrent slot reuse without false SRCH", async () => {
  const root = createWorkerProcessTransport({ capacity: 4 })
  const child = spawnChild(root, 2)
  const raw = claimStartFailedRaw(root.directory, child.slot, ERRNO_EIO)
  const slotIndex = 0
  const claims = directoryDiagnosticPoolClaims(root.directory)
  const slotRaw = directoryDiagnosticPoolSlot(root.directory, slotIndex)
  Atomics.store(claims, slotIndex, packedControl(child.pid, DiagnosticPoolClaim.CLAIMED))
  Atomics.store(
    raw,
    ProcessRow.DIAGNOSTIC_SLOT,
    packedControl(child.pid, DiagnosticSlotState.SLOT_INDEX_BASE + slotIndex),
  )

  // Window A: head transitioned to SETTLING (0) before DIAGNOSTIC_SLOT switched to COMPLETE_EMPTY.
  Atomics.store(slotRaw, 0, packedControl(child.pid, DiagnosticCellHead.SETTLING))
  expect(readStartDiagnostic(directoryState(child).signals.outcome)).toBe("")

  // Window B (Codex R3 caution): head cleared to 0n before DIAGNOSTIC_SLOT switched to COMPLETE_EMPTY.
  Atomics.store(slotRaw, 0, DiagnosticCellHead.CLEARED)
  expect(readStartDiagnostic(directoryState(child).signals.outcome)).toBe("")

  // Window C: reader observes slot index, then settlement switches DIAGNOSTIC_SLOT -> COMPLETE_EMPTY
  // and frees slot 0, and pid 3 immediately claims slot 0 before reader loads slotRaw[0].
  const isolated = await isolatedProcess()
  const isolatedDirectory = isolated.load<typeof import("../proc/directory.ts")>("directory")
  const isolatedOutcome = isolated.load<typeof import("../proc/outcome.ts")>("outcome")
  const child2 = spawnChild(root, 3)

  Atomics.store(slotRaw, 0, packedControl(child.pid, DiagnosticCellHead.WRITING))
  Atomics.store(
    raw,
    ProcessRow.DIAGNOSTIC_SLOT,
    packedControl(child.pid, DiagnosticSlotState.SLOT_INDEX_BASE + slotIndex),
  )
  const outcomeForChild1 = isolatedDirectory.directoryState(child).signals.outcome
  const { slotsByteOffset } = directoryDiagnosticPoolOffsets(root.directory)
  const originalLoad = isolated.atomics.load
  let raced = false
  isolated.atomics.load = ((view: Int32Array | BigInt64Array, index: number) => {
    if (
      !raced &&
      index === 0 &&
      view instanceof BigInt64Array &&
      view.byteOffset === slotsByteOffset
    ) {
      raced = true
      expect(settlePendingDirectoryDiagnostic(child)).toBe(true)
      claimOutcome(
        directoryState(child2).signals.outcome,
        { kind: ProcessExitKind.START_FAILED, code: ERRNO_EACCES },
        undefined,
        "child 2 reused slot 0",
      )
    }
    return Reflect.apply(originalLoad, Atomics, [view, index])
  }) as typeof originalLoad
  try {
    expect(isolatedOutcome.readStartDiagnostic(outcomeForChild1)).toBe("")
    expect(raced).toBe(true)
    expect(readStartDiagnostic(directoryState(child2).signals.outcome)).toBe(
      "child 2 reused slot 0",
    )
  } finally {
    isolated.atomics.load = originalLoad
  }
})

for (const interruption of ["before-index", "before-length"] as const) {
  test(`dead-Worker childError settles pending diagnostic (${interruption}) even when quiescence fence fails`, async () => {
    const ports: MessagePort[] = []
    const workers: {
      request?: RuntimeWorkerRequest
      onerror?: (event: ErrorEvent) => void
      terminate(): void
    }[] = []
    const brokerErrors: unknown[] = []
    class CrashingWorker {
      request?: RuntimeWorkerRequest
      onmessage?: (event: { data: RuntimeWorkerMessage }) => void
      onerror?: (event: ErrorEvent) => void
      constructor() {
        workers.push(this)
      }
      postMessage(request: RuntimeWorkerRequest) {
        this.request = request
      }
      terminate() {}
    }

    const identities = new ProcessIdentityAllocator()
    const table = new ProcessTable(identities)
    const registry = new ExecutableRegistry()
    registry.register("fixture", { module: minimalWasm, adapter: "fixture" })
    const broker = new BrowserProcessBroker({
      reservations: testReservations(),
      identities,
      table,
      registry,
      processOwnerWorker: ownerWorker(),
      onError: (error) => brokerErrors.push(error),
      filesystem: spawnableFilesystem({
        connect(identity) {
          const pair = connectFilesystemIdentity(identity)
          ports.push(pair.client.port, pair.server.port)
          return pair.client
        },
        revoke() {},
        reap() {},
        async quiesce() {
          throw new Error("simulated fence failure")
        },
      }),
      launch(context) {
        return broker.launchWorker(context, {
          worker: "http://localhost/crashing-diagnostic-worker.js",
          request: { module: minimalWasm, args: ["fixture"], env: {} },
        })
      },
    })
    const restoreWorker = swapGlobalWorker(CrashingWorker)
    cleanups.push(async () => {
      restoreWorker()
      await broker.dispose().catch(() => {})
      for (const port of ports) port.close()
    })

    const rootTransport = createWorkerProcessTransport({
      pid: identities.pid(),
      job: identities.job(),
      capacity: 4,
      identity: identities.buffer,
    })
    rootTransport.data = { filesystem: createFilesystemIdentity() }
    await broker.adoptRuntimeRoot(rootTransport, { memory: [] })
    const { client, guest, memory } = createParentAbi(rootTransport, {
      signalClaim: SignalClaim.MAIN,
      processOwner: broker.processOwner(rootTransport.pid),
    })

    const childPid = await publishHostSpawn(client, client.pid, {
      executable: "fixture",
      argv: ["fixture"],
      env: {},
      cwd: "/",
      job: -1,
      fds: [],
    })
    await broker.admitted(childPid)
    const supervisor = await broker.ready()
    await supervisor.start(childPid)
    expect(workers).toHaveLength(1)
    const worker = workers[0]!
    const childTransport = broker.transportFor(childPid)!
    const childHandle: DirectoryHandle = {
      directory: childTransport.directory,
      slot: childTransport.slot,
      pid: childTransport.pid,
    }

    // Worker claims START_FAILED and diagnostic pool slot, then crashes before completing copy.
    const raw = claimStartFailedRaw(childHandle.directory, childHandle.slot, ERRNO_EACCES)
    const claims = directoryDiagnosticPoolClaims(childHandle.directory)
    const slotRaw = directoryDiagnosticPoolSlot(childHandle.directory, 0)
    Atomics.store(claims, 0, packedControl(childHandle.pid, DiagnosticPoolClaim.CLAIMED))
    Atomics.store(slotRaw, 0, packedControl(childHandle.pid, DiagnosticCellHead.WRITING))
    Atomics.store(slotRaw, 1, packedControl(childHandle.pid, 0x63726173))
    if (interruption === "before-length") {
      Atomics.store(
        raw,
        ProcessRow.DIAGNOSTIC_SLOT,
        packedControl(childHandle.pid, DiagnosticSlotState.SLOT_INDEX_BASE),
      )
    }
    expect(readGuestSpawnError(guest, memory, childHandle.pid)).toBe(-ProcessErrno.AGAIN)

    // Browser delivers ErrorEvent; quiescence fence rejects so confirmDirectoryProcess never runs.
    worker.onerror?.({
      message: "worker crashed during diagnostic copy",
      error: new Error("worker crashed"),
      preventDefault() {},
    } as ErrorEvent)
    await Promise.resolve()

    // Pending diagnostic settled immediately despite fence failure; errno and pool cleanliness hold.
    expect(readGuestSpawnError(guest, memory, childHandle.pid)).toBe("")
    expect(Atomics.load(claims, 0)).toBe(DiagnosticPoolClaim.FREE)
    expectAllSlotWordsCleared(childHandle.directory, 0)
    expect(readOutcome(directoryState(childHandle).signals.outcome)).toEqual({
      kind: ProcessExitKind.START_FAILED,
      code: ERRNO_EACCES,
      error: "EACCES",
      status: null,
    })
    expect(brokerErrors.length).toBeGreaterThanOrEqual(1)
  })
}

test("pre-ROW_FREE reclamation helps COLLECTED rows and delayed helpers cannot clear a reused slot or row", () => {
  const root = createWorkerProcessTransport({ capacity: 2 })
  const child1 = spawnChild(root, 2)
  const raw = directoryRow(root.directory, child1.slot)
  const claims = directoryDiagnosticPoolClaims(root.directory)

  claimOutcome(
    directoryState(child1).signals.outcome,
    { kind: ProcessExitKind.START_FAILED, code: ERRNO_EIO },
    undefined,
    "child1 diagnostic in slot 0",
  )
  expect(Atomics.load(claims, 0)).toBe(packedControl(child1.pid, DiagnosticPoolClaim.CLAIMED))

  // Collect child1 while NATIVE_RETURN is still 0: row stays COLLECTED and slot stays claimed.
  confirmDirectoryProcess(child1)
  collectDirectoryProcess(child1)
  expect(Atomics.load(raw, 0)).toBe(phaseToken(child1.pid, RowPhase.COLLECTED))
  expect(Atomics.load(claims, 0)).toBe(packedControl(child1.pid, DiagnosticPoolClaim.CLAIMED))

  // Simulate a collector that published NATIVE_RETURN=1 and stopped before freeReturnedProcess.
  Atomics.store(raw, ProcessRow.NATIVE_RETURN, packedControl(child1.pid, 1))

  // Next allocation invokes helpProcessCollection on the COLLECTED row, reclaims slot 0 BEFORE
  // publishing ROW_FREE, and immediately reuses the same directory slot for child2.
  const child2 = spawnChild(root, 3)
  expect(child2.slot).toBe(child1.slot)
  expect(Atomics.load(claims, 0)).toBe(DiagnosticPoolClaim.FREE)
  expectAllSlotWordsCleared(root.directory, 0)

  // child2 immediately claims slot 0 for its own startup diagnostic.
  claimOutcome(
    directoryState(child2).signals.outcome,
    { kind: ProcessExitKind.START_FAILED, code: ERRNO_ENOEXEC },
    undefined,
    "child2 diagnostic in slot 0",
  )
  expect(Atomics.load(claims, 0)).toBe(packedControl(child2.pid, DiagnosticPoolClaim.CLAIMED))
  expect(readStartDiagnostic(directoryState(child2).signals.outcome)).toBe(
    "child2 diagnostic in slot 0",
  )

  // Delayed helpers for child1 must be complete no-ops on child2's row and diagnostic slot.
  freeReturnedProcess(root.directory, raw, child1.pid)
  expect(reclaimDiagnosticPoolSlots(root.directory, child1.pid)).toBe(false)
  expect(Atomics.load(raw, 0)).toBe(phaseToken(child2.pid, RowPhase.LIVE))
  expect(Atomics.load(claims, 0)).toBe(packedControl(child2.pid, DiagnosticPoolClaim.CLAIMED))
  expect(readStartDiagnostic(directoryState(child2).signals.outcome)).toBe(
    "child2 diagnostic in slot 0",
  )
})

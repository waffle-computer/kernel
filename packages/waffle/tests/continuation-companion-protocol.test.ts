import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { cpSync, mkdtempSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import {
  evictContinuationCompanions,
  installContinuationHooks,
} from "../browser/process-broker/continuation/hooks.js"
import {
  CompanionTransferResponder,
  isCompanionTransferMessage,
} from "../browser/process-broker/continuation/companion-transfer.js"
import { ThreadParkHold } from "../browser/process-broker/threads/park.js"
import {
  buildCompanionImports,
  clearLazySlots,
  copiesTableOf,
  emptyInstalledLazySlots,
  installLazySlots,
  instantiateBoundCompanion,
  prepareParentCompanion,
} from "../browser/worker/companion.js"
import {
  CapturedMemoryKind,
  type RuntimeWorkerHost,
  type RuntimeWorkerMessage,
} from "../browser/worker/contracts.js"
import { WorkerMessageType } from "../browser/worker/message-types.js"
import {
  COMPANION_TRANSFER_HEADER_WORDS,
  COMPANION_TRANSFER_PAYLOAD_BYTES,
  CompanionTransferState,
  CompanionTransferWord,
} from "../core/control/companion-transfer.js"
import { EAGAIN, ENOMEM } from "../core/control/errno.js"
import { SignalDispatchKind, type SignalDispatcherHandle } from "../core/control/signal-restart.js"
import { InterruptProfile } from "../core/interrupt-profile.js"
import { createRuntime, type Runtime } from "../index.js"
import { walkArena, walkSparseArena } from "../interrupt/arena-walk.js"
import {
  CompanionModuleCache,
  continuationImageOf,
  continuationPinCount,
  pinContinuationImage,
} from "../interrupt/companion-store.js"
import { ContinuationAbi as abi } from "../interrupt/continuation-abi.js"
import { compileInterruptibleOwned, InterruptModuleCache } from "../interrupt/loader-internal.js"
import { extractRewindMap, lazyOrdinalsOf } from "../interrupt/rewind-map.js"
import { loadWafflifyCompanion, WafflifyMemoryError } from "../interrupt/wafflify.js"
import { loadWafflify, pageWafflify } from "../interrupt/wafflify-prepare.js"
import { defaultSharedMemoryPlatform } from "../memory/platform.js"
import { SharedMemoryLedger } from "../memory/reservations.js"
import { ProcessExitKind } from "../proc/types.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { compileWat } from "./fixtures/preview1-runtime.js"
import { MemoryAdmittedStore } from "./interrupt-admitted-fixture.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"
import { WafflifyCacheFixture } from "./wafflify-cache-fixture.js"

setDefaultTimeout(SUBPROCESS_TEST_MS)

const prepare = await loadWafflify()
const synthesizeCompanion = await loadWafflifyCompanion()

let runtime: Runtime | undefined
afterEach(async () => {
  await runtime?.dispose()
  runtime = undefined
})

const encoder = new TextEncoder()
const decoder = new TextDecoder()

/** Build a small fork guest that supports fork-free mode, nested forks, and retry after -ENOMEM. */
async function buildForkGuestWat(options: { eagerInitial?: boolean } = {}) {
  const { host_module: proc, intrinsic_module: intrinsic, ...forkImport } = abi.imports
  const eagerGlobal = options.eagerInitial ? `(global $ref funcref (ref.null func))` : ""
  const eagerOp = options.eagerInitial ? "(drop (global.get $ref))" : ""
  const doForkInstrs = `(local.set $rc (call $reserve))
      (if (local.get $rc) (then (return (local.get $rc))))
      (drop (call $signal (i32.const 0) (i32.const 6)))
      (drop (call $suspend (i32.const 65536) (i32.const ${abi.static_arena.bytes})))
      (local.set $rc (call $resume))
      (drop (call $signal (i32.const 0) (i32.const 7)))
      (local.get $rc)`
  // Command-line mode passed via stdin byte:
  // '0': fork-free exit 0
  // '1': single fork (child exits 7, parent waits and writes 'G')
  // '2': nested fork (parent -> child -> grandchild exits 11, child waits & exits 12, parent writes 'L')
  // '3': retry fork after first fork returns negative errno (writes 'R' + (-errno) + 'E')
  const wat = `(module
    (import "${intrinsic}" "${forkImport.suspend}" (func $suspend (param i32 i32) (result i32)))
    (import "${proc}" "${forkImport.fork_reserve}" (func $reserve (result i32)))
    (import "${proc}" "${forkImport.fork_resume}" (func $resume (result i32)))
    (import "${proc}" "signal" (func $signal (param i32 i32) (result i32)))
    (import "${proc}" "waitid" (func $waitid (param i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
    (import "wasi_snapshot_preview1" "fd_read" (func $read (param i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
    (memory (export "memory") 4 16)
    ${eagerGlobal}
    (func $do_lazy_fork (result i32) (local $rc i32) ${doForkInstrs})
    (func $do_first_fork (result i32) (local $rc i32) ${eagerOp} ${doForkInstrs})
    (func $lazy_fork (result i32)
      (call $do_lazy_fork))
    (func $first_fork (result i32)
      ${eagerOp}
      (call $do_first_fork))
    (func $wait_pid (param $pid i32) (result i32)
      ;; waitid(P_PID=1, pid, WEXITED=4, info=4096) -> status at 4096 + 8
      (if (call $waitid (i32.const 1) (local.get $pid) (i32.const 4) (i32.const 4096))
        (then (return (i32.const -1))))
      (i32.load (i32.const 4104)))
    (func $write_byte (param $b i32)
      (i32.store8 (i32.const 128) (local.get $b))
      (i32.store (i32.const 136) (i32.const 128))
      (i32.store (i32.const 140) (i32.const 1))
      (drop (call $write (i32.const 1) (i32.const 136) (i32.const 1) (i32.const 144))))
    (func $read_mode (result i32)
      (i32.store (i32.const 136) (i32.const 128))
      (i32.store (i32.const 140) (i32.const 1))
      (if (call $read (i32.const 0) (i32.const 136) (i32.const 1) (i32.const 144))
        (then (return (i32.const 48))))
      (if (i32.eqz (i32.load (i32.const 144))) (then (return (i32.const 48))))
      (i32.load8_u (i32.const 128)))
    (func (export "_start") (local $mode i32) (local $pid i32) (local $child_pid i32) (local $st i32)
      ${eagerOp}
      (local.set $mode (call $read_mode))
      ;; '0' (48): fork-free
      (if (i32.eq (local.get $mode) (i32.const 48))
        (then (call $write_byte (i32.const 90)) (call $exit (i32.const 0))))
      ;; '1' (49): single fork
      (if (i32.eq (local.get $mode) (i32.const 49))
        (then
          (local.set $pid (call $first_fork))
          (if (i32.lt_s (local.get $pid) (i32.const 0)) (then (call $exit (i32.const 91))))
          (if (i32.eqz (local.get $pid)) (then (call $exit (i32.const 7))))
          (local.set $st (call $wait_pid (local.get $pid)))
          (call $write_byte (i32.add (i32.const 64) (local.get $st)))
          (call $exit (i32.const 0))))
      ;; '2' (50): nested fork (parent -> child -> grandchild)
      (if (i32.eq (local.get $mode) (i32.const 50))
        (then
          (local.set $pid (call $first_fork))
          (if (i32.lt_s (local.get $pid) (i32.const 0)) (then (call $exit (i32.const 92))))
          (if (i32.eqz (local.get $pid))
            (then
              (local.set $child_pid (call $lazy_fork))
              (if (i32.lt_s (local.get $child_pid) (i32.const 0)) (then (call $exit (i32.const 93))))
              (if (i32.eqz (local.get $child_pid)) (then (call $exit (i32.const 11))))
              (local.set $st (call $wait_pid (local.get $child_pid)))
              (call $exit (i32.add (local.get $st) (i32.const 1)))))
          (local.set $st (call $wait_pid (local.get $pid)))
          (call $write_byte (i32.add (i32.const 64) (local.get $st)))
          (call $exit (i32.const 0))))
      ;; '3' (51): first fork fails with negative errno, then second fork succeeds
      (if (i32.eq (local.get $mode) (i32.const 51))
        (then
          (local.set $pid (call $first_fork))
          (if (i32.ge_s (local.get $pid) (i32.const 0)) (then (call $exit (i32.const 94))))
          ;; Write 'R' + (-errno) to stdout
          (call $write_byte (i32.const 82))
          (call $write_byte (i32.sub (i32.const 0) (local.get $pid)))
          (local.set $pid (call $lazy_fork))
          (if (i32.lt_s (local.get $pid) (i32.const 0)) (then (call $exit (i32.const 95))))
          (if (i32.eqz (local.get $pid)) (then (call $exit (i32.const 5))))
          (local.set $st (call $wait_pid (local.get $pid)))
          (call $write_byte (i32.add (i32.const 64) (local.get $st)))
          (call $exit (i32.const 0))))
      (call $exit (i32.const 99))))`
  const raw = await compileWat(options.eagerInitial ? "eager-fork.wat" : "lazy-fork.wat", wat)
  return prepare(raw, InterruptProfile.Ordinary)
}

function makeFakeDispatcher(interrupts: {
  remaining: number
  handlersRun: number
  afterEffects: number
}): SignalDispatcherHandle & { shouldInterruptWait(park: Int32Array): boolean } {
  return {
    hasDispatcher: true,
    endRequestPending: false,
    deliveryHinted: false,
    shouldInterruptWait() {
      if (interrupts.remaining <= 0) return false
      interrupts.remaining--
      return true
    },
    dispatchPendingSignals() {
      interrupts.handlersRun++
      return {
        kind: SignalDispatchKind.dispatched,
        handlersRun: 1,
        restart: false,
        endsDownload: false,
      }
    },
    dispatchAfterEffect() {
      interrupts.afterEffects++
    },
  }
}

/** Build a large valid companion binary (> 2 * 64 KiB) by appending a benign custom section. */
function padToMultiChunk(
  wasm: Uint8Array<ArrayBuffer>,
  targetBytes: number,
): Uint8Array<ArrayBuffer> {
  if (wasm.byteLength >= targetBytes) return wasm
  const padLen = targetBytes - wasm.byteLength
  const name = Array.from(encoder.encode("pad"))
  const payloadLen = padLen + 1 + name.length
  const leb: number[] = []
  let value = payloadLen
  do {
    let byte = value & 0x7f
    value >>>= 7
    if (value !== 0) byte |= 0x80
    leb.push(byte)
  } while (value !== 0)
  const out = new Uint8Array(wasm.byteLength + 1 + leb.length + payloadLen)
  out.set(wasm, 0)
  let at = wasm.byteLength
  out[at++] = 0 // custom section id
  out.set(leb, at)
  at += leb.length
  out[at++] = name.length
  out.set(name, at)
  return out
}

function instantiateSampleMain(preparedBytes: Uint8Array<ArrayBuffer>) {
  const mainMod = new WebAssembly.Module(preparedBytes)
  const noop = () => 0
  const mainInst = new WebAssembly.Instance(mainMod, {
    runtime_proc: {
      __waffle_fatal: noop,
      fork_reserve: noop,
      fork_resume: noop,
      signal: noop,
      waitid: noop,
    },
    wasi_snapshot_preview1: {
      proc_exit: noop,
      fd_read: noop,
      fd_write: noop,
    },
  })
  return {
    mainInst,
    table: copiesTableOf(mainInst)!,
    memory: mainInst.exports.memory as WebAssembly.Memory,
    fatal: noop,
    ordinals: lazyOrdinalsOf(extractRewindMap(preparedBytes)),
  }
}

test("64 KiB companionTransfer handles multi-chunk reassembly, immediate FAILED+ERRNO, post-DONE link cleanup, timeouts, retry safety, and signal rules", async () => {
  const prepared = await buildForkGuestWat()
  const { bytes: rawCompanion } = synthesizeCompanion(prepared.bytes)
  // Pad past 3 full 64 KiB chunks to exercise the chunk ACK handshake across multiple transfers.
  const multiChunkBytes = padToMultiChunk(rawCompanion, COMPANION_TRANSFER_PAYLOAD_BYTES * 2 + 4096)
  expect(WebAssembly.validate(multiChunkBytes)).toBe(true)

  const ledger = new SharedMemoryLedger(defaultSharedMemoryPlatform)
  const reservations = ledger.openRuntime(defaultSharedMemoryPlatform)
  try {
    const park = new ThreadParkHold(reservations, 1, false)
    park.retainGuest()
    const { mainInst, table, memory, fatal, ordinals } = instantiateSampleMain(prepared.bytes)
    expect(ordinals.length).toBeGreaterThan(0)

    // 1. Multi-chunk cold transfer (3 chunks) with unrelated spurious parkLane wakes.
    let warmPosts = 0
    const postToWarm: RuntimeWorkerHost["postMessage"] = () => {
      warmPosts++
    }

    // Because prepareParentCompanion calls Atomics.wait synchronously, run the responder with a
    // pre-resolved microtask-free producer by driving chunks on each Worker message via a helper
    // Worker or synchronous responder wrapper. Here we verify synchronous chunk 0 publication +
    // ACK-driven chunks 1..2 by publishing chunk 0 before wait and chunks 1..2 on COMPANION_ACK!
    // First test the real async CompanionTransferResponder directly with a real Worker thread!
    const workerCode = `
      import { prepareParentCompanion, copiesTableOf, emptyInstalledLazySlots } from ${JSON.stringify(new URL("../browser/worker/companion.ts", import.meta.url).href)};
      import { SignalDispatchKind } from ${JSON.stringify(new URL("../core/control/signal-restart.ts", import.meta.url).href)};
      self.onmessage = (event) => {
        const { mainBytes, ordinals, transferSab, parkLane, firstDeadlineMs, deadlineMs, threaded, interruptCount, scenario } = event.data;
        const noop = () => 0;
        const mainInst = new WebAssembly.Instance(new WebAssembly.Module(mainBytes), {
          runtime_proc: { __waffle_fatal: noop, fork_reserve: noop, fork_resume: noop, signal: noop, waitid: noop },
          wasi_snapshot_preview1: { proc_exit: noop, fd_read: noop, fd_write: noop },
        });
        const table = copiesTableOf(mainInst);
        const installed = emptyInstalledLazySlots();
        let reqSeq = 0;
        let remainingInterrupts = interruptCount ?? 0;
        let handlersRun = 0;
        let checkActiveCalls = 0;
        const dispatcher = {
          hasDispatcher: true,
          endRequestPending: false,
          deliveryHinted: false,
          shouldInterruptWait() {
            if (remainingInterrupts <= 0) return false;
            remainingInterrupts--;
            return true;
          },
          dispatchPendingSignals() {
            handlersRun++;
            return { kind: SignalDispatchKind.dispatched, handlersRun: 1, restart: false, endsDownload: false };
          },
          dispatchAfterEffect() {},
        };
        const runOnce = (overrideOrdinals, attemptMs = deadlineMs) =>
          prepareParentCompanion({
            mainInstance: mainInst,
            table,
            host: { memory: mainInst.exports.memory, fatal: noop },
            ordinals: overrideOrdinals ?? ordinals,
            installed,
            transferSab,
            parkLane,
            post: (msg) => self.postMessage(msg),
            nextRequestId: () => ++reqSeq,
            deadlineMs: attemptMs,
            checkActive: () => {
              checkActiveCalls++;
              if (scenario === "fatal-stop" && checkActiveCalls >= 2) throw new Error("fatal-sigkill");
              if (scenario === "job-stop" && checkActiveCalls === 2) {
                // Simulate SIGSTOP pause between chunk 0 and chunk 1, resuming after 25ms (SIGCONT).
                const stopBuf = new Int32Array(new SharedArrayBuffer(4));
                Atomics.wait(stopBuf, 0, 0, 25);
              }
            },
            threaded: Boolean(threaded),
            dispatcher,
          });
        const summarize = (o) => (o.ok ? { ok: true } : { ok: false, errno: o.errno });
        try {
          if (scenario === "timeout-then-retry") {
            const first = summarize(runOnce(ordinals, firstDeadlineMs));
            const second = summarize(runOnce());
            const populated = ordinals.every((o) => table.get(o) !== null);
            self.postMessage({ type: "TEST_RESULT", first, second, populated, handlersRun });
            return;
          }
          if (scenario === "post-done-link-fail") {
            // Request an ordinal that does not exist in companion exports so compile succeeds after DONE,
            // then instantiateBoundCompanion throws and must clear any slots without cancelling DONE.
            const outcome = summarize(runOnce([...ordinals, 99999]));
            const allCleared = ordinals.every((o) => table.get(o) === null);
            self.postMessage({ type: "TEST_RESULT", outcome, allCleared });
            return;
          }
          const outcome = summarize(runOnce());
          const populated = outcome.ok && ordinals.every((o) => table.get(o) !== null);
          self.postMessage({ type: "TEST_RESULT", outcome, populated, handlersRun, installedCount: installed.count });
        } catch (err) {
          self.postMessage({ type: "TEST_ERROR", message: err instanceof Error ? err.message : String(err) });
        }
      };
    `
    const workerUrl = URL.createObjectURL(
      new Blob([workerCode], { type: "application/typescript" }),
    )
    const runWorkerScenario = async (opts: {
      scenario?: string
      /** Only for the attempt that is meant to time out. */
      firstDeadlineMs?: number
      threaded?: boolean
      interruptCount?: number
      prepareCompanion: (
        attempt: number,
      ) => Promise<{ module: WebAssembly.Module; bytes: Uint8Array<ArrayBuffer> }>
      spuriousWakes?: boolean
    }) => {
      const localPark = new ThreadParkHold(reservations, 2, false)
      localPark.retainGuest()
      let attempts = 0
      const observed: RuntimeWorkerMessage[] = []
      const localResponder = new CompanionTransferResponder(reservations, localPark, () => {
        attempts++
        return opts.prepareCompanion(attempts)
      })
      const worker = new Worker(workerUrl)
      const done = Promise.withResolvers<Record<string, unknown>>()
      let wakeTimer: ReturnType<typeof setInterval> | undefined
      if (opts.spuriousWakes) {
        wakeTimer = setInterval(() => localPark.wake(), 2)
      }
      worker.onmessage = (event) => {
        const data = event.data as Record<string, unknown>
        if (data.type === "TEST_RESULT" || data.type === "TEST_ERROR") {
          done.resolve(data)
          return
        }
        const msg = data as unknown as RuntimeWorkerMessage
        observed.push(msg)
        if (isCompanionTransferMessage(msg)) localResponder.receive(msg)
      }
      worker.postMessage({
        mainBytes: prepared.bytes,
        ordinals,
        transferSab: localResponder.sab,
        parkLane: localPark.sab,
        firstDeadlineMs: opts.firstDeadlineMs,
        deadlineMs: 15_000,
        threaded: opts.threaded ?? false,
        interruptCount: opts.interruptCount ?? 0,
        scenario: opts.scenario,
      })
      try {
        const result = await done.promise
        const header = new Int32Array(localResponder.sab, 0, COMPANION_TRANSFER_HEADER_WORDS)
        return { result, observed, finalState: Atomics.load(header, CompanionTransferWord.STATE) }
      } finally {
        if (wakeTimer) clearInterval(wakeTimer)
        localResponder.close()
        worker.terminate()
        localPark.settleGuest(true)
      }
    }

    const compiledMulti = new WebAssembly.Module(multiChunkBytes)
    try {
      // Scenario A: Multi-chunk (> 128 KiB, 3 chunks) with unrelated parkLane[0] wakes.
      const multi = await runWorkerScenario({
        spuriousWakes: true,
        prepareCompanion: async () => ({ module: compiledMulti, bytes: multiChunkBytes }),
      })
      expect(multi.result).toMatchObject({ outcome: { ok: true }, populated: true })
      const acks = multi.observed.filter((m) => m.type === WorkerMessageType.COMPANION_ACK)
      expect(acks.length).toBe(3)
      expect(multi.finalState).toBe(CompanionTransferState.DONE)

      // Scenario B (R3 gate): Immediate FAILED + ERRNO (ENOMEM and EAGAIN) before chunk 0.
      const oomFail = await runWorkerScenario({
        prepareCompanion: async () => {
          throw new WafflifyMemoryError("budget", 1024, 2048)
        },
      })
      expect(oomFail.result).toMatchObject({ outcome: { ok: false, errno: ENOMEM } })
      expect(oomFail.observed.some((m) => m.type === WorkerMessageType.COMPANION_CANCEL)).toBe(true)

      const againFail = await runWorkerScenario({
        prepareCompanion: async () => {
          throw new Error("transient fetch error")
        },
      })
      expect(againFail.result).toMatchObject({ outcome: { ok: false, errno: EAGAIN } })

      // Scenario C (R3 gate): Transfer DONE kept distinct from post-transfer link failure.
      const linkFail = await runWorkerScenario({
        scenario: "post-done-link-fail",
        prepareCompanion: async () => ({ module: compiledMulti, bytes: multiChunkBytes }),
      })
      expect(linkFail.result).toMatchObject({
        outcome: { ok: false, errno: EAGAIN },
        allCleared: true,
      })
      // Transfer reached DONE cleanly, so no COMPANION_CANCEL was posted.
      expect(linkFail.observed.some((m) => m.type === WorkerMessageType.COMPANION_CANCEL)).toBe(
        false,
      )
      expect(linkFail.finalState).toBe(CompanionTransferState.DONE)

      // Scenario D (R3 gate): Stalled first attempt times out with -EAGAIN, cancels, and retry in
      // the same epoch succeeds with zero clobber even when the stalled first attempt resolves late!
      const stalledFirst = Promise.withResolvers<{
        module: WebAssembly.Module
        bytes: Uint8Array<ArrayBuffer>
      }>()
      const retry = await runWorkerScenario({
        scenario: "timeout-then-retry",
        firstDeadlineMs: 60,
        prepareCompanion: async (attempt) => {
          if (attempt === 1) return stalledFirst.promise
          // Resolve the stale first attempt right as the second attempt runs to verify zero clobber.
          stalledFirst.resolve({ module: compiledMulti, bytes: new Uint8Array([0, 1, 2, 3]) })
          await new Promise((resolve) => setTimeout(resolve, 10))
          return { module: compiledMulti, bytes: multiChunkBytes }
        },
      })
      expect(retry.result).toMatchObject({
        first: { ok: false, errno: EAGAIN },
        second: { ok: true },
        populated: true,
      })

      // Scenario E (R3 gate): Caught SIGINT during unthreaded wait cancels and restarts via NOINTR.
      const unthreadedSignal = await runWorkerScenario({
        interruptCount: 1,
        threaded: false,
        prepareCompanion: async () => ({ module: compiledMulti, bytes: multiChunkBytes }),
      })
      expect(unthreadedSignal.result).toMatchObject({
        outcome: { ok: true },
        populated: true,
        handlersRun: 1,
      })
      expect(
        unthreadedSignal.observed.filter((m) => m.type === WorkerMessageType.COMPANION_PREPARE)
          .length,
      ).toBe(2)

      // Scenario F (R3 gate): Threaded caller preserves signal deferral (zero handlers run).
      const threadedDefer = await runWorkerScenario({
        interruptCount: 1,
        threaded: true,
        prepareCompanion: async () => ({ module: compiledMulti, bytes: multiChunkBytes }),
      })
      expect(threadedDefer.result).toMatchObject({
        outcome: { ok: true },
        populated: true,
        handlersRun: 0,
      })

      // Scenario G: Fatal stop inside checkActive cancels cleanly and propagates.
      const fatalStop = await runWorkerScenario({
        scenario: "fatal-stop",
        spuriousWakes: true,
        prepareCompanion: async () => new Promise(() => {}),
      })
      expect(fatalStop.result).toMatchObject({ type: "TEST_ERROR", message: "fatal-sigkill" })
      expect(fatalStop.observed.some((m) => m.type === WorkerMessageType.COMPANION_CANCEL)).toBe(
        true,
      )

      // Scenario H (R3 gate): Job-stop pause/resume across a multi-chunk transfer completes cleanly.
      const jobStop = await runWorkerScenario({
        scenario: "job-stop",
        prepareCompanion: async () => ({ module: compiledMulti, bytes: multiChunkBytes }),
      })
      expect(jobStop.result).toMatchObject({ outcome: { ok: true }, populated: true })
      expect(jobStop.finalState).toBe(CompanionTransferState.DONE)
    } finally {
      URL.revokeObjectURL(workerUrl)
    }

    // Direct slot clearing and rollback checks:
    // 1. Installing and clearing repeatedly leaves every lazy slot null with zero array growth.
    const directInstalled = emptyInstalledLazySlots()
    const warmOutcome = prepareParentCompanion({
      mainInstance: mainInst,
      table,
      host: { memory, fatal },
      ordinals,
      installed: directInstalled,
      warmModule: compiledMulti,
      parkLane: park.sab,
      post: postToWarm,
      nextRequestId: () => 1,
      checkActive: () => {},
      threaded: false,
      dispatcher: makeFakeDispatcher({ remaining: 0, handlersRun: 0, afterEffects: 0 }),
    })
    expect(warmOutcome.ok).toBe(true)
    expect(directInstalled.count).toBe(ordinals.length)
    expect(ordinals.every((o) => table.get(o) !== null)).toBe(true)
    clearLazySlots(table, directInstalled)
    expect(directInstalled.count).toBe(0)
    expect(ordinals.every((o) => table.get(o) === null)).toBe(true)
    expect(warmPosts).toBe(0)

    // 2. Partial write failure rolls back every written slot (including prefix) and resets count.
    expect(ordinals.length).toBeGreaterThanOrEqual(2)
    const bound = instantiateBoundCompanion(
      compiledMulti,
      buildCompanionImports(mainInst, { memory, fatal }),
      ordinals,
    )
    const badExports: Record<string, WebAssembly.ExportValue> = { ...bound.exports }
    const lastOrdinal = ordinals[ordinals.length - 1]!
    badExports[`${abi.companion.copy_export_prefix}${lastOrdinal}`] =
      "not-a-wasm-func" as unknown as WebAssembly.ExportValue
    expect(() =>
      installLazySlots(
        table,
        { instance: bound.instance, exports: badExports, ordinals },
        directInstalled,
      ),
    ).toThrow(TypeError)
    expect(directInstalled.count).toBe(0)
    expect(ordinals.every((o) => table.get(o) === null)).toBe(true)
    park.settleGuest(true)
  } finally {
    reservations.dispose()
  }
})

async function installForkProgram(
  target: Runtime,
  path: string,
  prepared: Awaited<ReturnType<typeof buildForkGuestWat>>,
) {
  await installPrograms(target, [
    defineProgramPackage({
      name: `fork-${path.slice(1).replaceAll("/", "-")}`,
      programs: [{ path, source: async () => prepared.bytes, prepared: prepared.receipt }],
    }),
  ])
}

test("fork-free prepared run performs zero companion synthesis and releases image pins on exit", async () => {
  const prepared = await buildForkGuestWat()
  const admitted = await compileInterruptibleOwned(prepared.bytes, InterruptProfile.Ordinary, {
    prepared: prepared.receipt,
  })
  runtime = createRuntime()
  await installForkProgram(runtime, "/bin/forkguest", prepared)
  let synthCalls = 0
  const uninstall = await installContinuationHooks(runtime, {
    companionSynthesize: async (_record, run) => {
      synthCalls++
      return run()
    },
  })
  try {
    const res = await runtime.run("/bin/forkguest", [], { stdin: encoder.encode("0") })
    expect(res.exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: 0 })
    expect(decoder.decode(res.stdout.bytes)).toBe("Z")
    expect(synthCalls).toBe(0)
    expect(continuationPinCount(admitted)).toBe(0)
  } finally {
    uninstall()
  }
})

test("cold first fork -> warm second fork -> restored ordinary child nested fork + eviction fallback", async () => {
  const prepared = await buildForkGuestWat()
  runtime = createRuntime()
  await installForkProgram(runtime, "/bin/forkguest", prepared)
  let synthCalls = 0
  const uninstall = await installContinuationHooks(runtime, {
    companionSynthesize: async (_record, run) => {
      synthCalls++
      return run()
    },
  })
  try {
    // 1. Cold first fork synthesizes companion once.
    const first = await runtime.run("/bin/forkguest", [], { stdin: encoder.encode("1") })
    expect(first.exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: 0 })
    expect(decoder.decode(first.stdout.bytes)).toBe("G") // 64 + 7 = 'G'
    expect(synthCalls).toBe(1)

    // 2. Second run (nested fork: parent -> child -> grandchild) reuses warm cache (0 new synthesis!).
    const second = await runtime.run("/bin/forkguest", [], { stdin: encoder.encode("2") })
    expect(second.exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: 0 })
    expect(decoder.decode(second.stdout.bytes)).toBe("L") // 64 + 12 = 'L'
    expect(synthCalls).toBe(1)

    // 3. Evict cache before a fresh nested fork; evict again right before child post so the restored
    // ordinary child receives companionTransfer (cold path) for its nested fork and still succeeds!
    await evictContinuationCompanions(runtime)
    let evictedForChild = false
    uninstall()
    const uninstall2 = await installContinuationHooks(runtime, {
      companionSynthesize: async (_record, run) => {
        synthCalls++
        return run()
      },
      post: async () => {
        if (evictedForChild) return
        evictedForChild = true
        await evictContinuationCompanions(runtime!)
      },
    })
    try {
      const third = await runtime.run("/bin/forkguest", [], { stdin: encoder.encode("2") })
      expect(third.exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: 0 })
      expect(decoder.decode(third.stdout.bytes)).toBe("L")
      // 1 for parent cold prepare + 1 for restored child cold prepare after post eviction.
      expect(synthCalls).toBe(3)
    } finally {
      uninstall2()
    }
  } finally {
    uninstall()
  }
})

test("pre-unwind companion OOM returns -ENOMEM without unwinding parent, and post-reserve child rollback replays parent cleanly", async () => {
  const prepared = await buildForkGuestWat()
  runtime = createRuntime()
  await installForkProgram(runtime, "/bin/forkguest", prepared)

  // 1. Pre-unwind OOM during companionSynthesize returns -ENOMEM; parent catches it and retries!
  let synthCalls = 0
  let failFirst = true
  const uninstall = await installContinuationHooks(runtime, {
    companionSynthesize: async (_record, run) => {
      synthCalls++
      if (failFirst) {
        failFirst = false
        throw new WafflifyMemoryError("injected companion OOM", 1024, 2048)
      }
      return run()
    },
  })
  try {
    const recovered = await runtime.run("/bin/forkguest", [], { stdin: encoder.encode("3") })
    expect(recovered.exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: 0 })
    // Output: 'R' + ENOMEM byte + (64 + 5 = 'E')
    expect(recovered.stdout.bytes[0]).toBe("R".charCodeAt(0))
    expect(recovered.stdout.bytes[1]).toBe(ENOMEM)
    expect(recovered.stdout.bytes[2]).toBe("E".charCodeAt(0))
    expect(synthCalls).toBe(2)
  } finally {
    uninstall()
  }

  // 2. Post-reserve child failure / rollback after parent unwind: deny any further companion
  // synthesis once reserve succeeds, fail child in snapshot hook, and verify parent replays cleanly!
  let denySynthesis = false
  let rolledBack = false
  const uninstall2 = await installContinuationHooks(runtime, {
    companionSynthesize: async (_record, run) => {
      if (denySynthesis) throw new Error("unexpected late synthesis after reserve")
      return run()
    },
    snapshot: async (attempt) => {
      denySynthesis = true
      if (!rolledBack) {
        rolledBack = true
        attempt.fail(new Error("injected child restore failure"))
      }
    },
  })
  try {
    const res = await runtime.run("/bin/forkguest", [], { stdin: encoder.encode("3") })
    expect(res.exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: 0 })
    // First fork rolled back -> parent resumed with -EAGAIN, then second fork succeeded -> child exit 5 ('E')!
    expect(res.stdout.bytes[0]).toBe("R".charCodeAt(0))
    expect(res.stdout.bytes[1]).toBe(EAGAIN)
    expect(res.stdout.bytes[2]).toBe("E".charCodeAt(0))
  } finally {
    uninstall2()
  }
})

test("all-eager initial fork stack restores with empty lazy set even when cache is evicted, and can refork lazily", async () => {
  const prepared = await buildForkGuestWat({ eagerInitial: true })
  const map = extractRewindMap(prepared.bytes)
  // `_start`, `$first_fork`, and `$do_first_fork` are Eager; `$lazy_fork` and `$do_lazy_fork` are Lazy.
  expect(lazyOrdinalsOf(map).length).toBeGreaterThan(0)
  runtime = createRuntime()
  await installForkProgram(runtime, "/bin/eagerfork", prepared)
  const walkedLazySets: Array<readonly number[]> = []
  let synthCalls = 0
  let synthBeforeNested = -1
  const uninstall = await installContinuationHooks(runtime, {
    companionSynthesize: async (_record, run) => {
      synthCalls++
      return run()
    },
    snapshot: async (_attempt, snapshot) => {
      const walk =
        snapshot.memory.kind === CapturedMemoryKind.SPARSE
          ? walkSparseArena(snapshot.memory, snapshot.arena, map)
          : walkArena(snapshot.memory.data, snapshot.arena, map)
      walkedLazySets.push(walk.lazyOrdinals)
      if (walkedLazySets.length === 1) {
        // Evict companion cache BEFORE child #1 runs prepareRestoreCompanion so any lazy frame
        // on the initial stack would force a second synthesis!
        await evictContinuationCompanions(runtime!)
        synthBeforeNested = synthCalls
      }
    },
  })
  try {
    const res = await runtime.run("/bin/eagerfork", [], { stdin: encoder.encode("2") })
    expect(res.exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: 0 })
    expect(decoder.decode(res.stdout.bytes)).toBe("L")
    expect(walkedLazySets.length).toBe(2)
    // Entire initial fork stack is eager -> empty lazy ordinal set!
    expect(walkedLazySets[0]).toEqual([])
    // Nested fork stack enters `$lazy_fork` / `$do_lazy_fork` -> non-empty lazy ordinal set!
    expect(walkedLazySets[1]!.length).toBeGreaterThan(0)
    // Only 1 synthesis for parent's initial reserve + 1 for restored child's nested cold fork
    // (0 synthesis for child #1's all-eager restore despite cache eviction!).
    expect(synthBeforeNested).toBe(1)
    expect(synthCalls).toBe(2)
  } finally {
    uninstall()
  }
})

test("split-build denies further Worker chunk loads after reserve, fails snapshot allocation with ENOMEM, and continues parent cleanly", async () => {
  const prepared = await buildForkGuestWat()
  const packageRoot = resolve(import.meta.dir, "..")
  const tempRoot = mkdtempSync(join(tmpdir(), "waffle-split-fork-"))
  const splitDir = join(tempRoot, "split")
  const parentDir = join(tempRoot, "parent")
  try {
    const built = await Bun.build({
      entrypoints: [resolve(packageRoot, "browser/preview1-worker.ts")],
      target: "browser",
      format: "esm",
      splitting: true,
      outdir: splitDir,
    })
    if (!built.success) throw new Error(built.logs.map(String).join("\n"))
    const splitJsFiles = readdirSync(splitDir).filter((file) => file.endsWith(".js"))
    expect(splitJsFiles.length).toBeGreaterThan(1)

    cpSync(splitDir, parentDir, { recursive: true })
    // arm-oom.js evaluates BEFORE preview1-worker.js in ES module evaluation order, so
    // `ArrayBufferConstructor` captured by `proc/intrinsics.ts` wraps our one-shot snapshot OOM.
    const guestMemoryBytes = 4 * 65536
    writeFileSync(
      join(parentDir, "arm-oom.js"),
      `
      let armView = null;
      const OrigArrayBuffer = globalThis.ArrayBuffer;
      globalThis.ArrayBuffer = new Proxy(OrigArrayBuffer, {
        construct(target, args) {
          const size = args[0];
          if (
            armView &&
            typeof size === "number" &&
            size >= 4096 &&
            size <= ${guestMemoryBytes} &&
            size % 4096 === 0 &&
            Atomics.compareExchange(armView, 0, 1, 0) === 1
          ) {
            throw new RangeError("injected snapshot allocation failure");
          }
          return Reflect.construct(target, args, target);
        },
      });
      self.addEventListener("message", (event) => {
        if (event.data && event.data.__waffleTestArmSab) {
          armView = new Int32Array(event.data.__waffleTestArmSab);
          event.stopImmediatePropagation();
        }
      });
      `,
    )
    writeFileSync(
      join(parentDir, "parent-entry.js"),
      `import "./arm-oom.js";\nimport "./preview1-worker.js";\n`,
    )

    const armSab = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)
    const armView = new Int32Array(armSab)
    const parentEntryUrl = pathToFileURL(join(parentDir, "parent-entry.js")).href
    const childEntryUrl = pathToFileURL(join(splitDir, "preview1-worker.js")).href
    let workerIndex = 0
    runtime = createRuntime({
      workers: {
        preview1: () => {
          workerIndex++
          if (workerIndex === 1) {
            const worker = new Worker(parentEntryUrl, { type: "module" })
            worker.postMessage({ __waffleTestArmSab: armSab })
            return worker
          }
          return new Worker(childEntryUrl, { type: "module" })
        },
      },
    })
    await installForkProgram(runtime, "/bin/splitfork", prepared)

    let snapshotCalls = 0
    let armedFirstReserve = false
    const uninstall = await installContinuationHooks(runtime, {
      begin: () => {
        if (armedFirstReserve) return
        armedFirstReserve = true
        // Deny every subsequent Worker chunk load in parentDir immediately after reserve.
        for (const file of readdirSync(parentDir)) {
          if (file.endsWith(".js")) unlinkSync(join(parentDir, file))
        }
        // Fail the first capture's snapshot ArrayBuffer allocation before posting CAPTURE.
        Atomics.store(armView, 0, 1)
      },
      snapshot: () => {
        snapshotCalls++
      },
    })
    try {
      const res = await runtime.run("/bin/splitfork", [], { stdin: encoder.encode("3") })
      expect(res.exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: 0 })
      // First fork failed snapshot allocation BEFORE posting CAPTURE -> -ENOMEM, then retry succeeded ('E').
      expect(res.stdout.bytes[0]).toBe("R".charCodeAt(0))
      expect(res.stdout.bytes[1]).toBe(ENOMEM)
      expect(res.stdout.bytes[2]).toBe("E".charCodeAt(0))
      expect(snapshotCalls).toBe(1)
      expect(readdirSync(parentDir).filter((file) => file.endsWith(".js"))).toEqual([])
    } finally {
      uninstall()
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test("timed-out cold preparation detaches stalled per-image compile and stalled driver load across waiters and retries", async () => {
  const prepared = await buildForkGuestWat()
  const prepared2 = await buildForkGuestWat({ eagerInitial: true })
  const admitted = await compileInterruptibleOwned(prepared.bytes, InterruptProfile.Ordinary, {
    prepared: prepared.receipt,
  })
  const admitted2 = await compileInterruptibleOwned(prepared2.bytes, InterruptProfile.Ordinary, {
    prepared: prepared2.receipt,
  })
  const ledger = new SharedMemoryLedger(defaultSharedMemoryPlatform)
  const reservations = ledger.openRuntime(defaultSharedMemoryPlatform)
  let cache: CompanionModuleCache | undefined
  let driverCache: CompanionModuleCache | undefined
  try {
    // 1. Stalled per-image synthesis through real CompanionModuleCache:
    //    (0) Already-aborted signal rejects before inserting a pending slot.
    cache = new CompanionModuleCache({ reservations, pendingLifetimeMs: 15_000 })
    const preAborted = new AbortController()
    preAborted.abort()
    await expect(cache.prepareWhole(admitted, { signal: preAborted.signal })).rejects.toThrow(
      /cancelled/,
    )
    expect(cache.pendingSize).toBe(0)

    //    (a) Waiter 1 cancels while Waiter 2 stays live -> Waiter 2 completes and caches.
    cache = new CompanionModuleCache({ reservations, pendingLifetimeMs: 15_000 })
    const holdStarted = Promise.withResolvers<void>()
    const holdFirst = Promise.withResolvers<void>()
    let synthCalls = 0
    const hookWithHold = async (
      _record: unknown,
      run: () => Promise<{ module: WebAssembly.Module; bytes: Uint8Array<ArrayBuffer> }>,
    ) => {
      synthCalls++
      if (synthCalls === 1) {
        holdStarted.resolve()
        await holdFirst.promise
      }
      return run()
    }
    const cancel1 = new AbortController()
    const w1 = cache.prepareWhole(admitted, { hook: hookWithHold, signal: cancel1.signal })
    const w2 = cache.prepareWhole(admitted, { hook: hookWithHold })
    await holdStarted.promise
    expect(synthCalls).toBe(1)
    cancel1.abort()
    await expect(w1).rejects.toThrow(/cancelled/)
    holdFirst.resolve()
    const w2Res = await w2
    expect(w2Res.module).toBeInstanceOf(WebAssembly.Module)
    expect(cache.getCached(admitted)).toBe(w2Res.module)

    //    (b) Stalled compile expires with 2 live waiters -> retry starts a fresh producer ->
    //        late resolution of the stale producer cannot overwrite the newer cached module.
    cache.evict()
    const staleDeferred = Promise.withResolvers<{
      module: WebAssembly.Module
      bytes: Uint8Array<ArrayBuffer>
    }>()
    let stalledCalls = 0
    const stalledHook = async (
      _record: unknown,
      run: () => Promise<{ module: WebAssembly.Module; bytes: Uint8Array<ArrayBuffer> }>,
    ) => {
      stalledCalls++
      if (stalledCalls === 1) return staleDeferred.promise
      return run()
    }
    const s1 = cache.prepareWhole(admitted, { hook: stalledHook, deadlineMs: 50 })
    const s2 = cache.prepareWhole(admitted, { hook: stalledHook })
    const [r1, r2] = await Promise.allSettled([s1, s2])
    expect(r1.status).toBe("rejected")
    expect(r2.status).toBe("rejected")
    expect(stalledCalls).toBe(1)

    const fresh = await cache.prepareWhole(admitted, { hook: stalledHook })
    expect(stalledCalls).toBe(2)
    expect(cache.getCached(admitted)).toBe(fresh.module)

    // Late completion of the expired producer must NOT replace `fresh.module`.
    const bogusModule = await WebAssembly.compile(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))
    staleDeferred.resolve({
      module: bogusModule,
      bytes: new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]),
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(cache.getCached(admitted)).toBe(fresh.module)

    // 2. Stalled driver load in `interrupt/wafflify.ts` through real CompanionModuleCache:
    //    2 live waiters on distinct images both join the same pending driver load, reject on
    //    expiry, retry loads a fresh driver and succeeds, and late stale driver resolution
    //    never overrides the healthy driver.
    const stalledDriver = Promise.withResolvers<Awaited<ReturnType<typeof loadWafflifyCompanion>>>()
    let driverLoads = 0
    let staleDriverInvoked = 0
    driverCache = new CompanionModuleCache({
      reservations,
      pendingLifetimeMs: 15_000,
      loadCompanion: (url, request) => {
        driverLoads++
        if (driverLoads === 1) return stalledDriver.promise
        return loadWafflifyCompanion(url, request)
      },
    })
    const d1 = driverCache.prepareWhole(admitted, { deadlineMs: 50 })
    const d2 = driverCache.prepareWhole(admitted2)
    const [dr1, dr2] = await Promise.allSettled([d1, d2])
    expect(dr1.status).toBe("rejected")
    expect(dr2.status).toBe("rejected")
    expect(driverLoads).toBe(1)

    const driverRetry = await driverCache.prepareWhole(admitted)
    expect(driverLoads).toBe(2)
    expect(driverRetry.module).toBeInstanceOf(WebAssembly.Module)

    // Resolving the stale driver late must not clobber the healthy cached driver.
    stalledDriver.resolve(() => {
      staleDriverInvoked++
      throw new Error("stale driver must never run")
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    driverCache.evict()
    const afterLateDriver = await driverCache.prepareWhole(admitted)
    expect(afterLateDriver.module).toBeInstanceOf(WebAssembly.Module)
    expect(staleDriverInvoked).toBe(0)
    expect(driverLoads).toBe(2)
  } finally {
    cache?.dispose()
    driverCache?.dispose()
    reservations.dispose()
  }

  // 3. End-to-end runtime check (mode '3' with short preparation deadline): holding ONLY the
  //    first synthesis causes fork #1 to time out with -EAGAIN, detaches the stalled pending
  //    entry, and fork #2 runs a fresh producer and succeeds cleanly!
  runtime = createRuntime()
  await installForkProgram(runtime, "/bin/retryfork", prepared)
  const stalledRun = Promise.withResolvers<{
    module: WebAssembly.Module
    bytes: Uint8Array<ArrayBuffer>
  }>()
  let runtimeSynthCalls = 0
  const uninstall = await installContinuationHooks(runtime, {
    // One launch has one deadline, so the second fork's real synthesis needs room in it too.
    companionDeadlineMs: 5_000,
    companionSynthesize: async (_record, run) => {
      runtimeSynthCalls++
      if (runtimeSynthCalls === 1) return stalledRun.promise
      return run()
    },
  })
  try {
    const res = await runtime.run("/bin/retryfork", [], { stdin: encoder.encode("3") })
    expect(res.exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: 0 })
    expect(res.stdout.bytes[0]).toBe("R".charCodeAt(0))
    expect(res.stdout.bytes[1]).toBe(EAGAIN)
    expect(res.stdout.bytes[2]).toBe("E".charCodeAt(0))
    expect(runtimeSynthCalls).toBe(2)
    stalledRun.resolve({
      module: await WebAssembly.compile(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])),
      bytes: new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]),
    })
  } finally {
    uninstall()
  }
}, 60_000)

test("InterruptModuleCache accounts for retained continuation output bytes on raw and persisted loads while preserving live pins", async () => {
  const { host_module: proc, intrinsic_module: intrinsic, ...forkImport } = abi.imports
  const makeRawFork = async (tag: number) =>
    compileWat(
      `retain-fork-${tag}.wat`,
      `(module
        (import "${intrinsic}" "${forkImport.suspend}" (func $suspend (param i32 i32) (result i32)))
        (import "${proc}" "${forkImport.fork_reserve}" (func $reserve (result i32)))
        (import "${proc}" "${forkImport.fork_resume}" (func $resume (result i32)))
        (memory (export "memory") 2)
        (func (export "_start")
          (if (i32.eqz (call $reserve))
            (then
              (drop (call $suspend (i32.const 1024) (i32.const ${abi.static_arena.bytes})))
              (drop (call $resume))))
          (drop (i32.const ${tag}))))`,
    )
  const raw1 = await makeRawFork(1)
  const raw2 = await makeRawFork(2)
  const prepared1 = prepare(raw1, InterruptProfile.Ordinary)
  expect(prepared1.bytes.byteLength).toBeGreaterThan(raw1.byteLength)

  const store = new MemoryAdmittedStore()
  const driver = new WafflifyCacheFixture(store)
  const limitBetween =
    raw1.byteLength + Math.floor((prepared1.bytes.byteLength - raw1.byteLength) / 2)
  expect(limitBetween).toBeGreaterThan(raw1.byteLength)
  expect(limitBetween).toBeLessThan(prepared1.bytes.byteLength)

  try {
    // 1. Limit strictly between raw input and transformed output: neither raw nor persisted loads
    //    retain the oversized transformed buffer in memory, while a live pin keeps metadata intact.
    const tightCache = new InterruptModuleCache(
      8,
      store,
      { maxRetainedBytes: limitBetween },
      { wafflify: { reservations: driver.reservations, prepare: pageWafflify } },
    )
    const mod1 = await tightCache.compile(raw1, InterruptProfile.Ordinary)
    await store.stored
    const pin1 = pinContinuationImage(mod1)
    expect(pin1).toBeDefined()
    expect(continuationPinCount(mod1)).toBe(1)
    expect(continuationImageOf(mod1)?.admittedBytes.byteLength).toBe(prepared1.bytes.byteLength)

    // Raw load did not retain mod1 -> next compile hits persisted store and creates a fresh Module.
    const mod2 = await tightCache.compile(raw1, InterruptProfile.Ordinary)
    expect(mod2).not.toBe(mod1)
    expect(store.hits).toBe(1)
    // Persisted load also charged transformed output bytes -> third compile misses cache too!
    const mod3 = await tightCache.compile(raw1, InterruptProfile.Ordinary)
    expect(mod3).not.toBe(mod2)
    expect(store.hits).toBe(2)
    // Pinned mod1 still synthesizes cleanly after non-retention / eviction.
    const companions = new CompanionModuleCache({ reservations: driver.reservations })
    try {
      const synth = await companions.prepareWhole(mod1)
      expect(synth.module).toBeInstanceOf(WebAssembly.Module)
    } finally {
      companions.dispose()
      pin1!.release()
    }
    expect(continuationPinCount(mod1)).toBe(0)

    // 2. Limit fits one transformed module but not two: second module evicts first while live pin holds.
    const oneModuleLimit = prepared1.bytes.byteLength + 128
    const evictCache = new InterruptModuleCache(
      8,
      store,
      { maxRetainedBytes: oneModuleLimit },
      { wafflify: { reservations: driver.reservations, prepare: pageWafflify } },
    )
    const kept1 = await evictCache.compile(raw1, InterruptProfile.Ordinary)
    expect(await evictCache.compile(raw1, InterruptProfile.Ordinary)).toBe(kept1)
    const livePin = pinContinuationImage(kept1)!
    await evictCache.compile(raw2, InterruptProfile.Ordinary)
    await store.stored
    // kept1 was evicted by raw2's transformed bytes, yet livePin still keeps kept1 pinned!
    expect(await evictCache.compile(raw1, InterruptProfile.Ordinary)).not.toBe(kept1)
    expect(continuationPinCount(kept1)).toBe(1)
    expect(continuationImageOf(kept1)?.admittedBytes.byteLength).toBe(prepared1.bytes.byteLength)
    livePin.release()
    expect(continuationPinCount(kept1)).toBe(0)
  } finally {
    await store.stored
    driver.reservations.dispose()
  }
})

test("late synthesis completion after SIGKILL / runtime.dispose causes no unhandled error or pin leak", async () => {
  const prepared = await buildForkGuestWat()
  const admitted = await compileInterruptibleOwned(prepared.bytes, InterruptProfile.Ordinary, {
    prepared: prepared.receipt,
  })
  runtime = createRuntime()
  await installForkProgram(runtime, "/bin/forkguest", prepared)
  const synthStarted = Promise.withResolvers<void>()
  const releaseSynth = Promise.withResolvers<void>()
  const uninstall = await installContinuationHooks(runtime, {
    companionSynthesize: async (_record, run) => {
      synthStarted.resolve()
      await releaseSynth.promise
      return run()
    },
  })
  try {
    const proc = runtime.spawn("/bin/forkguest", [], { stdin: encoder.encode("1") })
    await synthStarted.promise
    await runtime.dispose()
    releaseSynth.resolve()
    const outcome = await proc.result.then(
      () => "resolved",
      () => "rejected",
    )
    expect(outcome === "resolved" || outcome === "rejected").toBe(true)
    expect(continuationPinCount(admitted)).toBe(0)
    runtime = undefined
  } finally {
    uninstall()
  }
})

import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { resolve } from "node:path"
import {
  bytes,
  createRuntime,
  declareSharedMemoryPlatform,
  runtimeAvailability,
  RuntimeAvailabilityState,
  type Runtime,
  type RuntimeOptions,
} from "../index.js"
import {
  AUDIO_HEADER_BYTES,
  AUDIO_LIMITS,
  AUDIO_REVOCATION_BYTES,
  AudioContextStateName,
  AudioRevocationCell,
} from "../browser/audio/protocol.js"
import { GrantRevocation } from "../browser/display/protocol.js"
import type { RuntimeReservations } from "../memory/reservations.js"
import { createAudioSlot, createMediaSlot } from "../runtime/audio-media.js"
import { splitGraph } from "../tooling/runtime-size.js"
import { kernelWorkerClass } from "./fixtures/runtime-kernel-worker.js"
import { swapGlobalWorker, useGlobalWorkerRestore } from "./helpers/test-worker.js"
import {
  createFakeCodecController,
  createInProcessMediaHost,
  flushMicrotasks,
} from "./helpers/media-harness.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"

setDefaultTimeout(SUBPROCESS_TEST_MS)
useGlobalWorkerRestore(afterEach)

let runtimes: Runtime[]

beforeEach(() => {
  runtimes = []
  const KernelWorker = kernelWorkerClass({ seed: ["/app"] })
  swapGlobalWorker(KernelWorker)
})

afterEach(async () => {
  for (const runtime of runtimes) {
    await runtime.dispose().catch(() => {})
  }
})

function boundedPlatform(budgetBytes: number) {
  return declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(budgetBytes),
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: false },
  })
}

function createTestRuntime(options: RuntimeOptions = {}): Runtime {
  const runtime = createRuntime({
    workers: { fs: "https://example.test/filesystem.js", ...options.workers },
    filesystem: { storage: "memory", ...options.filesystem },
    ...options,
  })
  runtimes.push(runtime)
  return runtime
}

describe("Runtime lazy audio() and media() facades", () => {
  test("firstSpawnGzip and core/index.ts never eagerly load browser/audio or browser/media", async () => {
    const root = resolve(import.meta.dir, "..")
    const runtimeGraph = await splitGraph(["runtime.ts"], root)
    const firstSpawnChunks = runtimeGraph.flowChunks(["browser/process-broker.ts"])
    const firstSpawnModules = Array.from(firstSpawnChunks).flatMap((chunk) =>
      runtimeGraph.inputs(chunk),
    )
    expect(firstSpawnModules.filter((path) => /^browser\/(?:audio|media)\//.test(path))).toEqual([])

    const coreBuild = await Bun.build({
      entrypoints: [resolve(root, "core/index.ts")],
      target: "browser",
      format: "esm",
      metafile: true,
    })
    expect(coreBuild.success).toBe(true)
    const coreInputs = Object.keys(coreBuild.metafile?.inputs ?? {})
    expect(coreInputs.filter((path) => /browser\/(?:audio|media)\//.test(path))).toEqual([])
  })

  test("creating and disposing a runtime activates neither audio nor media and allocates 0 audio/media bytes", async () => {
    let mediaWorkerCalls = 0
    const runtime = createTestRuntime({
      sharedMemory: boundedPlatform(64 * 1024 * 1024),
      workers: {
        media: () => {
          mediaWorkerCalls++
          throw new Error("media worker must not start when unused")
        },
        audioWorklet: new URL("https://example.test/worklet.js"),
      },
    })
    expect(mediaWorkerCalls).toBe(0)
    await runtime.dispose()
    expect(mediaWorkerCalls).toBe(0)
    await expect(runtime.audio()).rejects.toThrow("Runtime is disposed")
    await expect(runtime.media()).rejects.toThrow("Runtime is disposed")
  })

  test("audio() and media() coalesce concurrent calls, hide teardown methods, and reject after dispose", async () => {
    const runtime = createTestRuntime({
      sharedMemory: boundedPlatform(64 * 1024 * 1024),
    })

    const audioP1 = runtime.audio()
    const audioP2 = runtime.audio()
    const mediaP1 = runtime.media()
    const mediaP2 = runtime.media()
    expect(audioP1).toBe(audioP2)
    expect(mediaP1).toBe(mediaP2)

    const [audio, media] = await Promise.all([audioP1, mediaP1])
    expect(await runtime.audio()).toBe(audio)
    expect(await runtime.media()).toBe(media)

    expect(Object.isFrozen(audio)).toBe(true)
    expect(Object.isFrozen(media)).toBe(true)
    expect("dispose" in audio).toBe(false)
    expect("suspend" in audio).toBe(false)
    expect("retained" in audio).toBe(false)
    expect("dispose" in media).toBe(false)
    expect("suspend" in media).toBe(false)
    expect("retained" in media).toBe(false)

    expect(audio.state).toBe(AudioContextStateName.UNINITIALIZED)
    expect(media.workerStarted).toBe(false)

    await runtime.dispose()

    expect(() => audio.grant({ playback: true })).toThrow("Runtime is disposed")
    expect(() => audio.createAudioSession({ playback: true })).toThrow("Runtime is disposed")
    await expect(audio.resume()).rejects.toThrow("Runtime is disposed")
    expect(() => media.grant()).toThrow("Runtime is disposed")
    expect(() => media.createMediaSession()).toThrow("Runtime is disposed")
    await expect(runtime.audio()).rejects.toThrow("Runtime is disposed")
    await expect(runtime.media()).rejects.toThrow("Runtime is disposed")
  })

  test("runtime.dispose() synchronously suspends audio/media grants, disposes cleanly, and returns charges to 0 B on proven teardown", async () => {
    const codecs = createFakeCodecController()
    const host = createInProcessMediaHost({ env: codecs.env, bounded: true })
    let workerCreations = 0
    const runtime = createTestRuntime({
      sharedMemory: boundedPlatform(64 * 1024 * 1024),
      workers: {
        media: () => {
          workerCreations++
          return host.workerFactory() as unknown as Worker
        },
        audioWorklet: new URL("https://example.test/worklet.js"),
      },
    })

    const baselineBytes = runtime.sharedMemory.snapshot().reservedBytes
    const audio = await runtime.audio()
    const media = await runtime.media()
    expect(runtime.sharedMemory.snapshot().reservedBytes).toBe(baselineBytes)
    expect(workerCreations).toBe(0)

    const audioGrant = audio.grant({ playback: true, slotBytes: 16 * 1024 })
    const expectedAudioBytes = AUDIO_REVOCATION_BYTES + AUDIO_HEADER_BYTES + 16 * 1024
    expect(runtime.sharedMemory.snapshot().reservedBytes).toBe(baselineBytes + expectedAudioBytes)

    const mediaGrant = media.grant({
      allowSmallTestArena: true,
      uploadArenaBytes: 65536,
      downloadArenaBytes: 65536,
    })
    const expectedMediaBytes =
      runtime.sharedMemory.snapshot().reservedBytes - (baselineBytes + expectedAudioBytes)
    expect(expectedMediaBytes).toBeGreaterThan(0)
    expect(workerCreations).toBe(0)

    // Opening the media connection lazily invokes the configured workers.media factory.
    mediaGrant.connection.port.postMessage({ type: "open", id: mediaGrant.connection.shared.id })
    await flushMicrotasks(6)
    expect(workerCreations).toBe(1)
    expect(media.workerStarted).toBe(true)

    const audioRevocation = new Int32Array(audioGrant.connection.revocation, 0, 16)
    const mediaRevocation = new Int32Array(mediaGrant.connection.revocation, 0, 16)
    expect(Atomics.load(audioRevocation, AudioRevocationCell.FLAG)).toBe(AudioRevocationCell.LIVE)
    expect(Atomics.load(mediaRevocation, GrantRevocation.flag)).toBe(0)

    // Trigger dispose: synchronous suspension must mark both grants revoked immediately.
    const disposing = runtime.dispose()
    expect(Atomics.load(audioRevocation, AudioRevocationCell.FLAG)).toBe(
      AudioRevocationCell.REVOKED,
    )
    expect(Atomics.load(mediaRevocation, GrantRevocation.flag)).toBe(GrantRevocation.revoked)

    await disposing
    expect(host.terminatedCount()).toBe(1)
    expect(audio.state).toBe(AudioContextStateName.CLOSED)

    // Proven guest settlement releases all audio & media charges cleanly with 0 B debt.
    const beforeSettle = runtime.sharedMemory.snapshot().reservedBytes
    audioGrant.settleCharges({ everPosted: true, guestProven: true })
    mediaGrant.settleGuestStop({ guestProven: true, everPosted: true, exposed: false })
    expect(runtime.sharedMemory.snapshot().reservedBytes).toBe(
      beforeSettle - expectedAudioBytes - expectedMediaBytes,
    )
    expect(runtime.sharedMemory.snapshot().debtBytes).toBe(0)
    expect(runtimeAvailability().state).toBe(RuntimeAvailabilityState.Free)
  })

  test("audio and media default grant sizes match documented budgets and settle to 0 B before runtime.dispose()", async () => {
    const runtime = createTestRuntime({
      sharedMemory: boundedPlatform(64 * 1024 * 1024),
    })
    const baselineBytes = runtime.sharedMemory.snapshot().reservedBytes
    const audio = await runtime.audio()
    const media = await runtime.media()

    const audioGrant = audio.grant({ playback: true })
    const expectedAudioBytes =
      AUDIO_REVOCATION_BYTES + AUDIO_HEADER_BYTES + AUDIO_LIMITS.defaultSlotBytes
    expect(runtime.sharedMemory.snapshot().reservedBytes).toBe(baselineBytes + expectedAudioBytes)

    const mediaGrant = media.grant()
    const afterBoth = runtime.sharedMemory.snapshot().reservedBytes
    expect(afterBoth).toBeGreaterThan(baselineBytes + expectedAudioBytes)

    audioGrant.dispose()
    mediaGrant.dispose()
    await Promise.all([audioGrant.retired(), mediaGrant.retired()])
    audioGrant.settleCharges({ everPosted: true, guestProven: true })
    mediaGrant.settleGuestStop({ guestProven: true, everPosted: true, exposed: false })
    expect(runtime.sharedMemory.snapshot().reservedBytes).toBe(baselineBytes)
    expect(runtime.sharedMemory.snapshot().debtBytes).toBe(0)

    await runtime.dispose()
    expect(runtime.sharedMemory.snapshot().reservedBytes).toBeLessThanOrEqual(baselineBytes)
    expect(runtime.sharedMemory.snapshot().debtBytes).toBe(0)
  })

  test("unproven media Worker crash propagates retained failure from runtime.dispose() and keeps debt charged", async () => {
    // Run in an isolated child process because a retained runtime holds the global page guard by design.
    const runtimeEntry = new URL("../index.js", import.meta.url).href
    const kernelFixture = new URL("./fixtures/runtime-kernel-worker.js", import.meta.url).href
    const mediaHarness = new URL("./helpers/media-harness.js", import.meta.url).href
    const script = `
      import { bytes, createRuntime, declareSharedMemoryPlatform, runtimeAvailability, RuntimeAvailabilityState } from ${JSON.stringify(runtimeEntry)};
      import { kernelWorkerClass } from ${JSON.stringify(kernelFixture)};
      import { createFakeCodecController, createInProcessMediaHost, flushMicrotasks } from ${JSON.stringify(mediaHarness)};

      globalThis.Worker = kernelWorkerClass({ seed: ["/app"] });
      const codecs = createFakeCodecController();
      const host = createInProcessMediaHost({ env: codecs.env, bounded: true });
      const platform = declareSharedMemoryPlatform({
        kind: "bounded",
        budgetBytes: bytes(64 * 1024 * 1024),
        counts: { fixedBuffer: true, sharedMemory: true, privateMemory: false },
      });
      const runtime = createRuntime({
        sharedMemory: platform,
        filesystem: { storage: "memory" },
        workers: {
          fs: "https://example.test/filesystem.js",
          media: () => host.workerFactory(),
        },
      });
      const media = await runtime.media();
      const grant = media.grant({
        allowSmallTestArena: true,
        uploadArenaBytes: 65536,
        downloadArenaBytes: 65536,
      });
      grant.connection.port.postMessage({ type: "open", id: grant.connection.shared.id });
      await flushMicrotasks(6);

      // Crash the media Worker while holding an active reader fence.
      host.simulateCrashHoldingReader();
      await grant.retired();

      let disposeError = "";
      try {
        await runtime.dispose();
      } catch (error) {
        disposeError = error instanceof Error ? error.message : String(error);
      }

      const snap = runtime.sharedMemory.snapshot();
      const avail = runtimeAvailability();
      console.log(JSON.stringify({
        serviceProven: grant.serviceProven(),
        disposeError,
        debtBytes: snap.debtBytes,
        unavailable: avail.state === RuntimeAvailabilityState.Unavailable,
      }));
    `
    const child = Bun.spawnSync([process.execPath, "--eval", script], { stderr: "pipe" })
    expect(child.stderr.toString()).toBe("")
    expect(child.exitCode).toBe(0)
    const report = JSON.parse(child.stdout.toString()) as {
      serviceProven: boolean
      disposeError: string
      debtBytes: number
      unavailable: boolean
    }
    expect(report.serviceProven).toBe(false)
    expect(report.disposeError).toMatch(/Media/i)
    expect(report.debtBytes).toBeGreaterThan(0)
    expect(report.unavailable).toBe(true)
  })

  test("failed audio/media slot activation resets cached promise when runtime stays live", async () => {
    let audioAttempts = 0
    let mediaAttempts = 0
    const audioSlot = createAudioSlot({
      reservations: undefined as unknown as RuntimeReservations,
      workletUrl: undefined,
      isDisposed: () => false,
      assertLive: () => {},
      attachOwned: () => {},
      loadOwner: async () => {
        audioAttempts++
        if (audioAttempts === 1) throw new Error("transient audio load failure")
        return import("../browser/audio/owner.js")
      },
    })
    const mediaSlot = createMediaSlot({
      reservations: undefined as unknown as RuntimeReservations,
      bounded: false,
      worker: undefined,
      isDisposed: () => false,
      assertLive: () => {},
      attachOwned: () => {},
      loadOwner: async () => {
        mediaAttempts++
        if (mediaAttempts === 1) throw new Error("transient media load failure")
        return import("../browser/media/owner.js")
      },
    })

    await expect(audioSlot.activate()).rejects.toThrow("transient audio load failure")
    await expect(mediaSlot.activate()).rejects.toThrow("transient media load failure")

    const audio = await audioSlot.activate()
    const media = await mediaSlot.activate()
    expect(audioAttempts).toBe(2)
    expect(mediaAttempts).toBe(2)
    expect(audio.state).toBe(AudioContextStateName.UNINITIALIZED)
    expect(media.workerStarted).toBe(false)

    const failures: unknown[] = []
    await audioSlot.retire(async (op) => {
      await op()
    }, failures)
    await mediaSlot.retire(async (op) => {
      await op()
    }, failures)
    expect(failures).toEqual([])
  })
})

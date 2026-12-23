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
import { createRuntimeWith, type RuntimeOwnerLoaders } from "../runtime.js"
import {
  AUDIO_HEADER_BYTES,
  AUDIO_REVOCATION_BYTES,
  AudioContextStateName,
  AudioRevocationCell,
} from "../browser/audio/protocol.js"
import { GrantRevocation } from "../browser/display/protocol.js"
import { claimAudioGrant } from "../browser/audio/owner.js"
import { claimMediaGrant } from "../browser/media/owner.js"
import { spawnSync } from "node:child_process"
import { splitGraph } from "../tooling/runtime-size.js"
import { collectGarbage } from "./collect-garbage.js"
import { kernelWorkerClass } from "./fixtures/runtime-kernel-worker.js"
import { swapGlobalWorker, useGlobalWorkerRestore } from "./helpers/test-worker.js"
import {
  createFakeCodecController,
  createInProcessMediaHost,
  flushMicrotasks,
} from "./helpers/media-harness.js"
import { CHILD_LIMIT_MS, SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"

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

function assertNoRawLedgerControls(grant: object): void {
  for (const hidden of [
    "connection",
    "attachThread",
    "charges",
    "exposeCharges",
    "settleCharges",
    "settleGuestStop",
  ]) {
    expect(Reflect.has(grant, hidden), `public grant must not expose ${hidden}`).toBe(false)
  }
}

function withLoaders(loaders: RuntimeOwnerLoaders): Runtime {
  const runtime = createRuntimeWith({ filesystem: { storage: "memory" } }, undefined, loaders)
  runtimes.push(runtime)
  return runtime
}

// The page ledger spans runtimes. Start with a fresh page for exact byte and permanent debt checks.
function runIsolated(scenario: string) {
  const path = resolve(import.meta.dir, "fixtures/runtime-grants.ts")
  const child = spawnSync(process.execPath, [path, scenario], {
    encoding: "utf8",
    timeout: CHILD_LIMIT_MS,
  })
  expect(child.error).toBeUndefined()
  expect(child.stderr).toBe("")
  expect(child.status).toBe(0)
}

test.each(["audioWorklet", "media"] as const)(
  "a throwing workers.%s getter leaves the page free before filesystem startup",
  async (option) => {
    let starts = 0
    let stops = 0
    const Kernel = kernelWorkerClass({ onStart: () => starts++, onStop: () => stops++ })
    const failure = new Error("Worker option unavailable")
    const workers = {
      fs: () => new Kernel() as unknown as Worker,
      get [option](): never {
        throw failure
      },
    }
    expect(() => createRuntime({ filesystem: { storage: "memory" }, workers })).toThrow(failure)
    expect(starts).toBe(0)
    expect(stops).toBe(starts)
    expect(runtimeAvailability().state).toBe(RuntimeAvailabilityState.Free)
    await createTestRuntime().filesystem.ready()
  },
)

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

  test("creating and disposing a runtime never requests the audio or media owner modules", async () => {
    let calls = 0
    const unexpectedLoad = async () => {
      calls++
      throw new Error("unused owner loaded")
    }
    const runtime = withLoaders({ loadAudio: unexpectedLoad, loadMedia: unexpectedLoad })
    expect(calls).toBe(0)
    await runtime.dispose()
    expect(calls).toBe(0)
    await expect(runtime.audio()).rejects.toThrow("Runtime is disposed")
    await expect(runtime.media()).rejects.toThrow("Runtime is disposed")
  })

  test("audio() and media() coalesce concurrent calls, hide teardown and ledger controls, and reject after dispose", async () => {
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
    for (const hidden of ["dispose", "suspend", "retained"]) {
      expect(Reflect.has(audio, hidden)).toBe(false)
      expect(Reflect.has(media, hidden)).toBe(false)
    }

    const directAudioGrant = audio.grant({ playback: true, slotBytes: 16 * 1024 })
    const audioSession = audio.createAudioSession({ playback: true, slotBytes: 16 * 1024 })
    const sessionAudioGrant = audioSession.mintGrant(1)
    const directMediaGrant = media.grant()
    const mediaSession = media.createMediaSession()
    const sessionMediaGrant = mediaSession.grant()

    for (const grant of [
      directAudioGrant,
      sessionAudioGrant,
      directMediaGrant,
      sessionMediaGrant,
    ]) {
      expect(Object.isFrozen(grant)).toBe(true)
      assertNoRawLedgerControls(grant)
    }

    expect(audio.state).toBe(AudioContextStateName.UNINITIALIZED)
    expect(media.workerStarted).toBe(false)

    audioSession.dispose()
    mediaSession.dispose()
    directAudioGrant.dispose()
    directMediaGrant.dispose()
    await Promise.all([
      directAudioGrant.retired(),
      sessionAudioGrant.retired(),
      directMediaGrant.retired(),
      sessionMediaGrant.retired(),
    ])
    expect(() => claimAudioGrant(directAudioGrant)).toThrow("already claimed or retired")
    expect(() => claimMediaGrant(sessionMediaGrant)).toThrow("already claimed or retired")

    await runtime.dispose()

    expect(() => audio.grant({ playback: true })).toThrow("Runtime is disposed")
    expect(() => audio.createAudioSession({ playback: true })).toThrow("Runtime is disposed")
    await expect(audio.resume()).rejects.toThrow("Runtime is disposed")
    expect(() => media.grant()).toThrow("Runtime is disposed")
    expect(() => media.createMediaSession()).toThrow("Runtime is disposed")
    await expect(runtime.audio()).rejects.toThrow("Runtime is disposed")
    await expect(runtime.media()).rejects.toThrow("Runtime is disposed")
  })

  test("runtime.dispose() synchronously suspends audio/media grants, terminates media worker, and keeps claimed grants charged until private settlement", async () => {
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

    const runLiveAndDispose = async (): Promise<void> => {
      const handle = audio.grant({ playback: true, slotBytes: 16 * 1024 })
      const audioGrant = claimAudioGrant(handle)
      expect(() => claimAudioGrant(handle)).toThrow("already claimed or retired")
      const expectedAudioBytes = AUDIO_REVOCATION_BYTES + AUDIO_HEADER_BYTES + 16 * 1024
      expect(runtime.sharedMemory.snapshot().reservedBytes).toBe(baselineBytes + expectedAudioBytes)

      const mediaGrant = claimMediaGrant(media.grant())
      expect(workerCreations).toBe(0)

      mediaGrant.connection.port.postMessage({ type: "open", id: mediaGrant.connection.shared.id })
      await flushMicrotasks(6)
      expect(workerCreations).toBe(1)
      expect(media.workerStarted).toBe(true)

      const audioRevocation = new Int32Array(audioGrant.connection.revocation, 0, 16)
      const mediaRevocation = new Int32Array(mediaGrant.connection.revocation, 0, 16)
      expect(Atomics.load(audioRevocation, AudioRevocationCell.FLAG)).toBe(AudioRevocationCell.LIVE)
      expect(Atomics.load(mediaRevocation, GrantRevocation.flag)).toBe(0)

      // Trigger dispose: synchronous suspension marks both grants revoked immediately.
      const disposing = runtime.dispose()
      expect(Atomics.load(audioRevocation, AudioRevocationCell.FLAG)).toBe(
        AudioRevocationCell.REVOKED,
      )
      expect(Atomics.load(mediaRevocation, GrantRevocation.flag)).toBe(GrantRevocation.revoked)

      await disposing
      expect(host.terminatedCount()).toBe(1)
      expect(audio.state).toBe(AudioContextStateName.CLOSED)
      expect(mediaGrant.charges.every((charge) => charge.charged)).toBe(true)
      audioGrant.settleCharges({ everPosted: false, guestProven: true })
      mediaGrant.settleGuestStop({ everPosted: true, guestProven: true, exposed: false })
      // The custom service saw these buffers. Their finalization receipts end the charges.
      expect(mediaGrant.charges.every((charge) => charge.charged && !charge.deferred)).toBe(true)
      audioGrant.connection.port.close()
      mediaGrant.connection.port.close()
    }

    await runLiveAndDispose()
    expect(runtimeAvailability().state).toBe(RuntimeAvailabilityState.Free)

    const settled = await collectGarbage(
      () => runtime.sharedMemory.snapshot().reservedBytes <= baselineBytes,
    )
    expect(settled).toBe(true)
    expect(runtime.sharedMemory.snapshot().debtBytes).toBe(0)
  })

  test("direct and session grants retire without a claimant, leaving no inherited bytes", () => {
    runIsolated("unused")
  })

  test("a Worker clone stays charged through service retirement until private exit settlement", () => {
    runIsolated("posted")
  })

  test("a crashed media Worker leaves permanent debt and blocks runtime replacement", () => {
    runIsolated("crash")
  })

  test("failed dynamic import for audio/media during runtime.dispose() never locks the page and allows successor runtime", async () => {
    for (const service of ["audio", "media"] as const) {
      const load = Promise.withResolvers<never>()
      const runtime = withLoaders({ loadAudio: () => load.promise, loadMedia: () => load.promise })
      const activation = runtime[service]()
      const disposing = runtime.dispose()
      const failure = new Error(`simulated ${service} import failure`)
      load.reject(failure)
      await expect(activation).rejects.toBe(failure)
      await disposing
      await runtime.dispose()
      expect(runtimeAvailability().state).toBe(RuntimeAvailabilityState.Free)

      const successor = createTestRuntime()
      expect(successor.disposed).toBe(false)
      await successor.dispose()
    }
  })

  test("a display that fails to load once loads again, and its failure does not fail disposal", async () => {
    const failure = new TypeError("fetch failed")
    let loads = 0
    const loadDisplay = async () => {
      if (++loads === 1) throw failure
      return import("../browser/display/owner.js")
    }
    const runtime = withLoaders({ loadDisplay })
    await expect(runtime.display()).rejects.toBe(failure)
    expect(await runtime.display()).toBeDefined()
    expect(loads).toBe(2)
    await runtime.dispose()

    const failed = withLoaders({ loadDisplay: () => Promise.reject(failure) })
    await expect(failed.display()).rejects.toBe(failure)
    await failed.dispose()
    expect(runtimeAvailability().state).toBe(RuntimeAvailabilityState.Free)
  })

  test("a display asked for again while its failure settles shares it, and loads once more after", async () => {
    const failure = new TypeError("fetch failed")
    const loads: PromiseWithResolvers<typeof import("../browser/display/owner.js")>[] = []
    const runtime = withLoaders({
      loadDisplay: () => {
        const load = Promise.withResolvers<typeof import("../browser/display/owner.js")>()
        loads.push(load)
        return load.promise
      },
    })
    const first = runtime.display()
    loads[0]!.reject(failure)
    await Promise.resolve()
    expect(runtime.display()).toBe(first)
    expect(loads).toHaveLength(1)
    await expect(first).rejects.toBe(failure)

    const retried = runtime.display()
    expect(loads).toHaveLength(2)
    loads[1]!.resolve(await import("../browser/display/owner.js"))
    expect(await retried).toBeDefined()
    await runtime.dispose()
  })

  test("delayed successful dynamic import resolving after runtime.dispose() starts leaks no owner and allows successor runtime", async () => {
    let audioOwnerConstructed = 0
    let mediaOwnerConstructed = 0
    const audioLoad = Promise.withResolvers<typeof import("../browser/audio/owner.js")>()
    const mediaLoad = Promise.withResolvers<typeof import("../browser/media/owner.js")>()
    const runtime = withLoaders({
      loadAudio: () => audioLoad.promise,
      loadMedia: () => mediaLoad.promise,
    })
    const outcomes = Promise.allSettled([runtime.audio(), runtime.media()])
    await runtime.dispose()
    const successor = createTestRuntime()
    const [realAudio, realMedia] = await Promise.all([
      import("../browser/audio/owner.js"),
      import("../browser/media/owner.js"),
    ])
    audioLoad.resolve({
      ...realAudio,
      createAudioOwner: (...args) => {
        audioOwnerConstructed++
        return realAudio.createAudioOwner(...args)
      },
    })
    mediaLoad.resolve({
      ...realMedia,
      createMediaOwner: (...args) => {
        mediaOwnerConstructed++
        return realMedia.createMediaOwner(...args)
      },
    })

    for (const outcome of await outcomes) {
      expect(outcome.status).toBe("rejected")
      if (outcome.status === "rejected") expect(outcome.reason.message).toBe("Runtime is disposed")
    }
    expect(audioOwnerConstructed).toBe(0)
    expect(mediaOwnerConstructed).toBe(0)
    expect(successor.disposed).toBe(false)
    await successor.dispose()
  })

  test("failed activations retry while the runtime stays live", async () => {
    let audioAttempts = 0
    let mediaAttempts = 0
    const runtime = withLoaders({
      loadAudio: async () => {
        if (++audioAttempts === 1) throw new Error("transient audio load failure")
        return import("../browser/audio/owner.js")
      },
      loadMedia: async () => {
        if (++mediaAttempts === 1) throw new Error("transient media load failure")
        return import("../browser/media/owner.js")
      },
    })
    await expect(runtime.audio()).rejects.toThrow("transient audio load failure")
    await expect(runtime.media()).rejects.toThrow("transient media load failure")
    expect((await runtime.audio()).state).toBe(AudioContextStateName.UNINITIALIZED)
    expect((await runtime.media()).workerStarted).toBe(false)
    expect(audioAttempts).toBe(2)
    expect(mediaAttempts).toBe(2)
    await runtime.dispose()
  })
})

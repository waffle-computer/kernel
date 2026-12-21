import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { EINTR, EINVAL, EMFILE, ENODEV } from "../core/control/errno.js"
import * as audioOwner from "../browser/audio/owner.js"
import {
  AUDIO_LIMITS,
  AudioDirection,
  AudioOpenStatus,
  type AudioGrantOptions,
} from "../browser/audio/protocol.js"
import { MediaServiceMessageType } from "../browser/media/protocol.js"
import type { MediaServiceRequest } from "../browser/media/service.js"
import { DispatchFlags, RuntimeSignalMode } from "../core/control/signal-restart.js"
import {
  SharedMemoryAdmissionError,
  type BufferCharge,
  type RuntimeReservations,
} from "../memory/reservations.js"
import type { HardwareOwnerLoaders } from "../runtime/audio-media.js"
import { Signal } from "../proc/types.js"
import {
  createRuntimeWith,
  type AudioGrant,
  type AudioSession,
  type Runtime,
  type SpawnCommandOptions,
} from "../runtime.js"
import { rejection } from "./fixtures/catalog-mount-harness.js"
import { hardwareGuest, hardwareImports, playbackGuest } from "./fixtures/hardware-guest.js"
import { compileWat } from "./fixtures/preview1-runtime.js"
import {
  createFakeAudioHarness,
  openSlotThroughPort,
  waitUntil,
  type FakeAudioHarness,
} from "./helpers/audio-harness.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.js"

setDefaultTimeout(SUBPROCESS_TEST_MS)
let active: Runtime | undefined
afterEach(async () => {
  const runtime = active
  active = undefined
  await runtime?.dispose()
})

const mediaWorker = new URL("../browser/media/service-worker.ts", import.meta.url)

async function setup(
  media: string | URL | (() => Worker) = mediaWorker,
  loaders: HardwareOwnerLoaders = {},
) {
  const options = {
    filesystem: { storage: "memory" },
    workers: {
      fs: new URL("../browser/fs-worker.ts", import.meta.url),
      processOwner: new URL("../browser/process-owner-worker.ts", import.meta.url),
      preview1: new URL("../browser/preview1-worker.ts", import.meta.url),
      media,
    },
  } as const
  const runtime = createRuntimeWith(options, undefined, loaders)
  active = runtime
  const grants: AudioGrant[] = []
  const audio = (await runtime.audio()).createAudioSession({ playback: true }, (grant) => {
    grants.push(grant)
  })
  const codecs = await runtime.media()
  const session = codecs.createMediaSession()
  const install = async (name: string, bytes: Promise<Uint8Array>) =>
    runtime.filesystem.writeFile(name, await bytes, { mode: 0o755 })
  return { runtime, grants, codecs, install, sessions: { audio, media: session } }
}

// Zero channels reaches argument validation only with an audio grant and needs no sound device.
function checkDevices(audio: number, media: number) {
  return `
    (if (i32.ne (call $audio (i32.const 0) (i32.const 32)) (i32.const ${audio})) (then unreachable))
    (if (i32.ne (call $media (i32.const 0) (i32.const 64)) (i32.const ${media})) (then unreachable))`
}

const granted = checkDevices(-EINVAL, 0)
const expectAbsent = checkDevices(-ENODEV, -ENODEV)
const closeMedia = "(if (call $close (i32.load (i32.const 64))) (then unreachable))"

function launcher(replace: boolean) {
  const request = JSON.stringify({
    executable: "/child",
    argv: ["/child"],
    cwd: "/",
    env: {},
    fds: [],
    ...(replace ? {} : { job: -1 }),
  })
  const args = `(i32.const 512) (i32.const ${request.length})`
  const spawn = `(if (call $wait (call $job (call $spawn ${args})) (i32.const 0) (i32.const 256)) (then unreachable))`
  return compileWat(
    "launcher.wat",
    `(module
    ${replace ? hardwareImports : ""}
    (import "runtime_fs" "cwd_route" (func (result i32)))
    (import "runtime_proc" "spawn" (func $spawn (param i32 i32) (result i32)))
    (import "runtime_proc" "job_of" (func $job (param i32) (result i32)))
    (import "runtime_proc" "wait_job" (func $wait (param i32 i32 i32) (result i32)))
    (import "runtime_proc" "exec" (func $exec (param i32 i32) (result i32)))
    (memory (export "memory") 1 1)
    (data (i32.const 512) "${request.replaceAll('"', "\\22")}")
    (func (export "_start") ${replace ? `${granted} (drop (call $exec ${args})) unreachable` : spawn}))`,
  )
}

test.each([false, true])(
  "without sessions both devices are absent, threaded=%p",
  async (threaded) => {
    const { runtime, install, codecs } = await setup()
    await install("/absent", hardwareGuest(expectAbsent, "", threaded))
    const result = await runtime.spawn("/absent", []).result
    expect(result.exit).toMatchObject({ kind: "exited", code: 0 })
    expect(codecs.workerStarted).toBe(false)
  },
)

test.each([false, true])(
  "a selected image can use both services, threaded=%p",
  async (threaded) => {
    const { runtime, install, grants, sessions, codecs } = await setup()
    await install("/selected", hardwareGuest(granted, closeMedia, threaded))
    const result = await runtime.spawn("/selected", [], sessions).result
    expect(result.exit).toMatchObject({ kind: "exited", code: 0 })
    expect(grants).toHaveLength(1)
    await grants[0]!.retired()
    expect(codecs.workerStarted).toBe(true)
    expect(runtime.sharedMemory.snapshot().debtBytes).toBe(0)
  },
)

test("selecting one service leaves the other absent on the same image", async () => {
  const { runtime, install, grants, sessions, codecs } = await setup()
  await install("/audio", hardwareGuest(checkDevices(-EINVAL, -ENODEV), ""))
  await install("/media", hardwareGuest(checkDevices(-ENODEV, 0), closeMedia))
  const first = await runtime.spawn("/audio", [], { audio: sessions.audio }).result
  expect(first.exit).toMatchObject({ code: 0 })
  expect(grants).toHaveLength(1)
  expect(codecs.workerStarted).toBe(false)
  const second = await runtime.spawn("/media", [], { media: sessions.media }).result
  expect(second.exit).toMatchObject({ code: 0 })
  expect(codecs.workerStarted).toBe(true)
  expect(grants).toHaveLength(1)
})

test("a PTY command passes both selections to a child without granting the parent or next command", async () => {
  const { runtime, install, sessions, grants, codecs } = await setup()
  await install("/shell", launcher(false))
  await install("/child", hardwareGuest(granted, closeMedia))
  await install("/next", hardwareGuest(expectAbsent, ""))
  const terminal = runtime.openTerminal()
  try {
    const result = await runtime.spawn("/shell", [], { ...sessions, terminal }).result
    expect(result.exit).toMatchObject({ code: 0 })
    expect(grants).toHaveLength(1)
    expect(codecs.workerStarted).toBe(true)
    const next = await runtime.spawn("/next", [], { terminal }).result
    expect(next.exit).toMatchObject({ code: 0 })
    expect(grants).toHaveLength(1)
  } finally {
    await terminal.close()
  }
})

test("exec grants a fresh pair and retires both images", async () => {
  const { runtime, install, sessions, grants } = await setup()
  await install("/exec", launcher(true))
  await install("/child", hardwareGuest(granted, closeMedia))
  const result = await runtime.spawn("/exec", [], sessions).result
  expect(result.exit).toMatchObject({ code: 0 })
  expect(grants).toHaveLength(2)
  expect(grants[0]!.id).not.toBe(grants[1]!.id)
  await Promise.all(grants.map((grant) => grant.retired()))
  expect(runtime.sharedMemory.snapshot().debtBytes).toBe(0)
})

test("disposed sessions cannot launch another image", async () => {
  const { runtime, sessions, install, grants, codecs } = await setup()
  await install("/stale", hardwareGuest(expectAbsent, ""))
  sessions.media.dispose()
  const error = await rejection(runtime.spawn("/stale", [], sessions).result)
  expect(error).toEqual(new TypeError("Foreign or disposed hardware session"))
  expect(grants).toHaveLength(0)
  expect(codecs.workerStarted).toBe(false)
})

test("SIGKILL during a media wait retires this image and leaves the sessions reusable", async () => {
  const { runtime, sessions, install, grants } = await setup()
  const waiting = compileWat(
    "wait.wat",
    `(module
    ${hardwareImports}
    (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
    (import "runtime_media" "completions" (func $wait (param i32 i32 i32 i64 i32) (result i32)))
    (memory (export "memory") 1 1)
    (func (export "_start")
      ${granted}
      (i32.store (i32.const 128) (i32.const 64))
      (i32.store (i32.const 132) (i32.const 4))
      (if (call $write (i32.const 1) (i32.const 128) (i32.const 1) (i32.const 136)) (then unreachable))
      (loop $pending
        (drop (call $wait (i32.load (i32.const 64)) (i32.const 512) (i32.const 512) (i64.const -1) (i32.const 140)))
        (br $pending))))`,
  )
  await install("/waiting", waiting)
  const opened = Promise.withResolvers<void>()
  const command = runtime.spawn("/waiting", [], {
    ...sessions,
    stdout: {
      onChunk: () => {
        opened.resolve()
      },
    },
  })
  await Promise.race([
    opened.promise,
    command.result.then((result) => {
      throw new Error(`Exited before wait: ${JSON.stringify(result.exit)}`)
    }),
  ])
  await command.kill()
  expect((await command.result).exit).toMatchObject({ kind: "signaled" })
  await grants[0]!.retired()
  await install("/again", hardwareGuest(granted, closeMedia))
  expect((await runtime.spawn("/again", [], sessions).result).exit).toMatchObject({ code: 0 })
  expect(grants).toHaveLength(2)
  expect(runtime.sharedMemory.snapshot().debtBytes).toBe(0)
})

test("a lookalike session cannot supply its own grant factory", async () => {
  const { runtime, install, sessions, grants } = await setup()
  await install("/fake", hardwareGuest(expectAbsent, ""))
  let calls = 0
  const fake = {
    ...sessions.audio,
    mintGrant(id: number) {
      calls++
      return sessions.audio.mintGrant(id)
    },
  }
  const error = await rejection(runtime.spawn("/fake", [], { audio: fake }).result)
  expect(error).toEqual(new TypeError("Foreign or disposed hardware session"))
  expect(calls).toBe(0)
  expect(grants).toHaveLength(0)
})

test("a throwing audio callback retires the unclaimed grant and releases its slots", async () => {
  const { runtime } = await setup()
  const before = runtime.sharedMemory.snapshot().reservedBytes
  const failure = new Error("declined playback")
  let rejected: AudioGrant | undefined
  const session = (await runtime.audio()).createAudioSession({ playback: true }, (grant) => {
    rejected = grant
    throw failure
  })
  expect(() => session.mintGrant(1)).toThrow(failure)
  expect(rejected).toBeDefined()
  await rejected!.retired()
  expect(runtime.sharedMemory.snapshot().reservedBytes).toBeLessThanOrEqual(before)
})

/** Zero channels proves the grant without a sound device. The image then holds it until released. */
const holdingGuest = () => playbackGuest({ channels: 0, status: -EINVAL, hold: true })

function startHolder(runtime: Runtime, audio: AudioSession) {
  const ready = Promise.withResolvers<void>()
  let release!: () => void
  const stdin = new ReadableStream<Uint8Array>({
    start(controller) {
      release = () => controller.close()
    },
  })
  const command = runtime.spawn("/holding", [], {
    audio,
    stdin,
    stdout: {
      onChunk: () => {
        ready.resolve()
      },
    },
  })
  const started = Promise.race([
    ready.promise.then(() => true),
    command.result.then(
      () => false,
      () => false,
    ),
  ])
  return { command, started, release }
}

test("more processes than the runtime has capture streams can start", async () => {
  const { runtime, install } = await setup()
  await install("/holding", holdingGuest())
  const audio = (await runtime.audio()).createAudioSession({ playback: true, capture: true })
  const holders = Array.from({ length: AUDIO_LIMITS.maxCaptureStreamsRuntime + 1 }, () =>
    startHolder(runtime, audio),
  )
  expect(await Promise.all(holders.map(({ started }) => started))).toEqual(holders.map(() => true))
  for (const { release } of holders) release()
  for (const { command } of holders)
    expect((await command.result).exit).toMatchObject({ kind: "exited", code: 0 })
  expect(runtime.sharedMemory.snapshot().debtBytes).toBe(0)
})

test("an image whose audio buffers are refused fails to start and returns the ones it got", async () => {
  const charges: BufferCharge[] = []
  let left = 0
  const refusing = (reservations: RuntimeReservations): RuntimeReservations => ({
    ...reservations,
    buffer(label, shape) {
      if (left-- > 0) return reservations.buffer(label, shape)
      const cause = new RangeError("no shared memory")
      throw new SharedMemoryAdmissionError({ kind: "platform", label, cause })
    },
    charge(label, buffer) {
      const charge = reservations.charge(label, buffer)
      if (charge) charges.push(charge)
      return charge
    },
  })
  const { runtime, install, sessions } = await setup(mediaWorker, {
    loadAudio: async () => ({
      ...audioOwner,
      createAudioOwner: (options) =>
        audioOwner.createAudioOwner({ ...options, reservations: refusing(options!.reservations!) }),
    }),
  })
  await install("/granted", playbackGuest({ channels: 0, status: -EINVAL }))
  const audio = (await runtime.audio()).createAudioSession({ playback: true, capture: true })
  // The revocation cell and the playback stream fit. The capture stream does not.
  left = 2
  const refused = await runtime.spawn("/granted", [], { audio }).result
  expect(refused.exit).toMatchObject({ kind: "start-failed", error: "ENOMEM" })
  expect(charges.map(({ charged }) => charged)).toEqual([false, false])
  left = Infinity
  const next = await runtime.spawn("/granted", [], { audio: sessions.audio }).result
  expect(next.exit).toMatchObject({ kind: "exited", code: 0 })
  expect(runtime.sharedMemory.snapshot().debtBytes).toBe(0)
})

/**
 * Opens with the usual EINTR loop, then checks that the opened stream or connection uses up the
 * limit. Media ignores the audio request at address 0.
 */
function retryingGuest(service: "runtime_media" | "runtime_audio", direction = 0) {
  return compileWat(
    "retrying.wat",
    `(module
    (import "${service}" "open" (func $open (param i32 i32) (result i32)))
    (import "${service}" "close" (func $close (param i32) (result i32)))
    (import "runtime_proc" "signal" (func $signal (param i32 i32) (result i32)))
    (import "runtime_proc" "claim_signal" (func $claim (param i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
    (memory (export "memory") 1 1)
    (func (export "__waffle_signal_dispatch") (result i32)
      (if (i32.ne (call $claim (i32.const 256)) (i32.const ${Signal.SIGUSR1}))
        (then (return (i32.const ${DispatchFlags.NONE}))))
      (i32.store (i32.const 128) (i32.const 64))
      (i32.store (i32.const 132) (i32.const 1))
      (drop (call $write (i32.const 1) (i32.const 128) (i32.const 1) (i32.const 136)))
      (i32.const ${DispatchFlags.RAN}))
    (func (export "_start") (local $status i32) (local $interrupted i32)
      (i32.store (i32.const 0) (i32.const ${direction}))
      (i32.store (i32.const 4) (i32.const 1))
      (i32.store (i32.const 8) (i32.const 48000))
      (drop (call $signal (i32.const ${Signal.SIGUSR1}) (i32.const ${RuntimeSignalMode.HANDLE})))
      (loop $retry
        (local.set $status (call $open (i32.const 0) (i32.const 64)))
        (if (i32.eq (local.get $status) (i32.const ${-EINTR}))
          (then
            (local.set $interrupted (i32.const 1))
            (br $retry))))
      (if (local.get $status) (then (call $exit (i32.sub (i32.const 0) (local.get $status)))))
      (if (i32.eqz (local.get $interrupted)) (then unreachable))
      (if (i32.ne (call $open (i32.const 0) (i32.const 68)) (i32.const ${-EMFILE})) (then unreachable))
      (if (call $close (i32.load (i32.const 64))) (then unreachable))))`,
  )
}

/** The media Worker gets its messages only on release, so a first open and its cancel stay pending. */
function heldMediaWorker() {
  const opening = Promise.withResolvers<void>()
  const cancelling = Promise.withResolvers<void>()
  const revoking = Promise.withResolvers<void>()
  let forward: (() => void)[] | undefined = []
  const start = () => {
    const worker = new Worker(mediaWorker)
    const post = worker.postMessage.bind(worker)
    worker.postMessage = (message: MediaServiceRequest) => {
      if (forward) forward.push(() => post(message))
      else post(message)
      if (message.type === MediaServiceMessageType.OPEN) opening.resolve()
      if (message.type === MediaServiceMessageType.CANCEL_OPEN) cancelling.resolve()
      if (message.type === MediaServiceMessageType.REVOKE) revoking.resolve()
    }
    return worker
  }
  const release = () => {
    const held = forward ?? []
    forward = undefined
    for (const send of held) send()
  }
  return {
    start,
    release,
    opening: opening.promise,
    cancelling: cancelling.promise,
    revoking: revoking.promise,
  }
}

/** Starts the retrying guest. `signal` returns once its handler has run. */
function startRetrying(runtime: Runtime, sessions: Pick<SpawnCommandOptions, "audio" | "media">) {
  let handled = 0
  let wake = () => {}
  const command = runtime.spawn("/retrying", [], {
    ...sessions,
    stdout: {
      onChunk: ({ length }) => {
        handled += length
        wake()
      },
    },
  })
  const signal = async () => {
    const next = Promise.withResolvers<void>()
    wake = next.resolve
    await command.signal(Signal.SIGUSR1)
    await Promise.race([next.promise, command.result])
  }
  return { command, signal, handled: () => handled }
}

async function interruptedOpen() {
  const worker = heldMediaWorker()
  const { runtime, install, sessions } = await setup(worker.start)
  await install("/retrying", retryingGuest("runtime_media"))
  const retrying = startRetrying(runtime, { media: sessions.media })
  await worker.opening
  await retrying.signal()
  await worker.cancelling
  return { runtime, worker, ...retrying }
}

test("retrying an interrupted media open waits for its cancellation, even through a second signal", async () => {
  const { runtime, command, signal, worker, handled } = await interruptedOpen()
  await signal()
  expect(handled()).toBe(2)
  worker.release()
  expect((await command.result).exit).toMatchObject({ kind: "exited", code: 0 })
  expect(runtime.sharedMemory.snapshot().debtBytes).toBe(0)
})

test("SIGKILL ends a media open that waits for an earlier cancellation", async () => {
  const { runtime, command, worker } = await interruptedOpen()
  const killed = command.kill()
  // The kill has reached the process. The service can now acknowledge its retirement.
  await worker.revoking
  worker.release()
  expect((await killed).exit).toMatchObject({ kind: "signaled" })
  expect(runtime.sharedMemory.snapshot().debtBytes).toBe(0)
})

/** Interrupts an audio open that the mixer has not acknowledged, and holds back its release. */
async function interruptedAudioOpen(
  options: AudioGrantOptions,
  direction: AudioDirection = AudioDirection.PLAYBACK,
  others = 0,
) {
  let harness!: FakeAudioHarness
  const { runtime, install } = await setup(mediaWorker, {
    loadAudio: async () => ({
      ...audioOwner,
      createAudioOwner: (owned) => {
        harness = createFakeAudioHarness({ ...owned, detachTimeoutMs: SUBPROCESS_TEST_MS })
        return harness.owner
      },
    }),
  })
  await install("/retrying", retryingGuest("runtime_audio", direction))
  const audio = (await runtime.audio()).createAudioSession(options)
  for (let stream = 0; stream < others; stream++) {
    const grant = harness.owner.grant({ capture: true })
    expect(await openSlotThroughPort(grant, 0, direction, 1)).toBe(AudioOpenStatus.READY)
  }
  harness.setHoldWorkletReplies(true)
  const retrying = startRetrying(runtime, { audio })
  await waitUntil(() => harness.pendingWorkletReplyCount() > 0, SUBPROCESS_TEST_MS)
  await retrying.signal()
  const release = () => {
    harness.setHoldWorkletReplies(false)
    while (harness.flushNextWorkletReply());
  }
  return { ...retrying, release }
}

test("retrying an interrupted audio open waits for its only slot, even through a second signal", async () => {
  const { command, signal, handled, release } = await interruptedAudioOpen({ playback: true })
  await signal()
  expect(handled()).toBe(2)
  release()
  expect((await command.result).exit).toMatchObject({ kind: "exited", code: 0 })
})

test("a cancelled stream does not count against its own retry at the runtime limit", async () => {
  // The retry has a second slot, but the stream it cancelled is still the fourth and last one.
  const others = AUDIO_LIMITS.maxCaptureStreamsRuntime - 1
  const { command, signal, release } = await interruptedAudioOpen(
    { capture: true, maxCaptureStreams: 2 },
    AudioDirection.CAPTURE,
    others,
  )
  // The second signal interrupts the retry, which must not have used the free slot.
  await signal()
  release()
  expect((await command.result).exit).toMatchObject({ kind: "exited", code: 0 })
})

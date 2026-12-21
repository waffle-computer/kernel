import { afterEach, expect, test } from "bun:test"
import { createAudioOwner } from "../browser/audio/owner.js"
import {
  AUDIO_DEFAULT_QUANTUM_FRAMES,
  AudioHeaderWord,
  AudioSlotState,
  packAudioStreamId,
} from "../browser/audio/protocol.js"
import { OpenClaim, OpenControl, OpenStatus } from "../browser/display/protocol.js"
import { GPU_TERMINAL } from "../browser/gpu/protocol.js"
import { createMediaOwner } from "../browser/media/owner.js"
import {
  bootstrap,
  preview1Executor,
  type RuntimeWorkerMessage,
  type RuntimeWorkerRequest,
  type WorkerExecutor,
} from "../browser/worker.js"
import { PARK_LANE_BYTES, ParkLaneWord, PermitState } from "../core/control/park-lane.js"
import { EINTR, ENODEV, ENOSYS } from "../core/control/errno.js"
import { requestSignal, setSignalDisposition, SignalDisposition } from "../proc/signals.js"
import { CommandPrograms, Signal } from "../proc/types.js"
import { createWorkerProcessTransport } from "../proc/worker-client.js"
import { splitGraph } from "../tooling/runtime-size.js"
import { preview1CommandBytes } from "./fixtures/preview1-command.js"
import { compileWat, createPreview1Runtime } from "./fixtures/preview1-runtime.js"
import { standaloneRuntimeProcess } from "./fixtures/standalone-runtime-process.js"
import { createOwnerCommits } from "./owner-harness.js"
import { createTestVfsConnection } from "./vfs-test-fs.js"

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})

test("the split Worker loads each device adapter only for its own imports", async () => {
  const graph = await splitGraph(["browser/worker.ts"])
  const inputs = (entries: string[]) => Array.from(graph.flowChunks(entries)).flatMap(graph.inputs)
  const eager = inputs([])
  expect(eager).toContain("browser/worker/process-bindings.ts")
  expect(eager.filter((path) => /^browser\/(audio|media)\//.test(path))).toEqual([])
  for (const [device, other] of [
    ["audio", "media"],
    ["media", "audio"],
  ] as const) {
    const guest = `browser/${device}/guest.ts`
    const loaded = inputs([`browser/${device}/prepare-${device}.ts`, guest])
    expect(loaded).toContain(guest)
    expect(loaded.filter((path) => path.startsWith(`browser/${other}/`))).toEqual([])
  }
})

const forkImport = '(import "runtime_proc" "fork_begin" (func $fork (result i32)))'
const openImports = `
  (import "runtime_audio" "open" (func $audio (param i32 i32) (result i32)))
  (import "runtime_media" "open" (func $media (param i32 i32) (result i32)))`

function guestBytes(imports: string, body: string, functions = "") {
  return compileWat(
    "devices.wat",
    `(module
    ${imports}
    (memory (export "memory") 1 1)
    ${functions}
    (func (export "_start") ${body}))`,
  )
}

test("an ungranted fork child and its restored parent both find absent devices", async () => {
  const source = await guestBytes(
    `${openImports} ${forkImport}
     (import "runtime_proc" "fork_exit" (func $exit (param i32) (result i32)))
     (import "runtime_proc" "fork_restore" (func $restore (result i32)))`,
    `(if (call $fork) (then unreachable))
     (call $absent)
     (if (i32.ne (call $exit (i32.const 0)) (i32.const 1)) (then unreachable))
     (if (i32.le_s (call $restore) (i32.const 0)) (then unreachable))
     (call $absent)`,
    `(func $absent
      (if (i32.ne (call $audio (i32.const 0) (i32.const 32)) (i32.const ${-ENODEV})) (then unreachable))
      (if (i32.ne (call $media (i32.const 0) (i32.const 32)) (i32.const ${-ENODEV})) (then unreachable)))`,
  )
  const runtime = createPreview1Runtime()
  cleanups.push(() => runtime.dispose())
  const path = "/bin/device-fork"
  await runtime.filesystem.writeFile(path, source, { mode: 0o755 })
  runtime.registerProgram(path, {
    adapter: "preview1",
    module: new WebAssembly.Module(source),
    cooperative: true,
  })
  expect((await runtime.run(path, [], { programs: CommandPrograms.GUEST })).exit).toMatchObject({
    kind: "exited",
    code: 0,
  })
})

function devices() {
  const sound = createAudioOwner()
  const codecs = createMediaOwner()
  cleanups.push(
    () => sound.dispose(),
    () => codecs.dispose(),
  )
  const audio = sound.grant({ playback: true }).connection
  const media = codecs.media.grant().connection
  const header = new Int32Array(audio.slots[0]!.buffer)
  const control = new Int32Array(media.shared.control)
  // Stand in for completed opens. No worklet or WebCodecs service is needed for an idle wait.
  Atomics.store(header, AudioHeaderWord.SLOT_STATE, AudioSlotState.OPEN)
  Atomics.store(header, AudioHeaderWord.QUANTUM_FRAMES, AUDIO_DEFAULT_QUANTUM_FRAMES)
  Atomics.store(header, AudioHeaderWord.CAPACITY_FRAMES, AUDIO_DEFAULT_QUANTUM_FRAMES * 8)
  Atomics.store(control, OpenControl.claim, OpenClaim.open)
  Atomics.store(control, OpenControl.status, OpenStatus.open)
  const stream = packAudioStreamId(0, Atomics.load(header, AudioHeaderWord.GENERATION))
  return { audio, media, header, control, stream }
}

async function launch(
  bytes: Uint8Array<ArrayBuffer>,
  options: Partial<RuntimeWorkerRequest>,
  executor: WorkerExecutor = preview1Executor,
) {
  const fs = createTestVfsConnection(undefined, "tmpfs", options.parkLane)
  cleanups.push(() => fs.dispose())
  const messages: RuntimeWorkerMessage[] = []
  await bootstrap(
    {
      module: new WebAssembly.Module(bytes),
      args: [],
      env: {},
      filesystem: fs.client,
      controlGrant: { kind: "unbounded" },
      ...options,
    },
    executor,
    {
      crossOriginIsolated: true,
      postMessage(message) {
        messages.push(message)
        if (message.type === "thread-started") enterThread(options.parkLane!)
      },
    },
  )
  return messages
}

function enterThread(lane: SharedArrayBuffer) {
  Atomics.store(new Int32Array(lane), ParkLaneWord.PERMIT, PermitState.ENTERED)
}

async function ownedImage() {
  const runtimeProcess = standaloneRuntimeProcess(createWorkerProcessTransport())
  const owner = createOwnerCommits(runtimeProcess, { thread: true })
  cleanups.push(() => owner.dispose())
  const channel = (await owner.ready())(runtimeProcess)
  const { attachments } = channel
  if (!(attachments instanceof MessagePort)) throw new Error("Expected an attachment port")
  return { runtimeProcess, processOwner: { ...channel, attachments } }
}

for (const device of ["audio", "media"] as const) {
  test(`an active ${device} grant refuses fork before reserving a child`, async () => {
    const grants = devices()
    const module = await guestBytes(
      forkImport,
      `(if (i32.ne (call $fork) (i32.const ${-ENOSYS})) (then unreachable))`,
    )
    const result = await launch(module, {
      [device]: grants[device],
      ...(await ownedImage()),
    })
    expect(result.at(-1)).toMatchObject({ type: "exit", code: 0 })
  })
}

test("an executor receives callable device imports and no launch connections", async () => {
  const { audio, media, header, control } = devices()
  const requests: RuntimeWorkerRequest[] = []
  let linked: WebAssembly.Imports | undefined
  const result = await launch(
    await guestBytes(openImports, ""),
    { audio, media },
    {
      setup({ request }) {
        requests.push(request)
      },
      env(request) {
        requests.push(request)
        return request.env
      },
      imports(imports, { request }) {
        requests.push(request)
        linked = imports
      },
      run({ request }) {
        requests.push(request)
        return 0
      },
    },
  )
  expect(result.at(-1)).toMatchObject({ type: "exit", code: 0 })
  expect(requests).toHaveLength(4)
  for (const request of requests) {
    expect(request.audio).toBeUndefined()
    expect(request.media).toBeUndefined()
  }
  expect(linked?.runtime_audio).toEqual({ open: expect.any(Function) })
  expect(linked?.runtime_media).toEqual({ open: expect.any(Function) })
  expect(Atomics.load(header, AudioHeaderWord.SLOT_STATE)).toBe(AudioSlotState.CLOSING)
  expect(Atomics.load(control, OpenControl.claim)).toBe(OpenClaim.closed)
  expect(Atomics.load(control, OpenControl.reason)).toBe(GPU_TERMINAL.closed)
  // An adapter retaining a linked call cannot touch the old image after teardown.
  const open = linked!.runtime_media!.open as (flags: number, out: number) => number
  expect(() => open(0, 32)).toThrow()
})

test("interrupted audio and media waits dispatch the image's pending signal", async () => {
  const { audio, media, stream } = devices()
  const module = await guestBytes(
    `(import "runtime_audio" "wait" (func $wait (param i32 i32 i64 i32) (result i32)))
     (import "runtime_media" "completions" (func $read (param i32 i32 i32 i64 i32) (result i32)))
     (import "runtime_proc" "signal" (func $signal (param i32 i32) (result i32)))`,
    "",
    `(global $handled (export "handled") (mut i32) (i32.const 0))
     (func (export "__waffle_signal_dispatch") (result i32)
       (if (i32.ne (call $signal (i32.const 0) (i32.const 0)) (i32.const ${Signal.SIGUSR1})) (then unreachable))
       (global.set $handled (i32.add (global.get $handled) (i32.const 1)))
       (i32.const 1))
     (func (export "audio") (result i32)
       (call $wait (i32.const ${stream}) (i32.const 1) (i64.const 0) (i32.const 0)))
     (func (export "media") (result i32)
       (call $read (i32.const ${media.shared.id}) (i32.const 0) (i32.const 64) (i64.const 0) (i32.const 64)))`,
  )
  const runtimeProcess = standaloneRuntimeProcess(createWorkerProcessTransport())
  const observed: number[] = []
  const result = await launch(
    module,
    { audio, media, runtimeProcess },
    {
      run({ instance, runtimeState }) {
        const { signals } = runtimeState!
        setSignalDisposition(signals.signalState, Signal.SIGUSR1, SignalDisposition.HANDLE)
        const { audio, media, handled } = instance.exports
        for (const wait of [audio, media]) {
          requestSignal(signals, Signal.SIGUSR1)
          observed.push((wait as () => number)(), (handled as WebAssembly.Global).value)
        }
        return 0
      },
    },
  )
  expect(result.at(-1)).toMatchObject({ type: "exit", code: 0 })
  expect(observed).toEqual([-EINTR, 1, -EINTR, 2])
})

function closed(port: MessagePort) {
  return new Promise<void>((resolve) => {
    port.addEventListener("close", () => resolve(), { once: true })
    port.start()
  })
}

test("a startup failure before device binding releases both transferred ports", async () => {
  const { audio, media } = devices()
  const released = Promise.all([closed(audio.port), closed(media.port)])
  const result = await launch(preview1CommandBytes(), { audio: { ...audio, slots: [] }, media })
  expect(result.at(-1)).toMatchObject({ type: "error", message: expect.stringContaining("slots") })
  await released
})

test("a sibling's startup failure detaches both ports without retiring the process's devices", async () => {
  const { audio, media, header, control } = devices()
  const released = Promise.all([closed(audio.port), closed(media.port)])
  const result = await launch(preview1CommandBytes(), {
    audio,
    media,
    threadEntry: { tid: 2, launch: 1, startArg: 0, rooted: true },
  })
  expect(result.at(-1)).toMatchObject({ type: "thread-ended", launch: 1 })
  await released
  expect(Atomics.load(header, AudioHeaderWord.SLOT_STATE)).toBe(AudioSlotState.OPEN)
  expect(Atomics.load(control, OpenControl.claim)).toBe(OpenClaim.open)
})

test("ports are released if the launch fails before allocating the Worker controls", async () => {
  const { audio, media } = devices()
  const released = Promise.all([closed(audio.port), closed(media.port)])
  const invalid = { kind: "bounded", state: new SharedArrayBuffer(1), limit: 0 } as const
  await expect(
    launch(preview1CommandBytes(), { audio, media, controlGrant: invalid }),
  ).rejects.toThrow("Invalid shared control grant")
  await released
})

test("a media setup failure releases its port and disposes already bound audio", async () => {
  const { audio, media, header } = devices()
  const released = Promise.all([closed(audio.port), closed(media.port)])
  const shared = { ...media.shared, uploadArena: new SharedArrayBuffer(0) }
  const result = await launch(preview1CommandBytes(), { audio, media: { ...media, shared } })
  expect(result.at(-1)).toMatchObject({
    type: "error",
    message: expect.stringContaining("MediaArena"),
  })
  await released
  expect(Atomics.load(header, AudioHeaderWord.SLOT_STATE)).toBe(AudioSlotState.CLOSING)
})

test("a returning sibling detaches its ports and leaves both devices open", async () => {
  const { audio, media, header, control } = devices()
  const released = Promise.all([closed(audio.port), closed(media.port)])
  const image = await ownedImage()
  const parkLane = new SharedArrayBuffer(PARK_LANE_BYTES)
  const words = new Int32Array(parkLane)
  Atomics.store(words, ParkLaneWord.SECONDARY_TASK, image.runtimeProcess.pid + 1)
  Atomics.store(words, ParkLaneWord.PERMIT, PermitState.GRANTED)
  const module = await guestBytes(
    openImports,
    "",
    '(func (export "wasi_thread_start") (param i32 i32))',
  )
  const result = await launch(module, {
    ...image,
    audio,
    media,
    parkLane,
    threadEntry: { tid: 2, launch: 1, startArg: 0, rooted: true },
  })
  expect(result.slice(-3)).toEqual([
    { type: "thread-started" },
    { type: "thread-returned", launch: 1 },
    { type: "thread-ended", launch: 1 },
  ])
  await released
  expect(Atomics.load(header, AudioHeaderWord.SLOT_STATE)).toBe(AudioSlotState.OPEN)
  expect(Atomics.load(control, OpenControl.claim)).toBe(OpenClaim.open)
})

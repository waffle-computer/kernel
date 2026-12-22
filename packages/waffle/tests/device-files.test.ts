import { afterAll, afterEach, beforeAll, expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { parseSync } from "oxc-parser"
import { realmState, shareRealmState, type RealmState } from "../browser/worker/realm-state.js"
import { WorkerCopyFence } from "../browser/worker/copy-fence.js"
import { WorkerDevices } from "../browser/worker/process-bindings.js"
import {
  AUDIO_HEADER_BYTES,
  AUDIO_HEADER_WORDS,
  AUDIO_LIMITS,
  AudioContextStateCode,
  AudioDirection,
  AudioHeaderWord,
  AudioOpenDescLayout,
  AudioOpenStatus,
} from "../browser/audio/protocol.js"
import { initializeAudioSlotBuffer } from "../browser/audio/ring.js"
import { gpuPayloadLayout } from "../browser/display/generated/graphics-layout.js"
import {
  OPEN_CONTROL_BYTES,
  OpenControl,
  OpenStatus,
  READER_CONTROL_BYTES,
  RECORD_RING_HEADER_BYTES,
  type GraphicsOpen,
} from "../browser/display/protocol.js"
import { MediaArena } from "../browser/media/arena.js"
import {
  FIRST_MEDIA_CLAIM,
  MEDIA_ARENA_LAYOUT,
  MediaArenaRole,
  SHARED_MEDIA_CONNECTION_ID,
} from "../browser/media/protocol.js"
import { COPY_CONTROL_BYTES, CopyWord, NO_COPY, WriterState } from "../core/control/park-lane.js"
import { EBADF, EINVAL, ENOMEM } from "../core/control/errno.js"
import { isProcessError, ProcessError } from "../core/control/errors.js"
import {
  consumedControlBytes,
  createSharedControlAllocator,
  installSharedControlAllocator,
} from "../memory/control.js"
import { WasmImportModule } from "../memory/wasm-format.js"
import { atomicsWait, observeWorkerParks, observeWorkerWrites } from "../proc/intrinsics/core.js"
import { startFailure } from "../proc/start-failure.js"
import { buildDeviceFiles, DEVICES, type Device, type DeviceFile } from "./helpers/device-files.js"

// `waffle()` gives each device file its own copy of the modules it shares with the program Worker.
// These tests import the built files, so each one is a real second copy next to the modules above.

const BUILD_TIMEOUT_MS = 60_000
const PACKAGE_ROOT = resolve(import.meta.dir, "..")
const RING_BYTES = 4096
/** A wait that no observer answers would go on forever. Many more turns than an open needs. */
const MAX_LIVE_CALLS = 100

interface Devices {
  readonly gpu: typeof import("../browser/gpu/gpu-guest.js")
  readonly audio: typeof import("../browser/audio/audio-guest.js")
  readonly media: typeof import("../browser/media/media-guest.js")
}

let root: string
let files: Record<Device, DeviceFile>
let devices: Devices
const cleanup: (() => void)[] = []

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "waffle-device-copies-"))
  files = await buildDeviceFiles()
  const load = async (device: Device): Promise<never> => {
    const path = join(root, `${device}.mjs`)
    await writeFile(path, files[device].code)
    return (await import(pathToFileURL(path).href)) as never
  }
  devices = { gpu: await load("gpu"), audio: await load("audio"), media: await load("media") }
}, BUILD_TIMEOUT_MS)

afterAll(() => rm(root, { recursive: true, force: true }))

afterEach(() => {
  while (cleanup.length) cleanup.pop()!()
})

/** Start sharing with a device file as a program Worker does, and stop when the test ends. */
function share(device: Device): () => void {
  const stop = shareRealmState(devices[device].realmState)
  cleanup.push(stop)
  return stop
}

interface OpenRig {
  readonly open: () => number
  /** Answer the pending `open`, as the page does. */
  readonly answer: () => void
}

interface RigHooks {
  readonly memory: () => WebAssembly.Memory
  readonly live: () => void
}

function guestPort(onMessage: (message: unknown) => void): MessagePort {
  const { port1, port2 } = new MessageChannel()
  cleanup.push(() => port1.close())
  cleanup.push(() => port2.close())
  port1.postMessage = onMessage
  return port1
}

function opener(imports: WebAssembly.Imports, namespace: string): () => number {
  const open = imports[namespace]?.open
  if (typeof open !== "function") throw new Error(`Missing ${namespace}.open`)
  return () => open(0, 64)
}

function gpuRig({ memory, live }: RigHooks): OpenRig {
  let pending: GraphicsOpen | undefined
  const guest = devices.gpu.createGraphicsGuest(
    {
      port: guestPort((message) => (pending ??= message as GraphicsOpen)),
      gpu: true,
      revocation: new SharedArrayBuffer(64),
      surfaces: [],
      commandBytes: RING_BYTES,
      completionBytes: RING_BYTES,
    },
    memory,
    live,
  )
  return {
    open: opener(guest.imports, WasmImportModule.RuntimeGpu),
    answer() {
      if (!pending) throw new Error("The guest asked for no connection")
      Atomics.store(new Int32Array(pending.control), OpenControl.status, OpenStatus.open)
    },
  }
}

function audioRig({ memory, live }: RigHooks): OpenRig {
  const slotBytes = AUDIO_LIMITS.minSlotBytes
  const buffer = new SharedArrayBuffer(AUDIO_HEADER_BYTES + slotBytes)
  initializeAudioSlotBuffer(
    buffer,
    0,
    AudioDirection.PLAYBACK,
    slotBytes,
    AudioContextStateCode.RUNNING,
  )
  const request = new DataView(memory().buffer)
  request.setUint32(AudioOpenDescLayout.DIRECTION, AudioDirection.PLAYBACK, true)
  request.setUint32(AudioOpenDescLayout.CHANNELS, 2, true)
  request.setUint32(AudioOpenDescLayout.SAMPLE_RATE, 48_000, true)
  const guest = devices.audio.prepareAudio(
    {
      port: guestPort(() => {}),
      revocation: new SharedArrayBuffer(64),
      slots: [{ slotIndex: 0, direction: AudioDirection.PLAYBACK, buffer, slotBytes }],
    },
    memory,
    live,
  )
  const header = new Int32Array(buffer, 0, AUDIO_HEADER_WORDS)
  return {
    open: opener(guest.imports, WasmImportModule.RuntimeAudio),
    answer: () => void Atomics.store(header, AudioHeaderWord.OPEN_STATUS, AudioOpenStatus.READY),
  }
}

function mediaRig({ memory, live }: RigHooks): OpenRig {
  const ring = () => new SharedArrayBuffer(RECORD_RING_HEADER_BYTES + RING_BYTES)
  const arena = (role: MediaArenaRole) => {
    const buffer = new SharedArrayBuffer(MEDIA_ARENA_LAYOUT.dataOffset + RING_BYTES)
    new MediaArena(buffer, role, true)
    return buffer
  }
  const control = new SharedArrayBuffer(OPEN_CONTROL_BYTES)
  const guest = devices.media.prepareMedia(
    {
      claimToken: FIRST_MEDIA_CLAIM,
      port: guestPort(() => {}),
      revocation: new SharedArrayBuffer(64),
      shared: {
        id: SHARED_MEDIA_CONNECTION_ID,
        control,
        readerControl: new SharedArrayBuffer(READER_CONTROL_BYTES),
        commands: ring(),
        replies: ring(),
        uploadArena: arena(MediaArenaRole.UPLOAD),
        downloadArena: arena(MediaArenaRole.DOWNLOAD),
      },
    },
    memory,
    live,
  )
  return {
    open: opener(guest.imports, WasmImportModule.RuntimeMedia),
    answer: () => void Atomics.store(new Int32Array(control), OpenControl.status, OpenStatus.open),
  }
}

const rigs: Record<Device, (hooks: RigHooks) => OpenRig> = {
  gpu: gpuRig,
  audio: audioRig,
  media: mediaRig,
}

/** A rig whose `open` fails, not hangs, when nothing answers it. */
function boundedRig(device: Device): OpenRig {
  const memory = new WebAssembly.Memory({ initial: 1 })
  let calls = 0
  return rigs[device]({
    memory: () => memory,
    live() {
      calls += 1
      if (calls > MAX_LIVE_CALLS) throw new Error(`Nothing answered the ${device} open`)
    },
  })
}

for (const device of DEVICES) {
  test(`the ${device} file is one file that only shares what the Worker gives it`, () => {
    const { module } = parseSync(`${device}.js`, files[device].code)
    expect(module.staticImports).toEqual([])
    expect(module.dynamicImports).toEqual([])
    expect(devices[device].realmState).not.toBe(realmState)
  })

  test(`a wait in the ${device} file lets a pending memory copy run`, () => {
    share(device)
    const rig = boundedRig(device)
    const cells = new Int32Array(new SharedArrayBuffer(COPY_CONTROL_BYTES))
    const states: number[] = []
    const copied = () => {
      states.push(Atomics.load(cells, CopyWord.WRITER))
      Atomics.store(cells, CopyWord.REQUEST, NO_COPY)
      rig.answer()
    }
    const wake = new Int32Array(new SharedArrayBuffer(4))
    // Installed after the file loaded, as an image installs its fence after its devices.
    const fence = new WorkerCopyFence(
      cells.buffer as SharedArrayBuffer,
      wake,
      copied,
      () => {},
      () => {},
    )
    observeWorkerWrites(fence)
    cleanup.push(() => observeWorkerWrites(undefined))
    Atomics.store(cells, CopyWord.REQUEST, NO_COPY + 1)
    expect(rig.open()).toBe(0)
    expect(states).toEqual([WriterState.QUIET])
    expect(Atomics.load(cells, CopyWord.WRITER)).toBe(WriterState.ACTIVE)
  })

  test(`a wait in the ${device} file is outside the image's running time`, () => {
    share(device)
    const rig = boundedRig(device)
    const events: string[] = []
    observeWorkerParks({
      park() {
        events.push("park")
        rig.answer()
      },
      resume: () => void events.push("resume"),
    })
    cleanup.push(() => observeWorkerParks(undefined))
    expect(rig.open()).toBe(0)
    expect(events).toEqual(["park", "resume"])
  })

  test(`the ${device} file reports the errno of an error from the Worker's own copy`, () => {
    let failing = false
    const memory = new WebAssembly.Memory({ initial: 1 })
    const rig = rigs[device]({
      memory() {
        if (failing) throw new ProcessError(ENOMEM, "from the main copy")
        return memory
      },
      live() {},
    })
    failing = true
    expect(rig.open()).toBe(-ENOMEM)
  })

  test(`the ${device} file stops following the Worker when its image ends`, () => {
    const events: string[] = []
    const record = { park: () => void events.push("park"), resume: () => void events.push("end") }
    const stop = share(device)
    observeWorkerParks(record)
    cleanup.push(() => observeWorkerParks(undefined))
    stop()
    // The next image of the Worker has its own observers. This file is not part of it.
    observeWorkerParks(record)
    const rig = boundedRig(device)
    expect(() => rig.open()).toThrow(`Nothing answered the ${device} open`)
    expect(events).toEqual([])

    share(device)
    const next = boundedRig(device)
    observeWorkerParks({ park: next.answer, resume: () => void events.push("next image") })
    expect(next.open()).toBe(0)
    expect(events).toEqual(["next image"])
  })
}

/** The shared state of a device file that only records what it is given. */
function recordedState() {
  const parks: unknown[] = []
  let allocator: unknown
  const state: RealmState = {
    installSharedControlAllocator(installed) {
      allocator = installed
      return () => void (allocator = undefined)
    },
    observeWorkerParks: (observer) => void parks.push(observer),
    observeWorkerWrites() {},
  }
  return { state, parks, allocator: () => allocator }
}

test("a program Worker shares its state with the audio and media files until its image ends", async () => {
  const audio = recordedState()
  const media = recordedState()
  const workerDevices = new WorkerDevices(
    {},
    {
      audio: async () => ({ ...devices.audio, realmState: audio.state }),
      media: async () => ({ ...devices.media, realmState: media.state }),
    },
  )
  const memory = new WebAssembly.Memory({ initial: 1 })
  const imports = { audio: true, media: true, staticFork: false }
  await workerDevices.prepare(
    imports,
    () => memory,
    () => {},
    undefined,
  )
  const observer = { park() {}, resume() {} }
  observeWorkerParks(observer)
  cleanup.push(() => observeWorkerParks(undefined))
  for (const { parks, allocator } of [audio, media]) {
    expect(parks.at(-1)).toBe(observer)
    expect(allocator()).toBeFunction()
  }
  workerDevices.end()
  observeWorkerParks(observer)
  for (const { parks, allocator } of [audio, media]) {
    expect(parks.at(-1)).toBeUndefined()
    expect(allocator()).toBeUndefined()
  }
})

test("a file takes the observers that were installed before it loaded", () => {
  const rig = boundedRig("audio")
  observeWorkerParks({ park: rig.answer, resume() {} })
  cleanup.push(() => observeWorkerParks(undefined))
  share("audio")
  expect(rig.open()).toBe(0)
})

test("the GPU file allocates from the grant and the receipts of its Worker", () => {
  const grant = { kind: "bounded" as const, state: new SharedArrayBuffer(8), limit: 3_000_000 }
  const receipts: number[] = []
  cleanup.push(
    installSharedControlAllocator(
      createSharedControlAllocator(grant, (buffer) => receipts.push(buffer.byteLength)),
    ),
  )
  const stop = share("gpu")
  const rig = boundedRig("gpu")
  observeWorkerParks({ park: rig.answer, resume() {} })
  cleanup.push(() => observeWorkerParks(undefined))
  expect(rig.open()).toBe(0)
  const ring = RECORD_RING_HEADER_BYTES + RING_BYTES
  const expected = [OPEN_CONTROL_BYTES, ring, ring, gpuPayloadLayout.byteLength]
  expect(receipts).toEqual(expected)
  expect(consumedControlBytes(grant)).toBe(expected.reduce((total, bytes) => total + bytes, 0))
  stop()
})

test("a spent grant fails a GPU open with the allocator's errno", () => {
  const grant = { kind: "bounded" as const, state: new SharedArrayBuffer(8), limit: 1 }
  cleanup.push(installSharedControlAllocator(createSharedControlAllocator(grant, () => {})))
  share("gpu")
  expect(boundedRig("gpu").open()).toBe(-ENOMEM)
})

test("the Worker recognises a ProcessError that a device file throws", () => {
  const memory = new WebAssembly.Memory({ initial: 1 })
  const revocation = new SharedArrayBuffer(64)
  const start = () =>
    devices.audio.prepareAudio(
      { port: guestPort(() => {}), revocation, slots: [] },
      () => memory,
      () => {},
    )
  let thrown: unknown
  try {
    start()
  } catch (error) {
    thrown = error
  }
  expect(thrown).not.toBeInstanceOf(ProcessError)
  if (!isProcessError(thrown)) throw new Error("Expected a ProcessError of the audio file")
  expect(thrown.errno).toBe(EBADF)
})

test("a start fails with the errno of a ProcessError of any copy", () => {
  class ProcessErrorCopy extends Error {
    readonly errno = ENOMEM
    get [Symbol.for("waffle.process-error")](): true {
      return true
    }
  }
  expect(startFailure(new ProcessErrorCopy("full")).error).toBe("ENOMEM")
  expect(startFailure(new Error("plain")).error).toBe("EIO")
})

test("an unbound memory is an ordinary bad argument in every device file", () => {
  for (const device of ["audio", "media"] as const) {
    const unbound = () => undefined
    const guest =
      device === "audio"
        ? devices.audio.prepareAudio(undefined, unbound, () => {})
        : devices.media.prepareMedia(undefined, unbound, () => {})
    const namespace =
      device === "audio" ? WasmImportModule.RuntimeAudio : WasmImportModule.RuntimeMedia
    const status = opener(guest.imports, namespace)()
    // Without a grant, media finds no device before it looks at the memory.
    if (device === "audio") expect(status).toBe(-EINVAL)
    else expect(status).toBeLessThan(0)
  }
})

test("sharing within one copy changes nothing", () => {
  const calls: string[] = []
  observeWorkerParks({ park: () => void calls.push("park"), resume: () => void calls.push("end") })
  cleanup.push(() => observeWorkerParks(undefined))
  const stop = shareRealmState(realmState)
  const word = new Int32Array(new SharedArrayBuffer(4))
  atomicsWait(word, 0, 0, 1)
  stop()
  // The observer belongs to the image, not to the file.
  atomicsWait(word, 0, 0, 1)
  expect(calls).toEqual(["park", "end", "park", "end"])
})

/**
 * What the modules of a device file keep between calls, and the classes they compare by identity.
 * A second copy has its own. Before adding a name, check that a program Worker's main file never
 * needs the same value, or hand it over in `browser/worker/realm-state.ts`.
 */
const REVIEWED_STATE: Readonly<Record<string, readonly string[]>> = {
  // `followers`, `workerWrites` and `parks` are handed over. `garbage` is scratch for one wait.
  "proc/intrinsics/core.ts": [
    "garbage",
    "followers",
    "workerWrites",
    "parks",
    "noArguments",
    "ENGINE_STACK_ERRORS",
  ],
  // Encoders and decoders finish within one call.
  "proc/intrinsics/host.ts": ["noArguments", "utf8Encoder", "utf8Decoder", "strictUtf8Decoder"],
  // Handed over.
  "memory/allocator.ts": ["realmAllocator"],
  // `isProcessError` recognises every copy of ProcessError. ExitCompletionError stays in the Worker.
  "core/control/errors.ts": ["class ProcessError", "class ExitCompletionError"],
  // A failed start reads its `code`, not its class.
  "proc/start-errno.ts": ["class ExecutableFormatError"],
  // Only a device file makes, throws and catches these in a program Worker.
  "browser/audio/ring.ts": ["class AudioPcmRing"],
  "browser/display/protocol.ts": ["class DisplayShmError"],
  "browser/gpu/payload.ts": ["class PayloadDirectory"],
  "browser/gpu/protocol.ts": [
    "class GpuProtocolError",
    "class GpuResourceError",
    "class GpuCallError",
    "class ServiceCredit",
  ],
  "browser/gpu/ring.ts": ["class RecordRing"],
  "browser/gpu/transport.ts": ["class LogicalAppend", "class LogicalReader"],
  "browser/media/arena.ts": ["class MediaArena"],
}

function stateNames(path: string, source: string): string[] {
  const { program } = parseSync(path, source)
  return program.body.flatMap((statement) => {
    const node =
      statement.type === "ExportNamedDeclaration" && statement.declaration
        ? statement.declaration
        : statement
    if (node.type === "ClassDeclaration") return [`class ${node.id?.name}`]
    if (node.type !== "VariableDeclaration") return []
    return node.declarations
      .filter(({ init }) => node.kind !== "const" || holdsState(init?.type))
      .flatMap(({ id }) => (id.type === "Identifier" ? [id.name] : []))
  })
}

function holdsState(type: string | undefined): boolean {
  return type === "NewExpression" || type === "ArrayExpression"
}

test("no unreviewed module state enters a device file", async () => {
  const modules = new Set(DEVICES.flatMap((device) => files[device].modules))
  const found: Record<string, string[]> = {}
  for (const path of modules) {
    const names = stateNames(path, await readFile(join(PACKAGE_ROOT, path), "utf8"))
    if (names.length > 0) found[path] = names
  }
  expect(found).toEqual(
    Object.fromEntries(Object.entries(REVIEWED_STATE).map(([path, names]) => [path, [...names]])),
  )
})

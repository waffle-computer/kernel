import { afterAll, afterEach, beforeAll, expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { parseSync } from "oxc-parser"
import { realmState } from "../browser/worker/realm-state.js"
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
import { EBADF, EINVAL, ENOMEM } from "../core/control/errno.js"
import { isProcessError, ProcessError } from "../core/control/errors.js"
import { WasmImportModule } from "../memory/wasm-format.js"
import { buildDeviceFiles, DEVICES, type Device } from "./helpers/device-files.js"

// A program Worker loads each device as a file with its own copy of the modules that both share.
// These tests import the built files, so each one is a real second copy next to the modules above.

const BUILD_TIMEOUT_MS = 60_000
const RING_BYTES = 4096

interface Devices {
  readonly gpu: typeof import("../browser/gpu/gpu-guest.js")
  readonly audio: typeof import("../browser/audio/audio-guest.js")
  readonly media: typeof import("../browser/media/media-guest.js")
}

let root: string
let files: Record<Device, string>
let devices: Devices
const cleanup: (() => void)[] = []

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "waffle-device-copies-"))
  files = await buildDeviceFiles()
  const load = async (device: Device): Promise<never> => {
    const path = join(root, `${device}.mjs`)
    await writeFile(path, files[device])
    return (await import(pathToFileURL(path).href)) as never
  }
  devices = { gpu: await load("gpu"), audio: await load("audio"), media: await load("media") }
}, BUILD_TIMEOUT_MS)

afterAll(() => rm(root, { recursive: true, force: true }))

afterEach(() => {
  while (cleanup.length) cleanup.pop()!()
})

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

for (const device of DEVICES) {
  test(`the ${device} file is one file that only shares what the Worker gives it`, () => {
    const { module } = parseSync(`${device}.js`, files[device])
    expect(module.staticImports).toEqual([])
    expect(module.dynamicImports).toEqual([])
    expect(devices[device].realmState).not.toBe(realmState)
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
}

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

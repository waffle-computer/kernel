import { expect, test } from "bun:test"
import {
  GPU_COMMAND_HEADER_BYTES,
  GPU_COMPLETION_HEADER_BYTES,
  GPU_HANDLE_BYTES,
  gpuPayloadLayout,
} from "../browser/display/generated/graphics-layout.js"
import {
  OPEN_CONTROL_BYTES,
  OpenClaim,
  OpenControl,
  OpenStatus,
  READER_CONTROL_BYTES,
  RECORD_RING_HEADER_BYTES,
  SHARED_GRAPHICS_CONNECTION_ID,
} from "../browser/display/protocol.js"
import { createGraphicsGuest } from "../browser/gpu/guest.js"
import { PayloadDirectory } from "../browser/gpu/payload.js"
import { EBADF } from "../core/control/errno.js"
import { PAGE_BYTES } from "../memory/wasm-pages.js"
import { TEST_CAP_MS } from "./fixtures/relay-lanes.js"
import { MOST_FREE_FRAMES, overflows } from "./fixtures/stack-depths.js"

// Calls the display and GPU imports with every amount of stack left, each time on a connection of
// its own. The answer is the usual one, or the stack overflow leaves the import.

const RING_BYTES = 4096
const SURFACE_ID = 7
const SURFACE_BYTES = 64
const OUT = 1024
const OUT_BYTES = 256
const WRITTEN = 512
const HANDLE = 528
const GENERATION = 1
const PAYLOAD_BYTES = 8
const COMMAND_BYTES = 24
/** Calls that came back in a row before the stack counts as deep enough for this import. */
const ENOUGH = 8

type Import = (...args: readonly (number | bigint)[]) => number
type Claim = (typeof OpenClaim)[keyof typeof OpenClaim]

function graphicsImports(claim: Claim): WebAssembly.Imports {
  const shared = {
    id: SHARED_GRAPHICS_CONNECTION_ID,
    control: new SharedArrayBuffer(OPEN_CONTROL_BYTES),
    commands: new SharedArrayBuffer(RING_BYTES + RECORD_RING_HEADER_BYTES),
    replies: new SharedArrayBuffer(RING_BYTES + RECORD_RING_HEADER_BYTES),
    arena: new SharedArrayBuffer(gpuPayloadLayout.byteLength),
    readerControl: new SharedArrayBuffer(READER_CONTROL_BYTES),
  }
  const control = new Int32Array(shared.control)
  // The page's answer is there already, so `open` does not wait.
  control[OpenControl.status] = OpenStatus.open
  control[OpenControl.claim] = claim
  new PayloadDirectory(shared.arena).publish(
    0,
    GENERATION,
    gpuPayloadLayout.dataOffset,
    PAYLOAD_BYTES,
  )
  const memory = new WebAssembly.Memory({ initial: 1, maximum: 1 })
  const view = new DataView(memory.buffer)
  view.setUint32(HANDLE, 1, true)
  view.setUint32(HANDLE + GPU_HANDLE_BYTES / 2, GENERATION, true)
  // A command record's header: its opcode, then its length.
  view.setUint16(OUT, 1, true)
  view.setUint32(OUT + 4, COMMAND_BYTES, true)
  return createGraphicsGuest(
    {
      port: { postMessage() {}, close() {} } as unknown as MessagePort,
      gpu: true,
      revocation: new SharedArrayBuffer(SURFACE_BYTES),
      surfaces: [{ id: SURFACE_ID, info: new SharedArrayBuffer(SURFACE_BYTES) }],
      commandBytes: RING_BYTES,
      completionBytes: RING_BYTES,
      shared,
    },
    () => memory,
    () => {},
  ).imports
}

const ID = SHARED_GRAPHICS_CONNECTION_ID
const calls: readonly (readonly [string, string, Claim, readonly (number | bigint)[], number?])[] =
  [
    ["runtime_gpu", "open", OpenClaim.unopened, [0, WRITTEN], 0],
    ["runtime_gpu", "append", OpenClaim.open, [ID, OUT, COMMAND_BYTES]],
    ["runtime_gpu", "completions", OpenClaim.open, [ID, OUT, OUT_BYTES, 0n, WRITTEN]],
    ["runtime_gpu", "payload", OpenClaim.open, [ID, HANDLE, OUT, OUT_BYTES], 0],
    ["runtime_gpu", "close", OpenClaim.open, [ID], 0],
    ["runtime_window", "surfaces", OpenClaim.unopened, [OUT, OUT_BYTES], 1],
    ["runtime_window", "surface_info", OpenClaim.unopened, [SURFACE_ID, OUT], 0],
    ["runtime_window", "surface_info", OpenClaim.unopened, [SURFACE_ID + 1, OUT], -EBADF],
  ]

for (const [module, name, claim, args, answer] of calls)
  test(
    `${module}.${name}(${args.join(", ")}) never answers for a stack that ended inside it`,
    () => {
      const call = () => (graphicsImports(claim)[module]![name] as Import)(...args)
      const usual = call()
      if (answer !== undefined) expect(usual).toBe(answer)
      const wrong: { free: number; result: number }[] = []
      let ended = 0
      let inARow = 0
      for (let free = 0; free < MOST_FREE_FRAMES && inARow < ENOUGH; free++) {
        const run = graphicsImports(claim)[module]![name] as Import
        let result = usual
        const out = overflows(free, () => {
          result = run(...args)
        })
        inARow = out ? 0 : inARow + 1
        if (out) ended++
        if (result !== usual) wrong.push({ free, result })
      }
      expect(wrong).toEqual([])
      expect(ended).toBeGreaterThan(0)
      expect(inARow).toBe(ENOUGH)
    },
    TEST_CAP_MS,
  )

test("the buffers fit the memory and the headers fit the rings", () => {
  expect(OUT + OUT_BYTES).toBeLessThan(PAGE_BYTES)
  expect(Math.max(GPU_COMMAND_HEADER_BYTES, GPU_COMPLETION_HEADER_BYTES)).toBeLessThan(RING_BYTES)
})

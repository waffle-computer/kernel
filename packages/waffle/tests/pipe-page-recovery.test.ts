import { afterEach, expect, test } from "bun:test"
import {
  pipeSharedPagesInUse,
  type PipeController as ProductionPipeController,
} from "../proc/pipes.js"
import { isolatedPipes } from "./fixtures/pipes-intrinsics.ts"

// Every page outside a ring's unread window must return to the pipe's shared pool, whichever
// path left it behind: a failed publication, a reader stopped after its consuming CAS, or a reused slot.
const { pipes, hooks } = isolatedPipes()
const { PipeController, PipeErrno } = pipes
type PipeController = ProductionPipeController
type Endpoint = ReturnType<PipeController["retain"]>

const controllers: PipeController[] = []
afterEach(() => {
  for (const controller of controllers.splice(0)) controller.dispose()
})
function controller(options: ConstructorParameters<typeof PipeController>[0] = {}) {
  const pipe = new PipeController(options)
  controllers.push(pipe)
  return pipe
}
function shared(endpoint: Endpoint) {
  return pipeSharedPagesInUse(endpoint.handle())
}
const none = { bytes: 0, records: 0 }
function duringCopyIn(buffer: SharedArrayBuffer, during: () => void): () => boolean {
  const copy = hooks.typedArrayCopy
  let fired = false
  hooks.typedArrayCopy = (target, offset, source, begin, end) => {
    if (!fired && target.buffer === buffer) {
      fired = true
      during()
    }
    copy(target, offset, source, begin, end)
  }
  return () => {
    hooks.typedArrayCopy = copy
    return fired
  }
}

test("a writer revoked during its copy returns the pages it mapped", () => {
  const pipe = controller()
  const reader = pipe.retain(1, "read"),
    writer = pipe.retain(2, "write")
  const restore = duringCopyIn(reader.handle().buffer, () => pipe.revoke(2))
  try {
    expect(writer.tryWrite([new Uint8Array(65536)])).toBe(-PipeErrno.BADF)
  } finally {
    expect(restore()).toBe(true)
  }
  expect(shared(reader)).toEqual(none)
})

function message(worker: Worker): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("pipe page worker timed out")), 10000)
    worker.addEventListener(
      "message",
      (event) => {
        clearTimeout(timer)
        resolve(event.data)
      },
      { once: true },
    )
    worker.addEventListener(
      "error",
      (event) => {
        clearTimeout(timer)
        reject(event.error ?? new Error(event.message))
      },
      { once: true },
    )
  })
}
/** Start a real Worker reading `endpoint`. It stops for good after its consuming CAS on the
 * writer's ring, before returning pages. */
async function stoppedAfterConsume(endpoint: Endpoint): Promise<Worker> {
  const child = new Worker(new URL("./fixtures/pipe-page-worker.ts", import.meta.url))
  const handle = endpoint.handle()
  const ready = message(child)
  child.postMessage({
    handle: structuredClone(handle),
    gate: new Int32Array(new SharedArrayBuffer(4)),
  })
  expect(await ready).toBe("ready")
  return child
}

test("a direct reader Worker terminated after its consuming CAS leaks no pages", async () => {
  const pipe = controller({ maxWriters: 1 })
  const reader = pipe.retain(1, "read"),
    writer = pipe.retain(2, "write")
  expect(writer.tryWrite([new Uint8Array(65536)])).toBe(65536)
  expect(shared(reader).bytes).toBe(15)
  const consumed = stoppedAfterConsume(reader)
  const child = await consumed
  try {
    expect(await message(child)).toBe("consumed")
  } finally {
    await child.terminate()
  }
  pipe.revoke(1)
  const survivor = pipe.retain(5, "read")
  writer.close()
  // The replacement writer reuses the slot; nothing the dead reader passed stays mapped.
  const next = pipe.retain(3, "write")
  expect(survivor.tryRead([new Uint8Array(1)])).toBe(-PipeErrno.AGAIN)
  expect(next.handle().slot).toBe(writer.handle().slot)
  expect(shared(next)).toEqual(none)
}, 20000)

test("an inherited reader Worker terminated after its consuming CAS leaks no pages", async () => {
  const pipe = controller()
  const host = pipe.retain(1, "read")
  const doomed = host.forProcess(2),
    live = host.forProcess(3)
  const writer = pipe.retain(4, "write")
  const child = await stoppedAfterConsume(doomed)
  try {
    expect(writer.tryWrite([new Uint8Array(65536)])).toBe(65536)
    const consumed = message(child)
    expect(await consumed).toBe("consumed")
  } finally {
    await child.terminate()
  }
  pipe.revoke(2)
  doomed.close()
  host.close()
  expect(writer.tryWrite([new Uint8Array(65536)])).toBe(65536)
  expect(live.tryRead([new Uint8Array(65536)])).toBe(65536)
  expect(shared(live)).toEqual(none)
}, 20000)

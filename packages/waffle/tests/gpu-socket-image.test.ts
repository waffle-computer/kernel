import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import wabt from "wabt"
import { createRuntime, type DisplayGpuClient } from "../runtime.js"
import type { LocalSocketEvent, RuntimeLocalListener } from "../browser/net/local-listener.js"
import {
  createInProcessDisplayWorker,
  mockDomEnvironment,
} from "./fixtures/display/mock-display.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.js"

// A Unix stream peer records its image at connect time, and the page's GPU client for that image
// reports the same generation and ends with it.

setDefaultTimeout(SUBPROCESS_TEST_MS)
const cleanups: (() => unknown)[] = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})

type Accepted = Extract<LocalSocketEvent, { op: "accepted" }>

const compiler = await wabt()
const INHERITED_FD = 100
const EXACT_DUP = 2
const successorPath = "/test/successor"

const connectAt = (slot: number) => `
 (call $check (call $socket (i32.const 3)(i32.const 1)(i32.const 0)(i32.const ${slot})))
 (call $check (call $connect (i32.load (i32.const ${slot}))(i32.const 160)(i32.const 9)))`
const openGpu = "(call $check (call $open (i32.const 0)(i32.const 64)))"
const awaitStdin = `
 (i32.store (i32.const 40)(i32.const 1024))
 (i32.store (i32.const 44)(i32.const 1))
 (call $check (call $read (i32.const 0)(i32.const 40)(i32.const 1)(i32.const 48)))`
const keepInherited = `
 (if (i32.ne (call $dup (i32.load (i32.const 0))(i32.const ${INHERITED_FD})(i32.const ${EXACT_DUP}))
   (i32.const ${INHERITED_FD})) (then (call $exit (i32.const 90))))`
const writeInherited = `
 (i32.store (i32.const 40)(i32.const 128))
 (i32.store (i32.const 44)(i32.const 1))
 (call $check (call $write (i32.const ${INHERITED_FD})(i32.const 40)(i32.const 1)(i32.const 48)))`

function guest(body: string, gpu: boolean, exec?: string) {
  // POSIX exec: every descriptor without close-on-exec keeps its number in the successor.
  const request = JSON.stringify({
    executable: exec,
    argv: [exec],
    cwd: "/",
    env: {},
    exactDescriptors: true,
  })
  const execute = exec
    ? `(drop (call $exec (i32.const 256)(i32.const ${request.length}))) (call $exit (i32.const 91))`
    : ""
  const gpuImports = gpu
    ? `(import "runtime_gpu" "open" (func $open (param i32 i32)(result i32)))
    (import "runtime_gpu" "completions" (func (param i32 i32 i32 i64 i32)(result i32)))`
    : ""
  const wat = compiler.parseWat(
    "image.wat",
    `(module ${gpuImports}
    (import "runtime_net" "socket" (func $socket (param i32 i32 i32 i32)(result i32)))
    (import "runtime_net" "connect" (func $connect (param i32 i32 i32)(result i32)))
    (import "runtime_proc" "fd_dup" (func $dup (param i32 i32 i32)(result i32)))
    (import "runtime_proc" "exec" (func $exec (param i32 i32)(result i32)))
    (import "runtime_fs" "cwd_route" (func (result i32)))
    (import "wasi_snapshot_preview1" "fd_read" (func $read (param i32 i32 i32 i32)(result i32)))
    (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32)(result i32)))
    (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
    (memory (export "memory") 1 1)
    (data (i32.const 128) "x")
    (data (i32.const 160) "\\03/service")
    (data (i32.const 256) "${request.replaceAll('"', "\\22")}")
    (func $check (param $err i32) (if (local.get $err) (then (call $exit (local.get $err)))))
    (func (export "_start") ${body} ${execute}))`,
  )
  try {
    return new Uint8Array(wat.toBinary({}).buffer)
  } finally {
    wat.destroy()
  }
}

async function setup() {
  mockDomEnvironment(cleanups)
  const display = createInProcessDisplayWorker({ root: {} })
  const runtime = createRuntime({
    workers: {
      fs: new URL("../browser/fs-worker.ts", import.meta.url),
      processOwner: new URL("../browser/process-owner-worker.ts", import.meta.url),
      preview1: new URL("../browser/preview1-worker.ts", import.meta.url),
      display: () => display.worker,
    },
    filesystem: { storage: "memory" },
  })
  cleanups.push(() => runtime.dispose())
  await runtime.filesystem.mkdirp("/test")
  const clients = queue<DisplayGpuClient>()
  const graphics = (await runtime.display()).createGraphicsSession(clients.push)
  const listener = await listen(runtime)
  const install = (path: string, bytes: Uint8Array) =>
    runtime.filesystem.writeFile(path, bytes, { mode: 0o755 })
  return { runtime, graphics, clients, listener, install }
}

async function listen(runtime: ReturnType<typeof createRuntime>) {
  const directory = await runtime.filesystem.directoryHandle("/")
  let listener: RuntimeLocalListener
  try {
    listener = await (
      await runtime.network()
    ).listenLocal({
      directory: directory.handle,
      name: "service",
      credentials: { pid: 0, uid: 1000, gid: 1000 },
    })
  } finally {
    directory.release()
  }
  cleanups.push(() => listener.close())
  const accepted = queue<Accepted>()
  const replies = queue<Extract<LocalSocketEvent, { op: "reply" }>>()
  listener.port.onmessage = ({ data }: MessageEvent<LocalSocketEvent>) => {
    if (data.op === "accepted") accepted.push(data)
    else replies.push(data)
  }
  const receive = async (client: number) => {
    listener.port.postMessage({ op: "receive", id: 1, client, length: 1, capacity: 0 })
    const reply = await replies.next()
    expect(reply.errno).toBe(0)
    return reply.data
  }
  return { accepted, receive }
}

/** Arrival-ordered values; `next` waits for the oldest one not yet taken. */
function queue<T>() {
  const items: T[] = []
  const waiters: ((value: T) => void)[] = []
  return {
    push: (value: T) => {
      const waiter = waiters.shift()
      if (waiter) waiter(value)
      else items.push(value)
    },
    next: () =>
      items.length ? Promise.resolve(items.shift()!) : new Promise<T>((r) => waiters.push(r)),
  }
}

/** `value`, or a failure naming the exit when the guest ends first. */
function before<T>(value: Promise<T>, running: { readonly result: Promise<unknown> }) {
  return Promise.race([
    value,
    running.result.then((result) => {
      throw new Error("guest exited early " + JSON.stringify(result))
    }),
  ])
}

function controlledStdin() {
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const stream = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) })
  return {
    stream,
    step: () => controller.enqueue(Uint8Array.of(1)),
    close: () => controller.close(),
  }
}

test("a GPU client's connect carries its image generation and live graphics eligibility", async () => {
  const { runtime, graphics, clients, listener, install } = await setup()
  const program = "/test/window"
  // Connecting after open proves the guest saw its open succeed before the session is revoked.
  await install(
    program,
    guest(openGpu + connectAt(0) + awaitStdin + connectAt(4) + awaitStdin, true),
  )
  const stdin = controlledStdin()
  const running = runtime.spawn(program, [], { graphics, stdin: stdin.stream })
  const first = await before(listener.accepted.next(), running)
  const client = await before(clients.next(), running)
  expect(first.credentials.pid).toBe(client.pid)
  expect(first.generation).toBe(client.generation)
  expect(first.graphicsEligible).toBe(true)
  expect(client.signal.aborted).toBe(false)

  graphics.revoke()
  expect(client.signal.aborted).toBe(true)
  stdin.step()
  const second = await before(listener.accepted.next(), running)
  expect(second).toMatchObject({ generation: client.generation, graphicsEligible: false })
  expect(second.credentials.pid).toBe(client.pid)
  stdin.close()
  expect((await running.result).exit).toMatchObject({ code: 0 })
})

test("an image without a graphics session connects ineligible", async () => {
  const { runtime, listener, install } = await setup()
  const program = "/test/plain"
  await install(program, guest(connectAt(0), false))
  const result = runtime.spawn(program, []).result
  const accepted = await listener.accepted.next()
  expect(accepted.graphicsEligible).toBe(false)
  expect(Number.isSafeInteger(accepted.generation)).toBe(true)
  expect(accepted.generation).toBeGreaterThan(0)
  expect((await result).exit).toMatchObject({ code: 0 })
})

test("a socket inherited across exec keeps its connect-time generation; the successor reconnects", async () => {
  const { runtime, graphics, clients, listener, install } = await setup()
  const program = "/test/predecessor"
  await install(program, guest(connectAt(0) + keepInherited + openGpu, true, successorPath))
  await install(successorPath, guest(openGpu + connectAt(4) + writeInherited + awaitStdin, true))
  const stdin = controlledStdin()
  const running = runtime.spawn(program, [], { graphics, stdin: stdin.stream })
  const inherited = await before(listener.accepted.next(), running)
  const predecessor = await before(clients.next(), running)
  expect(inherited).toMatchObject({ generation: predecessor.generation, graphicsEligible: true })

  const successor = await before(clients.next(), running)
  expect(predecessor.signal.aborted).toBe(true)
  expect(successor.signal.aborted).toBe(false)
  expect(successor.pid).toBe(predecessor.pid)
  expect(successor.generation).toBeGreaterThan(predecessor.generation)
  const fresh = await before(listener.accepted.next(), running)
  expect(fresh).toMatchObject({ generation: successor.generation, graphicsEligible: true })
  expect(fresh.client).not.toBe(inherited.client)
  expect(await listener.receive(inherited.client)).toEqual(Uint8Array.of(120))

  stdin.close()
  expect((await running.result).exit).toMatchObject({ code: 0 })
  expect(successor.signal.aborted).toBe(true)
})

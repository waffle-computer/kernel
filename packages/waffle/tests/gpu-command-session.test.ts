import { installCommandGraphics } from "../browser/process-broker/graphics-launch.js"
import type { WorkerProcessTransport } from "../proc/worker-client.js"
import { createDisplayOwner } from "../browser/display/owner.js"
import { enrollGraphics } from "./fixtures/gpu/service-access.js"
import { graphicsOpen } from "./fixtures/gpu/core-fixture.js"
import { afterEach, expect, test, setDefaultTimeout } from "bun:test"
import wabt from "wabt"
import { ENODEV } from "../core/control/errno.js"
import { createRuntime, type DisplayGpuClient, type Runtime } from "../runtime.js"
import * as gpu from "../browser/gpu/service.js"
import {
  GPU_CONNECTION_LIMIT,
  GPU_SURFACE_LIMIT,
  type GraphicsOpen,
} from "../browser/display/protocol.js"
import {
  createInProcessDisplayWorker,
  createVisibleOffscreen,
  mockDomEnvironment,
  mockHtmlCanvas,
} from "./fixtures/display/mock-display.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.js"

setDefaultTimeout(SUBPROCESS_TEST_MS)
const cleanups: (() => unknown)[] = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})

const compiler = await wabt()
const open = "(if (call $open (i32.const 0) (i32.const 0)) (then unreachable))"
const blocked =
  "(drop (call $wait (i32.load (i32.const 0)) (i32.const 32) (i32.const 128) (i64.const -1) (i32.const 4)))"
const program = "/test/window"

function guest(body: string, operation?: "spawn" | "exec") {
  const request = JSON.stringify({
    executable: program,
    argv: [program],
    cwd: "/",
    env: {},
    fds: [],
    ...(operation === "spawn" ? { job: -1 } : {}),
  })
  const perform = "(i32.const 256) (i32.const " + request.length + ")"
  if (operation === "spawn")
    body += `(if (call $wait_job (call $job (call $spawn ${perform})) (i32.const 0) (i32.const 128)) (then unreachable))`
  if (operation === "exec") body += `(drop (call $exec ${perform})) unreachable`
  const imports =
    operation === "spawn"
      ? ""
      : `
    (import "runtime_gpu" "open" (func $open (param i32 i32)(result i32)))
    (import "runtime_gpu" "completions" (func $wait (param i32 i32 i32 i64 i32)(result i32)))`

  const wat = compiler.parseWat(
    "gpu.wat",
    `(module ${imports}
    (import "wasi_snapshot_preview1" "fd_read" (func $read (param i32 i32 i32 i32)(result i32)))
    (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32)(result i32)))
    (import "runtime_proc" "spawn" (func $spawn (param i32 i32)(result i32)))
    (import "runtime_proc" "job_of" (func $job (param i32)(result i32)))
    (import "runtime_proc" "wait_job" (func $wait_job (param i32 i32 i32)(result i32)))
    (import "runtime_fs" "cwd_route" (func (result i32)))
    (import "runtime_proc" "exec" (func $exec (param i32 i32)(result i32)))
    (memory (export "memory") 1 1)
    (data (i32.const 256) "${request.replaceAll('"', "\\22")}")
    (func (export "_start") ${body}))`,
  )
  try {
    return wat.toBinary({}).buffer
  } finally {
    wat.destroy()
  }
}

async function setup(loadGpu?: () => Promise<typeof gpu>) {
  mockDomEnvironment(cleanups)
  const events: string[] = []
  const worker = createInProcessDisplayWorker({ root: {}, loadGpu }, events)
  const runtime = createRuntime({
    workers: {
      fs: new URL("../browser/fs-worker.ts", import.meta.url),
      processOwner: new URL("../browser/process-owner-worker.ts", import.meta.url),
      preview1: new URL("../browser/preview1-worker.ts", import.meta.url),
      display: () => worker.worker,
    },
    filesystem: { storage: "memory" },
  })
  cleanups.push(() => runtime.dispose())
  await runtime.filesystem.mkdirp("/test")
  const display = await runtime.display()
  const first = Promise.withResolvers<DisplayGpuClient>()
  const clients: DisplayGpuClient[] = []
  const graphics = display.createGraphicsSession((client) => {
    clients.push(client)
    first.resolve(client)
  })
  const surface = (id: number) =>
    display.createSurface(mockHtmlCanvas(createVisibleOffscreen(id).canvas))
  const install = (path: string, bytes: Uint8Array) =>
    runtime.filesystem.writeFile(path, bytes, { mode: 0o755 })
  return { runtime, events, worker, clients, graphics, surface, first: first.promise, install }
}

async function requireOpen(
  first: Promise<DisplayGpuClient>,
  running: ReturnType<Runtime["spawn"]>,
) {
  return Promise.race([
    first,
    running.result.then((result) => {
      throw new Error("GPU command exited before open " + JSON.stringify(result))
    }),
  ])
}

test("a PTY shell passes eligibility to its child, whose first open owns one connection and dynamic bindings", async () => {
  const { runtime, install, graphics, worker, first, surface, clients } = await setup()
  await install("/shell", guest("", "spawn"))
  await install(program, guest(open + blocked))
  const terminal = runtime.openTerminal()
  cleanups.push(() => terminal.close())
  const running = runtime.spawn("/shell", [], { graphics, terminal })
  const client = await requireOpen(first, running)
  expect(clients).toHaveLength(1)
  expect(worker.service()!.snapshot().connections).toBe(1)
  const surfaces = Array.from({ length: GPU_SURFACE_LIMIT + 1 }, (_, i) => surface(i + 1))
  const bindings = await Promise.all(
    surfaces.slice(0, GPU_SURFACE_LIMIT).map((item) => client.bind(item, 1)),
  )
  expect(worker.service()!.snapshot().gpuBindings).toBe(GPU_SURFACE_LIMIT)
  await expect(client.bind(surfaces.at(-1)!, 1)).rejects.toThrow()
  await bindings[0]!.dispose()
  await expect(bindings[0]!.commit(1)).rejects.toThrow()
  const fresh = await client.bind(surfaces[0]!, 2)
  expect(fresh.id).not.toBe(bindings[0]!.id)
  surfaces[1]!.dispose()
  expect(worker.service()!.snapshot()).toMatchObject({
    connections: 1,
    gpuBindings: GPU_SURFACE_LIMIT - 1,
  })
  graphics.revoke()
  await expect(client.bind(surfaces.at(-1)!, 1)).rejects.toThrow()
  await running.result
  expect(worker.service()!.snapshot()).toMatchObject({ connections: 0, gpuBindings: 0 })
})

test("exec enrols the pre-reserved successor, rejects a competing open and retires it on exit", async () => {
  const { runtime, install, graphics, worker, events } = await setup()
  await install("/shell", guest(open, "exec"))
  await install(
    program,
    guest(
      open +
        "(if (i32.ge_s (call $open (i32.const 0)(i32.const 4)) (i32.const 0)) (then unreachable))",
    ),
  )
  const result = await runtime.spawn("/shell", [], { graphics }).result
  expect(result.exit).toMatchObject({ code: 0 })
  expect(events.filter((event) => event === "req:open")).toHaveLength(2)
  expect(events).toContain("reply:retired")
  expect(events.indexOf("reply:retired")).toBeLessThan(events.lastIndexOf("req:open"))
  expect(worker.service()!.snapshot().connections).toBe(0)
})

test("idle GPU importers outnumber the connection budget without starting a display worker", async () => {
  const { runtime, graphics, install, worker } = await setup()
  await install(
    program,
    guest(`
    (i32.store (i32.const 0) (i32.const 16))
    (i32.store (i32.const 4) (i32.const 1))
    (if (call $write (i32.const 1) (i32.const 0) (i32.const 1) (i32.const 8)) (then unreachable))
    (if (call $read (i32.const 0) (i32.const 0) (i32.const 1) (i32.const 8)) (then unreachable))`),
  )
  const idle = Array.from({ length: GPU_CONNECTION_LIMIT + 1 }, () => {
    const ready = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const stdin = new ReadableStream<Uint8Array>({
      start: (controller) => release.promise.then(() => controller.close()),
    })
    const command = runtime.spawn(program, [], {
      graphics,
      stdin,
      stdout: {
        onChunk: () => {
          ready.resolve()
          return undefined
        },
      },
    })
    const entered = Promise.race([
      ready.promise,
      command.result.then(() => {
        throw new Error("early idle guest exit")
      }),
    ])
    return { entered, release, command }
  })
  try {
    await Promise.all(idle.map((item) => item.entered))
    expect(worker.service()).toBeUndefined()
    await install("/active", guest(open))
    expect((await runtime.spawn("/active", [], { graphics }).result).exit).toMatchObject({
      code: 0,
    })
  } finally {
    for (const item of idle) item.release.resolve()
  }
  const results = await Promise.all(idle.map((item) => item.command.result))
  expect(results.every((result) => result.exit?.code === 0)).toBe(true)
  expect(worker.service()!.snapshot().connections).toBe(0)
})

test("stopping a command revokes its live client without revoking the session", async () => {
  const { runtime, install, graphics, first, surface, worker } = await setup()
  await install(program, guest(open + blocked))
  const running = runtime.spawn(program, [], { graphics })
  const client = await requireOpen(first, running)
  await running.kill()
  await expect(client.bind(surface(1), 1)).rejects.toThrow()
  expect(worker.service()!.snapshot().connections).toBe(0)
  await install("/next", guest(open))
  const result = await runtime.spawn("/next", [], { graphics }).result
  expect(result.exit).toMatchObject({ code: 0 })
})

test("a file with GPU imports starts without a session and never starts the display", async () => {
  const { runtime, install, worker } = await setup()
  const noDevice = `(i32.ne (call $open (i32.const 0)(i32.const 0)) (i32.const ${-ENODEV}))`
  await install(program, guest(`(if ${noDevice} (then unreachable))`))
  const result = await runtime.spawn(program, []).result
  expect(result.exit).toMatchObject({ kind: "exited", code: 0 })
  expect(worker.service()).toBeUndefined()
})

test("revoking the session mid-open excludes the delayed service and wakes the guest", async () => {
  const started = Promise.withResolvers<void>()
  const loading = Promise.withResolvers<typeof gpu>()
  const { runtime, install, graphics, clients, worker } = await setup(() => {
    started.resolve()
    return loading.promise
  })
  await install(
    program,
    guest("(if (i32.eqz (call $open (i32.const 0)(i32.const 0))) (then unreachable))"),
  )
  const running = runtime.spawn(program, [], { graphics })
  await Promise.race([
    started.promise,
    running.result.then((result) => {
      throw new Error(JSON.stringify(result))
    }),
  ])
  graphics.revoke()
  loading.resolve(gpu)
  expect((await running.result).exit).toMatchObject({ code: 0 })
  expect(clients).toHaveLength(0)
  expect(worker.service()!.snapshot().connections).toBe(0)
})

test("an explicit grant binds a window only after its connection opens and removes it independently", async () => {
  mockDomEnvironment(cleanups)
  const worker = createInProcessDisplayWorker({ root: {}, gpu })
  const owner = createDisplayOwner(() => {}, {
    commandBytes: 4096,
    completionBytes: 4096,
    worker: () => worker.worker,
  })
  cleanups.push(() => owner.dispose())
  const first = owner.display.createSurface(mockHtmlCanvas(createVisibleOffscreen(1).canvas))
  const second = owner.display.createSurface(mockHtmlCanvas(createVisibleOffscreen(2).canvas))
  const grant = owner.display.grant({ gpu: true, surfaces: [first] })
  cleanups.push(() => grant.connection.port.close())
  enrollGraphics(grant)
  await expect(grant.bind(1, second, 1)).rejects.toThrow()
  const request = graphicsOpen()
  grant.connection.port.postMessage(request)
  expect(await openStatus(request)).toBe(1)
  const binding = await grant.bind(1, second, 1)
  await expect(binding.commit(1)).rejects.toThrow()
  first.dispose()
  expect(worker.service()!.snapshot()).toMatchObject({ connections: 1, gpuBindings: 1 })
  await binding.dispose()
  expect(worker.service()!.snapshot()).toMatchObject({ connections: 1, gpuBindings: 0 })
  grant.dispose()
  await grant.retired()
})

async function openStatus(request: GraphicsOpen) {
  const control = new Int32Array(request.control)
  while (Atomics.load(control, 0) === 0) await Atomics.waitAsync(control, 0, 0, 1000).value
  return Atomics.load(control, 0)
}

test("the private port serializes two open envelopes even while the GPU backend is loading", async () => {
  mockDomEnvironment(cleanups)
  const loading = Promise.withResolvers<typeof gpu>()
  const worker = createInProcessDisplayWorker({ root: {}, loadGpu: () => loading.promise })
  const owner = createDisplayOwner(() => {}, {
    commandBytes: 4096,
    completionBytes: 4096,
    worker: () => worker.worker,
  })
  cleanups.push(() => owner.dispose())
  const opened: DisplayGpuClient[] = []
  const session = owner.display.createGraphicsSession((client) => opened.push(client))
  const command = installCommandGraphics({} as WorkerProcessTransport, session, owner.display)
  const launch = command.session.launch({
    pid: 7,
    generation: 1,
    signal: command.signal,
    active: () => !command.signal.aborted,
  })
  cleanups.push(() => launch.connection.port.close())
  cleanups.push(() => session.revoke())
  enrollGraphics(launch)
  expect(worker.service()).toBeUndefined()
  const pending = graphicsOpen(1)
  const competing = graphicsOpen(2)
  launch.connection.port.postMessage(pending)
  launch.connection.port.postMessage(competing)
  expect(await openStatus(competing)).toBeLessThan(0)
  expect(Atomics.load(new Int32Array(pending.control), 0)).toBe(0)
  expect(opened).toHaveLength(0)
  loading.resolve(gpu)
  expect(await openStatus(pending)).toBe(1)
  expect(opened).toHaveLength(1)
  expect(worker.service()!.snapshot().connections).toBe(1)
  session.revoke()
  await launch.retired()
  expect(worker.service()!.snapshot().connections).toBe(0)
})

import { afterEach, expect, test, setDefaultTimeout } from "bun:test"
import wabt from "wabt"
import { createRuntime, type DisplayGpuClient, type Runtime } from "../runtime.js"
import * as gpu from "../browser/gpu/service.js"
import { GPU_CONNECTION_LIMIT, GPU_SURFACE_LIMIT } from "../browser/display/protocol.js"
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
  await install(program, guest(""))
  const idle = Array.from({ length: GPU_CONNECTION_LIMIT + 1 }, () =>
    runtime.spawn(program, [], { graphics }),
  )
  const results = await Promise.all(idle.map((cmd) => cmd.result))
  expect(results.every((result) => result.exit?.code === 0)).toBe(true)
  expect(worker.service()).toBeUndefined()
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

test("a missing session refuses raw GPU imports before the display starts", async () => {
  const { runtime, install, worker } = await setup()
  await install(program, guest(open))
  const result = await runtime.spawn(program, []).result
  expect(result.exit?.kind).toBe("start-failed")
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

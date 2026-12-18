import { afterEach, expect, setDefaultTimeout, spyOn, test } from "bun:test"
import wabt from "wabt"
import { EBADF, EINVAL, ENODEV, EPIPE } from "../core/control/errno.js"
import { InterruptModuleCache } from "../interrupt/loader-internal.js"
import { createRuntime, type DisplayGpuClient } from "../runtime.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import {
  createInProcessDisplayWorker,
  mockDomEnvironment,
} from "./fixtures/display/mock-display.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.js"

// A program that links WebGPU starts without a graphics session, as a Linux program linked to GPU
// libraries starts on a machine without a GPU. Guests print each status as one i32.

setDefaultTimeout(SUBPROCESS_TEST_MS)
const cleanups: (() => unknown)[] = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})

const compiler = await wabt()
const WINDOW = "/usr/bin/window"
const PARENT = "/usr/bin/parent"
/** An executable file that no program registered. */
const FILE = "/test/window"
const OUTSIDE = "(i32.const -16)"

const gpuImports = `
  (import "runtime_gpu" "open" (func $open (param i32 i32)(result i32)))
  (import "runtime_gpu" "append" (func $append (param i32 i32 i32)(result i32)))
  (import "runtime_gpu" "completions" (func $completions (param i32 i32 i32 i64 i32)(result i32)))
  (import "runtime_gpu" "payload" (func $payload (param i32 i32 i32 i32)(result i32)))
  (import "runtime_gpu" "close" (func $close (param i32)(result i32)))`
const processImports = `
  (import "runtime_fs" "cwd_route" (func (result i32)))
  (import "runtime_proc" "spawn" (func $spawn (param i32 i32)(result i32)))
  (import "runtime_proc" "job_of" (func $job (param i32)(result i32)))
  (import "runtime_proc" "wait_job" (func $wait_job (param i32 i32 i32)(result i32)))
  (import "runtime_proc" "waitid" (func $waitid (param i32 i32 i32 i32)(result i32)))
  (import "runtime_proc" "exec" (func $exec (param i32 i32)(result i32)))`
const forkImports = `
  (import "runtime_proc" "fork_begin" (func $fork_begin (result i32)))
  (import "runtime_proc" "fork_exit" (func $fork_exit (param i32)(result i32)))
  (import "runtime_proc" "fork_restore" (func $fork_restore (result i32)))`
const readImport = `
  (import "wasi_snapshot_preview1" "fd_read" (func $read (param i32 i32 i32 i32)(result i32)))`
const writeImport = `
  (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32)(result i32)))`
/** Print one status; the iovec at 0 names the word at 8. */
const report = `
  (func $report (param $status i32)
    (i32.store (i32.const 0) (i32.const 8))
    (i32.store (i32.const 4) (i32.const 4))
    (i32.store (i32.const 8) (local.get $status))
    (if (call $write (i32.const 1)(i32.const 0)(i32.const 1)(i32.const 12)) (then unreachable)))`

const print = (call: string) => `(call $report ${call})`
/**
 * Open the GPU and print the status, but only if the output word kept the value it held before: a
 * parent that ignores how its child ended still shows a failed check as missing output.
 */
const openGpu = `
  (i32.store (i32.const 64) (i32.const 1234))
  (call $open (i32.const 0)(i32.const 64))
  (if (i32.ne (i32.load (i32.const 64)) (i32.const 1234)) (then unreachable))
  (call $report)`

/** Every call that names a connection, made with IDs no `open` returned, and what it reports. */
const unopened: readonly (readonly [call: string, status: number])[] = [
  ["(call $append (i32.const 0)(i32.const 64)(i32.const 8))", -EBADF],
  ["(call $append (i32.const 1)(i32.const 64)(i32.const 8))", -EBADF],
  [`(call $append (i32.const 1)${OUTSIDE}(i32.const 64))`, -EINVAL],
  [
    "(call $completions (i32.const 1)(i32.const 64)(i32.const 64)(i64.const -1)(i32.const 16))",
    -EBADF,
  ],
  [
    `(call $completions (i32.const 1)(i32.const 64)(i32.const 64)(i64.const -1)${OUTSIDE})`,
    -EINVAL,
  ],
  ["(call $payload (i32.const 1)(i32.const 64)(i32.const 128)(i32.const 8))", -EBADF],
  [`(call $payload (i32.const 1)${OUTSIDE}(i32.const 128)(i32.const 8))`, -EINVAL],
  [`(call $payload (i32.const 1)(i32.const 64)${OUTSIDE}(i32.const 64))`, -EINVAL],
  ["(call $close (i32.const 0))", -EBADF],
  ["(call $close (i32.const 1))", -EBADF],
]
const callUnopened = unopened.map(([call]) => print(call)).join("\n")
const unopenedStatuses = unopened.map(([, status]) => status)

function compile(source: string) {
  const wat = compiler.parseWat("gpu-absent.wat", source, { threads: true })
  try {
    return new Uint8Array(wat.toBinary({}).buffer)
  } finally {
    wat.destroy()
  }
}

function program(body: string, imports = gpuImports) {
  return compile(`(module ${imports} ${writeImport}
    (memory (export "memory") 1 1)
    ${report}
    (func (export "_start") ${body}))`)
}

/** The main thread starts one thread, waits for it, then runs the same `body`. */
function threadedProgram(body: string) {
  return compile(`(module
    (import "env" "memory" (memory 1 2 shared))
    (import "wasi" "thread-spawn" (func $thread_spawn (param i32)(result i32)))
    (import "wasi_snapshot_preview1" "sched_yield" (func $yield (result i32)))
    ${gpuImports} ${writeImport}
    ${report}
    (func (export "_start")
      (if (i32.lt_s (call $thread_spawn (i32.const 0)) (i32.const 0)) (then unreachable))
      (loop $wait
        (drop (call $yield))
        (br_if $wait (i32.eqz (i32.atomic.load (i32.const 256)))))
      ${body})
    (func (export "wasi_thread_start") (param i32 i32)
      ${body}
      (i32.atomic.store (i32.const 256) (i32.const 1))))`)
}

const Launch = { Spawn: "spawn", Exec: "exec", Fork: "fork" } as const
type Launch = (typeof Launch)[keyof typeof Launch]
/** Printed once a guest runs; the guest then waits for one byte on stdin. */
const RUNNING = 1
const awaitStdin = `
  ${print(`(i32.const ${RUNNING})`)}
  (i32.store (i32.const 16) (i32.const 40))
  (i32.store (i32.const 20) (i32.const 1))
  (if (call $read (i32.const 0)(i32.const 16)(i32.const 1)(i32.const 28)) (then unreachable))`

/** `waitid` for one exited child, and the typed job wait, both with a clean exit. */
const P_PID = 1
const WEXITED = 4
const CLD_EXITED = 1

function launchTarget(launch: Launch, length: number) {
  const target = `(i32.const 1024)(i32.const ${length})`
  if (launch === Launch.Exec) return `(drop (call $exec ${target})) unreachable`
  if (launch === Launch.Spawn)
    return `
      (if (call $wait_job (call $job (call $spawn ${target}))(i32.const 0)(i32.const 128)) (then unreachable))
      (if (i64.ne (i64.load (i32.const 128)) (i64.const 0)) (then unreachable))`
  return `
    (if (call $fork_begin) (then unreachable))
    (if (i32.ne (call $exec ${target}) (i32.const 1)) (then unreachable))
    (if (call $waitid (i32.const ${P_PID})(call $fork_restore)(i32.const ${WEXITED})(i32.const 128)) (then unreachable))
    (if (i32.ne (i32.load (i32.const 132)) (i32.const ${CLD_EXITED})) (then unreachable))
    (if (i32.load (i32.const 136)) (then unreachable))`
}

interface ParentOptions {
  readonly launch: Launch
  readonly target: string
  readonly imports?: string
  /** Guest code that runs before the launch. */
  readonly before?: string
}

/** A process that starts `target` through `runtime_proc`. It links no GPU unless `imports` does. */
function parentProgram({ launch, target, imports = "", before = "" }: ParentOptions) {
  const request = JSON.stringify({
    executable: target,
    argv: [target],
    cwd: "/",
    env: {},
    exactDescriptors: true,
    ...(launch === Launch.Spawn ? { job: -1 } : {}),
  })
  return compile(`(module ${imports} ${processImports} ${forkImports} ${readImport} ${writeImport}
    (memory (export "memory") 1 1)
    (data (i32.const 1024) "${request.replaceAll('"', "\\22")}")
    ${report}
    (func (export "_start") ${before} ${launchTarget(launch, request.length)}))`)
}

type Images = Readonly<Record<string, Uint8Array<ArrayBuffer>>>

async function setup(programs: Images, files: Images = {}) {
  mockDomEnvironment(cleanups)
  const worker = createInProcessDisplayWorker({ root: {} })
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
  await installPrograms(runtime, [
    defineProgramPackage({
      name: "gpu-absent",
      programs: Object.entries(programs).map(([path, bytes]) => ({
        path,
        source: async () => bytes,
      })),
    }),
  ])
  await runtime.filesystem.mkdirp("/test")
  for (const [path, bytes] of Object.entries(files))
    await runtime.filesystem.writeFile(path, bytes, { mode: 0o755 })
  return { runtime, worker }
}

function statuses(stdout: Uint8Array) {
  const view = new DataView(stdout.buffer, stdout.byteOffset, stdout.byteLength)
  return Array.from({ length: stdout.byteLength / 4 }, (_, i) => view.getInt32(i * 4, true))
}

/** Run `path` without a session and return what it printed. */
async function printed(path: string, programs: Images, files?: Images) {
  const { runtime, worker } = await setup(programs, files)
  const result = await runtime.spawn(path, []).result
  expect(result.exit).toMatchObject({ kind: "exited", code: 0 })
  expect(worker.service()).toBeUndefined()
  return statuses(result.stdout.bytes)
}

test("a program that links WebGPU starts without a session and finds no device", async () => {
  const window = program(openGpu + callUnopened + openGpu)
  expect(await printed(WINDOW, { [WINDOW]: window })).toEqual(
    [-ENODEV].concat(unopenedStatuses, -ENODEV),
  )
})

for (const [kind, build] of [
  ["single-threaded", program],
  ["threaded", threadedProgram],
] as const) {
  test(`a ${kind} program's unopened connection reports the same errors with and without a session`, async () => {
    const { runtime } = await setup({ [WINDOW]: build(callUnopened) })
    const display = await runtime.display()
    const graphics = display.createGraphicsSession(() => {})
    const granted = await runtime.spawn(WINDOW, [], { graphics }).result
    const absent = await runtime.spawn(WINDOW, []).result
    expect(granted.exit).toMatchObject({ kind: "exited", code: 0 })
    expect(absent.exit).toMatchObject({ kind: "exited", code: 0 })
    expect(statuses(granted.stdout.bytes).slice(0, unopened.length)).toEqual(unopenedStatuses)
    expect(statuses(absent.stdout.bytes)).toEqual(statuses(granted.stdout.bytes))
  })
}

test("every thread of a program without a session finds no device", async () => {
  const image = [-ENODEV].concat(unopenedStatuses)
  expect(await printed(WINDOW, { [WINDOW]: threadedProgram(openGpu + callUnopened) })).toEqual(
    image.concat(image),
  )
})

for (const launch of Object.values(Launch)) {
  test(`a program started by ${launch} from a process without a session finds no device`, async () => {
    const programs = {
      [PARENT]: parentProgram({ launch, target: WINDOW }),
      [WINDOW]: program(openGpu),
    }
    expect(await printed(PARENT, programs)).toEqual([-ENODEV])
  })
}

test("a program that links WebGPU forks without a session, and parent and child find no device", async () => {
  const forks = program(
    `(if (call $fork_begin) (then unreachable))
     ${openGpu}
     (if (i32.ne (call $fork_exit (i32.const 0)) (i32.const 1)) (then unreachable))
     (if (i32.le_s (call $fork_restore) (i32.const 0)) (then unreachable))
     ${openGpu}`,
    gpuImports + forkImports,
  )
  expect(await printed(WINDOW, { [WINDOW]: forks })).toEqual([-ENODEV, -ENODEV])
})

for (const [module, name] of [
  ["runtime_gpu", "missing"],
  ["runtime_missing", "open"],
] as const) {
  test(`an unknown ${module}.${name} import is still refused without a session`, async () => {
    const unknown = program("", `${gpuImports} (import "${module}" "${name}" (func))`)
    const { runtime } = await setup({ [WINDOW]: unknown })
    expect((await runtime.spawn(WINDOW, []).result).exit?.kind).toBe("start-failed")
  })
}

for (const [kind, build, images] of [
  ["single-threaded", program, 1],
  ["threaded", threadedProgram, 2],
] as const) {
  test(`an unregistered ${kind} file that links WebGPU starts without a session and finds no device`, async () => {
    const expected = Array.from({ length: images }, () => -ENODEV)
    expect(await printed(FILE, {}, { [FILE]: build(openGpu) })).toEqual(expected)
  })
}

for (const launch of Object.values(Launch)) {
  test(`an unregistered file started by ${launch} without a session finds no device`, async () => {
    const files = {
      "/test/parent": parentProgram({ launch, target: FILE }),
      [FILE]: program(openGpu),
    }
    expect(await printed("/test/parent", {}, files)).toEqual([-ENODEV])
  })
}

/** Run `path` under a session that is revoked once the guest has printed `RUNNING`. */
async function printedAcrossRevocation(path: string, files: Images) {
  const { runtime, worker } = await setup({}, files)
  const display = await runtime.display()
  const clients: DisplayGpuClient[] = []
  const graphics = display.createGraphicsSession((client) => clients.push(client))
  const stdin = new TransformStream<Uint8Array, Uint8Array>()
  const writer = stdin.writable.getWriter()
  const running = Promise.withResolvers<void>()
  const output: number[] = []
  const command = runtime.spawn(path, [], {
    graphics,
    stdin: stdin.readable,
    stdout: {
      onChunk: (chunk) => {
        output.push(...statuses(chunk))
        if (output.includes(RUNNING)) running.resolve()
        return undefined
      },
    },
  })
  await Promise.race([
    running.promise,
    command.result.then((result) => {
      throw new Error("guest exited early " + JSON.stringify(result.exit))
    }),
  ])
  const opened = clients.length
  graphics.revoke()
  await writer.write(Uint8Array.of(1))
  const result = await command.result
  expect(result.exit).toMatchObject({ kind: "exited", code: 0 })
  expect(clients).toHaveLength(opened)
  expect(worker.service()?.snapshot().connections ?? 0).toBe(0)
  return { output, opened }
}

for (const launch of Object.values(Launch)) {
  test(`an unregistered file started by ${launch} after its session was revoked finds no device`, async () => {
    const parent = parentProgram({ launch, target: FILE, before: awaitStdin })
    const files = { "/test/parent": parent, [FILE]: program(openGpu) }
    expect(await printedAcrossRevocation("/test/parent", files)).toEqual({
      output: [RUNNING, -ENODEV],
      opened: 0,
    })
  })
}

/** Hold the second file compiled, which is the one the parent starts, until `release`. */
function holdChildCompile() {
  const held = Promise.withResolvers<void>()
  const released = Promise.withResolvers<void>()
  const compile = InterruptModuleCache.prototype.compileRevision
  let compiled = 0
  const spy = spyOn(InterruptModuleCache.prototype, "compileRevision").mockImplementation(
    async function (this: InterruptModuleCache, ...args) {
      compiled += 1
      if (compiled === 2) {
        held.resolve()
        await released.promise
      }
      return compile.apply(this, args)
    },
  )
  cleanups.push(() => spy.mockRestore())
  cleanups.push(() => released.resolve())
  return { held: held.promise, release: released.resolve }
}

for (const launch of Object.values(Launch)) {
  test(`an unregistered file whose session is revoked while ${launch} loads it finds no device`, async () => {
    const { runtime, worker } = await setup(
      {},
      { "/test/parent": parentProgram({ launch, target: FILE }), [FILE]: program(openGpu) },
    )
    const display = await runtime.display()
    const clients: DisplayGpuClient[] = []
    const graphics = display.createGraphicsSession((client) => clients.push(client))
    const child = holdChildCompile()
    const command = runtime.spawn("/test/parent", [], { graphics })
    await Promise.race([
      child.held,
      command.result.then((result) => {
        throw new Error("parent exited before loading its child " + JSON.stringify(result.exit))
      }),
    ])
    graphics.revoke()
    child.release()
    const result = await command.result
    expect(result.exit).toMatchObject({ kind: "exited", code: 0 })
    expect(statuses(result.stdout.bytes)).toEqual([-ENODEV])
    expect(clients).toHaveLength(0)
    expect(worker.service()?.snapshot().connections ?? 0).toBe(0)
  })
}

/** `open` succeeds here, so its output word changes and `openGpu` does not apply. */
const openDevice = print("(call $open (i32.const 0)(i32.const 64))")

for (const launch of [Launch.Spawn, Launch.Exec]) {
  test(`a file started by ${launch} from a revoked GPU holder finds no device, and the holder keeps -EPIPE`, async () => {
    const holder = parentProgram({
      launch,
      target: FILE,
      imports: gpuImports,
      before: openDevice + awaitStdin + openGpu,
    })
    const files = { "/test/holder": holder, [FILE]: program(openGpu) }
    expect(await printedAcrossRevocation("/test/holder", files)).toEqual({
      output: [0, RUNNING, -EPIPE, -ENODEV],
      opened: 1,
    })
  })
}

test("an image granted a GPU before its session was revoked gets -EPIPE from its first open", async () => {
  const idle = program(awaitStdin + openGpu, gpuImports + readImport)
  expect(await printedAcrossRevocation(FILE, { [FILE]: idle })).toEqual({
    output: [RUNNING, -EPIPE],
    opened: 0,
  })
})

for (const [defect, declaration] of [
  ["an unknown import", '(import "runtime_gpu" "missing" (func))'],
  ["a wrong signature", '(import "runtime_gpu" "open" (func (param i32)(result i32)))'],
] as const) {
  test(`an unregistered file with ${defect} in runtime_gpu is still refused with ENOEXEC`, async () => {
    const { runtime } = await setup({}, { [FILE]: program("", declaration) })
    expect((await runtime.spawn(FILE, []).result).exit).toMatchObject({
      kind: "start-failed",
      code: 8,
      error: "ENOEXEC",
    })
  })
}

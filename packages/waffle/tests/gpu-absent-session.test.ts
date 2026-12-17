import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import wabt from "wabt"
import { EBADF, EINVAL, ENODEV } from "../core/control/errno.js"
import { createRuntime } from "../runtime.js"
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
  (import "runtime_proc" "exec" (func $exec (param i32 i32)(result i32)))`
const forkImports = `
  (import "runtime_proc" "fork_begin" (func $fork_begin (result i32)))
  (import "runtime_proc" "fork_exit" (func $fork_exit (param i32)(result i32)))
  (import "runtime_proc" "fork_restore" (func $fork_restore (result i32)))`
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
/** Open the GPU and print the status. The output word must keep the value it held before. */
const openGpu = `
  (i32.store (i32.const 64) (i32.const 1234))
  ${print("(call $open (i32.const 0)(i32.const 64))")}
  (if (i32.ne (i32.load (i32.const 64)) (i32.const 1234)) (then unreachable))`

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

/** A process that links no GPU and starts `WINDOW` through `runtime_proc`. */
function parentProgram(operation: "spawn" | "exec") {
  const request = JSON.stringify({
    executable: WINDOW,
    argv: [WINDOW],
    cwd: "/",
    env: {},
    exactDescriptors: true,
    ...(operation === "spawn" ? { job: -1 } : {}),
  })
  const target = `(i32.const 1024)(i32.const ${request.length})`
  const body =
    operation === "spawn"
      ? `(if (call $wait_job (call $job (call $spawn ${target}))(i32.const 0)(i32.const 128)) (then unreachable))`
      : `(drop (call $exec ${target})) unreachable`
  return compile(`(module ${processImports}
    (memory (export "memory") 1 1)
    (data (i32.const 1024) "${request.replaceAll('"', "\\22")}")
    (func (export "_start") ${body}))`)
}

async function setup(programs: Readonly<Record<string, Uint8Array<ArrayBuffer>>>) {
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
  return { runtime, worker }
}

function statuses(stdout: Uint8Array) {
  const view = new DataView(stdout.buffer, stdout.byteOffset, stdout.byteLength)
  return Array.from({ length: stdout.byteLength / 4 }, (_, i) => view.getInt32(i * 4, true))
}

/** Run `path` without a session and return what it printed. */
async function printed(programs: Readonly<Record<string, Uint8Array<ArrayBuffer>>>, path: string) {
  const { runtime, worker } = await setup(programs)
  const result = await runtime.spawn(path, []).result
  expect(result.exit).toMatchObject({ kind: "exited", code: 0 })
  expect(worker.service()).toBeUndefined()
  return statuses(result.stdout.bytes)
}

test("a program that links WebGPU starts without a session and finds no device", async () => {
  const window = program(openGpu + callUnopened + openGpu)
  expect(await printed({ [WINDOW]: window }, WINDOW)).toEqual(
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
  expect(await printed({ [WINDOW]: threadedProgram(openGpu + callUnopened) }, WINDOW)).toEqual(
    image.concat(image),
  )
})

for (const operation of ["spawn", "exec"] as const) {
  test(`a program started by ${operation} from a process without a session finds no device`, async () => {
    const programs = { [PARENT]: parentProgram(operation), [WINDOW]: program(openGpu) }
    expect(await printed(programs, PARENT)).toEqual([-ENODEV])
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
  expect(await printed({ [WINDOW]: forks }, WINDOW)).toEqual([-ENODEV, -ENODEV])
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

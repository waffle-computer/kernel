import assert from "node:assert/strict"
import { MAX_PROCESS_THREADS } from "../../core/control/thread-limits.js"
import { inspectSharedMemorySource, inspectStaticCommand } from "../../memory/declarations.js"
import { WasiThreads, WasmSection } from "../../memory/wasm-format.js"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { availableParallelism, tmpdir } from "node:os"
import { basename, join, resolve } from "node:path"
import {
  functionNames,
  wasiBuildConfiguration,
  wasiSjljCompileFlags,
  wasiSjljLinkFlags,
  WASI_THREADS_TARGET,
} from "../../../../tools/program-build-tools.ts"
import { readWasiLibcSource } from "../../../../tools/wasi-libc-install.ts"
import { cThreadCompilerEnvironment } from "../../scripts/build-c-thread-fixture.ts"
import { developmentSysroot, pinnedFixtureSysroot } from "../../scripts/fixture-sysroot.ts"
import { CommandCleanupError, startOwned, type OwnedCommand } from "../../scripts/owned-command.ts"
import {
  computePthreadCacheKey,
  prepareCachedArtifacts,
  resolveCacheRoot,
  type PthreadCacheRecipe,
} from "./cache.ts"
import { busyPage, signalLocks } from "./page.js"

const singleton = "exit-only"
const explicitExit = "exit"
const threadExec = "exec"
const signalWait = "sigwait"
const maskedWait = "maskwait"
/** Programs that call `pthread_exit` or `siglongjmp` link libc's unwinding. */
const unwinding: readonly string[] = [explicitExit, threadExec, signalWait, maskedWait, signalLocks]
const cancelProbe = "cancel"
const blockedWrites = "writes"
const writeHandlers = "write-handlers"
/** Programs that use Unix sockets. */
const sockets: readonly string[] = [cancelProbe, blockedWrites, writeHandlers]
// Copied Open POSIX Test Suite programs, named posix-<interface>-<test>.
const openPosix = join(import.meta.dir, "vendor", "open-posix")
/** The pinned libc's own program for signals that arrive while it holds a lock. */
const signalLocksSource = `scripts/${signalLocks}.c`
/** It jumps out of a handler, and wraps the host call to place a signal inside `close`. */
const signalLocksFlags: readonly string[] = Array.from<string>(wasiSjljCompileFlags).concat(
  wasiSjljLinkFlags,
  "-Wl,--wrap=__wasi_fd_close",
)
const MIB = 1024 * 1024
/** Programs that use a named semaphore, by the call they test. */
const semaphoreTests: Readonly<Record<string, readonly string[]>> = {
  close: ["1-1", "2-1", "3-1", "3-2"],
  getvalue: ["1-1", "2-1", "4-1", "5-1"],
  open: ["1-1", "1-2", "1-3", "1-4", "2-1", "2-2", "3-1", "4-1", "5-1", "6-1", "10-1", "15-1"],
  post: ["1-1", "1-2", "2-1", "4-1", "5-1", "6-1"],
  unlink: ["1-1", "2-1", "5-1", "6-1", "7-1", "9-1"],
  wait: ["1-1", "1-2", "3-1", "5-1", "11-1", "12-1"],
}
const semaphorePrograms = Object.entries(semaphoreTests).flatMap(([call, tests]) =>
  tests.map((test) => `posix-sem-${call}-${test}`),
)
const threadedSemaphorePrograms: readonly string[] = [
  "posix-sem-unlink-7-1",
  "posix-sem-unlink-9-1",
]
const unthreaded: ReadonlySet<string> = new Set(
  [singleton, writeHandlers, "posix-kill-2-1", "posix-kill-3-1", "posix-kill-7-1"].concat(
    semaphorePrograms.filter((program) => !threadedSemaphorePrograms.includes(program)),
  ),
)
/** What a program with threads declares; the runtime lowers it to its own limit for them. */
const THREADED_MAX_MEMORY = 1024 * MIB
/**
 * The page charges a program's whole maximum until the engine collects its memory, and a program
 * without threads gets no lower limit. Many short ones in a row must fit the page's budget.
 */
const UNTHREADED_MAX_MEMORY = 4 * MIB
// Canceled threads end by unwinding, so these programs carry the exception tag.
const cancelCases = {
  slots: { joined: 0, detached: 0, reaped: 0, pair: 0, canceled: 0 },
  [cancelProbe]: {
    pipe: 0,
    futex: 0,
    sleep: 0,
    poll: 0,
    socket: 0,
    signal: 0,
    lifo: 0,
    disabled: 0,
    exited: 0,
    main: 0,
    "main-sigwait": 0,
  },
  [blockedWrites]: { pipe: 0, fifo: 0, unix: 0, pty: 0 },
  nowait: { signal: 0, cancel: 0, stop: 0, answers: 0 },
  "named-semaphores": { api: 0, signals: 0, cancel: 0, processes: 0, contend: 0 },
  // pthread_cancel 3-1 needs SCHED_FIFO, and pthread_setcanceltype 1-1 cancels an asynchronous
  // thread blocked in pthread_mutex_lock, which is not a cancellation point: asynchronous
  // cancellation acts only at points.
  "posix-cancel-1-1": { run: 0 },
  "posix-cancel-1-2": { run: 0 },
  "posix-cancel-1-3": { run: 0 },
  "posix-cancel-2-1": { run: 0 },
  "posix-cancel-2-2": { run: 0 },
  "posix-cancel-2-3": { run: 0 },
  "posix-cancel-4-1": { run: 0 },
  "posix-cancel-5-1": { run: 0 },
  "posix-cancel-5-2": { run: 0 },
  "posix-setcancelstate-1-1": { run: 0 },
  "posix-setcancelstate-1-2": { run: 0 },
  "posix-setcancelstate-2-1": { run: 0 },
  "posix-setcanceltype-1-2": { run: 0 },
  "posix-setcanceltype-2-1": { run: 0 },
  "posix-testcancel-1-1": { run: 0 },
  "posix-testcancel-2-1": { run: 0 },
} as const
const cases = {
  [singleton]: { cleanup: 0 },
  [writeHandlers]: { own: 0, received: 0 },
  [explicitExit]: {
    values: 0,
    handlers: 0,
    pre: 0,
    before: 0,
    after: 0,
    alone: 0,
    peer: 0,
    kill: 0,
    resume: 0,
    default: 0,
    signaled: 0,
    "exit-ppoll": 41,
    "exit-read": 41,
    "exit-sem_wait": 41,
    caught: 0,
    pending: 0,
    canceled: 0,
    worker: 0,
    race: 0,
  },
  [threadExec]: { mask: 0, left: 0, pending: 0, actions: 0, due: 0, refused: 0, raised: 0 },
  [signalWait]: { wait: 0 },
  [maskedWait]: { ppoll: 0 },
  [signalLocks]: { main: 0, worker: 0 },
  cpu: {
    idle: 0,
    busy: 0,
    children: 0,
    paused: 0,
    killed: 0,
    handler: 0,
    exec: 0,
    "exec-thread": 0,
  },
  sync: { locks: 0, conditions: 0, storage: 0, detach: 0, succeed: 0 },
  io: {
    pipe: 0,
    leave: 0,
    nonblock: 0,
    pipe2: 0,
    replace: 0,
    offsets: 0,
    append: 0,
  },
  pipes: {
    loop: 0,
    "at-once": 0,
    leftover: 0,
    watched: 0,
    children: 0,
    killed: 0,
    blocked: 0,
    [busyPage]: 0,
  },
  process: { spawn: 0, exit: 31, _exit: 32 },
  "descriptor-races": { refused: 0, exec: 0 },
  signals: { any: 0, unblock: 0, wait: 0, raise: 0, ready: 0 },
  restart: {
    "read-usr1": 0,
    "read-usr2": 0,
    "write-usr1": 0,
    "write-usr2": 0,
    "ppoll-usr1": 0,
    "ppoll-usr2": 0,
  },
  "interrupted-waits": {
    interrupt: 0,
    restart: 0,
    ignored: 0,
    post: 0,
    nested: 0,
    pending: 0,
    inner: 0,
    busy: 0,
    objects: 0,
    race: 0,
  },
  kill: {
    self: 0,
    sibling: 0,
    main: 0,
    exited: 0,
    zero: 0,
    invalid: 0,
    esrch: 0,
    raise: 0,
    mask: 0,
    wait: 0,
  },
  priority: { process: 0, main: 0, secondary: 0, mixed: 0 },
  "priority-exec": {
    main: 0,
    secondary: 0,
    process: 0,
    same: 0,
    consumed: 0,
    refused: 0,
    late: 0,
    "resend-before": 0,
    "resend-after": 0,
    peer: 0,
  },
  "priority-child": { wait: 0, fd: 0, handler: 0 },
  pending: {
    separate: 0,
    shared: 0,
    "exec-main": 0,
    "exec-thread": 0,
    "exec-process": 0,
    timers: 0,
    withdrawn: 0,
    ignored: 0,
    written: 0,
  },
  "posix-kill-1-1": { run: 0 },
  "posix-kill-1-2": { run: 0 },
  "posix-kill-2-1": { run: 0 },
  "posix-kill-3-1": { run: 0 },
  "posix-kill-7-1": { run: 0 },
  "posix-kill-8-1": { run: 0 },
  // Only checks that an invalid state is rejected, so it never unwinds.
  "posix-setcancelstate-3-1": { run: 0 },
  ...cancelCases,
  ...Object.fromEntries(semaphorePrograms.map((program) => [program, { run: 0 }])),
} as const

type Oracle = { mode: string; code: number; stdout: number[] }
export type Fixture = { program: string; wasm: Uint8Array<ArrayBuffer>; oracle: Oracle[] }

// These five Linux oracles name their semaphore after the test and the native process ID.
const namedOracles = new Set([
  "posix-sem-close-3-2",
  "posix-sem-open-15-1",
  "posix-sem-unlink-6-1",
  "posix-sem-unlink-7-1",
  "posix-sem-unlink-9-1",
])

export async function oracleResult(program: string, child: OwnedCommand) {
  // Only a settled command proves retirement. A failed cleanup must leave live resources alone.
  const result = await child.result
  if (
    process.platform === "linux" &&
    namedOracles.has(program) &&
    (result.stopped || result.exitCode !== 0)
  ) {
    const name = program.slice("posix-".length).replaceAll("-", "_")
    rmSync(`/dev/shm/sem.${name}_${child.pid}`, { force: true })
  }
  return result
}

async function invoke(command: string[], cwd: string, code: number, signal: AbortSignal) {
  const stdout: number[] = []
  const child = startOwned(command, {
    cwd,
    env: cThreadCompilerEnvironment(process.env),
    signal,
    output: "pipe",
    onStdout(chunk) {
      for (const byte of chunk) stdout.push(byte)
    },
    timeoutMs: 60_000,
  })
  const result = await oracleResult(basename(command[0]!), child)
  if (result.stopped || result.exitCode !== code)
    throw new Error(
      `${command.join(" ")} expected ${code}, got ${result.exitCode}\n${new TextDecoder().decode(Uint8Array.from(stdout))}${result.stderr}`,
    )
  return stdout
}

function checkLink(program: string, wasm: Uint8Array<ArrayBuffer>) {
  const module = new WebAssembly.Module(wasm)
  const threaded = !unthreaded.has(program)
  const spawn = WebAssembly.Module.imports(module).some(
    (entry) => entry.module === WasiThreads.Module && entry.name === WasiThreads.Spawn,
  )
  const start = WebAssembly.Module.exports(module).some((entry) => entry.name === WasiThreads.Start)
  assert.equal(spawn, threaded, program)
  assert.equal(start, threaded, program)
  assert.equal(functionNames(module).has(WasiThreads.Start), threaded, program)
  assert.equal(inspectSharedMemorySource(wasm)?.threaded, threaded, program)
  if (threaded)
    assert.equal(
      inspectStaticCommand(wasm, true)?.sections.has(WasmSection.Tag),
      unwinding.includes(program) || Object.hasOwn(cancelCases, program),
      program,
    )
}

function sourceDirectory(program: string, scratch: string) {
  if (program === signalLocks) return scratch
  return program.startsWith("posix-") ? openPosix : import.meta.dir
}

const MAX_BUILD_CONCURRENCY = 8

function buildConcurrency(): number {
  return Math.max(1, Math.min(availableParallelism(), MAX_BUILD_CONCURRENCY))
}

interface BoundedPool {
  readonly tasks: readonly ((signal: AbortSignal) => Promise<void>)[]
  readonly signal: AbortSignal
  readonly abortSiblings: (reason: unknown) => void
  next: number
  failed: boolean
  firstError?: unknown
  cleanupError?: CommandCleanupError
}

function recordPoolFailure(pool: BoundedPool, error: unknown): void {
  if (error instanceof CommandCleanupError) pool.cleanupError ??= error
  if (pool.failed) return
  pool.failed = true
  pool.firstError = error
  pool.abortSiblings(error)
}

async function runPoolWorker(pool: BoundedPool): Promise<void> {
  while (!pool.failed && !pool.signal.aborted && pool.next < pool.tasks.length) {
    const task = pool.tasks[pool.next++]!
    try {
      await task(pool.signal)
    } catch (error) {
      recordPoolFailure(pool, error)
      throw error
    }
  }
}

async function runBounded(
  tasks: readonly ((signal: AbortSignal) => Promise<void>)[],
  concurrency: number,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted()
  if (tasks.length === 0) return
  const limit = Math.max(1, Math.min(concurrency, tasks.length))
  const local = new AbortController()
  const poolSignal = AbortSignal.any([signal, local.signal])
  const pool: BoundedPool = {
    tasks,
    signal: poolSignal,
    abortSiblings: (reason) => {
      if (!local.signal.aborted) local.abort(reason)
    },
    next: 0,
    failed: false,
  }
  const settled = await Promise.allSettled(Array.from({ length: limit }, () => runPoolWorker(pool)))
  for (const item of settled) {
    if (item.status === "fulfilled") continue
    if (item.reason instanceof CommandCleanupError) pool.cleanupError ??= item.reason
  }
  if (pool.cleanupError) throw pool.cleanupError
  if (pool.failed) throw pool.firstError
  signal.throwIfAborted()
}

function syntheticOracles(program: string): Oracle[] {
  if (program === explicitExit)
    return [{ mode: "recursive", code: 1, stdout: Array.from(Buffer.from("recursive\n")) }]
  if (program !== cancelProbe) return []
  // Before glibc fixed bug 12683, a read canceled on Linux could take the byte and lose it, so
  // the native run can't say what is right here. And glibc resends no SIGCANCEL to a thread
  // outside a system call, so its native run of `restarting` never ends; musl cancels the read.
  return [
    {
      mode: "committed",
      code: 0,
      stdout: Array.from(Buffer.from("committed canceled 1 consistent 1\n")),
    },
    {
      mode: "restarting",
      code: 0,
      stdout: Array.from(Buffer.from("restarting canceled 1\n")),
    },
  ]
}

function programFlags(program: string, input: string): string[] {
  if (program.startsWith("posix-"))
    return ["-O2", "-pthread", "-std=gnu99", "-w", "-DVERBOSE=0", input]
  return [
    "-O2",
    "-pthread",
    "-Wall",
    "-Werror",
    `-DWAFFLE_MAX_PROCESS_THREADS=${MAX_PROCESS_THREADS}`,
    input,
  ]
}

function buildCacheRecipe(programs: readonly string[]): PthreadCacheRecipe {
  return {
    programs,
    unthreaded: Array.from(unthreaded).toSorted(),
    sockets,
    unwinding,
    cancelPrograms: Object.keys(cancelCases),
    maxProcessThreads: MAX_PROCESS_THREADS,
    threadedMaxMemory: THREADED_MAX_MEMORY,
    unthreadedMaxMemory: UNTHREADED_MAX_MEMORY,
    signalLocksSource,
    signalLocksFlags,
  }
}

async function compilePrograms(
  directory: string,
  programs: readonly string[],
  concurrency: number,
  signal: AbortSignal,
): Promise<void> {
  const target = WASI_THREADS_TARGET
  const waffle = resolve(import.meta.dir, "../..")
  const { path: sysroot } =
    developmentSysroot(target) ?? (await pinnedFixtureSysroot(target, signal))
  const config = wasiBuildConfiguration({ root: resolve(waffle, "../.."), waffle, target, sysroot })
  writeFileSync(
    join(directory, signalLocks + ".c"),
    await readWasiLibcSource(waffle, signalLocksSource),
  )
  const compileTasks = programs.flatMap(
    (program): ((taskSignal: AbortSignal) => Promise<void>)[] => {
      const input = join(sourceDirectory(program, directory), program + ".c")
      const flags = programFlags(program, input)
      const wasmPath = program + ".wasm"
      const maximum = unthreaded.has(program) ? UNTHREADED_MAX_MEMORY : THREADED_MAX_MEMORY
      const objects = sockets.includes(program)
        ? [config.processObject, config.socketsObject]
        : [config.processObject]
      return [
        (taskSignal) =>
          invoke(["cc"].concat(flags, ["-o", program]), directory, 0, taskSignal).then(() => {}),
        (taskSignal) =>
          invoke(
            [config.linker, `--target=${target}`, `--sysroot=${sysroot}`].concat(
              flags,
              [
                "--no-wasm-opt",
                "-Wl,--import-memory",
                "-Wl,--shared-memory",
                `-Wl,--max-memory=${maximum}`,
              ],
              objects,
              program === signalLocks ? signalLocksFlags : [],
              ["-o", wasmPath],
            ),
            directory,
            0,
            taskSignal,
          ).then(() => {}),
      ]
    },
  )
  await runBounded(compileTasks, concurrency, signal)
}

type CaseEntry = readonly [string, Readonly<Record<string, number>>]

function verifyProgramModules(
  binaryDir: string,
  programs: readonly string[],
  wasms: Map<string, Uint8Array<ArrayBuffer>>,
): void {
  for (const program of programs) {
    const wasm = new Uint8Array(readFileSync(join(binaryDir, `${program}.wasm`)))
    checkLink(program, wasm)
    wasms.set(program, wasm)
  }
}

async function runOracleCase(
  binaryDir: string,
  runsRoot: string,
  program: string,
  mode: string,
  code: number,
  oracleOutputs: Map<string, Oracle>,
  taskSignal: AbortSignal,
): Promise<void> {
  const runCwd = join(runsRoot, `${program}-${mode}`)
  mkdirSync(runCwd, { recursive: true })
  const stdout = await invoke([join(binaryDir, program), mode], runCwd, code, taskSignal)
  if (!stdout.length && !program.startsWith("posix-"))
    throw new Error(`Missing Linux output for ${mode}`)
  oracleOutputs.set(`${program}\0${mode}`, { mode, code, stdout })
}

function buildOracleTasks(
  binaryDir: string,
  runsRoot: string,
  entries: readonly CaseEntry[],
  oracleOutputs: Map<string, Oracle>,
): ((taskSignal: AbortSignal) => Promise<void>)[] {
  const tasks: ((taskSignal: AbortSignal) => Promise<void>)[] = []
  for (const [program, modes] of entries) {
    for (const [mode, code] of Object.entries(modes)) {
      tasks.push((taskSignal) =>
        runOracleCase(binaryDir, runsRoot, program, mode, code, oracleOutputs, taskSignal),
      )
    }
  }
  return tasks
}

async function verifyCompiledArtifacts(options: {
  readonly binaryDir: string
  readonly scratchDir: string
  readonly entries: readonly CaseEntry[]
  readonly programs: readonly string[]
  readonly concurrency: number
  readonly wasms: Map<string, Uint8Array<ArrayBuffer>>
  readonly oracleOutputs: Map<string, Oracle>
  readonly signal: AbortSignal
}): Promise<void> {
  const { binaryDir, scratchDir, entries, programs, concurrency, wasms, oracleOutputs, signal } =
    options
  verifyProgramModules(binaryDir, programs, wasms)
  const runsRoot = join(scratchDir, "runs")
  mkdirSync(runsRoot, { recursive: true })
  const oracleTasks = buildOracleTasks(binaryDir, runsRoot, entries, oracleOutputs)
  await runBounded(oracleTasks, concurrency, signal)
}

async function compile(directory: string, signal: AbortSignal) {
  const entries = Object.entries(cases)
  const programs = entries.map(([program]) => program)
  const concurrency = buildConcurrency()
  const devSysrootActive = Boolean(process.env.WAFFLE_DEV_SYSROOT)
  const cacheRoot = devSysrootActive
    ? undefined
    : resolveCacheRoot(process.env.PTHREAD_FIXTURE_CACHE)
  const cacheKey = cacheRoot
    ? computePthreadCacheKey({ recipe: buildCacheRecipe(programs) })
    : undefined
  const wasms = new Map<string, Uint8Array<ArrayBuffer>>()
  const oracleOutputs = new Map<string, Oracle>()
  await prepareCachedArtifacts({
    scratchDir: directory,
    cacheRoot,
    cacheKey,
    programs,
    signal,
    onCacheHit: (entryDir) => console.log(`Using cached pthread conformance binaries: ${entryDir}`),
    compile: (outputDir) => compilePrograms(outputDir, programs, concurrency, signal),
    verify: (binaryDir) =>
      verifyCompiledArtifacts({
        binaryDir,
        scratchDir: directory,
        entries,
        programs,
        concurrency,
        wasms,
        oracleOutputs,
        signal,
      }),
  })

  return entries.map(([program, modes]): Fixture => {
    const oracle = Object.keys(modes)
      .map((mode) => oracleOutputs.get(`${program}\0${mode}`)!)
      .concat(syntheticOracles(program))
    return { program, wasm: wasms.get(program)!, oracle }
  })
}

// Compile and retire all native processes before opening a page. Only the bytes cross that boundary.
export async function buildFixtures(): Promise<Fixture[]> {
  if (process.platform !== "linux") throw new Error("The pthread oracle requires Linux")
  const controller = new AbortController()
  const stop = () => controller.abort()
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const
  const directory = mkdtempSync(join(process.env.PROCESS_SCRATCH_ROOT ?? tmpdir(), "pthread-"))
  for (const signal of signals) process.on(signal, stop)
  try {
    const fixtures = await compile(directory, controller.signal)
    rmSync(directory, { recursive: true })
    return fixtures
  } catch (error) {
    if (!(error instanceof CommandCleanupError)) rmSync(directory, { recursive: true, force: true })
    throw error
  } finally {
    for (const signal of signals) process.off(signal, stop)
  }
}

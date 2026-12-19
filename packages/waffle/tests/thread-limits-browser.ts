import {
  MAX_ONLINE_CPUS,
  MAX_PROCESS_THREADS,
  MAX_RUNTIME_THREADS,
  onlineCpuCount,
} from "../core/control/thread-limits.js"
import type { SharedMemorySnapshot } from "../memory/reservations.js"
import type { CommandResult, RunningCommand } from "../proc/start-command.js"
import { ProcessExitKind } from "../proc/types.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import type { RuntimeFilesystem } from "../runtime/capabilities.js"
import { SPAWN_AGAIN } from "./threads-guest-module.js"
import { createThreadRuntime } from "./threads-runtime-host.js"
import { ThreadImageWorkers } from "./threads-runtime-images.js"
import {
  holdLayout,
  holdModule,
  REFUSED_ATTEMPTS,
  RetryWord,
  stormLayout,
  stormModule,
} from "./thread-limits-modules.js"

/** Spawn, cancel and join rounds each storm process runs at its thread cap. */
export const STORM_ROUNDS = 10
const STORM_PROCESSES = 2
/**
 * Generous: a phone filling the page cap is slow, but an outcome this late is a hang. The storm
 * applies it to the time between joined threads, not to its total, which grows with host load.
 */
const HANG_CAP_MS = 120_000
const POLL_MS = 10
const PROGRAMS = { full: "/bin/hold-full", none: "/bin/hold-none", storm: "/bin/storm" } as const
const decoder = new TextDecoder()

type Runtime = ReturnType<typeof createThreadRuntime>

function check(value: unknown, label: string): asserts value {
  if (!value) throw new Error(label)
}

function deadline<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`hang cap: ${label}`)), HANG_CAP_MS)
  })
  return Promise.race([promise, expired]).finally(() => clearTimeout(timer))
}

/** Why a process did not exit 0, with its stderr, or nothing when it did. */
function exitFailure(result: CommandResult): string | undefined {
  if (result.exit?.kind === ProcessExitKind.EXITED && result.exit.code === 0) return undefined
  return `process ended ${JSON.stringify(result.exit)}: ${decoder.decode(result.stderr.bytes)}`
}

/** The first of `commands` to end other than with status 0, once one has. */
function watchFailures(commands: readonly RunningCommand[]): () => string | undefined {
  let failure: string | undefined
  const record = (reason: string | undefined) => {
    failure ??= reason
  }
  for (const command of commands)
    void command.result.then(
      (result) => record(exitFailure(result)),
      (error: unknown) => record(`process failed: ${String(error)}`),
    )
  return () => failure
}

/**
 * Wait for `progress` to reach `target`, failing only when it stops advancing for the hang cap, so
 * a slow host that keeps finishing threads never trips it, or at once when `failed` reports a
 * process that trapped or exited non-zero. Resolves with the longest gap between two advances.
 */
async function untilAdvanced(
  progress: () => number,
  target: number,
  label: string,
  failed: () => string | undefined,
) {
  let seen = progress()
  let advancedAt = performance.now()
  let longestGap = 0
  for (;;) {
    const current = progress()
    const now = performance.now()
    const failure = failed()
    if (failure !== undefined)
      throw new Error(`${label} stopped at ${current} of ${target}: ${failure}`)
    if (current !== seen) {
      longestGap = Math.max(longestGap, now - advancedAt)
      seen = current
      advancedAt = now
    }
    if (current >= target) return longestGap
    if (now - advancedAt > HANG_CAP_MS)
      throw new Error(`hang cap: ${label} stalled at ${current} of ${target}`)
    await new Promise((resolve) => setTimeout(resolve, POLL_MS))
  }
}

function until(predicate: () => boolean, label: string): Promise<void> {
  return deadline(
    new Promise<void>((resolve) => {
      const poll = () => (predicate() ? resolve() : void setTimeout(poll, POLL_MS))
      poll()
    }),
    label,
  )
}

/** One process's memory, where its guest meets the page. */
class ProcessWords {
  constructor(private readonly memory: WebAssembly.Memory) {}

  word(address: number): number {
    return Atomics.load(new Int32Array(this.memory.buffer), address / Int32Array.BYTES_PER_ELEMENT)
  }

  signal(address: number, value = 1): void {
    const words = new Int32Array(this.memory.buffer)
    Atomics.store(words, address / Int32Array.BYTES_PER_ELEMENT, value)
    Atomics.notify(words, address / Int32Array.BYTES_PER_ELEMENT)
  }

  answers(count: number, base: number = holdLayout.results): number[] {
    return Array.from({ length: count }, (_, index) =>
      this.word(base + index * Int32Array.BYTES_PER_ELEMENT),
    )
  }

  /** Every answer to the spawns past a full cap. */
  refusals(): number[] {
    return [this.word(holdLayout.extra)].concat(
      this.answers(REFUSED_ATTEMPTS - 1, holdLayout.extras),
    )
  }
}

/** A runtime with the limit guests installed, and the page's view of each process it starts. */
class LimitsPage {
  readonly images = new ThreadImageWorkers()
  readonly commands: RunningCommand[] = []
  readonly errors: string[] = []
  readonly runtime: Runtime
  readonly #restore: () => void
  readonly #memories: WebAssembly.Memory[] = []
  readonly #earlier: ReadonlySet<symbol>
  /** Debt the page's ledger already held, which earlier runtimes in this realm may have left. */
  readonly #earlierDebt: number

  constructor(local: boolean) {
    this.images.onMemory = (memory) => void this.#memories.push(memory)
    this.#restore = this.images.install()
    this.runtime = createThreadRuntime(local, this.errors)
    const before = this.runtime.sharedMemory.snapshot()
    this.#earlier = new Set(before.sharedGuests.map(({ id }) => id))
    this.#earlierDebt = before.debtBytes
  }

  async install(): Promise<void> {
    await installPrograms(this.runtime, [
      defineProgramPackage({
        name: "thread-limits",
        programs: [
          { path: PROGRAMS.full, source: async () => holdModule(MAX_PROCESS_THREADS) },
          { path: PROGRAMS.none, source: async () => holdModule(0) },
          {
            path: PROGRAMS.storm,
            source: async () => stormModule(MAX_PROCESS_THREADS, STORM_ROUNDS),
          },
        ],
      }),
    ])
  }

  /** Start `path` and return its memory once its first image maps it. */
  async start(path: string): Promise<ProcessWords> {
    const index = this.#memories.length
    this.commands.push(this.runtime.spawn(path, [], { stdin: "closed" }))
    await until(() => this.#memories.length > index, `${path} memory`)
    return new ProcessWords(this.#memories[index]!)
  }

  backings() {
    return this.runtime.sharedMemory
      .snapshot()
      .sharedGuests.filter(({ id }) => !this.#earlier.has(id))
  }

  /**
   * Every process exits 0, every image Worker stops, every backing passes its fence and the ledger
   * gains no debt.
   */
  async finish(): Promise<void> {
    const results = await deadline(
      Promise.all(this.commands.map((command) => command.result)),
      "process exits",
    )
    const failures = results.flatMap((result) => exitFailure(result) ?? [])
    check(failures.length === 0, failures.join("\n"))
    await until(
      () =>
        this.backings().length === this.commands.length &&
        this.backings().every(({ phase }) => phase === "awaiting-collection"),
      "backings retired",
    )
    for (const backing of this.backings())
      check(
        backing.fence === "passed" &&
          backing.aliases.reserved === 0 &&
          backing.aliases.transferred === 0 &&
          backing.aliases.retained === 0,
        `backing did not retire: ${JSON.stringify(backing)}`,
      )
    const added = this.runtime.sharedMemory.snapshot().debtBytes - this.#earlierDebt
    check(added <= 0, `the ledger gained ${added} bytes of debt`)
    check(
      Array.from(this.images.tids.keys()).every((worker) => this.images.stopped.has(worker)),
      "a thread image Worker was not stopped",
    )
    check(this.errors.length === 0, this.errors.join("\n"))
  }

  async dispose(): Promise<void> {
    try {
      await deadline(this.runtime.dispose(), "runtime disposal")
    } finally {
      for (const worker of this.images.created)
        if (!this.images.stopped.has(worker)) worker.terminate()
      this.#restore()
    }
  }
}

async function withPage<T>(local: boolean, run: (page: LimitsPage) => Promise<T>): Promise<T> {
  const page = new LimitsPage(local)
  try {
    await page.install()
    return await run(page)
  } finally {
    await page.dispose()
  }
}

/** The `Threads:` count of every process `/proc` lists. */
async function taskCounts(fs: RuntimeFilesystem): Promise<number[]> {
  const pids = (await fs.listFiles("/proc")).flatMap(
    (path) => /(?:^|\/)([0-9]+)$/.exec(path)?.[1] ?? [],
  )
  const counts: number[] = []
  for (const pid of pids) {
    const status = decoder.decode(await fs.readFile(`/proc/${pid}/status`))
    counts.push(Number(/^Threads:\s*([0-9]+)$/m.exec(status)?.[1]))
  }
  return counts
}

function ledger(snapshot: SharedMemorySnapshot) {
  return {
    reservedBytes: snapshot.reservedBytes,
    availableBytes: snapshot.availableBytes,
    debtBytes: snapshot.debtBytes,
    holders: snapshot.holders.length,
  }
}

/** Chromium's heap sample, where the engine exposes one. */
function heapBytes(): number | null {
  const memory = (performance as Performance & { memory?: { usedJSHeapSize?: number } }).memory
  return memory?.usedJSHeapSize ?? null
}

/** Fill one process to its cap and check the spawn past it. */
async function fillProcess(page: LimitsPage): Promise<ProcessWords> {
  const words = await page.start(PROGRAMS.full)
  await until(() => words.word(holdLayout.filled) === 1, "process filled its threads")
  const tids = words.answers(MAX_PROCESS_THREADS)
  check(
    tids.every((tid) => tid > 0) && new Set(tids).size === MAX_PROCESS_THREADS,
    `process thread ids ${JSON.stringify(tids)}`,
  )
  const refusals = words.refusals()
  check(
    refusals.every((answer) => answer === SPAWN_AGAIN),
    `spawns past the process cap answered ${JSON.stringify(refusals)}`,
  )
  return words
}

/**
 * Two full processes hold the page's thread images; a third process's spawn is refused until one
 * thread of the first returns, and then takes its place.
 */
async function pageCap(page: LimitsPage) {
  const started = performance.now()
  const first = await fillProcess(page)
  const tasks = await taskCounts(page.runtime.filesystem)
  check(tasks.includes(MAX_PROCESS_THREADS + 1), `task directories ${JSON.stringify(tasks)}`)
  const second = await fillProcess(page)
  const filledMs = performance.now() - started
  check(page.images.threadImages === MAX_RUNTIME_THREADS, "the page cap is not full")
  await until(() => allEntered(first, second), "every held thread entered")
  const atCap = {
    ledger: ledger(page.runtime.sharedMemory.snapshot()),
    heapBytes: heapBytes(),
    workers: page.images.created.length,
  }
  const third = await page.start(PROGRAMS.none)
  await until(() => third.word(holdLayout.filled) === 1, "third process spawned")
  const refused = third.refusals()
  check(
    refused.every((answer) => answer === SPAWN_AGAIN),
    `spawns past the page cap answered ${JSON.stringify(refused)}`,
  )
  check(page.images.threadImages === MAX_RUNTIME_THREADS, "a refused spawn launched an image")
  first.signal(holdLayout.returnGate)
  third.signal(holdLayout.retry, RetryWord.RETRY)
  await until(() => third.word(holdLayout.recorded) === 1, "freed place taken")
  const replacement = third.word(holdLayout.replacement)
  check(replacement > 0, `replacement spawn answered ${replacement}`)
  for (const words of [first, second]) words.signal(holdLayout.retry, RetryWord.SKIP)
  for (const words of [first, second, third]) words.signal(holdLayout.finish)
  await page.finish()
  return {
    filledMs,
    atCap,
    tasks: Math.max(...tasks),
    refusedRetries: third.word(holdLayout.refusals),
    threadImages: page.images.threadImages,
  }
}

function allEntered(...processes: ProcessWords[]): boolean {
  return processes.every((words) => words.word(holdLayout.entered) === MAX_PROCESS_THREADS)
}

/**
 * Two processes each spawn, cancel and join their full thread cap, round after round, so together
 * they also fill the page's cap. A canceled thread's place frees for the next round: no spawn is
 * refused.
 */
async function storm(page: LimitsPage) {
  const started = performance.now()
  const processes: ProcessWords[] = []
  for (let index = 0; index < STORM_PROCESSES; index++)
    processes.push(await page.start(PROGRAMS.storm))
  const threads = MAX_PROCESS_THREADS * STORM_ROUNDS
  const joined = () => processes.reduce((sum, words) => sum + words.word(stormLayout.done), 0)
  const exited = watchFailures(page.commands)
  const failed = () => {
    const answers = processes.map((words) => words.word(stormLayout.refused))
    if (answers.some((answer) => answer !== 0))
      return `a spawn after a canceled join was refused: ${JSON.stringify(answers)}`
    return exited()
  }
  const longestStallMs = await untilAdvanced(
    joined,
    threads * STORM_PROCESSES,
    "storm threads",
    failed,
  )
  await page.finish()
  for (const words of processes)
    check(words.word(stormLayout.done) === threads, "a storm round lost a thread")
  check(
    page.images.threadImages === threads * STORM_PROCESSES,
    `storm launched ${page.images.threadImages} images`,
  )
  return {
    ms: performance.now() - started,
    longestStallMs,
    threadImages: page.images.threadImages,
    peakThreadImages: page.images.peakThreadImages,
    /** Threads whose wait SIGCANCEL ended; the rest saw their round canceled before waiting. */
    cancelClaims: processes.map((words) => words.word(stormLayout.claims)),
    ledger: ledger(page.runtime.sharedMemory.snapshot()),
    heapBytes: heapBytes(),
  }
}

/** The kernel's processor count is the host's, capped at `MAX_ONLINE_CPUS`. */
async function cpus(page: LimitsPage) {
  const hardware = navigator.hardwareConcurrency
  const expected = Math.min(Math.trunc(hardware), MAX_ONLINE_CPUS)
  const fs = page.runtime.filesystem
  const cpuinfo = decoder.decode(await fs.readFile("/proc/cpuinfo"))
  const stat = decoder.decode(await fs.readFile("/proc/stat"))
  const processors = cpuinfo.match(/^processor\s*:/gm)?.length ?? 0
  const rows = stat.match(/^cpu[0-9]+ /gm)?.length ?? 0
  check(
    onlineCpuCount() === expected && processors === expected && rows === expected,
    `cpus ${JSON.stringify({ hardware, processors, rows })}`,
  )
  return { hardware, online: expected }
}

export async function runThreadLimits(local = false) {
  const page = await withPage(local, pageCap)
  const spawnJoin = await withPage(local, storm)
  const processors = await withPage(local, cpus)
  return {
    caps: {
      process: MAX_PROCESS_THREADS,
      runtime: MAX_RUNTIME_THREADS,
      onlineCpus: MAX_ONLINE_CPUS,
    },
    pageCap: page,
    storm: spawnJoin,
    cpus: processors,
    userAgent: navigator.userAgent,
    isolated: globalThis.crossOriginIsolated ?? false,
  }
}

/** @browserEntry The thread-limit command a page runner loads. */
export function threadLimitsCommand() {
  return runThreadLimits(false)
}

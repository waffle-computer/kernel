import { availableParallelism } from "node:os"
import { CommandCleanupError } from "../../scripts/owned-command.ts"

export const LibcTaskLane = {
  Browser: "browser",
  HeavyHost: "heavy-host",
  CpuHost: "cpu-host",
} as const

export type LibcTaskLane = (typeof LibcTaskLane)[keyof typeof LibcTaskLane]

export interface LibcConcurrencyLimits {
  readonly build: number
  readonly total: number
  readonly browsers: number
  readonly heavyHost: number
}

export interface ScheduledLibcTask {
  readonly lane: LibcTaskLane
  readonly run: () => Promise<void>
}

/**
 * Scales libc build and verification concurrency to the host CPU count so 4-vCPU CI runners
 * cap simultaneous multi-engine browsers and Worker-heavy Bun suites while still letting
 * single-threaded verification tasks use all available cores as heavy lanes finish.
 */
export function libcConcurrency(cpus: number = availableParallelism()): LibcConcurrencyLimits {
  const cores = Math.max(1, Math.floor(cpus))
  if (cores <= 4) {
    const browsers = cores <= 3 ? 1 : 2
    const heavyHost = Math.max(1, cores - browsers)
    return { build: cores, total: cores, browsers, heavyHost }
  }
  if (cores <= 8) return { build: 6, total: 5, browsers: 2, heavyHost: 3 }
  return { build: 6, total: 7, browsers: 3, heavyHost: 4 }
}

/** Balanced single-process host test groups covering all 19 libc Bun suites without nested parallelism. */
export const LIBC_HOST_TEST_GROUPS: readonly (readonly string[])[] = [
  [
    "./tests/wasi-libc.test.ts",
    "./tests/fork-libc.test.ts",
    "./tests/posix-modes-libc.test.ts",
    "./tests/network-egress-libc.test.ts",
    "./tests/tty-libc.test.ts",
    "./tests/popen-libc.test.ts",
    "./tests/mmap-shared-libc.test.ts",
    "./tests/process-groups-libc.test.ts",
    "./tests/preview1-socket-libc.test.ts",
  ],
  [
    "./tests/signal-libc.test.ts",
    "./tests/dns-libc.test.ts",
    "./tests/linux-parity-libc.test.ts",
    "./tests/lookup-parity-libc.test.ts",
    "./tests/libc-root-paths.test.ts",
    "./tests/network-egress-udp-libc.test.ts",
    "./tests/sockets-libc.test.ts",
    "./tests/sigqueue.test.ts",
    "./tests/dns-relay-libc.test.ts",
    "./tests/libc-cwd-routing.test.ts",
  ],
] as const

interface ResourcePoolState {
  readonly pending: ScheduledLibcTask[]
  readonly signal: AbortSignal
  readonly onFailure: (error: unknown) => void
  readonly totalCap: number
  readonly laneCaps: Readonly<Record<LibcTaskLane, number>>
  readonly laneActive: Record<LibcTaskLane, number>
  readonly finish: () => void
  activeTotal: number
  failed: boolean
  triggerError?: unknown
  cleanupError?: CommandCleanupError
}

function pickNextTask(state: ResourcePoolState): ScheduledLibcTask | undefined {
  if (state.failed || state.signal.aborted || state.activeTotal >= state.totalCap) return undefined
  for (let index = 0; index < state.pending.length; index += 1) {
    const candidate = state.pending[index]!
    if (state.laneActive[candidate.lane] >= state.laneCaps[candidate.lane]) continue
    state.pending.splice(index, 1)
    return candidate
  }
  return undefined
}

function recordScheduledFailure(state: ResourcePoolState, error: unknown): void {
  if (error instanceof CommandCleanupError) state.cleanupError ??= error
  if (!state.failed) {
    state.failed = true
    state.triggerError = error
  }
  try {
    state.onFailure(error)
  } catch (callbackError) {
    if (callbackError instanceof CommandCleanupError) state.cleanupError ??= callbackError
  }
}

function finishScheduledTask(state: ResourcePoolState, lane: LibcTaskLane): void {
  state.activeTotal -= 1
  state.laneActive[lane] -= 1
  pumpScheduled(state)
}

async function runScheduledTask(state: ResourcePoolState, task: ScheduledLibcTask): Promise<void> {
  try {
    await task.run()
  } catch (error) {
    recordScheduledFailure(state, error)
  } finally {
    finishScheduledTask(state, task.lane)
  }
}

function pumpScheduled(state: ResourcePoolState): void {
  for (;;) {
    const task = pickNextTask(state)
    if (!task) break
    state.activeTotal += 1
    state.laneActive[task.lane] += 1
    void runScheduledTask(state, task)
  }
  if (state.activeTotal === 0) state.finish()
}

/**
 * Runs tasks in priority order under both a total concurrency cap and per-lane caps for browser
 * and Worker-heavy host suites. Drains all started tasks before rethrowing, prioritizing
 * `CommandCleanupError` over ordinary failures.
 */
export async function runResourceBounded(
  tasks: readonly ScheduledLibcTask[],
  limits: Pick<LibcConcurrencyLimits, "total" | "browsers" | "heavyHost">,
  signal: AbortSignal,
  onFailure: (error: unknown) => void,
): Promise<void> {
  signal.throwIfAborted()
  if (tasks.length === 0) return
  const totalCap = Math.max(1, Math.min(limits.total, tasks.length))
  let finish = () => {}
  const done = new Promise<void>((resolve) => {
    finish = resolve
  })
  const state: ResourcePoolState = {
    pending: Array.from(tasks),
    signal,
    onFailure,
    totalCap,
    laneCaps: {
      [LibcTaskLane.Browser]: Math.max(1, Math.min(limits.browsers, totalCap)),
      [LibcTaskLane.HeavyHost]: Math.max(1, Math.min(limits.heavyHost, totalCap)),
      [LibcTaskLane.CpuHost]: totalCap,
    },
    laneActive: {
      [LibcTaskLane.Browser]: 0,
      [LibcTaskLane.HeavyHost]: 0,
      [LibcTaskLane.CpuHost]: 0,
    },
    finish,
    activeTotal: 0,
    failed: false,
  }
  pumpScheduled(state)
  await done
  if (state.cleanupError) throw state.cleanupError
  if (state.failed) throw state.triggerError
  signal.throwIfAborted()
}

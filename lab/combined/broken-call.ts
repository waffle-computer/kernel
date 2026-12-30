/** A program whose call breaks down with the lock. It catches all that can be caught, and would then go on for good without another call. */
import type { RustCore } from "../../packages/waffle/kernel/core.ts"
import { compileCore, modulesFrom } from "../../packages/waffle/kernel/core/load.ts"
import { Doing } from "../../packages/waffle/kernel/tables/layout.ts"
import { Head, LOCK_WAITERS } from "../../packages/waffle/kernel/tables/store.ts"
import { whenStepped } from "../../packages/waffle/tests/kernel/core/when-stepped.ts"
import type { SuspendHost } from "../../packages/waffle/kernel/worker/suspend-host.ts"
import { CheckedCore } from "../../packages/waffle/tests/kernel/core/checked.ts"
import { catching, MAKES } from "../../packages/waffle/tests/kernel/worker/catching.ts"
import { after, Mishap, stuckAt } from "./core/mishap.ts"
import { ENV, type ExitStatus, run, sh, type Terminal } from "./driver.ts"

/** The call that breaks down. */
const BROKEN_IN = "path_remove_directory"
/** How things were when it did. */
export interface Fault {
  readonly call: typeof BROKEN_IN
  /** Its program had said that it is ready. */
  readonly isReady: boolean
  /** This Worker had the lock. */
  readonly isLocked: boolean
  /** The call had changed something that has to be put back. */
  readonly hasChanged: boolean
  /** Somebody else waited for the lock. */
  readonly isAwaited: boolean
}
export interface BrokenCall extends ExitStatus {
  readonly faults: readonly Fault[]
  /** Whether the lock was free afterwards, for each time that the host gave up a call which had it. */
  readonly releases: readonly boolean[]
}
interface Target {
  /** The program begins next. */
  prepare(): Promise<void>
  /** Its next call calls `fault` when it has the lock, and then breaks down. */
  breakNext(fault: () => void): void
}
type Tables = SuspendHost["kernel"]

const PROGRAM = "/work/catching"
/** The image has no `chmod`, but a copy may run like what it was copied from. */
const WRITE = `cp /usr/bin/clear ${PROGRAM} && cat >${PROGRAM}`
const READY = "ready"
const ENTER = new Uint8Array([13])
const HANG_MS = 15_000
const LOOK_MS = 1

/** The site has the build with steps too, but only this program gets that. */
async function checkedFile(name: string): Promise<ArrayBuffer> {
  const answer = await fetch(`/core/checked/${name}`)
  if (!answer.ok) throw new Error(`the site has no ${answer.url}: ${answer.status}`)
  return answer.arrayBuffer()
}
const hasChanged = ({ words, at }: Tables): boolean => words[at.base + Head.UNDO] !== 0

/**
 * The program makes and removes a directory. It breaks down while it removes the first one: that call has begun once the other one is
 * over, and has not ended yet.
 */
function targetIn({ kernel, image, core }: SuspendHost): Target {
  const { beside } = core
  let checked: CheckedCore
  const isRemoving = (): boolean => {
    const { path_create_directory: made, [BROKEN_IN]: removed } = checked.tally.calls
    return made!.taken === 1 && removed!.taken === 0
  }
  return {
    async prepare() {
      const compiled = await compileCore(modulesFrom(checkedFile))
      // It has the same tables and the same area as the other instance, which nobody uses now: no program runs in this Worker.
      checked = new CheckedCore({ ...core.modules, ...compiled }, kernel)
      checked.askThrough(core.pending)
      checked.readFrom(image)
      checked.onMeasure = core.onMeasure
      core.beside = (...given) => {
        core.beside = beside
        return checked.beside(...given)
      }
    },
    breakNext(fault) {
      const disarm = (): void => {
        whenStepped(undefined)
        fault()
      }
      const cut = after(0, Mishap.ERROR, kernel.words, kernel.worker, disarm)
      whenStepped(() => {
        if (isRemoving() && kernel.mutex.held() && hasChanged(kernel)) cut()
      })
    },
  }
}

/** Keeps the lock until somebody else wants it, from now on. */
function untilAwaited({ words, at, worker }: Tables): boolean {
  const lock = at.base + Head.LOCK
  const isAwaited = (): boolean => (Atomics.load(words, lock) & LOCK_WAITERS) !== 0
  // Whoever has waited for the lock sets this too when it gets it. One that sleeps looks again, and says anew that it waits.
  Atomics.and(words, lock, ~LOCK_WAITERS)
  Atomics.notify(words, lock)
  const doing = stuckAt(worker)
  const before = Atomics.exchange(words, doing, Doing.Stuck)
  const end = performance.now() + HANG_MS
  while (!isAwaited() && performance.now() < end) Atomics.wait(words, doing, Doing.Stuck, LOOK_MS)
  Atomics.store(words, doing, before)
  return isAwaited()
}
/** Notes in `releases` what becomes of the lock. Answers how to stop that. */
function watch(core: RustCore, { mutex }: Tables, releases: boolean[]): () => void {
  const { abandon } = core
  core.abandon = () => {
    const hadLock = mutex.held()
    abandon.call(core)
    if (hadLock) releases.push(!mutex.held())
  }
  return () => void (core.abandon = abandon)
}
/** Runs the program, and calls `onReady` once it waits before its first round. That begins after it. */
function begin(host: SuspendHost, onReady: () => void): Promise<ExitStatus> {
  const text = new TextDecoder()
  let said = ""
  let waiting: Terminal | undefined
  return run(host, {
    argv: [PROGRAM],
    env: ENV,
    cwd: "/work",
    terminal: { rows: 24, columns: 80, onReady: (terminal) => void (waiting = terminal) },
    stdout: (bytes) => {
      said += text.decode(bytes, { stream: true })
      const terminal = waiting
      // The terminal shows what is typed too.
      if (!terminal || !said.includes(READY)) return
      waiting = undefined
      onReady()
      terminal.type(ENTER)
    },
    stderr: () => {},
  })
}

export async function brokenCall(host: SuspendHost): Promise<BrokenCall> {
  const { core, kernel } = host
  const target = targetIn(host)
  const written = await sh(host, WRITE, { stdin: catching(MAKES, true) })
  if (written.status !== 0) throw new Error(`${PROGRAM} is not written: ${written.err}`)
  await target.prepare()
  const faults: Fault[] = []
  const releases: boolean[] = []
  let isReady = false
  const fault = (): void => {
    const isLocked = kernel.mutex.held()
    const isAwaited = untilAwaited(kernel)
    faults.push({ call: BROKEN_IN, isReady, isLocked, hasChanged: hasChanged(kernel), isAwaited })
  }
  const stopWatching = watch(core, kernel, releases)
  try {
    const status = await begin(host, () => {
      isReady = true
      target.breakNext(fault)
    })
    return { ...status, faults, releases }
  } finally {
    stopWatching()
    whenStepped(undefined)
  }
}

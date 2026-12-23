/**
 * A program runs out of stack at the moment when it gives way and the host asks for a turn of the event loop, or in the
 * middle of a wait. Only that program may end, and its Worker must know afterwards that nothing runs in it.
 * Usage: bun full-turn.ts
 */
import { boot } from "../check.ts"
import { sh } from "../driver.ts"
import { W, WORKER_BASE, WorkerState } from "../kernel/layout.ts"
import type { SuspendHost } from "../suspend-host.ts"

const HANG_MS = 60_000
const SIGSEGV_STATUS = 139
const LOOP = "i=0; while [ $i -lt 300000 ]; do i=$((i+1)); done; echo done"
const WAITS = "{ sleep 0.02; echo done; } | { read x; echo $x; }"

/** The next call at this place fails once, as an engine does it when a call finds no more stack. */
class FullStack {
  private isFull = false
  met = 0
  fill(): void {
    this.isFull = true
  }
  look(): void {
    if (!this.isFull) return
    this.isFull = false
    this.met++
    throw new RangeError("Maximum call stack size exceeded.")
  }
}
async function within<T>(work: Promise<T>): Promise<T | undefined> {
  return Promise.race([work, Bun.sleep(HANG_MS).then(() => undefined)])
}
/** Whether the Worker says of itself that it has nothing to do. */
function isAtRest({ kernel }: SuspendHost): boolean {
  const row = WORKER_BASE + kernel.worker * W.WORDS
  return Atomics.load(kernel.words, row + W.Active) === 0 && Atomics.load(kernel.words, row + W.State) === WorkerState.Idle
}

/** Each lets the stack be full at one place. `script` comes there. */
const PLACES: Readonly<Record<string, { readonly script: string; readonly put: (host: SuspendHost, stack: FullStack) => void }>> = {
  "a turn is asked for": { script: LOOP, put: () => {} },
  "the Worker is told that one less can run": {
    script: WAITS,
    put: ({ kernel }, stack) => {
      const { setActive } = kernel
      let before = 0
      kernel.setActive = (active) => {
        if (active < before) stack.look()
        before = active
        setActive.call(kernel, active)
      }
    },
  },
  "the Worker is told that none can run": {
    script: WAITS,
    put: ({ kernel }, stack) => {
      const { setIdle } = kernel
      kernel.setIdle = (isIdle) => {
        if (isIdle) stack.look()
        setIdle.call(kernel, isIdle)
      }
    },
  },
}

let bad = 0
for (const [place, { script, put }] of Object.entries(PLACES)) {
  const stack = new FullStack()
  const host = await boot(undefined, {
    askTurn: (turn) => {
      if (script === LOOP) stack.look()
      setImmediate(turn)
    },
  })
  put(host, stack)
  await sh(host, "echo warm")
  stack.fill()
  const cut = await within(sh(host, script))
  const next = await within(sh(host, script))
  await Bun.sleep(20)
  const isRight = stack.met === 1 && cut !== undefined && next?.out === "done\n" && isAtRest(host)
  const isOnlyOne = script !== LOOP || cut?.status === SIGSEGV_STATUS
  if (!isRight || !isOnlyOne) bad++
  console.log(isRight && isOnlyOne ? "right" : "WRONG", place, { met: stack.met, cut: cut ?? "HANG", next: next?.out ?? "HANG" }, isRight ? "" : host.describe())
}
process.exit(bad)

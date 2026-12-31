/** Waits of an exchange, for the call of a program and for whoever starts or stops it. */
import { BLOCK } from "../../abi/calls.ts"
import { type BlockingImport, Restart, type Seat } from "../../abi/placement.ts"
import { EINTR } from "../../abi/wire.ts"
import { P } from "../../tables/layout.ts"
import { type Task } from "../../worker/task/task.ts"
import { MEMORY_OBJECT_BASE, MemoryPart } from "../../tables/regions.ts"
import { RECHECK_MS } from "../delivery/mail.ts"
import type { EntryHost, Pause, Steps } from "./contract.ts"

const FIRST_PART = 1
const busyAt = (part: number): number =>
  MEMORY_OBJECT_BASE + (part - FIRST_PART) * MemoryPart.WORDS + MemoryPart.Busy

/** Comes back when it is worth to look at the part again. WebKit loses some wake-ups, so that is also after a while. */
export function busyOver(words: Int32Array, part: number, holder: number): Promise<unknown> {
  const freed = Atomics.waitAsync(words, busyAt(part), holder, RECHECK_MS)
  if (!freed.async) return Promise.resolve()
  const { promise, resolve } = Promise.withResolvers<void>()
  const timer = setTimeout(resolve, RECHECK_MS)
  return Promise.race([freed.value, promise]).finally(() => clearTimeout(timer))
}

type Waiting = Pick<EntryHost, "kernel">

const settled = ({ kernel }: Waiting, wait: Pause): Promise<unknown> =>
  "settles" in wait ? wait.settles : busyOver(kernel.words, wait.part, wait.holder)

/** The program has to sleep after this, and wakes when the wait may be over. A late wake only makes somebody look once more. */
function park(host: Waiting, p: Task, wait: Pause): void {
  const { kernel } = host
  kernel.parkedAt = kernel.proc(p.slot, P.Wake)
  p.deadline = Infinity
  p.forChild = false
  const wake = (): void => kernel.wakeProcess(p.slot)
  settled(host, wait).then(wake, wake)
}

/** Runs an operation where no program is in a call. */
export async function finished<T>(host: Waiting, steps: Steps<T, Pause>): Promise<T> {
  for (;;) {
    const step = steps.next()
    if (step.done) return step.value
    await settled(host, step.value).catch(() => {})
  }
}

/** The same while a call of `p` sleeps in `sleep`. False when the program was ended meanwhile. */
export async function finishedAsleep(
  host: Waiting,
  p: Task,
  steps: Steps<void, Pause>,
  { sleep, isOver }: { sleep(p: Task): Promise<void>; isOver(p: Task): boolean },
): Promise<boolean> {
  for (let step = steps.next(); !step.done; step = steps.next()) {
    park(host, p, step.value)
    await sleep(p)
    if (isOver(p)) return false
  }
  return true
}

/** An operation that a call has begun and could not finish at once. */
export interface Pending {
  readonly steps: Steps<void, Pause>
  wait: Pause | undefined
}
/** Goes on with what `take` answers until it is done. No signal ends it, and no handler runs in it. */
export function pendingImport(
  host: Waiting,
  seat: Seat<Task>,
  advance: (pending: Pending) => void,
  take: () => Pending | undefined,
): BlockingImport {
  return {
    arity: 0,
    restart: Restart.NOINTR,
    interrupted: () => EINTR,
    isQuiet: () => true,
    call() {
      const pending = take()
      if (!pending) throw new Error("No exchange goes on in this call")
      // The first call has only to sleep for what the import before it has found.
      if (!pending.wait) advance(pending)
      const { wait } = pending
      if (!wait) return 0
      pending.wait = undefined
      park(host, seat.proc, wait)
      return BLOCK
    },
  }
}

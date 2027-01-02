/** Drives operations that wait on the program's own call. The call answers BLOCK, and is made
 * again with the same arguments when the wait may be over. */
import { EAGAIN } from "../../../core/control/errno.ts"
import { BLOCK } from "../../abi/calls.ts"
import {
  type BlockingImport,
  NO_DEADLINE,
  type Placement,
  Restart,
  type Seat,
} from "../../abi/placement.ts"
import { EINTR } from "../../abi/wire.ts"
import { P } from "../../tables/layout.ts"
import { type Task } from "../../worker/task/task.ts"
import { busyAt } from "../../tables/regions.ts"
import { longOf } from "../../core/reply.ts"
import type { RustCore } from "../../core/core.ts"
import { Answer } from "../../core/shared-numbers.ts"
import { RECHECK_MS } from "../delivery/mail.ts"
import type { Steps, Wait, WaitHost } from "./contract.ts"

/** Marks a call that has begun. Only a new call finds `NO_DEADLINE`, also after a program has left. */
const BEGUN = Infinity
const NONE = 0

type Pacing = Pick<Placement<Task>, "renew">
type Begin = (a: number, b: number, c: number, d: number, e: number) => Steps<number>

interface DiskCalls {
  /** One number in two halves, see `longOf`. */
  ask_disk(caller: number, asked: number): number
  /** What to wait for comes in `RustCore.more`. */
  is_brought(caller: number, what: bigint): number
  file_over(caller: number): void
}
const diskOf = (core: RustCore): DiskCalls => core.kernel as unknown as DiskCalls

/** Makes a call of the kernel until it has got the lock. A Worker may stand still for that, also
 * with Busy: whoever has the lock waits for nobody. */
export function locked({ around }: Pick<RustCore, "around">, attempt: () => number): number {
  for (;;) {
    const answer = attempt()
    if (answer !== Answer.BUSY) return answer
    around.awaitLock()
  }
}

/** Asks for what the last call has missed, before another call can overwrite the note of that. */
export const askDisk = (core: RustCore, caller: number, asked: number): bigint =>
  core.whole(() => longOf(diskOf(core).ask_disk(caller, asked), core.more))

/** Waits for what `askDisk` has asked for. 0 or an errno. */
export function* brought(core: RustCore, caller: number, ticket: bigint): Steps<number> {
  if (ticket < 0n) return -Number(ticket)
  for (;;) {
    const answer = core.whole(() => diskOf(core).is_brought(caller, ticket))
    if (answer === Answer.NOT_YET) yield { seen: core.more | 0 }
    else if (answer === Answer.BUSY) core.around.awaitLock()
    else return Math.abs(answer)
  }
}

/** Whoever has asked needs what that has brought no more. Until then it stays in memory. */
export const diskOver = (core: RustCore, caller: number): void => diskOf(core).file_over(caller)

/** The result of a promise that never rejects. */
export function* settled<T>(promise: Promise<T>): Steps<T> {
  let result: { readonly value: T } | undefined
  void promise.then((value) => {
    result = { value }
  })
  while (!result) yield { settles: promise }
  return result.value
}

class Sleeper {
  /** The wait that a wake-up is still for. */
  private current: Wait | undefined
  /** The part whose buffer the page still has to answer for, in as many looks as that takes. */
  private asked: { readonly part: number } | undefined
  /** Why the buffer that the operation waits for never comes. */
  private refused = NONE

  constructor(
    private readonly seat: Seat<Task>,
    private readonly placement: Pacing,
    private readonly host: Pick<WaitHost, "kernel" | "buffers">,
  ) {}

  /** Whether the thread has to sleep. */
  sleepsFor(wait: Wait): boolean {
    this.current = wait
    if (!("part" in wait) || "holder" in wait) this.asked = undefined
    if ("turn" in wait) return this.placement.renew(this.seat) === BLOCK
    if ("seen" in wait) return this.park(wait.seen)
    if ("settles" in wait) return this.until(wait, wait.settles)
    const { kernel } = this.host
    if (!("holder" in wait)) return this.untilAnswered(wait.part)
    const freed = Atomics.waitAsync(kernel.words, busyAt(wait.part), wait.holder, RECHECK_MS)
    // WebKit loses some of these wake-ups, so the thread also looks by itself.
    return freed.async && this.until(wait, freed.value, performance.now() + RECHECK_MS)
  }

  /** Answers an errno when what the wait was for never comes. Looking again would not help then. */
  over(): number {
    const { refused } = this
    this.current = undefined
    this.refused = NONE
    return refused
  }

  /** No call hears of what another one has asked for. */
  forget(): void {
    this.asked = undefined
    this.refused = NONE
  }

  /** The page may never answer. So the thread also looks by itself, whether its memory is torn. */
  private untilAnswered(part: number): boolean {
    if (this.asked?.part !== part) this.ask(part)
    return this.sleep(performance.now() + RECHECK_MS)
  }

  /** Once for all looks of a wait. */
  private ask(part: number): void {
    const { proc } = this.seat
    const asked = { part }
    this.asked = asked
    void this.host.buffers.request(part).then((errno) => {
      if (this.asked !== asked) return
      this.asked = undefined
      if (errno !== EAGAIN) this.refused = errno
      this.host.kernel.wakeProcess(proc.slot)
    })
  }

  private until(wait: Wait, settles: Promise<unknown>, deadline = Infinity): boolean {
    const { proc } = this.seat
    const wake = (): void => {
      if (this.current === wait) this.host.kernel.wakeProcess(proc.slot)
    }
    settles.then(wake, wake)
    return this.sleep(deadline)
  }

  private sleep(deadline: number): boolean {
    return this.park(this.host.kernel.proc(this.seat.proc.slot, P.Wake), deadline)
  }

  private park(seen: number, deadline = Infinity): boolean {
    const { proc } = this.seat
    this.host.kernel.parkedAt = seen
    proc.deadline = deadline
    proc.forChild = false
    return true
  }
}

/** A single mapping call can still be waiting when a sibling starts another. */
export interface OperationWait {
  readonly steps: Steps<number>
  readonly sleeper: Sleeper
}

export interface WorkOwner {
  operation: OperationWait | undefined
}

/** The import that runs an operation to its end. No signal ends it, and no handler runs in it:
 * the program would find a mapping that is half changed. */
export function stepsImport(
  seat: Seat<Task>,
  placement: Pacing,
  host: Pick<WaitHost, "kernel" | "buffers">,
  owner: () => WorkOwner,
  begin: Begin,
): BlockingImport {
  function advance({ steps, sleeper }: OperationWait): number {
    for (;;) {
      const next = steps.next()
      if (next.done) return next.value
      if (sleeper.sleepsFor(next.value)) return BLOCK
    }
  }
  /** The operation holds nothing at a wait, so it can end there. */
  function end(operation: Steps<number>, errno: number): number {
    operation.return(errno)
    return errno
  }
  return {
    arity: 5,
    restart: Restart.DISK,
    interrupted: () => EINTR,
    call(a, b, c, d, e) {
      const state = owner()
      if (seat.deadline === NO_DEADLINE) {
        state.operation = {
          steps: begin(a, b, c, d, e),
          sleeper: new Sleeper(seat, placement, host),
        }
      }
      const { operation } = state
      if (!operation) throw new Error("No operation goes on in this call")
      const refused = operation.sleeper.over()
      const answer = refused === NONE ? advance(operation) : end(operation.steps, refused)
      seat.deadline = answer === BLOCK ? BEGUN : NO_DEADLINE
      if (answer === BLOCK) return BLOCK
      state.operation = undefined
      operation.sleeper.forget()
      return answer
    },
  }
}

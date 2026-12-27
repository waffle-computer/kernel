/** `epoll` for the tests of other calls. Each of these is a call of whoever has the turn, so it does the same in either core. */
import { Ready } from "../../../kernel/core-ts/combined/kernel/kernel.ts"
import type { Ctl } from "../../../kernel/core-ts/terminals/kernel/epoll.ts"
import type { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Ended, Program } from "../compare/program.ts"
import { EVENT_BYTES } from "../core.ts"
import "./eventful.ts"

const MOST_EVENTS = 8
/** Where the number of a watch is in its record. In front of it are the events. */
const NUMBER_AT = 8
const FOR_EVER = -1n
/** What an epoll told: the events of each watch, and the descriptor that was given with it. */
export type Told = readonly (readonly [events: number, fd: number])[]

function recordOf(events: number, fd: number): Uint8Array {
  const view = new DataView(new ArrayBuffer(EVENT_BYTES))
  view.setInt32(0, events, true)
  view.setBigUint64(NUMBER_AT, BigInt(fd), true)
  return new Uint8Array(view.buffer)
}

export class Watching {
  private readonly program: Program
  constructor({ world }: Hand) {
    this.program = new Program(world, false)
  }
  create(): number {
    const fd = this.program.call("epoll_create1", 0)
    if (typeof fd !== "number" || fd < 0) throw new Error(`epoll: ${fd}`)
    return fd
  }
  control(epoll: number, how: Ctl, fd: number, events: number = Ready.In): void {
    const answer = this.program.call("epoll_ctl", epoll, how, fd, recordOf(events, fd))
    if (answer !== 0) throw new Error(`watch ${fd}: ${answer}`)
  }
  /** What there is to tell now. */
  told(epoll: number): Told {
    const { program } = this
    const answer = program.call("epoll_pwait", epoll, MOST_EVENTS, 0n, null)
    if (answer !== 0) throw new Error(`the epoll tells nothing: ${answer}`)
    const [records, count] = program.outs as readonly [number, number]
    const view = new DataView(program.memory.buffer)
    return Array.from({ length: view.getInt32(count, true) }, (_, index) => {
      const at = records + index * EVENT_BYTES
      return [view.getUint32(at, true), view.getInt32(at + NUMBER_AT, true)] as const
    })
  }
  /** Waits for the next event, and is still asleep when the test goes on. */
  sleepOn(epoll: number): void {
    const answer = this.program.call("epoll_pwait", epoll, MOST_EVENTS, FOR_EVER, null)
    if (answer !== Ended.WAITS) throw new Error(`the epoll had something to tell: ${answer}`)
  }
}

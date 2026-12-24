/** `epoll` in the small kernels of `../world.ts`. TypeScript makes its calls in both versions, and hears of what either one changes. */
import { WOULD_BLOCK } from "../../../kernel/core-ts/combined/kernel/layout.ts"
import { Ready } from "../../../kernel/core-ts/combined/kernel/kernel.ts"
import { type Ctl, Epolls } from "../../../kernel/core-ts/terminals/kernel/epoll.ts"
import type { Hand } from "../../../../../lab/combined/core/cases.ts"

const MOST_EVENTS = 8
/** Each kernel has one, because the last one that is made hears of the changes. */
const known = new WeakMap<object, Epolls>()
export function epollsOf(kernel: Hand["world"]["kernel"]): Epolls {
  let epolls = known.get(kernel)
  if (!epolls) known.set(kernel, (epolls = new Epolls(kernel)))
  return epolls
}
/** What an epoll told: the events of each watch, and the descriptor that was given with it. */
export type Told = readonly (readonly [events: number, fd: number])[]

export class Watching {
  private readonly epolls: Epolls
  constructor(private readonly h: Hand) {
    this.epolls = epollsOf(h.world.kernel)
  }
  /** The thread that calls, and the row that has its descriptors. */
  private get slot(): number {
    return this.h.world.seat.proc.slot
  }
  private get home(): number {
    return this.h.world.kernel.homeOf(this.slot)
  }
  create(): number {
    const fd = this.epolls.create(this.home, false)
    if (fd < 0) throw new Error(`epoll: ${fd}`)
    return fd
  }
  control(epoll: number, how: Ctl, fd: number, events: number = Ready.In): void {
    const errno = this.epolls.control(this.home, epoll, how, fd, events, fd, 0)
    if (errno < 0) throw new Error(`watch ${fd}: ${errno}`)
  }
  /** What there is to tell now. */
  told(epoll: number): Told {
    const told: (readonly [number, number])[] = []
    this.epolls.wait(
      this.slot,
      epoll,
      MOST_EVENTS,
      true,
      (_, events, fd) => void told.push([events, fd]),
    )
    return told
  }
  /** Goes on the list of those who wait for the next event. */
  sleepOn(epoll: number): void {
    const count = this.epolls.wait(this.slot, epoll, MOST_EVENTS, false, () => {})
    if (count !== WOULD_BLOCK) throw new Error(`the epoll had something to tell: ${count}`)
  }
}

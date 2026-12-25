/** The page's calls to `poll` and `epoll` in Rust, for one of its processes. */
import { Sub } from "../abi/poll-wire.ts"
import { Clock } from "../abi/wire.ts"
import { EVENT_BYTES, Flag } from "../core-ts/terminals/event-calls.ts"
import { BYTES_AT_ONCE, PAGE_ITSELF, type PageCore } from "./page.ts"

/** The question of `hasEnded`, and that it doesn't want to wait. */
const [ITS_END, NOW] = [1n, 2n] as const
/** In a question of `poll`: its name, its kind, and the descriptor or clock that it is about. */
const Asked = { NAME: 0, KIND: 8, ABOUT: 16 } as const
/** In an event of `epoll`: its bits, and the number that was given with the watch. */
const Told = { EVENTS: 0, NUMBER: 8 } as const
/** For as long as it takes. */
const ENDLESS_NS = -1n

/**
 * Each call answers `undefined` when TypeScript has to make it, with nothing changed. One that would have to wait answers `BLOCK`,
 * and the process is woken when it can go on.
 */
export class EventsInRust {
  constructor(
    private readonly core: PageCore,
    private readonly slot: number = PAGE_ITSELF,
  ) {}

  /** 1 once nobody can use the other end of a pipe any more, or when this isn't open. Otherwise it waits, or answers 0 `now`. */
  hasEnded(fd: number, now: boolean): number | undefined {
    const { core, slot } = this
    const { answer, bytes, data, view } = core
    const questions = now ? 2 : 1
    const told = data + questions * Sub.BYTES
    bytes.fill(0, data, told)
    this.ask(data, ITS_END, Sub.FD_STATE, fd)
    if (now) this.ask(data + Sub.BYTES, NOW, Sub.CLOCK, Clock.MONOTONIC)
    const result = core.make(slot, ({ wasi_snapshot_preview1: wasi }) =>
      wasi.poll_oneoff(data, told, questions, answer),
    )
    if (result === undefined || result < 0) return result
    if (result > 0) return -result
    return view.getBigUint64(told, true) === ITS_END ? 1 : 0
  }
  private ask(at: number, name: bigint, kind: Sub, about: number): void {
    const { view } = this.core
    view.setBigUint64(at + Asked.NAME, name, true)
    view.setUint8(at + Asked.KIND, kind)
    view.setUint32(at + Asked.ABOUT, about, true)
  }

  /** The descriptor of a new `epoll`, or a negative errno. */
  epoll(): number | undefined {
    return this.core.make(this.slot, ({ runtime_proc }) => runtime_proc.epoll_create1(Flag.CLOEXEC))
  }
  /** What comes of this watch is told with the number of its descriptor. */
  control(epoll: number, how: number, fd: number, events: number): number | undefined {
    const { answer, view } = this.core
    view.setUint32(answer + Told.EVENTS, events, true)
    view.setBigUint64(answer + Told.NUMBER, BigInt(fd), true)
    return this.core.make(this.slot, ({ runtime_proc }) =>
      runtime_proc.epoll_ctl(epoll, how, fd, answer),
    )
  }
  /** Tells what is ready, at most so much at once, and answers how much that was. It waits only when nothing is. */
  wait(
    epoll: number,
    most: number,
    tell: (fd: number, events: number) => void,
  ): number | undefined {
    const { answer, data, view } = this.core
    const room = Math.min(most, BYTES_AT_ONCE / EVENT_BYTES)
    const errno = this.core.make(this.slot, ({ runtime_proc }) =>
      runtime_proc.epoll_pwait(epoll, data, room, ENDLESS_NS, 0, answer),
    )
    if (errno !== 0) return errno
    const count = view.getUint32(answer, true)
    for (let at = data; at < data + count * EVENT_BYTES; at += EVENT_BYTES)
      tell(view.getUint32(at + Told.NUMBER, true), view.getUint32(at + Told.EVENTS, true))
    return count
  }
}

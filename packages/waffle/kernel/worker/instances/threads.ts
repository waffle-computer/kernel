import { newSeat, type Seat } from "../../abi/placement.ts"
import type { Task } from "../task/task.ts"
import type { Image } from "../program.ts"
import { registerName } from "../prepare/registers.ts"

type Caller = Seat<Task>
type Register = WebAssembly.Global<"i32" | "i64">
interface Thread {
  readonly seat: Caller
  readonly entry: Image["place"]["entry"]
  readonly values: (number | bigint)[]
  /** The main thread sees the values left by the start function on its first entry. */
  fresh: boolean
  failure: unknown
}

/** Only the seat bound into the imports is live. Each suspended thread keeps its own copy. */
function copy(to: Caller, from: Caller): void {
  to.proc = from.proc
  to.dispatch = from.dispatch
  to.progress = from.progress
  to.request = from.request
  to.deadline = from.deadline
  to.isLeft = from.isLeft
  to.enter = from.enter
  to.bridge.asked = from.bridge.asked
  to.bridge.isLeft = from.bridge.isLeft
}

/** One physical instance. Save on a change of caller, including a switch nested in a wait.
 * A signal handler enters on the interrupted thread's stack and can itself yield. */
export class Threads {
  private readonly globals: Register[]
  private readonly initial: (number | bigint)[]
  private current: Thread | undefined
  private readonly users = new Set<Caller>()

  constructor(
    readonly image: Image,
    registers: number,
  ) {
    const exports = image.exports as unknown as WebAssembly.Exports
    this.globals = Array.from({ length: registers }, (_, i) => exports[registerName(i)] as Register)
    this.initial = this.globals.map((global) => global.value)
  }

  take(main = false): Image {
    const { image } = this
    const { place } = image
    const seat = newSeat<Task>(undefined!, place.seat.broken)
    const entry = place.entry?.thread(seat)
    const thread: Thread = {
      seat,
      entry,
      values: this.initial.slice(),
      fresh: main,
      failure: undefined,
    }
    seat.enter = () => this.enter(thread)
    this.users.add(seat)
    return { ...image, threads: this, place: { ...place, seat, entry } }
  }

  private enter(next: Thread): (() => void) | undefined {
    const { current, globals, image } = this
    if (current === next) return undefined
    const { seat, beside } = image.place
    if (current) {
      copy(current.seat, seat)
      current.failure = seat.broken.value
      for (let i = 0; i < globals.length; i++) current.values[i] = globals[i]!.value
    }
    this.current = next
    next.entry?.select()
    copy(seat, next.seat)
    seat.broken.value = next.failure
    beside.enter(seat.proc.slot)
    if (next.fresh) {
      next.fresh = false
      return undefined
    }
    for (let i = 0; i < globals.length; i++) globals[i]!.value = next.values[i]!
    return current?.seat.enter
  }

  /** Only a process with one thread releases memory itself on exec. */
  alone(seat: Caller): boolean {
    return this.users.size === 1 && this.users.has(seat)
  }

  /** Only the last thread can return the instance to the idle pool. */
  leave({ place, spoiled }: Image): boolean {
    const { image } = this
    if (!this.users.delete(place.seat)) throw new Error("unowned thread image")
    image.spoiled ||= spoiled
    if (this.current?.seat === place.seat) {
      this.current = undefined
      image.place.entry?.select()
      const { seat } = image.place
      copy(seat, newSeat<Task>(undefined!, seat.broken))
      seat.broken.value = undefined
    }
    return this.users.size === 0
  }
}

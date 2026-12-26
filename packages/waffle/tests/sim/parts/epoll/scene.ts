/** An epoll in a run that hasn't begun, or that is over, whichever core the kernel has. */
import { FdFlag } from "../../../../kernel/abi/wire.ts"
import { Step } from "../../../../kernel/core/shared-numbers.ts"
import { Ctl, EPOLL_EVENT_BYTES, Epolls, F, KernelRows, Kind } from "../../../kernel/core.ts"
import { AT_POSITION, wholeOf } from "../../rust/program.ts"
import { SceneInRust } from "../../rust/scene.ts"
import type { WasmAlone } from "../../threads.ts"
import { type Scene, SceneInTypeScript } from "../scene.ts"
import { halfOf } from "./plan.ts"

/** One byte is all that anybody writes. */
const byte = new Uint8Array(1)
/** In the words of an event as a program gets it: behind the events, which take two. */
const NUMBER = 2

export interface EpollScene extends Scene {
  /** An epoll, with the lowest descriptor that is free. */
  epoll(slot: number): void
  /** Its calls on this descriptor don't wait, as `fcntl` says it. */
  neverWaits(slot: number, fd: number): void
  /** The epoll tells this number when there is one of these events at `fd`. `upper` is its other half. */
  watch(
    slot: number,
    epoll: number,
    fd: number,
    events: number,
    number: number,
    upper: number,
  ): void
  write(slot: number, fd: number): void
  /** The numbers of at most so many watches that have news now. */
  heard(slot: number, epoll: number, most: number): readonly number[]
}
class InTypeScript extends SceneInTypeScript implements EpollScene {
  private readonly epolls = new Epolls(this.kernel)
  epoll(slot: number): void {
    this.works(this.epolls.create(slot, false))
  }
  neverWaits(slot: number, fd: number): void {
    const { kernel } = this
    const { FILE_BASE } = KernelRows
    const word = FILE_BASE + kernel.file(slot, fd) * F.WORDS + F.Flags
    kernel.update(() => kernel.set(word, kernel.words[word]! | FdFlag.NONBLOCK))
  }
  watch(
    slot: number,
    epoll: number,
    fd: number,
    events: number,
    number: number,
    upper: number,
  ): void {
    this.works(this.epolls.control(slot, epoll, Ctl.ADD, fd, events, number, upper))
  }
  write(slot: number, fd: number): void {
    const { kernel } = this
    const pipe = kernel.fileWord(kernel.file(slot, fd), F.Target)
    this.works(kernel.writePipe(slot, pipe, false, byte))
  }
  heard(slot: number, epoll: number, most: number): readonly number[] {
    const heard: number[] = []
    this.epolls.wait(slot, epoll, most, true, (_index, _events, number) => {
      heard.push(halfOf(number))
    })
    return heard
  }
}
class InRust extends SceneInRust implements EpollScene {
  epoll(slot: number): void {
    this.works(this.calls.make(this.core.caller(slot), Kind.EPOLL, 0, 0))
  }
  neverWaits(slot: number, fd: number): void {
    this.works(this.calls.set_flags(this.core.caller(slot), fd, FdFlag.NONBLOCK))
  }
  watch(
    slot: number,
    epoll: number,
    fd: number,
    events: number,
    number: number,
    upper: number,
  ): void {
    const { calls, core } = this
    const caller = core.caller(slot)
    const data = wholeOf(number, upper)
    this.works(calls.epoll_control(caller, epoll, Ctl.ADD, fd, events, data))
  }
  write(slot: number, fd: number): void {
    const { calls, core } = this
    core.stage.set(byte)
    this.done(calls.write(core.caller(slot), fd, AT_POSITION, byte.length, Step.WHOLE))
  }
  heard(slot: number, epoll: number, most: number): readonly number[] {
    const { calls, core } = this
    const told = this.done(calls.epoll_wait(core.caller(slot), epoll, most, Step.LATE))
    const words = new Uint32Array(core.stage.slice(0, told * EPOLL_EVENT_BYTES).buffer)
    const size = EPOLL_EVENT_BYTES / words.BYTES_PER_ELEMENT
    return Array.from({ length: told }, (_, event) => words[event * size + NUMBER]!)
  }
}
export const epollSceneOf = (
  memory: SharedArrayBuffer,
  worker: number,
  alone: WasmAlone | undefined,
): EpollScene => (alone ? new InRust(worker, alone) : new InTypeScript(memory, worker))

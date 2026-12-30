/** A program that talks through sockets, for the tests of them, and what it does while it waits. */
import { SignalMode } from "../../../kernel/abi/wire.ts"
import { HostSignals } from "../host-signals.ts"
import { makeTask, type Task } from "../../../kernel/worker/task/task.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { OptionLevel, type SocketOption, TIMEVAL_BYTES } from "../../../kernel/abi/socket-wire.ts"
import { Domain, SocketType } from "../../../kernel/tables/sockets.ts"
import { P, Signal } from "../../../kernel/tables/layout.ts"
import { CheckedCore } from "./checked.ts"
import type { Findings } from "./findings.ts"
import { thread } from "./relatives.ts"
import { Asleep, BUFFER, Program } from "./program.ts"
import {
  ADDRESS,
  FLAGS,
  LENGTH,
  putAddress,
  putRoom,
  RESULT,
  type SocketName,
  VALUE,
} from "./socket-steps.ts"
import "./sockets.ts"

const LITTLE = 100

/** A program that talks, and the findings about it. Each call that must work says so itself. */
export class Talker {
  readonly program: Program
  constructor(
    readonly f: Findings,
    readonly h: Hand,
    by?: Task,
    pages = 8,
  ) {
    this.program = new Program(h, pages)
    if (by) this.program.by = by
  }
  net(name: SocketName, ...args: readonly number[]): number | undefined {
    return this.program.net(name, ...args)
  }
  must(name: SocketName, ...args: readonly number[]): void {
    this.f.equal(`${name}(${args.join()})`, this.net(name, ...args), 0)
  }
  /** The first number that the last call told. */
  get told(): number {
    return this.program.view.getUint32(RESULT, true)
  }
  socket(domain: Domain = Domain.INET4, type: number = SocketType.STREAM): number {
    this.must("socket", domain, type, 0, RESULT)
    return this.told
  }
  pair(ways = 0): readonly [number, number] {
    this.must("socketpair", Domain.UNIX, SocketType.STREAM | ways, 0, RESULT)
    return [this.told, this.program.view.getUint32(RESULT + 4, true)]
  }
  bind(fd: number, address: Uint8Array): void {
    this.must("bind", fd, ...putAddress(this.program.place.memory!, address))
  }
  connect(fd: number, address: Uint8Array): number | undefined {
    return this.net("connect", fd, ...putAddress(this.program.place.memory!, address))
  }
  listener(address: Uint8Array, backlog = 1): number {
    const fd = this.socket(address[0])
    this.bind(fd, address)
    this.must("listen", fd, backlog)
    return fd
  }
  accept(fd: number, ways = 0): number | undefined {
    putRoom(this.program.place.memory!)
    return this.net("accept4", fd, ADDRESS, LENGTH, ways, RESULT)
  }
  /** The address that the last call told. */
  get address(): string {
    const { view, bytes } = this.program
    return bytes.slice(ADDRESS, ADDRESS + view.getUint32(LENGTH, true)).join()
  }
  name(fd: number, name: "getsockname" | "getpeername"): string | number | undefined {
    putRoom(this.program.place.memory!)
    const errno = this.net(name, fd, ADDRESS, LENGTH)
    return errno === 0 ? this.address : errno
  }
  /** `bytes` times the same one. */
  send(fd: number, byte: number, bytes = LITTLE, flags = 0): number | undefined {
    this.program.bytes.fill(byte, BUFFER, BUFFER + bytes)
    return this.net("send", fd, BUFFER, bytes, flags, RESULT)
  }
  sendTo(fd: number, to: Uint8Array, byte: number, bytes = LITTLE): number | undefined {
    this.program.bytes.fill(byte, BUFFER, BUFFER + bytes)
    const there = putAddress(this.program.place.memory!, to)
    return this.net("sendto", fd, BUFFER, bytes, 0, ...there, RESULT)
  }
  receive(fd: number, bytes = LITTLE, flags = 0): number | undefined {
    this.program.bytes.fill(0, BUFFER, BUFFER + bytes)
    putRoom(this.program.place.memory!)
    return this.net("recvfrom", fd, BUFFER, bytes, flags, ADDRESS, LENGTH, RESULT, FLAGS)
  }
  /** How many of the bytes that came are `byte`. */
  count(byte: number): number {
    return this.program.bytes.subarray(BUFFER, BUFFER + this.told).filter((it) => it === byte)
      .length
  }
  receives(fd: number, byte: number, bytes: number, flags = 0, most = bytes): void {
    this.f.equal(`receive of ${fd}`, this.receive(fd, most, flags), 0)
    this.f.equal(`receive of ${fd}, how many`, this.told, bytes)
    this.f.equal(`receive of ${fd}, how many are right`, this.count(byte), bytes)
  }
  limit(fd: number, option: SocketOption, milliseconds: number): void {
    const { view } = this.program
    view.setBigInt64(VALUE, BigInt(Math.floor(milliseconds / 1000)), true)
    view.setBigInt64(VALUE + 8, BigInt(milliseconds % 1000) * 1000n, true)
    this.must("setsockopt", fd, OptionLevel.SOCKET, option, VALUE, TIMEVAL_BYTES)
  }
  option(fd: number, option: SocketOption): number | undefined {
    putRoom(this.program.place.memory!, 4)
    const errno = this.net("getsockopt", fd, OptionLevel.SOCKET, option, VALUE, LENGTH)
    return errno === 0 ? this.program.view.getInt32(VALUE, true) : errno
  }
}

export const kept = ({ task, world }: Hand): number => world.kernel.proc(task.slot, P.Uses)
export const keptToo = ({ task, world }: Hand): number => world.kernel.proc(task.slot, P.UsesToo)
/** A second thread of the first process, whose calls hold their files from then on. */
export function secondThread(h: Hand): Task {
  const { kernel } = h.world
  const slot = thread(h, h.task, true)
  h.task.threaded = true
  return makeTask(slot, h.task.pid, h.task.slot, kernel.proc(slot, P.Thread))
}
/** The waits run `acts` one after the other, and the program is not there to wait for more. */
export function onWaits(
  { program }: Pick<Talker, "program">,
  ...acts: readonly (() => void)[]
): () => number {
  let waits = 0
  program.onPark = () => {
    const act = acts[waits++]
    if (!act) throw new Asleep("it waits again")
    act()
  }
  return () => waits
}
/** The same, and each of `acts` has to wake the program. */
export function onWakes(
  talker: Pick<Talker, "f" | "h" | "program">,
  ...acts: readonly (() => void)[]
): () => number {
  const { f, h, program } = talker
  const { kernel } = h.world
  const waking = acts.map((act, index) => () => {
    const { slot } = program.by ?? h.task
    const before = kernel.proc(slot, P.Wake)
    act()
    f.isTrue(`nobody ended wait ${index + 1}`, kernel.proc(slot, P.Wake) !== before)
  })
  return onWaits(talker, ...waking)
}
export function handles({ h, program }: Talker, signal: Signal, answer: number): () => number {
  const { kernel } = h.world
  h.world.by.setSignal(h.task, signal, SignalMode.HANDLE)
  let handled = 0
  program.place.seat.dispatch = () => {
    if (new HostSignals(kernel).claimSignal(h.task.slot) !== signal) return 0
    handled++
    return answer
  }
  return () => handled
}
export const interrupt = ({ task, world: { kernel } }: Hand): void =>
  void new HostSignals(kernel).kill(task.pid, Signal.INT)
/** That these calls needed nothing of the TypeScript core. */
export function isInRust(
  f: Findings,
  { world: { kernel } }: Hand,
  ...names: readonly SocketName[]
): void {
  if (!(kernel.core instanceof CheckedCore)) return
  for (const name of names) {
    const { taken, missed } = kernel.core.tally.calls[name]!
    f.equal(`${name}, calls in TypeScript`, missed, 0)
    f.isTrue(`${name} was never made`, taken > 0)
  }
}
/** Two programs of one process. The second one is another thread. */
export function two(f: Findings): readonly [Hand, Talker, Talker] {
  const h = new Hand(false)
  const first = new Talker(f, h)
  return [h, first, new Talker(f, h, secondThread(h))]
}

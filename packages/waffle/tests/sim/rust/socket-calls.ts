/** What programs ask the kernel's core in Rust about sockets. The part beside a program passes the same numbers on. */
import { INET4_BYTES, TypeFlag } from "../../../kernel/abi/socket-wire.ts"
import { Domain, SocketType } from "../../../kernel/tables/sockets.ts"
import { LISTENER_FILE } from "../parts/socket/sockets.ts"
import { fileOf, wordsOf } from "../parts/tables.ts"
import type { WasmAlone } from "../threads.ts"
import { ProgramInRust, stagePath } from "./program.ts"
import { SceneInRust } from "./scene.ts"

interface SocketExports {
  /** Answers a descriptor. `ways` is a `SocketType` with bits of `TypeFlag`. */
  socket(caller: number, domain: Domain, ways: number): number
  /** The address is on the stage. If it is a relative path, that starts at `start`. */
  bind(caller: number, fd: number, bytes: number, start: number): number
  listen(caller: number, fd: number, backlog: number): number
  connect(caller: number, fd: number, bytes: number, how: number, start: number): number
  /** A descriptor, and above it how long the address of the other side is, which is on the stage. */
  accept(caller: number, fd: number, ways: number, how: number): number
  shutdown(caller: number, fd: number, how: number): number
}
const DESCRIPTOR = 0xffff
/** As `AT_CWD` in `core/src/calls.rs`. No address here is a path. */
const AT_CWD = -2
const PORT = 4000
const BITS_OF_BYTE = 8
/** The name begins with a 0, so it is in no folder. */
const NAME = String.fromCharCode(Domain.UNIX, 0) + "listener"
const LOCALHOST = [Domain.INET4, PORT >> BITS_OF_BYTE, PORT & 0xff, 127, 0, 0, 1]

/** Puts the address of the listener where calls look for it, and answers how long it is. */
function stageAddress(on: Parameters<typeof stagePath>[0], isLocal: boolean): number {
  if (isLocal) return stagePath(on, NAME)
  on.stage.set(LOCALHOST)
  return INET4_BYTES
}
const domainOf = (isLocal: boolean): Domain => (isLocal ? Domain.UNIX : Domain.INET4)
const waysOf = (tries: boolean): number => SocketType.STREAM | (tries ? TypeFlag.NONBLOCK : 0)

/** Each sleeps while it has to wait, but not at a socket with `O_NONBLOCK`. An errno is below 0. */
export class SocketProgram extends ProgramInRust {
  private get sockets(): SocketExports {
    return this.calls as unknown as SocketExports
  }
  /** Its descriptor. */
  socket(isLocal: boolean, tries: boolean): number {
    return this.onceFree(() => this.sockets.socket(this.caller, domainOf(isLocal), waysOf(tries)))
  }
  connect(fd: number, isLocal: boolean): number {
    const { sockets, caller, core } = this
    const answer = this.step(0, (now) =>
      sockets.connect(caller, fd, stageAddress(core, isLocal), now, AT_CWD),
    )
    return this.over(answer)
  }
  /** `tries` is about the new socket, and says nothing of the listener. */
  accept(listener: number, tries: boolean): number {
    const { sockets, caller } = this
    const ways = tries ? TypeFlag.NONBLOCK : 0
    const answer = this.step(0, (now) => sockets.accept(caller, listener, ways, now))
    return this.over(answer < 0 ? answer : answer & DESCRIPTOR)
  }
  listen(fd: number, backlog: number): number {
    return this.onceFree(() => this.sockets.listen(this.caller, fd, backlog))
  }
  shutdown(fd: number, how: number): number {
    return this.onceFree(() => this.sockets.shutdown(this.caller, fd, how))
  }
}

export class SocketScene extends SceneInRust {
  constructor(
    worker: number,
    private readonly alone: WasmAlone,
  ) {
    super(worker, alone)
  }
  /** Answers its descriptor. */
  listener(slot: number, isLocal: boolean, backlog: number): number {
    const { core, alone } = this
    const sockets = core.kernel as unknown as SocketExports
    const caller = core.caller(slot)
    const fd = this.works(sockets.socket(caller, domainOf(isLocal), waysOf(false)))
    this.works(sockets.bind(caller, fd, stageAddress(core, isLocal), AT_CWD))
    this.works(sockets.listen(caller, fd, backlog))
    if (
      fileOf(wordsOf(alone.memory.buffer as ArrayBufferLike as SharedArrayBuffer), slot, fd) !==
      LISTENER_FILE
    )
      throw new Error("something else was open before the listener")
    return fd
  }
}

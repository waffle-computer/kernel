import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { PageFilesInRust } from "../../../kernel/core/page-files-in-rust.ts"
import { F } from "../../../kernel/tables/layout.ts"
import {
  MAX_SOCKETS,
  Network,
  NETWORK_BASE,
  Socket,
  SOCKET_BASE,
} from "../../../kernel/tables/rows.ts"
import { Domain, SocketState } from "../../../kernel/tables/sockets.ts"
import { orphansOf } from "../audit/handles.ts"
import { OTHER } from "../world.ts"
import { Findings } from "./findings.ts"
import { LOCAL, Meeting, SERVICE } from "./page-sockets.ts"
import { BUFFER } from "./program.ts"
import { COUNT, FLAGS, RESULT, unix } from "./socket-steps.ts"
import { Talker } from "./talker.ts"

const FDS = 1024
const WORD = Uint32Array.BYTES_PER_ELEMENT
const UNTOUCHED = 0xffffffff

export class Channel extends Talker {
  /** What another Worker had for itself before this one began, as `tryAll` arranges it. */
  readonly own = orphansOf(this.h.world.files, OTHER)
  sendFiles(fd: number, files: readonly number[], length = 1, flags = 0): number | undefined {
    new Uint32Array(this.program.bytes.buffer, FDS, files.length).set(files)
    return this.net("sendmsg", fd, BUFFER, length, flags, 0, 0, FDS, files.length, RESULT)
  }
  take(fd: number, room: number, length = 1, flags = 0): number[] {
    const { errno, files } = this.tryTake(fd, room, length, flags)
    this.f.equal(`recvmsg of ${fd}`, errno, 0)
    return files
  }
  /** The files are those that came with it, and none when the call failed. */
  tryTake(
    fd: number,
    room: number,
    length: number,
    flags: number,
  ): { readonly errno: number | undefined; readonly files: number[] } {
    const { view } = this.program
    for (const at of [COUNT, FLAGS, RESULT]) view.setUint32(at, UNTOUCHED, true)
    const errno = this.net(
      "recvmsg",
      fd,
      BUFFER,
      length,
      flags,
      0,
      0,
      FDS,
      room,
      RESULT,
      FLAGS,
      COUNT,
    )
    if (errno !== 0) return { errno, files: [] }
    const count = view.getUint32(COUNT, true)
    this.f.isTrue("missing byte count", this.told <= length)
    this.f.isTrue("missing flags", view.getUint32(FLAGS, true) !== UNTOUCHED)
    this.f.isTrue("received more than would fit", count <= room)
    const files = Array.from({ length: Math.min(count, room) }, (_, i) =>
      view.getUint32(FDS + i * WORD, true),
    )
    return { errno, files }
  }
  one(fd: number, flags = 0): number {
    const [got] = this.take(fd, 1, 1, flags)
    if (got === undefined) throw new Error("missing descriptor")
    this.f.equal("one byte", this.told, 1)
    this.f.equal("whole batch", this.program.view.getUint32(FLAGS, true), 0)
    return got
  }
  checkCounts(passed: number, sockets: number): void {
    const { words } = this.h.world.kernel
    this.f.equal("queued", words[NETWORK_BASE + Network.Passed], passed)
    this.f.equal("sockets queued", words[NETWORK_BASE + Network.SocketsPassed], sockets)
    this.f.equal("nothing dropped", words[NETWORK_BASE + Network.FirstDropped], 0)
    this.f.equal("no tail on the dropped list", words[NETWORK_BASE + Network.LastDropped], 0)
    this.f.equal("nothing left to search", words[NETWORK_BASE + Network.SearchDue], 0)
    this.f.isWhole(this.h, this.own)
  }
  socketCount(): number {
    const { words } = this.h.world.kernel
    let count = 0
    for (let i = 0; i < MAX_SOCKETS; i++) {
      const row = SOCKET_BASE + i * Socket.WORDS
      if (words[row + Socket.State] !== SocketState.FREE) count++
    }
    return count
  }
  close(fd: number): void {
    this.f.equal("close", this.program.close(fd), 0)
  }
}
/** Two connected Unix sockets in a system of their own, by the numbers of their rows. */
export function joinedSockets() {
  const [f, h] = [new Findings(), new Hand(false)]
  const pair = new Channel(f, h).pair()
  if (f.wrong.length > 0) throw new Error(f.wrong.join("; "))
  return { world: h.world, sockets: pair.map((fd) => h.row(fd, F.Target)) }
}

/** A program connects to a service of the page. It has `client` in `c`, and the page has the other end as `fd`. */
export function connectedToPage(f: Findings) {
  const meeting = new Meeting(f)
  const { h, core, page, slot } = meeting
  const c = new Channel(f, h)
  const service = meeting.open(LOCAL, true)
  const from = h.world.rowOf("/open")
  const bound = new PageFilesInRust(core).bindSocket({ slot, fd: service }, from, SERVICE)
  f.equal("bind", bound.answer, 0)
  f.equal("listen", page.listen(service, 1), 0)
  const client = c.socket(Domain.UNIX)
  f.equal("connect", c.connect(client, unix("/open/service")), 0)
  const fd = page.accept(service)
  f.isTrue("no connection", fd >= 0)
  return { h, c, page, client, fd }
}

/** The last descriptor can move to another process or survive only in a socket queue. */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Message, OptionLevel, SocketOption } from "../../../kernel/abi/socket-wire.ts"
import { AREA } from "../../../kernel/core/area.ts"
import { PageFilesInRust } from "../../../kernel/core/page-files-in-rust.ts"
import { Errno, F, NONE, P } from "../../../kernel/tables/layout.ts"
import { Domain } from "../../../kernel/tables/sockets.ts"
import { countsOf } from "../audit/counts.ts"
import { GONE, USERS } from "../world.ts"
import { Channel } from "./file-channel.ts"
import type { Cases, Findings } from "./findings.ts"
import { LOCAL, Meeting, SERVICE, isSame } from "./page-sockets.ts"
import { BUFFER } from "./program.ts"
import { childOf } from "./relatives.ts"
import { capacity } from "./socket-pollers.ts"
import { FLAGS, LENGTH, VALUE, unix } from "./socket-steps.ts"
import { isInRust } from "./talker.ts"

const HERE = unix("\0queued")
const BYTE = 0x37
const STEP = AREA.STAGE_BYTES
const [OWNER, CLIENT] = [1, 3]

function credentials(c: Channel, fd: number, pid: number, user: number): void {
  const { uid, gid } = USERS[user]!
  const { view } = c.program
  const bytes = 3 * Uint32Array.BYTES_PER_ELEMENT
  view.setUint32(LENGTH, bytes, true)
  c.must("getsockopt", fd, OptionLevel.SOCKET, SocketOption.PEERCRED, VALUE, LENGTH)
  c.f.equal("size of ucred", view.getUint32(LENGTH, true), bytes)
  const got = new Uint32Array(view.buffer, VALUE, 3)
  c.f.equal("pid, uid and gid", got.join(), [pid, uid, gid].join())
}

function exitWithFiles(f: Findings, exec: boolean): void {
  const h = new Hand(false)
  const { kernel } = h.world
  const c = new Channel(f, h)
  const [send, receive] = c.pair()
  const child = childOf(h, h.task)
  const receiver = new Channel(f, h, child)
  c.close(receive)
  const fd = h.open("/open/a")
  f.equal("send two copies", c.sendFiles(send, [fd, fd]), 0)
  const [copy] = receiver.take(receive, 1, 1, Message.PEEK | Message.CLOEXEC)
  if (copy === undefined) throw new Error("peek returned no file")
  f.equal("truncated peek", receiver.program.view.getUint32(FLAGS, true), Message.CTRUNC)
  const [keep, other] = receiver.take(receive, 2)
  if (keep === undefined || other === undefined) throw new Error("missing copies")
  f.equal("all three are open", h.row(fd, F.Refs), 4)
  f.equal("received the right file", kernel.file(child.slot, copy), kernel.file(h.task.slot, fd))
  if (exec) {
    h.world.programs.prepareExec(child.slot)
    f.equal("exec closes the peek", kernel.file(child.slot, copy), NONE)
    for (const got of [keep, other])
      f.equal("exec keeps the rest", kernel.file(child.slot, got), kernel.file(h.task.slot, fd))
    f.equal("one copy closed", h.row(fd, F.Refs), 3)
  }
  h.world.processes.end(child.slot, 0)
  f.equal("only the sender", h.row(fd, F.Refs), 1)
  f.equal("the receiver is gone", c.send(send, BYTE, 1, Message.NOSIGNAL), Errno.PIPE)
  c.checkCounts(0, 0)
}

export const lifetimes: Cases = {
  "exec closes received descriptors marked CLOEXEC": (f) => exitWithFiles(f, true),
  "exit closes descriptors from both peek and receive": (f) => exitWithFiles(f, false),
  async "a sender marked for termination keeps its own reference until it stops"(f) {
    const h = new Hand(false)
    const { kernel } = h.world
    const c = new Channel(f, h)
    const [send, receive] = c.pair()
    const fd = h.open("/open/a")
    const child = childOf(h, h.task, GONE)
    const sender = new Channel(f, h, child)
    const file = kernel.file(h.task.slot, fd)
    c.close(send)
    c.close(fd)
    f.equal("send from the child", sender.sendFiles(send, [fd]), 0)
    kernel.condemn(GONE)
    f.equal("sender kept for the Worker", kernel.proc(child.slot, P.HeldBy), GONE + 1)
    c.checkCounts(1, 0)
    const got = c.one(receive)
    f.equal("same description", kernel.file(h.task.slot, got), file)
    f.equal("both still count", h.row(got, F.Refs), 2)
    c.program.list([BUFFER, 1])
    f.equal("read before burial", c.program.read(got), 0)
    f.equal("one byte read", c.program.moved, 1)
    await kernel.recover(GONE)
    f.equal("the receiver alone", h.row(got, F.Refs), 1)
    c.checkCounts(0, 0)
  },
  "a closed listener releases a file from every waiting connection"(f) {
    const c = new Channel(f, new Hand(false))
    const many = capacity(c)
    const listener = c.listener(HERE, many)
    const file = c.h.open("/open/a")
    const clients = Array.from({ length: many }, () => {
      const client = c.socket(Domain.UNIX)
      f.equal("connect", c.connect(client, HERE), 0)
      f.equal("before accept", c.sendFiles(client, [file]), 0)
      return client
    })
    c.checkCounts(many, 0)
    f.equal("every message holds one", c.h.row(file, F.Refs), many + 1)
    c.close(listener)
    f.equal("all released", c.h.row(file, F.Refs), 1)
    c.checkCounts(0, 0)
    for (const client of clients) c.close(client)
    f.equal("no retained peers", c.socketCount(), 0)
    f.equal("all pipes released", countsOf(c.h.world.kernel).pipes, 0)
  },
  "closing the head of a chain releases every receiver and its final file"(f) {
    const c = new Channel(f, new Hand(false))
    const many = capacity(c)
    const file = c.h.open("/open/a")
    let held = file
    for (let i = 0; i < many; i++) {
      const [send, receive] = c.pair()
      f.equal("link", c.sendFiles(send, [held]), 0)
      c.close(send)
      if (held !== file) c.close(held)
      held = receive
    }
    c.checkCounts(many, many - 1)
    f.equal("the chain reaches the file", c.h.row(file, F.Refs), 2)
    c.close(held)
    c.checkCounts(0, 0)
    f.equal("no retained peers", c.socketCount(), 0)
    f.equal("all links gone", c.h.row(file, F.Refs), 1)
    f.equal("all pipes gone", countsOf(c.h.world.kernel).pipes, 0)
  },
  "a listener held only by its waiting connection is collected"(f) {
    const c = new Channel(f, new Hand(false))
    const listener = c.listener(HERE)
    const client = c.socket(Domain.UNIX)
    f.equal("connect", c.connect(client, HERE), 0)
    f.equal("pass the listener", c.sendFiles(client, [listener]), 0)
    c.checkCounts(1, 1)
    c.close(listener)
    c.checkCounts(0, 0)
    c.close(client)
    c.close(c.listener(HERE))
    f.equal("no waiting pipes", countsOf(c.h.world.kernel).pipes, 0)
  },
  "a full stage restarts an empty ring before attaching files"(f) {
    const c = new Channel(f, new Hand(false))
    const [a, b] = c.pair()
    f.equal("move the head", c.send(a, BYTE, 1), 0)
    c.receives(b, BYTE, 1)
    c.program.fill(BYTE, STEP)
    f.equal("restart", c.sendFiles(a, [a], STEP), 0)
    f.equal("next message", c.send(a, BYTE + 1, 1), 0)
    const [got] = c.take(b, 1, STEP + 1, Message.WAITALL)
    f.equal("stop at the boundary", c.told, STEP)
    f.equal("payload", c.count(BYTE), STEP)
    f.equal("a second sender", c.send(got!, BYTE + 2, 1), 0)
    c.receives(b, BYTE + 1, 1)
    c.receives(b, BYTE + 2, 1)
    c.checkCounts(0, 0)
  },
  "the page's plain read ends at the control boundary and drops the file"(f) {
    const meeting = new Meeting(f)
    const { h, core, page, slot } = meeting
    const c = new Channel(f, h)
    const service = meeting.open(LOCAL, true)
    const files = new PageFilesInRust(core)
    const bound = files.bindSocket({ slot, fd: service }, h.world.rowOf("/open"), SERVICE)
    f.equal("bind", bound.answer, 0)
    f.equal("listen", page.listen(service, 1), 0)
    const client = c.socket(Domain.UNIX)
    f.equal("connect", c.connect(client, unix("/open/service")), 0)
    const fd = page.accept(service)
    f.isTrue("no connection", fd >= 0)
    const file = h.open("/open/a")
    c.program.fill(BYTE, 1)
    f.equal("send", c.sendFiles(client, [file]), 0)
    f.equal("after it", c.send(client, BYTE + 1, 1), 0)
    f.equal("in transit", h.row(file, F.Refs), 2)
    f.isTrue("first message", isSame(page.read(fd, 2), Uint8Array.of(BYTE)))
    f.equal("discarded", h.row(file, F.Refs), 1)
    f.isTrue("next message", isSame(page.read(fd, 2), Uint8Array.of(BYTE + 1)))
    c.checkCounts(0, 0)
  },
  "peer credentials name the caller of listen, even after its exit"(f) {
    const h = new Hand(false).as(OWNER)
    const c = new Channel(f, h)
    const listener = c.socket(Domain.UNIX)
    c.bind(listener, HERE)
    const child = childOf(h, h.task)
    const server = new Channel(f, h, child)
    server.must("listen", listener, 1)
    h.world.processes.end(child.slot, 0)
    const client = h.world.tasks[CLIENT]!
    const peer = new Channel(f, h, client)
    const fd = peer.socket(Domain.UNIX)
    f.equal("connect", peer.connect(fd, HERE), 0)
    credentials(peer, fd, child.pid, OWNER)
    f.equal("accept in the parent", c.accept(listener), 0)
    credentials(c, c.told, client.pid, CLIENT)
    isInRust(f, h, "listen", "connect", "accept4", "getsockopt")
    c.checkCounts(0, 0)
  },
}

/** Files passed between programs through the Rust bridge, on the shared tables. */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { ENOBUFS } from "../../../core/control/errno.ts"
import { FILES_PER_MESSAGE, Message } from "../../../kernel/abi/socket-wire.ts"
import { Open } from "../../../kernel/abi/wire.ts"
import { DupFlag } from "../../../kernel/abi/file-calls.ts"
import { AREA } from "../../../kernel/core/area.ts"
import { Socket, SOCKET_BASE } from "../../../kernel/tables/rows.ts"
import { Domain, SocketState } from "../../../kernel/tables/sockets.ts"
import { Errno, F } from "../../../kernel/tables/layout.ts"
import { GONE } from "../world.ts"
import { Core, coreNamed } from "./builds.ts"
import { Channel } from "./file-channel.ts"
import { coreFile } from "./files.ts"
import { type Cases, type Findings, runCases } from "./findings.ts"
import { socketWord } from "./gateways.ts"
import { circles, interruptedCircles } from "./passing-circles.ts"
import { histories, interruptedHistories } from "./passing-histories.ts"
import { interrupted, signals } from "./passing-interruptions.ts"
import { lifetimes } from "./passing-lifetimes.ts"
import { pending } from "./passing-pending.ts"
import { BUFFER } from "./program.ts"
import { closesAtExec } from "./programs.ts"
import { childOf } from "./relatives.ts"
import { COUNT, FLAGS, RESULT, unix } from "./socket-steps.ts"
import { isInRust } from "./talker.ts"
import { chooseCore } from "./version.ts"

const LIMIT = 1024
const HERE = unix("\0here")

function self(f: Findings, replace: boolean): void {
  const h = new Hand(false)
  const c = new Channel(f, h)
  const [a, b] = c.pair()
  f.equal("send its own receiver", c.sendFiles(a, [b]), 0)
  c.checkCounts(1, 1)
  if (replace) f.equal("dup2", c.program.dup(a, b, DupFlag.EXACT), b)
  else c.close(b)
  c.checkCounts(0, 0)
  f.equal("nobody reads", c.send(a, 1, 1, Message.NOSIGNAL), Errno.PIPE)
}

async function endReceiver(f: Findings, condemn: boolean): Promise<void> {
  const h = new Hand(false)
  const c = new Channel(f, h)
  const [a, b] = c.pair()
  const { kernel } = h.world
  const child = childOf(h, h.task, GONE)
  c.close(b)
  f.isTrue("the child lost its receiver", kernel.file(child.slot, b) >= 0)
  f.equal("send an open file", c.sendFiles(a, [h.open("/etc/passwd")]), 0)
  c.checkCounts(1, 0)
  if (condemn) kernel.condemn(GONE)
  else await kernel.recover(GONE)
  c.checkCounts(0, 0)
  if (condemn) await kernel.recover(GONE)
}

const cases: Cases = {
  ...lifetimes,
  ...pending,
  ...signals,
  ...circles,
  "random sends, peeks, short receives and closes preserve each reference": histories,
  "quick-close loses the last outside reference": (f) => self(f, false),
  "quick-dup2 loses the last outside reference": (f) => self(f, true),
  "after-ended the next Worker closes unread files": (f) => endReceiver(f, false),
  "after-condemn the receiver gives up its queue": (f) => endReceiver(f, true),
  "waiting connections of a reachable listener keep their messages"(f) {
    const h = new Hand(false)
    const c = new Channel(f, h)
    const listener = c.listener(HERE)
    const client = c.socket(Domain.UNIX)
    f.equal("connect", c.connect(client, HERE), 0)
    const [a, b] = c.pair()
    f.equal("send before accept", c.sendFiles(client, [b]), 0)
    c.close(b)
    c.checkCounts(1, 1)
    f.equal("accept", c.accept(listener), 0)
    const [received] = c.take(c.told, 1)
    f.equal("still open", c.send(a, 7, 1), 0)
    c.receives(received!, 7, 1)
    c.checkCounts(0, 0)
  },
  "gone holds its name but gone-hidden lets another socket bind it"(f) {
    const h = new Hand(false)
    const c = new Channel(f, h)
    const listener = c.listener(HERE)
    const client = c.socket(Domain.UNIX)
    const name = unix("\0client")
    c.bind(client, name)
    f.equal("connect", c.connect(client, HERE), 0)
    const { kernel } = h.world
    const at = SOCKET_BASE + h.row(client, F.Target) * Socket.WORDS
    c.close(client)
    f.equal("the name remains", kernel.words[at + Socket.State], SocketState.GONE)
    c.bind(c.socket(Domain.UNIX), name)
    f.equal("accept", c.accept(listener), 0)
    const accepted = c.told
    f.equal("peer", c.name(accepted, "getpeername"), name.join())
    f.equal(
      "one peer",
      socketWord(kernel, h.task.slot, accepted, Socket.Peer),
      (at - SOCKET_BASE) / Socket.WORDS + 1,
    )
    c.close(accepted)
    f.equal("free again", kernel.words[at + Socket.State], SocketState.FREE)
    c.checkCounts(0, 0)
  },
  "rollback and the limit on files in flight"(f) {
    const h = new Hand(false)
    const c = new Channel(f, h)
    const [a, b] = c.pair()
    const fd = h.open("/etc/passwd")
    f.equal("bad fd", c.sendFiles(a, [fd, -1]), Errno.BADF)
    f.equal("no bytes", c.receive(b, 1, Message.DONTWAIT), Errno.AGAIN)
    c.checkCounts(0, 0)
    const full = Array.from({ length: FILES_PER_MESSAGE }, () => fd)
    f.equal("overlong", c.sendFiles(a, full.concat(fd)), Errno.INVAL)
    for (let left = LIMIT; left > 0; left -= full.length)
      f.equal("fill the queue", c.sendFiles(a, full.slice(0, left)), 0)
    f.equal("one more batch", c.sendFiles(a, full), 0)
    f.equal("now full", c.sendFiles(a, [fd]), ENOBUFS)
    c.checkCounts(LIMIT + full.length, 0)
    c.close(b)
    f.equal("just the original", h.row(fd, F.Refs), 1)
    c.checkCounts(0, 0)
  },
  "a peek truncates only its copy and WAITALL stops at a stage boundary"(f) {
    const h = new Hand(false)
    const c = new Channel(f, h)
    const [a, b] = c.pair()
    const fd = h.open("/etc/passwd")
    f.equal("send", c.sendFiles(a, [fd, fd], AREA.STAGE_BYTES), 0)
    f.equal("more", c.send(a, 2, 1), 0)
    const [copy] = c.take(b, 1, AREA.STAGE_BYTES + 1, Message.PEEK | Message.CLOEXEC)
    f.equal("peek length", c.told, AREA.STAGE_BYTES)
    f.equal("short control", c.program.view.getUint32(FLAGS, true), Message.CTRUNC)
    f.equal("close on exec", closesAtExec(h, copy!), 1)
    c.checkCounts(2, 0)
    const files = c.take(b, 2, AREA.STAGE_BYTES + 1, Message.WAITALL)
    f.equal("two descriptors", files.length, 2)
    f.equal("received", c.told, AREA.STAGE_BYTES)
    f.equal("all fit", c.program.view.getUint32(FLAGS, true), 0)
    c.receives(b, 2, 1)
    c.checkCounts(0, 0)
    isInRust(f, h, "sendmsg", "recvmsg")
  },
  "discarding rights reaps the last reference to an unlinked file"(f) {
    const h = new Hand(false)
    const c = new Channel(f, h)
    const [a, b] = c.pair()
    for (const byRead of [true, false]) {
      const path = byRead ? "/open/by-read" : "/open/by-recvmsg"
      const fd = h.open(path, { flags: Open.CREAT, write: true })
      f.equal("send", c.sendFiles(a, [fd]), 0)
      h.unlink(path)
      f.equal("unlink", h.wrong.join(), "")
      c.close(fd)
      if (byRead) {
        c.program.list([BUFFER, 1])
        f.equal("plain read", c.program.read(b), 0)
      } else {
        c.take(b, 0)
        f.equal("truncated", c.program.view.getUint32(FLAGS, true), Message.CTRUNC)
      }
      c.checkCounts(0, 0)
    }
  },
  "a bad control span leaves the message whole"(f) {
    const h = new Hand(false)
    const c = new Channel(f, h)
    const [a, b] = c.pair()
    const end = c.program.bytes.length - 1
    f.equal(
      "send beyond memory",
      c.net("sendmsg", a, BUFFER, 1, 0, 0, 0, end, 1, RESULT),
      Errno.FAULT,
    )
    f.equal("send", c.sendFiles(a, [a]), 0)
    f.equal(
      "receive beyond memory",
      c.net("recvmsg", b, BUFFER, 1, 0, 0, 0, end, 1, RESULT, FLAGS, COUNT),
      Errno.FAULT,
    )
    c.checkCounts(1, 1)
    f.equal("received", c.take(b, 1).length, 1)
    c.checkCounts(0, 0)
  },
}

const chosen = coreNamed(process.env.LAB_CORE)
await chooseCore(chosen, coreFile)
const checked: Cases = {
  ...cases,
  ...interrupted,
  ...interruptedCircles,
  "random histories interrupted on receive or peek are atomic": interruptedHistories,
}
await runCases(chosen === Core.CHECKED ? checked : cases, () => false)

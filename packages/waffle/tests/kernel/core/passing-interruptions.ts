import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Fate, tryAll, type Stop } from "../../../../../lab/combined/core/stops.ts"
import { Message, RING_BYTES } from "../../../kernel/abi/socket-wire.ts"
import { AREA } from "../../../kernel/core/area.ts"
import { Network, NETWORK_BASE } from "../../../kernel/tables/rows.ts"
import { Errno, F, P, Signal } from "../../../kernel/tables/layout.ts"
import { orphansOf } from "../audit/handles.ts"
import { OTHER } from "../../../../../lab/combined/core/world.ts"
import { eventsOf } from "./eventful.ts"
import { EventProgram } from "./eventful-program.ts"
import { Channel } from "./file-channel.ts"
import type { Cases, Findings } from "./findings.ts"
import { handles, interrupt, isInRust, onWakes } from "./talker.ts"

const FIRST = 0
const SECOND = 1
const RAN = 1
const BYTE = 0x63

/** A watched file makes the close reach a savepoint, both with a descriptor and from Dropped. */
function watched(h: Hand, f: Findings, queued: boolean): void {
  const c = new Channel(f, h)
  const [send, receive] = c.pair()
  const target = queued ? c.pair()[0] : receive
  eventsOf(h.world)
  const events = new EventProgram(h)
  const epoll = events.epoll()
  if (epoll === undefined || epoll < 0) throw new Error(`epoll: ${epoll}`)
  f.equal("watch", events.watch(epoll, target), 0)
  if (!queued) return
  f.equal("send the receiver and a watched socket", c.sendFiles(send, [receive, target]), 0)
  c.close(target)
  // `tryAll` has opened one for another Worker, which goes on.
  c.checkCounts(2, 2, orphansOf(h.world.files, OTHER))
}

function cuts(f: Findings, queued: boolean): void {
  const stop: Stop = {
    prepare: (h) => watched(h, f, queued),
    call: (h) => new Channel(f, h).close(SECOND),
    several: true,
  }
  for (const fate of Object.values(Fate)) {
    const tried = tryAll("close a watched socket", stop, false, fate, ({ kernel, tasks }) => {
      const { slot } = tasks[FIRST]!
      const { words } = kernel
      if (kernel.proc(slot, P.Closing)) return ["unfinished descriptor close"]
      if (words[NETWORK_BASE + Network.FirstDropped] || words[NETWORK_BASE + Network.SearchDue])
        return ["cleanup left pending"]
      const retained = queued && kernel.file(slot, SECOND) >= 0
      if (words[NETWORK_BASE + Network.Passed] !== (retained ? 2 : 0))
        return ["a circle was partially collected"]
      return []
    })
    f.isTrue(`${fate} did not interrupt close`, tried.steps > 0)
    f.equal(fate, tried.bad.join("\n"), "")
  }
}

export const interrupted: Cases = {
  "a send, a receive and a peek are atomic at every store"(f) {
    const pair = (h: Hand): void => void new Channel(f, h).pair()
    const send = (h: Hand): void => {
      const c = new Channel(f, h)
      f.equal("two files", c.sendFiles(FIRST, [FIRST, SECOND]), 0)
    }
    const prepare = (h: Hand): void => {
      pair(h)
      send(h)
    }
    const stops: Record<string, Stop> = {
      send: { prepare: pair, call: send },
      receive: { prepare, call: (h) => new Channel(f, h).take(SECOND, 2) },
      peek: { prepare, call: (h) => new Channel(f, h).take(SECOND, 2, 1, Message.PEEK) },
    }
    for (const [name, stop] of Object.entries(stops)) {
      for (const fate of Object.values(Fate)) {
        const tried = tryAll(name, stop, false, fate)
        f.isTrue(name + " was never cut short", tried.steps > 0)
        f.equal(name + " " + fate, tried.bad.join("\n"), "")
      }
    }
  },
  "abandon and takeover finish a descriptor closing across a watch savepoint": (f) =>
    cuts(f, false),
  "abandon and takeover finish the last watched file from a discarded circle": (f) => cuts(f, true),
}

export const signals: Cases = {
  "an interrupted send before its first byte attaches nothing"(f) {
    const c = new Channel(f, new Hand(false))
    const [a, b] = c.pair()
    const file = c.h.open("/open/a")
    f.equal("fill", c.send(a, BYTE, RING_BYTES), 0)
    f.equal("full", c.told, RING_BYTES)
    const handled = handles(c, Signal.INT, RAN)
    const waits = onWakes(c, () => interrupt(c.h))
    f.equal("interrupted", c.sendFiles(a, [file]), Errno.INTR)
    f.equal("waits", waits(), 1)
    f.equal("handled", handled(), 1)
    c.receives(b, BYTE, RING_BYTES)
    f.equal("nothing added", c.receive(b, 1, Message.DONTWAIT), Errno.AGAIN)
    f.equal("no extra holder", c.h.row(file, F.Refs), 1)
    c.checkCounts(0, 0)
  },
  "an interrupted long send delivers rights with its first successful step only"(f) {
    const c = new Channel(f, new Hand(false))
    const [a, b] = c.pair()
    const file = c.h.open("/open/a")
    const handled = handles(c, Signal.INT, RAN)
    const waits = onWakes(c, () => interrupt(c.h))
    c.program.fill(BYTE, RING_BYTES + 1)
    f.equal("partial send", c.sendFiles(a, [file], RING_BYTES + 1), 0)
    f.equal("filled the ring", c.told, RING_BYTES)
    f.equal("waits", waits(), 1)
    f.equal("handled", handled(), 1)
    c.checkCounts(1, 0)
    const [got] = c.take(b, 1, RING_BYTES, Message.WAITALL)
    f.equal("the first step", c.told, AREA.STAGE_BYTES)
    f.equal("the first bytes", c.count(BYTE), AREA.STAGE_BYTES)
    if (got === undefined) throw new Error("lost the file")
    c.close(got)
    c.receives(b, BYTE, RING_BYTES - AREA.STAGE_BYTES, Message.WAITALL)
    f.equal("no extra holder", c.h.row(file, F.Refs), 1)
    c.checkCounts(0, 0)
    isInRust(f, c.h, "sendmsg", "recvmsg")
  },
}

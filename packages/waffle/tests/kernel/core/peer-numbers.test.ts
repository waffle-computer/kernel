/** Nobody gets the number of a process while a socket remembers it, also once the numbers have begun again. Only with the core in Rust. */
import { afterAll, expect, test } from "bun:test"
import { Socket } from "../../../kernel/tables/rows.ts"
import { kernelLayout } from "../../../kernel/tables/memory.ts"
import { Domain, SocketState } from "../../../kernel/tables/sockets.ts"
import { F, G, LAST_PID, NONE, P } from "../../../kernel/tables/layout.ts"
import type { Scheduler } from "../../../kernel/core/host/scheduler.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import { SOCKET_BASE } from "../core.ts"
import { endProcess, setProcessWord } from "../processes.ts"
import { chooseForFile } from "../scene.ts"
import { Client, here, type Line, newPage } from "../sockets/clients.ts"
import { isInRust } from "./files.ts"
import { unix } from "./socket-steps.ts"

await chooseForFile(afterAll)

const testInRust = test.skipIf(!isInRust())
const at = kernelLayout({ pages: 64 })
const PORT = 80
const BACKLOG = 4

/** A server, and programs that come and go. */
function world(address = here(PORT), domain: Domain = Domain.INET4) {
  const { beside } = newPage(at)
  const { kernel } = beside.world
  const server = new Client(beside)
  const listener = server.open(domain)
  expect([listener.bind(address), listener.listen(BACKLOG)]).toEqual([0, 0])
  const parent = beside.newProcess()
  // Whoever ends is gone at once.
  setProcessWord(kernel, parent.slot, P.NoChildWait, Number(true))
  const child = (): Task => beside.fork(parent)
  const end = ({ slot, pid }: Task): void => {
    endProcess(kernel, slot, 0)
    expect(kernel.find(pid)).toBe(NONE)
  }
  /** The number of a program that has connected and ended. */
  const visitor = (): number => {
    const task = child()
    expect(new Client(beside, 0, task).open(domain).connect(address)).toBe(0)
    end(task)
    return task.pid
  }
  /** Which number the next process gets, when it is the turn of this one. */
  const nextAt = (pid: number): number => {
    kernel.words[G.PidsAgain] = 1
    kernel.words[G.NextPid] = pid
    const task = child()
    end(task)
    return task.pid
  }
  const accepted = (): Line => {
    const line = listener.accept()
    if (!line) throw new Error("nobody has connected")
    return line
  }
  return { accepted, child, end, kernel, listener, nextAt, server, visitor }
}
const socketRow = (kernel: Scheduler, { slot }: Client, { fd }: Line): number =>
  SOCKET_BASE + kernel.fileWord(kernel.file(slot, fd), F.Target) * Socket.WORDS

testInRust(
  "the number of a program that has connected is kept until the connection is closed",
  () => {
    const { accepted, nextAt, visitor } = world()
    const pid = visitor()
    // Nobody has accepted it so far.
    expect(nextAt(pid)).toBe(pid + 1)
    const line = accepted()
    expect(nextAt(pid)).toBe(pid + 1)
    expect(line.close()).toBe(0)
    expect(nextAt(pid)).toBe(pid)
  },
)

testInRust(
  "the end of the listener gives back the numbers of those that nobody has accepted",
  () => {
    const { listener, nextAt, visitor } = world(unix("\0door"), Domain.UNIX)
    const [one, two] = [visitor(), visitor()]
    expect([one, two].map(nextAt)).toEqual([two + 1, two + 1])
    expect(listener.close()).toBe(0)
    expect([one, two].map(nextAt)).toEqual([one, two])
  },
)

testInRust(
  "after the last number the first ones come again, without the one that a socket remembers",
  () => {
    const { accepted, child, end, kernel, visitor } = world()
    const pid = visitor()
    const line = accepted()
    const after = (from: number): number[] => {
      kernel.words[G.NextPid] = from
      const given: number[] = []
      while (given.length < 2 || given.at(-1)! < pid) {
        const task = child()
        given.push(task.pid)
        end(task)
      }
      return given
    }
    expect(kernel.words[G.PidsAgain]).toBe(0)
    const first = after(LAST_PID)
    expect(kernel.words[G.PidsAgain]).toBe(1)
    expect(first[0]).toBe(LAST_PID)
    expect(first).not.toContain(pid)
    expect(line.close()).toBe(0)
    expect(after(LAST_PID)).toContain(pid)
  },
)

testInRust(
  "a closed socket that another one still has as its peer keeps the number, and a free row doesn't",
  () => {
    const { accepted, kernel, nextAt, server, visitor } = world()
    const pid = visitor()
    const line = accepted()
    const row = socketRow(kernel, server, line)
    expect(kernel.words[row + Socket.PeerPid]).toBe(pid)
    expect(line.close()).toBe(0)
    // The row still says it, but it is nobody's.
    expect([kernel.words[row + Socket.State], kernel.words[row + Socket.PeerPid]]).toEqual([0, pid])
    expect(nextAt(pid)).toBe(pid)
    kernel.words[row + Socket.State] = SocketState.GONE
    expect(nextAt(pid)).toBe(pid + 1)
    kernel.words[row + Socket.State] = SocketState.FREE
    expect(nextAt(pid)).toBe(pid)
  },
)

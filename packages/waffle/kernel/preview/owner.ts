/**
 * Which program has a server's port. Nothing is written down for that: as `ss -p` does it on Linux, this looks who has a
 * descriptor of the listener. So it is right after a fork, after the first owner has ended, and when a Worker was ended in
 * the middle of something.
 */
import { App, APP_BASE, Socket } from "../tables/rows.ts"
import { Domain } from "../tables/sockets.ts"
import { F, P, ProcState } from "../tables/layout.ts"
import { Kind } from "../tables/kinds.ts"
import type { Tables } from "../tables/readers.ts"
import { type Listening, listeningIn, socketRows, type SocketRows } from "../sockets/listening.ts"
import type { RuntimeNetworkListenerOwner } from "../page/types/network.ts"

interface Holder {
  readonly slot: number
  readonly pid: number
  readonly parent: number
  readonly owner: RuntimeNetworkListenerOwner
}
const MANUAL: RuntimeNetworkListenerOwner = Object.freeze({ kind: "manual" })

/**
 * The owner of each listener that has a port, by the listener's number. It takes one look at all descriptors, however many
 * listeners there are, and never the lock: a page may ask at any time. What changes during the look can be missing.
 */
export function ownersOf(
  kernel: Tables,
  listeners?: readonly Listening[],
): ReadonlyMap<number, RuntimeNetworkListenerOwner> {
  const sockets = socketRows(kernel.words)
  const wanted = new Set((listeners ?? listeningIn(sockets)).map(({ number }) => number))
  const holders = new Map<number, Holder[]>()
  if (wanted.size === 0) return new Map()
  for (let slot = 0, end = kernel.procHigh; slot < end; slot++) {
    if (!isProcess(kernel, slot)) continue
    const pid = kernel.proc(slot, P.Pid)
    const holder = {
      slot,
      pid,
      parent: kernel.proc(slot, P.Parent),
      owner: ownerIn(kernel, slot, pid),
    }
    const held = listenersIn(kernel, sockets, slot)
    // Its row can have gone to another process meanwhile. Nothing is read from it after this.
    if (kernel.proc(slot, P.Pid) !== pid) continue
    for (const number of held) if (wanted.has(number)) addTo(holders, number, holder)
  }
  return new Map(Array.from(holders, ([number, all]) => [number, ownerAmong(all)]))
}

const isProcess = (kernel: Tables, slot: number): boolean =>
  (kernel.proc(slot, P.State) as ProcState) !== ProcState.Free && kernel.proc(slot, P.Home) === slot

/** The numbers of the listeners behind the descriptors of a process. */
function listenersIn(kernel: Tables, sockets: SocketRows, slot: number): ReadonlySet<number> {
  const found = new Set<number>()
  for (let fd = 0, end = kernel.fdHigh(slot); fd < end; fd++) {
    const file = kernel.file(slot, fd)
    if (file < 0 || kernel.fileWord(file, F.Kind) !== Kind.SOCKET) continue
    const socket = kernel.fileWord(file, F.Target)
    // For one of the family Unix the word is the number of a file.
    if (sockets.get(socket, Socket.Domain) !== Domain.UNIX)
      found.add(sockets.get(socket, Socket.Inode))
  }
  return found
}
function addTo(holders: Map<number, Holder[]>, number: number, holder: Holder): void {
  const others = holders.get(number)
  if (others) others.push(holder)
  else holders.set(number, [holder])
}

/**
 * A server and the children that it has forked all hold the listener. The one that the others come from is its owner. The
 * parent of a grandchild can have ended, and then the grandchild looks like another first one, but it is younger.
 */
function ownerAmong(holders: readonly Holder[]): RuntimeNetworkListenerOwner {
  const slots = new Set(holders.map(({ slot }) => slot))
  const first = holders.filter(({ parent }) => !slots.has(parent))
  const among = first.length > 0 ? first : holders
  return among.reduce((one, two) => (one.pid < two.pid ? one : two)).owner
}
function ownerIn(kernel: Tables, slot: number, pid: number): RuntimeNetworkListenerOwner {
  if (kernel.proc(slot, P.IsPage) !== 0) return MANUAL
  return Object.freeze({ kind: "process", pid, job: jobOf(kernel, slot) ?? pid })
}
/** The number of the command that it belongs to, which is that of the command's first process. */
function jobOf(kernel: Tables, slot: number): number | undefined {
  const app = kernel.proc(slot, P.App) - 1
  return app < 0 ? undefined : kernel.words[APP_BASE + app * App.WORDS + App.First]
}

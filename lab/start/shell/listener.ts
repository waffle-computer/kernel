/// <reference lib="webworker" />
/** A socket on which the page itself answers, such as Waffle OS's `/run/waffle-host.sock`. The page talks to it over a port. */
import { BLOCK } from "../../abi/calls.ts"
import { ROOT_INO } from "../../files/src/store.ts"
import { P, USER } from "../../combined/kernel/layout.ts"
import { Task } from "../../combined/task.ts"
import { addedTo } from "../../terminals/install.ts"
import { Domain, newAddress, SocketType } from "../../terminals/kernel/sockets.ts"
import { Socket as K } from "../../terminals/kernel/rows.ts"
import type { StartHost } from "../host.ts"

/** The Preview 1 type of a socket, which is also its type in the file store. */
const SOCKET_NODE = 6
const OWNER_ONLY = 0o600
const BACKLOG = 16
const LARGEST = 65536
const FIRST_PID = 1
/** The first program is never replaced by another one here. */
const FIRST_IMAGE = 1

const Op = { RECEIVE: "receive", SEND: "send", CLOSE: "close", ACCEPTED: "accepted", REPLY: "reply" } as const
type Request = { readonly id: number; readonly client: number } & ({ readonly op: typeof Op.RECEIVE; readonly length: number } | { readonly op: typeof Op.SEND; readonly data: Uint8Array } | { readonly op: typeof Op.CLOSE })

/** Listens at `path` once it has returned. The socket belongs to the ordinary user. */
export async function listenAt(host: StartHost, path: string, port: MessagePort): Promise<void> {
  const { kernel, files } = host
  const { sockets } = addedTo(kernel)
  const slot = kernel.createHost(kernel.worker)
  const me = new Task(slot, kernel.proc(slot, P.Pid))
  me.outside = true
  const listening = sockets.open(slot, Domain.UNIX, SocketType.STREAM, false, true)
  const listener = kernel.file(slot, listening)
  const address = { ...newAddress(), domain: Domain.UNIX, name: new TextEncoder().encode(path) }
  /** Others act in between, so each step says for whom it is. */
  const act = (work: () => number): Promise<number> => files.patient(() => {
    host.calls.actFor(slot)
    return work()
  })
  // It may be left from the last visit.
  await act(() => files.unlink(ROOT_INO, path))
  const made = await act(() => files.node(ROOT_INO, path, SOCKET_NODE, OWNER_ONLY, (inode) => {
    address.inode = files.identityOf(inode)
    const socket = sockets.socketOf(listener)
    return sockets.bindWithin(socket, address) || socket + 1
  }))
  const errno = made < 0 ? made : await act(() => files.chown(ROOT_INO, path, USER, USER))
  if (errno < 0 || sockets.listen(listener, BACKLOG) < 0) throw new Error(`${path}: ${errno}`)

  let waiting: Request[] = []
  const answer = (id: number, result: number, data?: Uint8Array): void => port.postMessage({ op: Op.REPLY, id, errno: result < 0 ? -result : 0, count: Math.max(0, result), data })
  /** Answers whether it is over. */
  const serve = (request: Request): boolean => {
    const { id, client } = request
    const file = kernel.file(slot, client)
    if (file < 0) answer(id, file)
    else if (request.op === Op.CLOSE) answer(id, kernel.close(slot, client))
    else if (request.op === Op.SEND) return send(id, file, request.data)
    else return receive(id, file, request.length)
    return true
  }
  const send = (id: number, file: number, data: Uint8Array): boolean => {
    const count = sockets.write(slot, file, true, data)
    if (count !== BLOCK) answer(id, count)
    return count !== BLOCK
  }
  const receive = (id: number, file: number, length: number): boolean => {
    const into = new Uint8Array(Math.min(length, LARGEST))
    const count = sockets.read(slot, file, true, into, false)
    if (count !== BLOCK) answer(id, count, into.slice(0, Math.max(0, count)))
    return count !== BLOCK
  }
  const accept = (): void => {
    for (let client = sockets.accept(slot, listener, true, false, true); client >= 0; client = sockets.accept(slot, listener, true, false, true)) {
      const pid = sockets.get(sockets.socketOf(kernel.file(slot, client)), K.PeerPid)
      port.postMessage({ op: Op.ACCEPTED, client, credentials: { pid }, generation: pid === FIRST_PID ? FIRST_IMAGE : undefined })
    }
  }
  port.onmessage = ({ data }: MessageEvent<Request>) => {
    if (!serve(data)) waiting.push(data)
  }
  const watch = async (): Promise<never> => {
    for (;;) {
      const seen = kernel.proc(slot, P.Wake)
      accept()
      waiting = waiting.filter((request) => !serve(request))
      kernel.parkedAt = seen
      await host.wait(me)
    }
  }
  void watch()
}

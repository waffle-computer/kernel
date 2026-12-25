/** The servers of programs, as `network()` shows them: a list that says whose they are, news of it, and a way to each. */
import { afterEach, expect, spyOn, test } from "bun:test"
import type {
  RuntimeNetwork,
  RuntimeNetworkListener,
} from "../../../../../kernel/page/types/network.ts"
import { Notices } from "../../../../../kernel/page/own/notices.ts"
import { listeningIn } from "../../../../../kernel/sockets/listening.ts"
import { addedTo } from "../../../../../kernel/core-install.ts"
import {
  APP_BASE,
  App,
  Domain,
  Kernel,
  MAX_SOCKETS,
  newAddress,
  P,
  Socket,
  SocketState,
  SocketType,
} from "../../../core.ts"
import { bytesOf, Process, textOf, until } from "../../../preview/place.ts"
import type { FileRuntime } from "../files/file-runtime.ts"
import { endAll, start } from "../rooted/product.ts"

afterEach(endAll)

const PORT = 3000
/** `::ffff:127.0.0.1` */
const IPV4_IN_IPV6 = Uint8Array.of(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 127, 0, 0, 1)
/** So long the page may take to see something that no word of the tables tells it. */
const MOMENT_MS = 30

interface World extends FileRuntime {
  readonly network: RuntimeNetwork
  readonly worker: Kernel
  program(): Process
  /** What the list says now, in short. */
  ports(): readonly (readonly [port: number, pid: number])[]
}
async function world(): Promise<World> {
  const all = await start()
  const worker = new Kernel(all.memory, all.at, 0)
  const network = await all.runtime.network()
  return {
    ...all,
    network,
    worker,
    program() {
      const slot = worker.createHost(0)
      worker.setProc(slot, P.IsPage, 0)
      return new Process(worker, slot)
    },
    ports: () => network.getListenerSnapshot().map(portOf),
  }
}
function portOf({ route, owner }: RuntimeNetworkListener): readonly [number, number] {
  if (owner.kind !== "process") throw new Error("a listener of the page")
  return [route.port, owner.pid]
}
const sink = { data() {}, end() {}, error() {} }
const GET = { method: "GET", target: "/", headers: [], body: null }

test("the list says which program has a port and which command that belongs to", async () => {
  const { network, worker, program } = await world()
  expect(network.getListenerSnapshot()).toEqual([])
  const server = program()
  const app = 3
  worker.setProc(server.slot, P.App, app + 1)
  worker.update(() => worker.set(APP_BASE + app * App.WORDS + App.First, 77))
  const { listener } = server.listen(PORT)
  expect(network.getListenerSnapshot()).toEqual([
    {
      route: { runtimeId: network.runtimeId, port: PORT, generation: listener.number },
      owner: { kind: "process", pid: server.pid, job: 77 },
      address: "127.0.0.1",
      family: "IPv4",
    },
  ])
})
test("the list is the same one until something changes, and nobody can change it", async () => {
  const { network, program } = await world()
  const [one, two] = [program(), program()]
  one.listen(PORT)
  const before = network.getListenerSnapshot()
  expect(network.getListenerSnapshot()).toBe(before)
  two.listen(PORT + 1)
  const after = network.getListenerSnapshot()
  expect(after.length).toBe(2)
  expect(after[0]).toBe(before[0]!)
  for (const part of [after, after[0], after[0]!.route, after[0]!.owner])
    expect(Object.isFrozen(part)).toBe(true)
  two.end()
  expect(network.getListenerSnapshot()).toEqual(before)
})
test("a child that keeps the port of a server is the owner after the server's end", async () => {
  const { network, program, ports } = await world()
  const [server, child] = [program(), program()]
  child.kernel.setProc(child.slot, P.Parent, server.slot)
  child.share(server.listen(PORT))
  const [before] = network.getListenerSnapshot()
  expect(ports()).toEqual([[PORT, server.pid]])
  server.end()
  expect(ports()).toEqual([[PORT, child.pid]])
  // It is still the same listener.
  expect(network.getListenerSnapshot()[0]!.route).toBe(before!.route)
})
test("a server that changes hands during a look stays in the list", async () => {
  const { network, program, ports } = await world()
  // The look comes to the child first.
  const [child, server] = [program(), program()]
  const listener = server.listen(PORT)
  const before = network.getListenerSnapshot()
  const { fdHigh } = Kernel.prototype
  let isHandedOn = false
  const spy = spyOn(Kernel.prototype, "fdHigh").mockImplementation(function (this: Kernel, slot) {
    if (slot === server.slot && !isHandedOn) {
      isHandedOn = true
      child.share(listener)
      server.end()
    }
    return fdHigh.call(this, slot)
  })
  const during = network.getListenerSnapshot()
  spy.mockRestore()
  expect(isHandedOn).toBe(true)
  expect(during).toBe(before)
  expect(ports()).toEqual([[PORT, child.pid]])
})
test("a look never gives one server the port of another one that had its row", async () => {
  const { worker, program } = await world()
  const { sockets } = addedTo(worker)
  const server = program()
  const first = server.listen(PORT)
  const { get } = sockets
  let isReplaced = false
  const spy = spyOn(sockets, "get").mockImplementation((socket, word) => {
    const value = get.call(sockets, socket, word)
    if (word === Socket.Port && !isReplaced) {
      isReplaced = true
      first.close()
      server.listen(PORT + 1)
    }
    return value
  })
  const during = listeningIn(sockets)
  spy.mockRestore()
  expect(isReplaced).toBe(true)
  expect(during).toEqual([])
  expect(listeningIn(sockets).map(({ port }) => port)).toEqual([PORT + 1])
})
test("whoever listens hears of each change until it stops, whatever others do", async () => {
  const { network, program, ports } = await world()
  const seen: unknown[] = []
  const server = program()
  const first = server.listen(PORT)
  const stop = network.subscribeListeners(() => void seen.push(ports()))
  let others = 0
  const stopOther = network.subscribeListeners(() => void others++)
  await Bun.sleep(MOMENT_MS)
  expect(seen).toEqual([])
  server.listen(PORT + 1)
  await until(() => seen.length === 1)
  first.close()
  await until(() => seen.length === 2)
  expect(seen).toEqual([
    [
      [PORT, server.pid],
      [PORT + 1, server.pid],
    ],
    [[PORT + 1, server.pid]],
  ])
  stop()
  stop()
  server.end()
  await until(() => others === 3)
  expect(seen.length).toBe(2)
  stopOther()
  program().listen(PORT)
  await Bun.sleep(MOMENT_MS)
  expect(others).toBe(3)
})

test("the page looks for changes only while somebody listens", async () => {
  const { network } = await world()
  const { watch } = Notices.prototype
  let open = 0
  const spy = spyOn(Notices.prototype, "watch").mockImplementation(function (
    this: Notices,
    ...given
  ) {
    const leave = watch.apply(this, given)
    open++
    return () => {
      open--
      leave()
    }
  })
  const seen = [1, 2].map(() => {
    const stops = [network.subscribeListeners(() => {}), network.subscribeListeners(() => {})]
    return [open].concat(
      stops.map((stop) => {
        stop()
        return open
      }),
    )
  })
  spy.mockRestore()
  expect(seen).toEqual([
    [1, 1, 0],
    [1, 1, 0],
  ])
})
test("a route leads to one listener, and to nobody once that is closed", async () => {
  const { network, program } = await world()
  const server = program()
  const first = server.listen(PORT)
  const { route } = network.getListenerSnapshot()[0]!
  const way = network.resolveListener(structuredClone(route))!
  const heard: string[] = []
  const line = way.connect({ ...sink, data: (bytes) => void heard.push(textOf(bytes)) }, {})!
  const peer = await first.accept()
  void line.write(bytesOf("question"))
  await peer.start("question")
  peer.send(bytesOf("answer"))
  await until(() => heard.join("") === "answer")
  line.close()
  first.close()
  server.listen(PORT)
  expect(way.connect(sink, {})).toBeNull()
  expect(way.request(GET, { ...sink, head() {} })).toBe(false)
  expect(network.resolveListener(route)).toBeUndefined()
  const { route: next } = network.getListenerSnapshot()[0]!
  expect(next.generation).not.toBe(route.generation)
  expect(network.resolveListener(next)).toBeDefined()
  for (const wrong of [{ runtimeId: "x" }, { port: PORT + 1 }, { generation: 0 }])
    expect(network.resolveListener({ ...next, ...wrong })).toBeUndefined()
})
test("the end of the runtime ends the list and every way at once, and says so", async () => {
  const { runtime, network, program, ports } = await world()
  program().listen(PORT)
  const { route } = network.getListenerSnapshot()[0]!
  const way = network.resolveListener(route)!
  const seen: unknown[] = []
  network.subscribeListeners(() => void seen.push(ports()))
  const over = runtime.dispose()
  expect(network.getListenerSnapshot()).toEqual([])
  expect(network.resolveListener(route)).toBeUndefined()
  expect(way.connect(sink, {})).toBeNull()
  expect(way.request(GET, { ...sink, head() {} })).toBe(false)
  expect(() => network.subscribeListeners(() => {})).toThrow("Runtime is disposed")
  await over
  expect(seen).toEqual([[]])
})

test("a listener has the address and the family that reach it, and one without a port isn't there", async () => {
  const { network, worker, program } = await world()
  const { sockets } = addedTo(worker)
  const { slot } = program()
  const files = new Map<number, number>()
  const listen = (port: number, bind: Partial<ReturnType<typeof newAddress>>): void => {
    const { domain = Domain.INET4 } = bind
    const fd = sockets.open(slot, domain, SocketType.STREAM, true, true)
    const file = worker.file(slot, fd)
    expect(sockets.bind(file, { ...newAddress(), port, ...bind })).toBe(0)
    expect(sockets.listen(file, 1)).toBe(0)
    files.set(port, file)
  }
  listen(1, {})
  listen(2, { isAny: true })
  listen(3, { domain: Domain.INET6 })
  listen(4, { domain: Domain.INET6, isAny: true })
  listen(6, { domain: Domain.INET6, host: IPV4_IN_IPV6 })
  listen(0, { domain: Domain.UNIX, name: bytesOf("\0name") })
  // It has a port, but nobody can connect to it.
  const file = worker.file(slot, sockets.open(slot, Domain.INET4, SocketType.STREAM, true, true))
  sockets.bind(file, { ...newAddress(), port: 5 })
  expect(listeningIn(sockets).map(({ port, family, address }) => [port, family, address])).toEqual([
    [1, "IPv4", "127.0.0.1"],
    [2, "IPv4", "0.0.0.0"],
    [3, "IPv6", "::1"],
    [4, "IPv6", "::"],
    [6, "IPv4", "127.0.0.1"],
  ])
  const all = network.getListenerSnapshot()
  expect(all.length).toBe(5)
  // The page reaches each of them, whatever its family.
  for (const { route } of all) {
    network.resolveListener(route)!.connect(sink, {})
    const file = files.get(route.port)!
    await until(() => sockets.accept(slot, file, false, true, true) >= 0)
  }
  // And in its own family: of two connections with IPv6, both ends have it. The server at port 6 has a socket for IPv6 too.
  const withIpv6 = Array.from({ length: MAX_SOCKETS }, (_, socket) => socket).filter(
    (socket) =>
      sockets.get(socket, Socket.State) === SocketState.CONNECTED &&
      sockets.get(socket, Socket.Domain) === Domain.INET6,
  )
  expect(withIpv6.length).toBe(5)
})

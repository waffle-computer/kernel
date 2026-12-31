/** `network().listenLocal`: a service of the page answers programs on a Unix socket, with bytes. */
import { afterAll, afterEach, expect, spyOn, test } from "bun:test"
import {
  EACCES,
  EADDRINUSE,
  EAGAIN,
  EBADF,
  ECANCELED,
  ECONNREFUSED,
  ECONNRESET,
  EINVAL,
  ENOENT,
  ENOTSUP,
} from "../../../../../core/control/errno.ts"
import { KernelError } from "../../../../../kernel/tables/kernel-error.ts"
import {
  type LocalBind,
  LocalOp,
  type PeerCredentials,
  type RuntimeLocalListener,
} from "../../../../../kernel/page/types/network.ts"
import { Outside } from "../../../../../kernel/sockets/outside.ts"
import { PAGE_OWNER } from "../../../../../kernel/tables/layout.ts"
import { isInRust } from "../../../core/files.ts"
import { LockKeeper } from "../../../lock-keeper.ts"
import { socketsAtWork, socketsInUse } from "../../sockets.ts"
import { fileRuntime, type FileRuntime } from "../files/file-runtime.ts"
import { bytesOf, endAll, processes, start, textOf } from "../rooted/product.ts"
import { Program, type Stream } from "./program.ts"
import { type Client, Service, type Wish } from "./service.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

afterEach(endAll)

const FOLDER = "/run/app"
const PATH = `${FOLDER}/service`
const OWNER = { pid: 7, uid: 1000, gid: 1000 }
/** What one direction of a connection holds before somebody has to wait. */
const ROOM = 65_536
/** No more than this goes in whole or not at all, as into a pipe. */
const ALWAYS_WHOLE = 4096
const PATTERN = 251
const MODE_BITS = 0o777
/** Long enough for whatever would come. */
const MOMENT_MS = 30
/** Whatever takes longer never ends. Without programs to end, a runtime waits for the lock twice for one second. */
const HANG_MS = 10_000

interface World extends FileRuntime {
  readonly program: Program
  listen(bind?: Partial<LocalBind>): Promise<RuntimeLocalListener>
}
async function world(): Promise<World> {
  return worldOn(await start())
}
async function worldOn(all: FileRuntime): Promise<World> {
  await all.filesystem.mkdirp(FOLDER)
  await all.filesystem.chmod(FOLDER, MODE_BITS)
  const listen = async (bind: Partial<LocalBind> = {}): Promise<RuntimeLocalListener> => {
    const network = await all.runtime.network()
    const directory = await all.filesystem.directoryHandle(FOLDER)
    try {
      return await network.listenLocal({
        directory: directory.handle,
        name: "service",
        credentials: OWNER,
        ...bind,
      })
    } finally {
      directory.release()
    }
  }
  return { ...all, program: new Program(all), listen }
}
/** One program and the service, connected. */
interface Met {
  readonly service: Service
  readonly stream: Stream
  readonly client: Client
  readonly who: PeerCredentials
}
async function pair(
  given?: World,
): Promise<World & Met & { readonly listener: RuntimeLocalListener }> {
  const all = given ?? (await world())
  const listener = await all.listen()
  return { ...all, listener, ...(await meet(listener, all.program)) }
}
async function meet({ port }: RuntimeLocalListener, program: Program): Promise<Met> {
  const met = Promise.withResolvers<readonly [Client, PeerCredentials]>()
  // It may be in another Worker, so its end of the channel is moved.
  const moved = structuredClone(port, { transfer: [port] })
  const service = new Service(moved, (client, who) => met.resolve([client, who]))
  const stream = program.connected(PATH)
  const [client, who] = await met.promise
  return { service, stream, client, who }
}
const patterned = (size: number, first = 0): Uint8Array =>
  new Uint8Array(size).map((_, at) => (first + at) % PATTERN)
const isWaiting = async (work: Promise<unknown>): Promise<boolean> =>
  Promise.race([work.then(() => false), Bun.sleep(MOMENT_MS).then(() => true)])
/** The errno that the page refuses with. */
async function refusal(work: Promise<unknown>): Promise<unknown> {
  const error = await work.catch((reason: unknown) => reason)
  return error instanceof KernelError ? error.errno : error
}
async function nextOf(stream: Stream): Promise<Uint8Array> {
  for (;;) {
    const bytes = stream.read()
    if (typeof bytes !== "number") return bytes
    if (bytes !== -EAGAIN) throw new Error(`read: errno ${-bytes}`)
    await Bun.sleep(1)
  }
}

test("bytes go both ways, and each side sees the last ones of the other", async () => {
  const { program, stream, client, who } = await pair()
  expect(who.pid).toBe(program.pid)
  stream.write(bytesOf("question"))
  expect(textOf((await client.receive()).data!)).toBe("question")
  stream.finish()
  expect(await client.receive()).toMatchObject({ errno: 0, data: new Uint8Array(0) })
  // The service can still answer.
  expect(await client.send(bytesOf("answer"))).toMatchObject({ errno: 0, count: 6 })
  expect(textOf(await nextOf(stream))).toBe("answer")
  expect(await client.close()).toMatchObject({ errno: 0 })
  expect((await nextOf(stream)).length).toBe(0)
})
test("the service knows whose program has connected", async () => {
  const { program, listen, beside } = await world()
  program.runAs(1001, 1002)
  const seen: PeerCredentials[] = []
  const { port } = await listen()
  // Whoever connects needs the right to write to the socket's file.
  expect(beside.root.chmod(PATH, 0o666)).toBe(0)
  new Service(port, (_, who) => seen.push(who))
  program.connected(PATH)
  while (seen.length < 1) await Bun.sleep(1)
  expect(seen).toEqual([{ pid: program.pid, uid: 1001, gid: 1002 }])
})
test("the service knows which program of a process has connected, also when another one runs already", async () => {
  const { program, listen } = await world()
  const seen: (number | undefined)[] = []
  const { port } = await listen()
  new Service(port, (_client, _who, image) => seen.push(image))
  // The page looks only after all of this.
  program.connected(PATH)
  for (let count = 0; count < 2; count++) {
    program.exec()
    program.connected(PATH)
  }
  program.exec()
  while (seen.length < 3) await Bun.sleep(1)
  expect(seen).toEqual([undefined, 1, 2])
})
test("a hundred programs at once each get their own answer, and nothing of them is left", async () => {
  const { runtime, listen, program, open } = await world()
  const { port } = await listen()
  new Service(port, async (client) => {
    for await (const bytes of client.all()) await client.sendAll(bytes)
    await client.close()
  })
  await runtime.filesystem.sync()
  const before = open()
  const streams = Array.from({ length: 100 }, () => program.connected(PATH))
  await Promise.all(
    streams.map(async (stream, number) => {
      const question = patterned(1000 + number, number)
      stream.write(question)
      stream.finish()
      const parts: Uint8Array[] = []
      for (let part = await nextOf(stream); part.length > 0; part = await nextOf(stream))
        parts.push(part)
      expect(Buffer.concat(parts).equals(question)).toBe(true)
      stream.close()
    }),
  )
  expect(open()).toBe(before)
})
test("a program that reads nothing holds up the service, and only its own connection", async () => {
  const { program, listen } = await world()
  const clients: Client[] = []
  const { port } = await listen()
  new Service(port, (client) => void clients.push(client))
  const [slow, quick] = [program.connected(PATH), program.connected(PATH)]
  while (clients.length < 2) await Bun.sleep(1)
  const all = patterned(4 * ROOM + 1)
  const sending = clients[0]!.sendAll(all)
  expect(await isWaiting(sending)).toBe(true)
  await clients[1]!.sendAll(bytesOf("quick"))
  expect(textOf(await nextOf(quick))).toBe("quick")
  const parts: Uint8Array[] = []
  for (let count = 0; count < all.length; count += parts.at(-1)!.length)
    parts.push(await nextOf(slow))
  await sending
  expect(Buffer.concat(parts).equals(all)).toBe(true)
})
test("a service that asks for nothing holds up the program", async () => {
  const { stream, client } = await pair()
  const chunk = patterned(ROOM)
  let sent = 0
  for (let count = stream.write(chunk); count > 0; count = stream.write(chunk)) sent += count
  await Bun.sleep(MOMENT_MS)
  expect(stream.write(chunk)).toBe(-EAGAIN)
  expect(sent).toBe(ROOM)
  // It gets no more than it asks for.
  expect((await client.receive(10)).data).toEqual(chunk.subarray(0, 10))
  expect((await client.receive()).data!.length).toBe(ROOM - 10)
  expect(stream.write(chunk)).toBe(ROOM)
})
test("a send says how much of it has found room", async () => {
  const { stream, client } = await pair()
  expect(await client.send(patterned(ROOM - 10))).toMatchObject({ errno: 0, count: ROOM - 10 })
  expect(await client.send(patterned(2 * ALWAYS_WHOLE))).toMatchObject({ errno: 0, count: 10 })
  expect(await nextOf(stream)).toEqual(Buffer.concat([patterned(ROOM - 10), patterned(10)]))
})
test("closing a program's connection ends what is asked of it, and says so first", async () => {
  const { service, client } = await pair()
  await client.sendAll(patterned(ROOM))
  const [send, receive] = [client.send(bytesOf("more")), client.receive()]
  expect(await isWaiting(Promise.race([send, receive]))).toBe(true)
  const close = client.close()
  expect(await send).toMatchObject({ errno: ECANCELED })
  expect(await receive).toMatchObject({ errno: ECANCELED })
  expect(await close).toMatchObject({ errno: 0 })
  expect(service.answered.slice(-3).toSorted((one, other) => one - other)).toEqual([2, 3, 4])
  expect(service.answered.at(-1)).toBe(4)
  expect(await client.receive()).toMatchObject({ errno: EBADF })
})
test("a program that goes away is heard of by whoever waits for its bytes or for room", async () => {
  const { program, client } = await pair()
  await client.sendAll(patterned(ROOM))
  const [send, receive] = [client.send(bytesOf("more")), client.receive()]
  program.end()
  expect((await send).errno).not.toBe(0)
  const { errno, data } = await receive
  expect(errno !== 0 || data!.length === 0).toBe(true)
})

/** One more than Linux takes with one message. */
const TOO_MANY = Array.from({ length: 254 }, () => "1")
const wrong: Record<string, readonly [errno: number, wish: Wish]> = {
  "no bytes": [EINVAL, { op: LocalOp.Send, client: 1, data: new Uint8Array(0) }],
  "too many bytes": [EINVAL, { op: LocalOp.Send, client: 1, data: new Uint8Array(ROOM + 1) }],
  "a file that nobody has": [
    isInRust() ? EBADF : ENOTSUP,
    { op: LocalOp.Send, client: 1, data: bytesOf("x"), handles: ["1"] },
  ],
  "more files than one message can have": [
    EINVAL,
    { op: LocalOp.Send, client: 1, data: bytesOf("x"), handles: TOO_MANY },
  ],
  "a receive of nothing": [EINVAL, { op: LocalOp.Receive, client: 1, length: 0, capacity: 0 }],
  "room for less than no files": [
    EINVAL,
    { op: LocalOp.Receive, client: 1, length: 1, capacity: -1 },
  ],
  "nobody's number": [EBADF, { op: LocalOp.Close, client: 2 }],
  "a pipe that nobody has": [
    isInRust() ? EBADF : ENOTSUP,
    { op: LocalOp.ReadPipe, handle: "1", maxBytes: 1 },
  ],
}
test("a wrong request is refused, and the next one works", async () => {
  const { service, client, stream } = await pair()
  for (const [what, [errno, wish]] of Object.entries(wrong))
    expect([what, (await service.ask(wish)).errno]).toEqual([what, errno])
  const first = client.receive()
  expect(await client.receive()).toMatchObject({ errno: EAGAIN })
  stream.write(bytesOf("x"))
  expect(await first).toMatchObject({ errno: 0 })
})

test("the end of a listener ends its connections, also those that nobody has met, and takes its name away", async () => {
  const { filesystem, listen, program, open } = await world()
  // What the page's network keeps for itself is there after the first one.
  await (await listen()).close()
  await filesystem.sync()
  const before = open()
  const listener = await listen()
  const { stream } = await meet(listener, program)
  const waiting = program.connected(PATH)
  await listener.close()
  expect((await nextOf(stream)).length).toBe(0)
  // As on Linux for one that was never accepted.
  expect(waiting.read()).toBe(-ECONNRESET)
  expect(program.connect(PATH)).toBe(-ENOENT)
  expect(await filesystem.stat(PATH)).toBeUndefined()
  await listener.close()
  stream.close()
  waiting.close()
  await filesystem.sync()
  expect(open()).toBe(before)
})
test("a program that is let in while the listener closes is let go", async () => {
  const { program, listen } = await world()
  let listener: RuntimeLocalListener | undefined
  const closed = Promise.withResolvers<void>()
  const { accept } = Outside.prototype
  const spy = spyOn(Outside.prototype, "accept").mockImplementation(async function (
    this: Outside,
    from,
  ) {
    const connection = await accept.call(this, from)
    closed.resolve(listener!.close())
    return connection
  })
  listener = await listen()
  const stream = program.connected(PATH)
  await closed.promise
  spy.mockRestore()
  expect((await nextOf(stream)).length).toBe(0)
})
test("what is asked in the moment in which the listener closes is answered too", async () => {
  const { listener, client } = await pair()
  const receive = client.receive()
  await listener.close()
  expect(await receive).toMatchObject({ errno: ECANCELED })
})
test("what comes after the end of a listener is answered, also when the runtime has ended", async () => {
  const { runtime, listener, client } = await pair()
  await listener.close()
  // It may have been on its way since before the end. A service in another Worker can't know.
  expect(await client.receive()).toMatchObject({ errno: ECANCELED })
  await runtime.dispose()
  expect(await client.send(bytesOf("x"))).toMatchObject({ errno: ECANCELED })
})
test("its file belongs to whom the page says, and says that others stay out", async () => {
  const { beside, listen } = await world()
  await listen({ credentials: { pid: 0, uid: 1001, gid: 1002 } })
  expect(beside.root.look(PATH, false)).toMatchObject({ mode: 0o600, uid: 1001, gid: 1002 })
})
test("the page calls its file a socket, by name and in the list of its folder", async () => {
  const { filesystem, listen } = await world()
  await listen()
  expect(await filesystem.stat(PATH)).toMatchObject({ kind: "socket" })
  expect(await filesystem.lookup(PATH)).toMatchObject({ kind: "socket" })
  const folder = await filesystem.lookup(FOLDER)
  if (folder?.kind !== "dir") throw new Error("not a directory")
  expect(folder.children.get("service")).toMatchObject({ kind: "socket" })
})
test("a name has one listener, and is free again when that one closes", async () => {
  const { filesystem, listen } = await world()
  const first = await listen()
  expect(await refusal(listen())).toBe(EADDRINUSE)
  await first.close()
  await (await listen()).close()
  await filesystem.writeFile(PATH, "somebody's")
  expect(await refusal(listen())).toBe(EADDRINUSE)
  expect(textOf((await filesystem.readFile(PATH))!)).toBe("somebody's")
})
test("what somebody has put in the place of the socket's file stays when the listener closes", async () => {
  const { filesystem, listen, program } = await world()
  const listener = await listen()
  await filesystem.remove(PATH)
  await filesystem.writeFile(PATH, "somebody's")
  expect(program.connect(PATH)).toBe(-ECONNREFUSED)
  await listener.close()
  expect(textOf((await filesystem.readFile(PATH))!)).toBe("somebody's")
})
test("a listener takes its file away though the directory has another name by then", async () => {
  const { filesystem, listen, program } = await world()
  const listener = await listen()
  await filesystem.move(FOLDER, "/run/moved")
  program.connected("/run/moved/service").close()
  await filesystem.mkdirp(FOLDER)
  await filesystem.writeFile(PATH, "somebody's")
  await listener.close()
  expect(await filesystem.stat("/run/moved/service")).toBeUndefined()
  expect(textOf((await filesystem.readFile(PATH))!)).toBe("somebody's")
})

const NAMES = ["", ".", "..", "a/b", "a\0b", "n".repeat(109), "€".repeat(37)]
test("a name that is none is refused, and a user who may not make the file is too", async () => {
  const { filesystem, listen, open } = await world()
  await filesystem.sync()
  const before = open()
  for (const name of NAMES) expect([name, await refusal(listen({ name }))]).toEqual([name, EINVAL])
  for (const wrongOne of [{ pid: -1 }, { uid: 1.5 }, { gid: 2 ** 32 }])
    expect(await refusal(listen({ credentials: { ...OWNER, ...wrongOne } }))).toBe(EINVAL)
  expect(await refusal(listen({ directory: 0 }))).toBe(EBADF)
  await filesystem.chmod(FOLDER, 0o755)
  expect(await refusal(listen({ credentials: { ...OWNER, uid: 1001 } }))).toBe(EACCES)
  await filesystem.sync()
  expect(open()).toBe(before)
})
test("a name of the longest length works, and so does one that isn't ASCII", async () => {
  const all = await world()
  const { listen, program, filesystem } = all
  const plain = "n".repeat(108)
  for (const name of [plain, "€".repeat(36), "sock\u0301"]) {
    const listener = await listen({ name })
    const path = `${FOLDER}/${name}`
    expect(await filesystem.stat(path)).toMatchObject({ kind: "socket" })
    // A program finds a socket with another name than an ASCII one only with the core in Rust.
    if (all.core || name === plain) program.connected(path).close()
    await listener.close()
  }
})

test("the end of the runtime ends every listener, also one that is on its way", async () => {
  const all = await world()
  const { runtime, filesystem, listen, program } = all
  const network = await runtime.network()
  expect(await runtime.network()).toBe(network)
  const { handle: directory } = await filesystem.directoryHandle(FOLDER)
  await meet(await listen(), program)
  const late = network.listenLocal({ directory, name: "late", credentials: OWNER })
  const bind = { directory, name: "again", credentials: OWNER }
  const left: unknown[] = []
  runtime.onDispose(async () => {
    left.push(await filesystem.stat(PATH), await filesystem.stat(`${FOLDER}/late`))
    left.push(await network.listenLocal(bind).catch(String))
  })
  await Promise.all([runtime.dispose(), late.catch(() => {})])
  expect(left).toEqual([undefined, undefined, "Error: Runtime is disposed"])
  const { kernel } = all.beside.world
  // The program is told to end too, so it reads nothing any more. This thread plays it, and until it leaves it has its socket.
  expect(socketsAtWork(kernel)).toBe(0)
  // With the core in Rust, the one of the page that asks for files is left.
  expect(processes(all)).toBe(all.core ? 1 : 0)
  program.end()
  expect(socketsInUse(kernel)).toBe(0)
  expect(await runtime.network().catch(String)).toBe("Error: Runtime is disposed")
})
test("the runtime ends also when a Worker keeps the kernel's lock for good", async () => {
  const options = { filesystem: { shutdownTimeoutMs: MOMENT_MS } }
  const all = await fileRuntime({ options })
  const { runtime, listener, client, memory, at } = await pair(await worldOn(all))
  const receive = client.receive()
  expect(await isWaiting(receive)).toBe(true)
  new LockKeeper({ memory, at }, PAGE_OWNER + 3).take()
  const [send, close] = [client.send(bytesOf("x")), listener.close().catch(() => {})]
  // That programs could not be ended because of the lock is what this says then, and right.
  const end = runtime.dispose().catch(() => "ended")
  expect(await Promise.race([end, Bun.sleep(HANG_MS)])).toBe("ended")
  await close
  for (const asked of [receive, send]) expect(await asked).toMatchObject({ errno: ECANCELED })
})

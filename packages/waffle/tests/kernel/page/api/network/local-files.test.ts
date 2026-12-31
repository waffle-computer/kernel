/** Messages with open files between a program and a service behind `listenLocal`, over a real socket, and what is open afterwards. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { EAGAIN, ECANCELED } from "../../../../../core/control/errno.ts"
import { Message } from "../../../../../kernel/abi/socket-wire.ts"
import { LocalOp, type RuntimeLocalListener } from "../../../../../kernel/page/types/network.ts"
import { countsOf } from "../../../audit/counts.ts"
import { isInRust } from "../../../core/files.ts"
import { chooseForFile } from "../../../scene.ts"
import type { WithFiles } from "../../sockets.ts"
import type { FileRuntime } from "../files/file-runtime.ts"
import { bytesOf, endAll, start, textOf } from "../rooted/product.ts"
import { Program, type Stream } from "./program.ts"
import { type Client, type Reply, Service } from "./service.ts"

await chooseForFile(afterAll)

afterEach(endAll)

const testInRust = test.skipIf(!isInRust())
const FOLDER = "/run/app"
const PATH = `${FOLDER}/service`
const KEYMAP = `${FOLDER}/keymap`
const OWNER = { pid: 7, uid: 1000, gid: 1000 }
const EVERYBODY = 0o777
/** What one direction of a connection holds before somebody has to wait. */
const ROOM = 65_536
const PATTERN = 251
/** Long enough for whatever would come. */
const MOMENT_MS = 30
const MANY_BYTES = 100_000

const patterned = (size: number): Uint8Array<ArrayBuffer> =>
  new Uint8Array(size).map((_, at) => at % PATTERN)
const isWaiting = async (work: Promise<unknown>): Promise<boolean> =>
  Promise.race([work.then(() => false), Bun.sleep(MOMENT_MS).then(() => true)])

type Counts = Omit<ReturnType<typeof countsOf>, "blocks">

class Scene {
  private constructor(
    private readonly all: FileRuntime,
    readonly listener: RuntimeLocalListener,
    readonly service: Service,
    readonly program: Program,
    readonly stream: Stream,
    readonly client: Client,
  ) {}
  static async start(tool?: Uint8Array<ArrayBuffer>): Promise<Scene> {
    const all = await start(tool ? { tool } : {})
    const { filesystem, runtime } = all
    await filesystem.mkdirp(FOLDER)
    await filesystem.chmod(FOLDER, EVERYBODY)
    await filesystem.writeFile(KEYMAP, "keys")
    const network = await runtime.network()
    const directory = await filesystem.directoryHandle(FOLDER)
    const bind = { directory: directory.handle, name: "service", credentials: OWNER }
    const listener = await network.listenLocal(bind)
    directory.release()
    const met = Promise.withResolvers<Client>()
    const { port } = listener
    const moved = structuredClone(port, { transfer: [port] })
    const service = new Service(moved, (client) => met.resolve(client))
    const program = new Program(all)
    const stream = program.connected(PATH)
    return new Scene(all, listener, service, program, stream, await met.promise)
  }
  /** An ID for a file in this folder. */
  async openFile(folder: string, name: string): Promise<string> {
    const directory = await this.all.filesystem.directoryHandle(folder)
    try {
      return await this.listener.openFile(directory.handle, name)
    } finally {
      directory.release()
    }
  }
  unlink(path: string): Promise<unknown> {
    return this.all.filesystem.remove(path)
  }
  /** What anybody has open. A pipe keeps its block until somebody else needs it, so blocks say nothing here. */
  counts(): Counts {
    const { processes, files, pipes } = countsOf(this.all.beside.world.kernel)
    return { processes, files, pipes }
  }
  /** The page closes what it has let go of in turns of its own. */
  async untilCounts(wanted: Counts): Promise<void> {
    for (let tries = 0; tries < 1000 && !Bun.deepEquals(this.counts(), wanted); tries++)
      await Bun.sleep(1)
    expect(this.counts()).toEqual(wanted)
  }
  readAt(handle: string, length: number, offset = 0n): Promise<Reply> {
    return this.service.ask({ op: LocalOp.Read, handle, offset, length })
  }
  async release(...handles: readonly string[]): Promise<void> {
    for (const handle of handles)
      expect(await this.service.ask({ op: LocalOp.Release, handle })).toMatchObject({ errno: 0 })
  }
  /** The next message for the program. */
  async arrived(room: number): Promise<WithFiles> {
    for (;;) {
      const message = this.stream.readFiles(room)
      if (typeof message !== "number") return message
      if (message !== -EAGAIN) throw new Error(`recvmsg: errno ${-message}`)
      await Bun.sleep(1)
    }
  }
  close(...files: readonly number[]): void {
    for (const fd of files) expect(this.program.files.close(fd)).toBe(0)
  }
  /** The bytes that a descriptor of the program reads from its position on. */
  bytesIn(fd: number): Uint8Array {
    const parts: Uint8Array[] = []
    for (;;) {
      const into = new Uint8Array(4096)
      const count = this.program.files.readFrom(fd, into)
      if (count < 0) throw new Error(`read: errno ${-count}`)
      if (count === 0) return Buffer.concat(parts)
      parts.push(into.subarray(0, count))
    }
  }
}
const idsOf = ({ handles = [] }: Reply): string[] => handles.map(({ id }) => id)

testInRust("a file, a memfd and both ends of a pipe reach the program", async () => {
  const scene = await Scene.start()
  const { client, listener, program } = scene
  const before = scene.counts()
  const bytes = patterned(MANY_BYTES)
  const file = await scene.openFile(FOLDER, "keymap")
  const memfd = await listener.createMemfd(bytes, { name: "image" })
  const { read, write } = await listener.createPipe()
  const all = [file, memfd, read, write]
  expect(await client.send(bytesOf("four"), all)).toMatchObject({ errno: 0, count: 4 })
  await scene.release(...all)
  await scene.unlink(KEYMAP)

  const message = await scene.arrived(4)
  expect([textOf(message.bytes), message.files.length, message.flags]).toEqual(["four", 4, 0])
  const [ownFile, ownMemfd, ownRead, ownWrite] = message.files as [number, number, number, number]
  expect(textOf(scene.bytesIn(ownFile))).toBe("keys")
  expect(Buffer.compare(scene.bytesIn(ownMemfd), bytes)).toBe(0)
  expect(program.files.writeTo(ownFile, bytesOf("x"))).toBeLessThan(0)
  expect(program.files.writeTo(ownMemfd, bytesOf("x"))).toBeLessThan(0)
  expect(program.files.writeTo(ownWrite, bytesOf("through"))).toBe(7)
  scene.close(ownWrite)
  expect(textOf(scene.bytesIn(ownRead))).toBe("through")
  scene.close(ownFile, ownMemfd, ownRead)
  await scene.untilCounts(before)
})
testInRust(
  "a file and both ends of a pipe reach the service, and it reads and writes them",
  async () => {
    const scene = await Scene.start()
    const { client, listener, program, stream } = scene
    const before = scene.counts()
    const file = program.files.open(KEYMAP)
    const [read, write] = program.pipe()
    expect(stream.writeFiles(bytesOf("three"), [file, read, write])).toBe(5)
    scene.close(file, write)

    const message = await client.receive(ROOM, 3)
    expect(textOf(message.data!)).toBe("three")
    expect(message).toMatchObject({
      errno: 0,
      handles: [
        { readable: true, pipe: false },
        { readable: true, pipe: true },
        { readable: false, pipe: true },
      ],
    })
    expect(message.truncated ?? false).toBe(false)
    const [ownFile, ownRead, ownWrite] = idsOf(message) as [string, string, string]
    expect(textOf((await scene.readAt(ownFile, 9, 1n)).data!)).toBe("eys")
    // The program still has the other end, so the bytes of the service come there.
    expect(await listener.writePipe(ownWrite, bytesOf("back"))).toBe(4)
    await scene.release(ownWrite)
    const into = new Uint8Array(4)
    expect(program.files.readFrom(read, into)).toBe(4)
    expect(textOf(into)).toBe("back")
    scene.close(read)
    expect(await listener.readPipe(ownRead, 9)).toHaveLength(0)
    await scene.release(ownFile, ownRead)
    await scene.untilCounts(before)
  },
)
testInRust(
  "what finds no room in a message is closed, for the program and for the service",
  async () => {
    const scene = await Scene.start()
    const { client, listener, program, stream } = scene
    const before = scene.counts()
    const { read, write } = await listener.createPipe()
    expect(await client.send(bytesOf("x"), [read, write])).toMatchObject({ errno: 0 })
    await scene.release(read, write)
    const message = await scene.arrived(1)
    expect(message.files).toHaveLength(1)
    expect(message.flags & Message.CTRUNC).toBe(Message.CTRUNC)
    // Nobody has the end to write to any more.
    expect(scene.bytesIn(message.files[0]!)).toHaveLength(0)
    scene.close(...message.files)
    await scene.untilCounts(before)

    const file = program.files.open(KEYMAP)
    expect(stream.writeFiles(bytesOf("x"), [file, file])).toBe(1)
    scene.close(file)
    const reply = await client.receive(ROOM, 1)
    expect(reply).toMatchObject({ errno: 0, truncated: true })
    await scene.release(...idsOf(reply))
    await scene.untilCounts(before)
  },
)
testInRust("a program that has sent a file and ended leaves it to the service", async () => {
  const scene = await Scene.start()
  const { client, program, stream } = scene
  expect(stream.writeFiles(bytesOf("last"), [program.files.open(KEYMAP)])).toBe(4)
  program.end()
  const reply = await client.receive(ROOM, 1)
  expect(textOf(reply.data!)).toBe("last")
  const withFile = scene.counts()
  const [id] = idsOf(reply)
  expect(textOf((await scene.readAt(id!, 9)).data!)).toBe("keys")
  await scene.release(id!)
  await scene.untilCounts({ ...withFile, files: withFile.files - 1 })
  expect((await client.receive()).data).toHaveLength(0)
})
testInRust("a send that waits keeps its file though the ID is released", async () => {
  const scene = await Scene.start()
  const { client, listener, stream } = scene
  const before = scene.counts()
  await client.sendAll(patterned(ROOM))
  const id = await listener.createMemfd(bytesOf("kept"))
  const sending = client.send(bytesOf("x"), [id])
  expect(await isWaiting(sending)).toBe(true)
  await scene.release(id)
  expect(stream.read()).toHaveLength(ROOM)
  expect(await sending).toMatchObject({ errno: 0, count: 1 })
  const { files } = await scene.arrived(1)
  expect(textOf(scene.bytesIn(files[0]!))).toBe("kept")
  scene.close(...files)
  await scene.untilCounts(before)
})
testInRust("a send that is cancelled leaves nothing open", async () => {
  const scene = await Scene.start()
  const { client, listener, stream } = scene
  await client.sendAll(patterned(ROOM))
  const id = await listener.createMemfd(bytesOf("never"))
  const sending = client.send(bytesOf("x"), [id])
  expect(await isWaiting(sending)).toBe(true)
  await scene.release(id)
  await listener.close()
  expect(await sending).toMatchObject({ errno: ECANCELED })
  expect(stream.read()).toHaveLength(ROOM)
  stream.close()
  // Only the page has something open now, and the end of the runtime looks at that.
  const { pipes } = scene.counts()
  expect(pipes).toBe(0)
})
testInRust("a message that comes while the listener closes is closed with it", async () => {
  const scene = await Scene.start()
  const { client, listener, program, stream } = scene
  const file = program.files.open(KEYMAP)
  const [read, write] = program.pipe()
  const receiving = client.receive(ROOM, 3)
  // Only a receive that has begun keeps the next one away.
  expect(await client.receive()).toMatchObject({ errno: EAGAIN })
  const closing = listener.close()
  expect(stream.writeFiles(bytesOf("late"), [file, read, write])).toBe(4)
  scene.close(file, write)
  await closing
  expect(await receiving).toMatchObject({ errno: ECANCELED })
  stream.close()
  // The page has closed the only other end to write to.
  expect(scene.bytesIn(read)).toHaveLength(0)
  scene.close(read)
  expect(scene.counts().pipes).toBe(0)
})
testInRust("an installed program whose bytes are still to come goes both ways", async () => {
  const contents = patterned(3 * 4096 + 5)
  const scene = await Scene.start(contents)
  const { client, stream } = scene
  const id = await scene.openFile("/bin", "tool")
  const before = scene.counts()
  expect(await client.send(bytesOf("x"), [id])).toMatchObject({ errno: 0 })
  const { files } = await scene.arrived(1)
  expect(Buffer.compare(scene.bytesIn(files[0]!), contents)).toBe(0)
  expect(stream.writeFiles(bytesOf("y"), files)).toBe(1)
  scene.close(...files)
  const reply = await client.receive(ROOM, 1)
  const [again] = idsOf(reply)
  expect((await scene.readAt(again!, 100, 4090n)).data).toEqual(contents.slice(4090, 4190))
  await scene.release(again!)
  await scene.untilCounts(before)
  await scene.release(id)
})

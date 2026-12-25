/** A local service whose end comes while the page has just begun to let somebody in. */
import { expect, spyOn, test } from "bun:test"
import { addedTo } from "../../../../../kernel/core-install.ts"
import { LocalService } from "../../../../../kernel/page/own/network/local-service.ts"
import { Outside } from "../../../../../kernel/sockets/outside.ts"
import { memoryFor, pageCore } from "../memory.ts"
import {
  Domain,
  Errno,
  Kernel,
  kernelLayout,
  newAddress,
  PAGE_OWNER,
  SharedStore,
  SocketType,
} from "../../../core.ts"

const NAME = new TextEncoder().encode("/service")
/** What the store would answer for the socket's file. */
const INODE = 5

test("a program that is let in while the service ends is let go", async () => {
  const at = kernelLayout({ pages: 64 })
  const { memory, core: modules } = memoryFor(at)
  SharedStore.format(memory, at, false)
  const page = new Kernel(memory, at, PAGE_OWNER)
  const outside = await Outside.start(page, { core: pageCore(page, modules) })
  let named = 0
  const listener = await outside.listenAt(NAME, 8, (socket) => {
    named = socket
    return Promise.resolve(INODE)
  })
  const accept = outside.accept.bind(outside)
  const closed = Promise.withResolvers<void>()
  spyOn(outside, "accept").mockImplementation(async (from) => {
    const connection = await accept(from)
    closed.resolve(service.close())
    return connection
  })
  const service = new LocalService(outside, listener)

  const worker = new Kernel(memory, at, 0)
  const { sockets } = addedTo(worker)
  const program = worker.createHost(0)
  const fd = sockets.open(program, Domain.UNIX, SocketType.STREAM, true, true)
  const file = worker.file(program, fd)
  const address = { ...newAddress(), domain: Domain.UNIX, name: NAME, inode: INODE, named }
  expect(sockets.connect(program, file, address, true)).toBe(0)
  await closed.promise
  const read = (): number => sockets.read(program, file, false, new Uint8Array(1), false)
  while (read() === -Errno.AGAIN) await Bun.sleep(1)
  expect(read()).toBe(0)
  await outside.stop()
})

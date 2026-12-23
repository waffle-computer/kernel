/** What the page is told of connections that it holds. */
import { expect, test } from "bun:test"
import { SharedStore } from "../../files/src/shared/shared-store.ts"
import { Kernel, Ready } from "../../combined/kernel/kernel.ts"
import { F, P, PAGE_OWNER, WOULD_BLOCK } from "../../combined/kernel/layout.ts"
import { kernelLayout, newMemory } from "../../combined/kernel/memory.ts"
import { addedTo } from "../install.ts"
import { Ctl, EpollBit } from "../kernel/epoll.ts"
import { Domain, newAddress, SocketType } from "../kernel/sockets.ts"
import { Outside } from "../outside.ts"

const at = kernelLayout({ pages: 64 })
const PORT = 80
const byte = new Uint8Array(1)
const ignore = (): void => {}

function world(): { page: Kernel; one: Kernel } {
  const memory = newMemory(at)
  SharedStore.format(memory, at, false)
  return { page: new Kernel(memory, at, PAGE_OWNER), one: new Kernel(memory, at, 0) }
}

test("whoever waits all the time is woken by what comes after the news it was given", () => {
  const { page, one } = world()
  const { epolls } = addedTo(page)
  const [reader, writer] = [page.createHost(PAGE_OWNER), one.createHost(0)]
  const epoll = epolls.create(reader, true)
  const [from, to] = page.pipe(reader, false) as readonly [number, number]
  epolls.control(reader, epoll, Ctl.ADD, from, Ready.In | EpollBit.ET, from, 0)
  const pipe = page.fileWord(page.file(reader, to), F.Object)
  const send = (): number => one.writePipe(writer, pipe, false, byte)
  const wait = (isLasting: boolean): number => epolls.wait(reader, epoll, 8, false, ignore, isLasting)
  const isWoken = (work: () => void): boolean => {
    const before = page.proc(reader, P.Wake)
    work()
    return page.proc(reader, P.Wake) !== before
  }
  send()
  expect(wait(true)).toBe(1)
  expect(isWoken(send)).toBe(true)
  // A program asks again when it wants to know more.
  expect(wait(false)).toBe(1)
  expect(isWoken(send)).toBe(false)
  expect(wait(false)).toBe(1)
  expect(wait(false)).toBe(WOULD_BLOCK)
  expect(isWoken(send)).toBe(true)
})

test("a holder that was stopped leaves the tables to whoever has its row next", async () => {
  const { page, one } = world()
  const stopped = await Outside.start(page)
  // It finds the lock taken, and will look again.
  one.lock()
  await Bun.sleep(20)
  one.commit()
  await stopped.stop()
  let changes = 0
  page.mutex.onDropped = () => void changes++
  await Bun.sleep(20)
  expect(changes).toBe(0)
  const next = await Outside.start(page)
  expect(next.slot).toBe(stopped.slot)
  await expect(stopped.dial(80)).rejects.toThrow("errno 8")
  await stopped.stop()
  await expect(next.dial(80)).rejects.toThrow("errno 14")
  await next.stop()
})

test("a Worker that holds connections and runs nothing is not sent away", async () => {
  const { page, one } = world()
  one.begin()
  const outside = await Outside.start(one)
  expect(page.retire(0, page.restingSince(0))).toBe(false)
  await outside.stop()
  expect(page.retire(0, page.restingSince(0))).toBe(true)
})

test("a closed connection leaves the next one with its number alone", async () => {
  const { page, one } = world()
  const { sockets } = addedTo(one)
  const server = one.createHost(0)
  const listener = one.file(server, sockets.open(server, Domain.INET4, SocketType.STREAM, true, true))
  sockets.bind(listener, { ...newAddress(), port: PORT, isAny: true })
  sockets.listen(listener, 8)
  const outside = await Outside.start(page)
  const closed = await outside.dial(PORT)
  await closed.close()
  const next = await outside.dial(PORT)
  expect(next.fd).toBe(closed.fd)
  await expect(closed.finish()).rejects.toThrow("errno 8")
  await closed.close()
  sockets.accept(server, listener, false, true, true)
  const other = one.file(server, sockets.accept(server, listener, false, true, true))
  await next.write(byte)
  expect(sockets.read(server, other, false, byte, false)).toBe(1)
  await outside.stop()
})

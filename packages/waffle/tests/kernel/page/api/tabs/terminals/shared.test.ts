/** A terminal in two tabs: its output, its keys, its size and its end. */
import { afterEach, expect, test } from "bun:test"
import { shareTerminal } from "../../../../../../kernel/page/api/tabs.ts"
import type { RemoteTerminal } from "../../../../../../kernel/page/types/tabs.ts"
import { Errno, VfsErrnoError } from "../../../../../../vfs/errno.ts"
import { PlayedSite, quiet, until } from "../played-site.ts"
import {
  bytesOf,
  follower,
  grant,
  has,
  KEYS,
  only,
  PlayedTerminal,
  Reader,
  RESET,
  twoTabs,
} from "./played-terminal.ts"

const MIB = 1024 * 1024
const sites: PlayedSite[] = []
function site(): PlayedSite {
  const one = new PlayedSite()
  sites.push(one)
  return one
}
const unhandled: unknown[] = []
const note = (reason: unknown): void => void unhandled.push(reason)
process.on("unhandledRejection", note)
afterEach(async () => {
  for (const one of sites.splice(0)) await one.end()
  await Bun.sleep(0)
  expect(unhandled.splice(0)).toEqual([])
})
/** Types as much as there is room for, and waits until there is room again. */
async function fill(remote: RemoteTerminal): Promise<void> {
  expect(remote.write(new Uint8Array(KEYS))).toBe(KEYS)
  expect(remote.write(bytesOf("x"))).toBe(0)
  await remote.writable()
}

test("both tabs see what the terminal prints, and both type into it", async () => {
  const { b, terminal, shared } = await twoTabs(site())
  const [local, remote] = [new Reader(shared.local.output), new Reader(only(b).output)]
  terminal.print("$ ")
  await Promise.all([local.sees("$ "), remote.sees("$ ")])
  expect(only(b).write(bytesOf("ls\n"))).toBe(3)
  await until(() => terminal.typed === "ls\n", "the keys of the other tab")
  expect(shared.local.write(bytesOf("pwd\n"))).toBe(4)
  expect(terminal.typed).toBe("ls\npwd\n")
  expect([local.text, remote.text]).toEqual(["$ ", `${RESET}$ `])
})
test("a tab that comes later sees what was printed before, and then what comes", async () => {
  const all = site()
  const { a, terminal, shared } = await twoTabs(all)
  const local = new Reader(shared.local.output)
  terminal.print("before\n")
  await local.sees("before\n")
  const c = await follower(all, "c", a)
  await has(c, 1)
  const late = new Reader(only(c).output)
  await late.sees("before\n")
  terminal.print("after\n")
  await late.sees("after\n")
  expect(late.pieces).toEqual([`${RESET}before\n`, "after\n"])
})
test("looking changes no size, and whoever typed last decides it", async () => {
  const all = site()
  const { a, b, terminal, shared } = await twoTabs(all)
  const c = await follower(all, "c", a)
  await has(c, 1)
  shared.local.resize(100, 30)
  only(b).resize(80, 24)
  only(c).resize(120, 40)
  await quiet()
  expect(terminal.sizes).toEqual(["100x30"])
  only(b).write(bytesOf("b"))
  await until(() => terminal.typed === "b", "b types")
  shared.local.write(bytesOf("a"))
  only(c).write(bytesOf("c"))
  await until(() => terminal.typed === "bac", "c types")
  only(c).resize(132, 43)
  await until(() => terminal.sizes.length === 5, "the new size of c")
  only(b).resize(81, 25)
  only(c).close()
  await until(() => terminal.sizes.length === 6, "the size of the one before")
  expect(terminal.sizes).toEqual(["100x30", "80x24", "100x30", "120x40", "132x43", "100x30"])
})
test("a size that can't be is refused at once, and whoever decides goes on", async () => {
  const all = site()
  const { a, b, terminal, shared } = await twoTabs(all)
  const c = await follower(all, "c", a)
  await has(c, 1)
  const { local } = shared
  local.resize(100, 36)
  only(b).resize(78, 25)
  only(b).write(bytesOf("a"))
  await until(() => terminal.typed === "a", "b types")
  expect(() => local.resize(0, 24)).toThrow(RangeError)
  expect(() => only(b).resize(80, 1.5)).toThrow(RangeError)
  expect(local.write(bytesOf("X"))).toBe(1)
  expect(terminal.sizes.at(-1)).toBe("100x36")
  only(b).write(bytesOf("b"))
  await until(() => terminal.typed === "aXb", "b types again")
  const failure = new Error("failed while it was shared")
  const last = only(c)
  terminal.fail(failure)
  await expect(local.output.getReader().read()).rejects.toBe(failure)
  await Promise.all([has(b, 0), has(c, 0)])
  expect(last.write(bytesOf("late"))).toBe(0)
  expect(terminal.typed).toBe("aXb")
})
test("only keys that the terminal takes decide the size, and what an emulator answers never does", async () => {
  const { b, terminal, shared } = await twoTabs(site())
  const { local } = shared
  local.resize(100, 36)
  terminal.open(0)
  only(b).resize(78, 25)
  only(b).write(bytesOf("a"))
  await until(() => terminal.waiting === 1, "b waits for room")
  expect(terminal.sizes).toEqual(["100x36"])
  terminal.open(1)
  await until(() => terminal.typed === "a", "b types")
  expect(terminal.sizes.at(-1)).toBe("78x25")
  expect(local.write(bytesOf("b"))).toBe(0)
  expect(terminal.sizes.at(-1)).toBe("78x25")
  const room = local.writable()
  terminal.open(2)
  await room
  const report = bytesOf("\x1b[3;7R")
  expect(local.reply(report)).toBe(2)
  terminal.open()
  expect(local.reply(report.subarray(2))).toBe(report.length - 2)
  local.resize(101, 37)
  expect(terminal.sizes).toEqual(["100x36", "78x25"])
  expect(local.write(bytesOf("b"))).toBe(1)
  expect(terminal.sizes.at(-1)).toBe("101x37")
  expect(terminal.typed).toBe("a\x1b[3;7Rb")
})
test("a tab that pastes more than there is room for has to come back with the rest", async () => {
  const all = site()
  const { b, terminal } = await twoTabs(all)
  terminal.open(0)
  const paste = bytesOf("x".repeat(KEYS + 4096))
  expect(only(b).write(paste)).toBe(KEYS)
  expect(only(b).write(bytesOf("y"))).toBe(0)
  let hasRoom = false
  const room = only(b)
    .writable()
    .then(() => (hasRoom = true))
  await quiet()
  expect([hasRoom, terminal.typed]).toEqual([false, ""])
  terminal.open()
  await room
  expect(only(b).write(paste.subarray(KEYS))).toBe(4096)
  await until(() => terminal.typed.length === paste.length, "all of it")
  expect(only(b).write(new Uint8Array())).toBe(0)
  // The browser sends all of the buffer that a view is a part of.
  const sent = all.channels.traffic.map(({ message }) => message as { readonly bytes?: Uint8Array })
  const sizes = sent.flatMap(({ bytes }) => bytes?.buffer.byteLength ?? [])
  expect(Math.max(...sizes)).toBe(KEYS)
})
test("keys that wait for room keep the order in which they came, also those of two tabs", async () => {
  const all = site()
  const { a, b, terminal } = await twoTabs(all)
  const c = await follower(all, "c", a)
  await has(c, 1)
  terminal.open(0)
  for (const [tab, text] of [
    [b, "1"],
    [b, "2"],
    [c, "3"],
    [b, "4"],
  ] as const) {
    only(tab).write(bytesOf(text))
    await quiet()
  }
  terminal.open()
  await until(() => terminal.typed.length === 4, "the keys")
  expect(terminal.typed).toBe("1234")
})
test("what an app does with its keys after it has typed them changes nothing", async () => {
  const { b, terminal } = await twoTabs(site())
  const keys = bytesOf("mine")
  only(b).write(keys)
  keys.fill(0)
  await until(() => terminal.typed === "mine", "the keys")
  expect(() => only(b).write("text" as never)).toThrow(TypeError)
})
test("a tab that goes while it waits for room lets the next one type", async () => {
  const all = site()
  const { a, b, terminal } = await twoTabs(all)
  const c = await follower(all, "c", a)
  await has(c, 1)
  terminal.open(1)
  only(b).write(bytesOf("ABC"))
  await until(() => terminal.waiting === 1, "b waits")
  terminal.open(1)
  await until(() => terminal.waiting === 1, "b waits again")
  only(c).write(bytesOf("D"))
  await quiet()
  only(b).close()
  await has(b, 0)
  await quiet()
  terminal.open()
  await until(() => terminal.typed.endsWith("D"), "c types")
  expect(terminal.typed).toBe("ABD")
})
test("a tab that may not type any more loses what it had typed, also when it may again", async () => {
  const { a, b, terminal, shared } = await twoTabs(site())
  terminal.open(1)
  const before = only(b)
  before.write(bytesOf("AB"))
  before.write(bytesOf("CD"))
  await until(() => terminal.waiting === 1, "b waits")
  grant(a, false, shared)
  await until(() => b.presence.view!.terminals[0]?.readOnly === true, "b may only look")
  expect(before.write(bytesOf("X"))).toBe(0)
  grant(a, true, shared)
  await until(() => b.presence.view!.terminals[0]?.readOnly === false, "b may type again")
  only(b).write(bytesOf("E"))
  terminal.open()
  await until(() => terminal.typed.endsWith("E"), "b types")
  expect(terminal.typed).toBe("AE")
})
test("a tab that may only look types nothing and decides no size", async () => {
  const all = site()
  const { a, terminal, shared } = await twoTabs(all)
  grant(a, false, shared)
  const c = await follower(all, "c", a)
  await has(c, 1)
  const remote = only(c)
  expect(remote.readOnly).toBe(true)
  remote.resize(20, 10)
  expect(remote.write(bytesOf("x"))).toBe(0)
  await expect(remote.writable()).rejects.toMatchObject({ errno: Errno.EPIPE })
  const reader = new Reader(remote.output)
  const local = new Reader(shared.local.output)
  terminal.print("look\n")
  await Promise.all([reader.sees("look\n"), local.sees("look\n")])
  expect([terminal.typed, terminal.sizes]).toEqual(["", []])
})

test("two reads at once get each byte once, also when the tab was busy", async () => {
  const all = site()
  const { b, terminal, shared } = await twoTabs(all)
  const local = new Reader(shared.local.output)
  const reader = only(b).output.getReader()
  await reader.read()
  const first = reader.read()
  await quiet()
  all.channels.hold(b)
  terminal.print("one\n")
  await local.sees("one\n")
  const second = reader.read()
  await quiet()
  all.channels.release(b)
  expect((await first).value).toEqual(bytesOf("one\n"))
  terminal.print("two\n")
  expect((await second).value).toEqual(bytesOf("two\n"))
  const both = [reader.read(), reader.read()]
  await quiet()
  for (const text of ["three\n", "four\n"]) {
    terminal.print(text)
    await local.sees(text)
    await quiet()
  }
  const got = await Promise.all(both)
  expect(got.map(({ value }) => value)).toEqual([bytesOf("three\n"), bytesOf("four\n")])
})
test("the first tab never waits for a slow one, which starts anew once when it has missed too much", async () => {
  const { b, terminal, shared } = await twoTabs(site())
  const [local, remote] = [new Reader(shared.local.output), new Reader(only(b).output)]
  terminal.print("start\n")
  await remote.sees("start\n")
  remote.stop()
  const line = `${"#".repeat(1022)}\n`
  const pieces = Array.from({ length: 1200 }, (_, at) => `${at % 10}${line}`)
  for (const piece of pieces) terminal.print(piece)
  const all = `start\n${pieces.join("")}`
  await until(() => local.text === all, "the first tab has everything")
  remote.start()
  terminal.print("tail\n")
  await remote.sees("tail\n")
  const { resets, screen } = remote
  expect(resets).toBe(2)
  expect(`${all}tail\n`.endsWith(screen)).toBe(true)
  expect(/^\d#/.test(screen)).toBe(true)
  expect(screen.length).toBeGreaterThan(MIB - 2 * pieces[0]!.length)
})
test("a piece that is larger than all that is kept starts the other screen anew with its end", async () => {
  const { b, terminal, shared } = await twoTabs(site())
  const [local, remote] = [new Reader(shared.local.output), new Reader(only(b).output)]
  terminal.print("start\n")
  await remote.sees("start\n")
  const burst = `${"0123456789".repeat(150_000)}\nend\n`
  terminal.print(burst)
  terminal.print("after\n")
  await Promise.all([local.sees("after\n"), remote.sees("after\n")])
  expect([remote.resets, remote.screen]).toEqual([2, "end\nafter\n"])
})
test("a terminal that nobody else has watched keeps what its page asks for", async () => {
  const all = site()
  const a = all.open("a")
  await a.leads()
  const terminals = [new PlayedTerminal(), new PlayedTerminal()]
  const [usual, small] = terminals as [PlayedTerminal, PlayedTerminal]
  const shared = [shareTerminal(usual), shareTerminal(small, { scrollbackBytes: 8, title: "log" })]
  const locals = shared.map(({ local }) => new Reader(local.output))
  for (const terminal of terminals) terminal.print(`${"x".repeat(70_000)}\none\ntwo\n`)
  await Promise.all(locals.map((local) => local.sees("two\n")))
  grant(a, true, ...shared)
  const b = await follower(all, "b", a)
  await has(b, 2)
  const list = b.presence.view!.terminals
  expect(list.map(({ id, title }) => [id, title])).toEqual([
    [shared[0]!.id, ""],
    [shared[1]!.id, "log"],
  ])
  const readers = list.map(({ output }) => new Reader(output))
  await Promise.all(readers.map((reader) => reader.sees("two\n")))
  expect(readers.map(({ screen }) => screen)).toEqual(["one\ntwo\n", "two\n"])
})
test.each([[0], [-1], [1.5], [16 * MIB + 1], ["64"]])(
  "%p bytes can't be kept",
  (scrollbackBytes) => {
    const share = () => shareTerminal(new PlayedTerminal(), { scrollbackBytes } as never)
    expect(share).toThrow(VfsErrnoError)
    expect(share).toThrow("scrollbackBytes must be an integer between 1 and 16777216")
  },
)
test("a terminal whose output somebody else reads can't be shared", () => {
  const terminal = new PlayedTerminal()
  terminal.output.getReader()
  expect(() => shareTerminal(terminal)).toThrow(TypeError)
})

test("keys that come while the terminal closes are dropped without an error, and it ends in both tabs", async () => {
  const { b, terminal, shared } = await twoTabs(site())
  const remote = only(b)
  const output = new Reader(remote.output)
  await output.isShown()
  terminal.close()
  await fill(remote)
  expect(terminal.typed).toBe("")
  const local = new Reader(shared.local.output)
  await Promise.all([local.isOver(), output.isOver()])
  expect([local.end, output.end]).toEqual(["over", "over"])
  await has(b, 0)
  expect(remote.write(bytesOf("after\n"))).toBe(0)
  await expect(remote.writable()).rejects.toMatchObject({ errno: Errno.EPIPE })
})
test("a terminal that is drained takes no keys any more, and both tabs get its last output", async () => {
  const { b, terminal, shared } = await twoTabs(site())
  const [local, output] = [new Reader(shared.local.output), new Reader(only(b).output)]
  const drained = shared.local.closeAndDrain()
  terminal.print("last words\n")
  await fill(only(b))
  terminal.drain()
  await drained
  await Promise.all([local.isOver(), output.isOver()])
  expect([local.text, output.screen, terminal.typed]).toEqual(["last words\n", "last words\n", ""])
})
test("a tab that waits for room when the terminal closes hears of it", async () => {
  const { b, terminal, shared } = await twoTabs(site())
  new Reader(shared.local.output)
  terminal.open(0)
  const remote = only(b)
  remote.write(new Uint8Array(KEYS))
  const room = remote.writable().then(
    () => "room",
    ({ errno }): number => errno,
  )
  await until(() => terminal.waiting === 1, "the keys wait")
  shared.local.close()
  const answers: readonly unknown[] = ["room", Errno.EPIPE]
  expect(answers).toContain(await room)
  await has(b, 0)
})
test("a tab that has everything keeps its screen when the terminal ends", async () => {
  const { b, terminal, shared } = await twoTabs(site())
  const [local, output] = [new Reader(shared.local.output), new Reader(only(b).output)]
  terminal.print("last\n")
  await Promise.all([local.sees("last\n"), output.sees("last\n")])
  await quiet()
  terminal.close()
  await output.isOver()
  expect(output.text).toBe(`${RESET}last\n`)
})
test("a slow tab still gets the rest when the terminal has ended", async () => {
  const { b, terminal, shared } = await twoTabs(site())
  const local = new Reader(shared.local.output)
  const remote = only(b)
  terminal.print("one\n")
  await local.sees("one\n")
  const reader = remote.output.getReader()
  await reader.read()
  terminal.print("two\n")
  terminal.print("three\n")
  await local.sees("three\n")
  terminal.close()
  await has(b, 0)
  expect((await reader.read()).value).toEqual(bytesOf("two\nthree\n"))
  expect((await reader.read()).done).toBe(true)
})
test("a tab that has not looked before the terminal ended gets the end of the output", async () => {
  const { b, terminal, shared } = await twoTabs(site())
  const local = new Reader(shared.local.output)
  const remote = only(b)
  terminal.print(`${"y".repeat(MIB)}\nlast\n`)
  await local.sees("last\n")
  terminal.close()
  await has(b, 0)
  const output = new Reader(remote.output)
  await output.isOver()
  expect(output.pieces).toEqual([`${RESET}last\n`])
})
test("a page that closes its terminal ends it for the others, also when it reads no more", async () => {
  const { a, b, shared } = await twoTabs(site())
  const output = new Reader(only(b).output)
  shared.local.close()
  await output.isOver()
  await has(b, 0)
  // Nobody can be given one that is over.
  grant(a, true, shared)
  await quiet()
  expect(b.presence.view!.terminals).toEqual([])
})

test("a terminal that never starts tells its page why, and ends for the others", async () => {
  const load = Promise.withResolvers<void>()
  const { b, shared } = await twoTabs(site(), new PlayedTerminal(load.promise))
  const output = new Reader(only(b).output)
  const read = shared.local.output.getReader().read()
  const failure = new Error("it did not start")
  load.reject(failure)
  await expect(read).rejects.toBe(failure)
  await expect(shared.local.ready).rejects.toBe(failure)
  await output.isOver()
  await has(b, 0)
  expect(output.end).toBe("over")
})
test("a terminal that fails tells its page why, once, and ends for the others", async () => {
  const { b, terminal, shared } = await twoTabs(site())
  await shared.local.ready
  const counts: number[] = []
  b.presence.view!.onTerminalsChange = (list) => counts.push(list.length)
  const reader = shared.local.output.getReader()
  terminal.print("ok")
  expect((await reader.read()).value).toEqual(bytesOf("ok"))
  const failure = new Error("it failed")
  terminal.fail(failure)
  await expect(reader.read()).rejects.toBe(failure)
  await expect(reader.closed).rejects.toBe(failure)
  await has(b, 0)
  expect([counts, terminal.reads]).toEqual([[0], 2])
})
test("a page that reads no more leaves the terminal to the others, until that fails", async () => {
  const { b, terminal, shared } = await twoTabs(site())
  const output = new Reader(only(b).output)
  const reader = shared.local.output.getReader()
  const pending = reader.read()
  await until(() => terminal.reads === 1, "the page reads")
  await reader.cancel()
  expect((await pending).done).toBe(true)
  terminal.print("last")
  await output.sees("last")
  terminal.fail(new Error("it failed later"))
  await output.isOver()
  await has(b, 0)
  expect(terminal.reads).toBe(2)
})
test("a terminal that fails after its page has stopped reading ends quietly", async () => {
  const { b, terminal, shared } = await twoTabs(site())
  const reader = shared.local.output.getReader()
  const pending = reader.read()
  await until(() => terminal.reads === 1, "the page reads")
  await reader.cancel()
  terminal.fail(new Error("it failed"))
  expect((await pending).done).toBe(true)
  await has(b, 0)
  expect(terminal.reads).toBe(1)
})
test("a page that never reads leaves its terminal to the others too", async () => {
  const load = Promise.withResolvers<void>()
  const { b, shared } = await twoTabs(site(), new PlayedTerminal(load.promise))
  await shared.local.output.cancel()
  load.reject(new Error("it did not start"))
  await has(b, 0)
})

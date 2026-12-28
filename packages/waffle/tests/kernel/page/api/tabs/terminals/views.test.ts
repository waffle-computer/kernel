/** When another tab has the leader's terminals, and when not. */
import { afterEach, expect, spyOn, test } from "bun:test"
import { shareTerminal } from "../../../../../../kernel/page/api/tabs.ts"
import { Say, viewName } from "../../../../../../kernel/page/api/tabs/messages.ts"
import {
  type FromViewer,
  ViewerSays,
} from "../../../../../../kernel/page/api/tabs/terminals/messages.ts"
import type { SharedTerminal } from "../../../../../../kernel/page/types/tabs.ts"
import { Errno } from "../../../../../../vfs/errno.ts"
import { PlayedSite, type PlayedTab, quiet, until } from "../played-site.ts"
import {
  type Bench,
  bytesOf,
  follower,
  grant,
  has,
  KEYS,
  only,
  paste,
  PlayedTerminal,
  Reader,
  twoTabs,
} from "./played-terminal.ts"

const sites: PlayedSite[] = []
function site(): PlayedSite {
  const one = new PlayedSite()
  sites.push(one)
  return one
}
afterEach(async () => {
  for (const one of sites.splice(0)) await one.end()
})
const make = (): SharedTerminal => shareTerminal(new PlayedTerminal())
const namesOf = (tab: PlayedTab): string[] =>
  tab.presence.view!.terminals.map(({ id, readOnly }) => (readOnly ? `${id} read-only` : id))
const [VIEWS] = viewName(":", "").split(":")
/** Of the whole buffer that goes with the keys. */
const sizeOfTyped = (message: FromViewer): readonly number[] =>
  message.kind === ViewerSays.Type ? [message.bytes.buffer.byteLength] : []
/** What the tabs have said on the channels of views, and to ask for one. */
const said = (all: PlayedSite): number =>
  all.channels.traffic.filter(
    ({ channel, message }) =>
      channel.startsWith(VIEWS!) || (message as { readonly kind: string }).kind === Say.Show,
  ).length

test("a leader that grants nothing opens nothing, and neither do the others", async () => {
  const all = site()
  const a = all.open("a")
  await a.leads()
  const b = await follower(all, "b", a)
  await quiet()
  expect([said(all), b.views, all.channels.openChannels(b)]).toEqual([0, 0, 1])
})
test("a tab that was there before the app grants anything gets it then", async () => {
  const all = site()
  const a = all.open("a")
  await a.leads()
  const b = await follower(all, "b", a)
  const terminal = make()
  grant(a, true, terminal)
  await has(b, 1)
  expect(namesOf(b)).toEqual([terminal.id])
})
test("each tab has what the app grants to it", async () => {
  const all = site()
  const a = all.open("a")
  await a.leads()
  const [one, two] = [make(), make()]
  const asked: string[] = []
  a.presence.lease!.serve(({ id }) => {
    asked.push(id)
    return { terminals: [{ terminal: id.startsWith("b") ? one : two, writable: true }] }
  })
  const [b, c] = [await follower(all, "b", a), await follower(all, "c", a)]
  await Promise.all([has(b, 1), has(c, 1)])
  expect([namesOf(b), namesOf(c), asked]).toEqual([[one.id], [two.id], ["b-1", "c-1"]])
})
test("the list changes with what is granted and with each terminal that ends, and the rest stays", async () => {
  const all = site()
  const { a, b, shared } = await twoTabs(all)
  const lists: string[][] = []
  b.presence.view!.onTerminalsChange = () => lists.push(namesOf(b))
  const first = only(b)
  const second = make()
  a.presence.lease!.serve(() => ({
    terminals: [
      { terminal: second, writable: false },
      { terminal: shared, writable: true },
    ],
  }))
  await has(b, 2)
  expect(b.presence.view!.terminals[1]).toBe(first)
  const output = new Reader(first.output)
  shared.local.close()
  await has(b, 1)
  await output.isOver()
  a.presence.lease!.serve(() => ({}))
  await has(b, 0)
  expect(lists).toEqual([[`${second.id} read-only`, shared.id], [`${second.id} read-only`], []])
})
test("a terminal that is granted no longer ends at once for that tab, and goes on for its page", async () => {
  const { a, b, terminal, shared } = await twoTabs(site())
  const [local, output] = [new Reader(shared.local.output), new Reader(only(b).output)]
  await output.isShown()
  a.presence.lease!.serve(() => ({ terminals: [] }))
  await output.isOver()
  terminal.print("still here\n")
  await local.sees("still here\n")
  expect(output.text).toBe("")
})
test("a tab that closes a terminal leaves it to the others, and gets it anew with the next grant", async () => {
  const { a, b, terminal, shared } = await twoTabs(site())
  const local = new Reader(shared.local.output)
  const first = only(b)
  await first.closeAndDrain()
  expect([b.presence.view!.terminals, first.write(bytesOf("x"))]).toEqual([[], 0])
  first.close()
  terminal.print("on\n")
  await local.sees("on\n")
  await until(() => a.heard.includes(ViewerSays.Leave), "the leader knows it")
  grant(a, true, shared)
  await has(b, 1)
  expect(only(b)).not.toBe(first)
  await new Reader(only(b).output).sees("on\n")
})
test("a tab that closes a terminal just when the app grants it again doesn't get a dead one", async () => {
  const { a, b, shared } = await twoTabs(site())
  const lists: number[] = []
  b.presence.view!.onTerminalsChange = (list) => lists.push(list.length)
  grant(a, true, shared)
  only(b).close()
  await quiet()
  expect([lists, b.presence.view!.terminals]).toEqual([[0], []])
  grant(a, true, shared)
  await has(b, 1)
  await new Reader(only(b).output).isShown()
})
test("the leader takes no keys from a tab that may only look, whatever that says", async () => {
  const all = site()
  const { a, b, terminal, shared } = await twoTabs(all)
  grant(a, false, shared)
  await until(() => b.presence.view!.terminals[0]?.readOnly === true, "b may only look")
  const isView = (channel: string): boolean => channel.startsWith(VIEWS!)
  const { channel } = all.channels.traffic.find((one) => isView(one.channel))!
  const forged = all.channels.open(b, channel, () => {})
  for (const copy of [1, 2]) forged.post({ kind: ViewerSays.Type, copy, bytes: bytesOf("x") })
  await quiet()
  forged.close()
  expect(terminal.typed).toBe("")
})
test("a tab that cancels the output of a terminal closes it", async () => {
  const { b } = await twoTabs(site())
  const terminal = only(b)
  await terminal.output.cancel()
  expect(b.presence.view!.terminals).toEqual([])
  await expect(terminal.writable()).rejects.toMatchObject({ errno: Errno.EPIPE })
})

test("a tab that is hidden for a while goes on where it was, and its size doesn't count meanwhile", async () => {
  const all = site()
  const { b, terminal, shared } = await twoTabs(all)
  const remote = only(b)
  const [local, output] = [new Reader(shared.local.output), new Reader(remote.output)]
  await output.isShown()
  const lists: number[] = []
  b.presence.view!.onTerminalsChange = (list) => lists.push(list.length)
  shared.local.resize(100, 30)
  remote.resize(80, 24)
  remote.write(bytesOf("x"))
  await until(() => terminal.sizes.length === 2, "the size of b")
  b.hide()
  await until(() => terminal.sizes.length === 3, "the size of a")
  terminal.print("while it was hidden\n")
  await local.sees("hidden\n")
  await quiet()
  expect([output.text, remote.write(bytesOf("y")), said(all) > 0]).toEqual(["", 0, true])
  let hasRoom = false
  const room = remote.writable().then(() => (hasRoom = true))
  await quiet()
  expect(hasRoom).toBe(false)
  b.show()
  await output.sees("hidden\n")
  await room
  remote.write(bytesOf("z"))
  await until(() => terminal.typed === "xz", "b types")
  expect(terminal.sizes).toEqual(["100x30", "80x24", "100x30", "80x24"])
  expect([only(b) === remote, output.resets, lists]).toEqual([true, 1, []])
})
test("what a tab has typed arrives whole when it is hidden at once, and then it lets go of its channel", async () => {
  const all = site()
  const { b, terminal } = await twoTabs(all)
  terminal.open(1)
  only(b).write(bytesOf("abc"))
  b.hide()
  await until(() => terminal.waiting === 1, "the rest waits")
  await quiet()
  expect([terminal.typed, all.channels.openChannels(b)]).toEqual(["a", 2])
  terminal.open()
  await until(() => all.channels.openChannels(b) === 1, "b lets go")
  expect(terminal.typed).toBe("abc")
})
test("what a tab has typed goes to the leader without the bytes around it", async () => {
  const all = site()
  const { b } = await twoTabs(all)
  // Its `slice` makes no copy.
  const around = Buffer.alloc(1000)
  around.set(bytesOf("abc"), 8)
  only(b).write(around.subarray(8, 11))
  const sizes = all.channels.traffic.flatMap(({ message }) => sizeOfTyped(message as FromViewer))
  expect(sizes).toEqual([3])
})
test("a tab without keys on their way lets go of its channel as soon as it is hidden", async () => {
  const all = site()
  const { b } = await twoTabs(all)
  await quiet()
  expect(all.channels.openChannels(b)).toBe(2)
  b.hide()
  expect(all.channels.openChannels(b)).toBe(1)
})
test("a paste into a terminal that is full goes on without a gap after its tab was hidden", async () => {
  const { b, terminal } = await twoTabs(site())
  terminal.open(KEYS)
  const text = Array.from({ length: 10_000 }, (_, at) => `line ${at}\n`).join("")
  const pasted = paste(only(b), bytesOf(text))
  await until(() => terminal.waiting === 1, "the terminal is full")
  for (let turn = 0; turn < 3; turn++) {
    b.hide()
    await quiet()
    b.show()
    await quiet()
  }
  // As much waits as before.
  expect([terminal.typed.length, only(b).write(bytesOf("x")), b.views]).toEqual([KEYS, 0, 1])
  terminal.open()
  await pasted
  await until(() => terminal.typed.length >= text.length, "all of it")
  expect(terminal.typed === text).toBe(true)
})
test("a hidden tab whose keys still wait types no more, asks for no output and gives no size until it is seen", async () => {
  const all = site()
  const { a, b, terminal, shared } = await twoTabs(all)
  const [local, output] = [new Reader(shared.local.output), new Reader(only(b).output)]
  await output.isShown()
  terminal.open(1)
  only(b).resize(80, 24)
  only(b).write(bytesOf("abc"))
  await until(() => terminal.waiting === 1, "the rest waits")
  // The initial screen and the resize each answered a read. The third waits for text.
  const wants = () => a.heard.filter((kind) => kind === ViewerSays.Want).length
  await until(() => wants() === 3, "the view asks again after applying its size")
  b.hide()
  only(b).resize(90, 20)
  expect(only(b).write(bytesOf("x"))).toBe(0)
  let hasRoom = false
  const room = only(b)
    .writable()
    .then(() => (hasRoom = true))
  // One that comes while it is hidden is no different.
  const second = new PlayedTerminal()
  grant(a, true, shared, shareTerminal(second))
  await has(b, 2)
  const late = b.presence.view!.terminals[1]!
  const other = new Reader(late.output)
  terminal.print("one\n")
  await output.sees("one\n")
  terminal.print("two\n")
  await local.sees("two\n")
  expect(wants()).toBe(3)
  expect([output.screen, other.text, late.write(bytesOf("y"))]).toEqual(["one\n", "", 0])
  expect([terminal.sizes, hasRoom]).toEqual([["80x24"], false])
  b.show()
  await room
  await Promise.all([output.sees("two\n"), other.isShown()])
  await until(() => terminal.sizes.length === 2, "the new size")
  expect([terminal.sizes[1], late.write(bytesOf("y")), b.views]).toEqual(["90x20", 1, 1])
  terminal.open()
  await until(() => terminal.typed === "abc" && second.typed === "y", "the keys")
})
test.each([
  ["its terminal ends", ({ shared }: Bench) => shared.local.close()],
  ["its app closes the terminal", ({ b }: Bench) => only(b).close()],
  ["the leader grants nothing any more", ({ a }: Bench) => a.presence.lease!.serve(() => ({}))],
])("a hidden tab whose keys still wait lets go of its channel when %s", async (_, end) => {
  const all = site()
  const bench = await twoTabs(all)
  const { b, terminal, shared } = bench
  new Reader(shared.local.output)
  terminal.open(0)
  only(b).write(bytesOf("abc"))
  await until(() => terminal.waiting === 1, "they wait")
  b.hide()
  await quiet()
  expect(all.channels.openChannels(b)).toBe(2)
  end(bench)
  await until(() => all.channels.openChannels(b) === 1, "b lets go")
  expect(b.presence.view!.terminals).toEqual([])
})
test("a tab that is hidden from the start asks for nothing until it is seen", async () => {
  const all = site()
  const a = all.open("a")
  await a.leads()
  grant(a, true, make())
  const b = all.open("b", { isHidden: true })
  await b.follows(a)
  await quiet()
  expect([b.views, b.presence.view!.terminals]).toEqual([0, []])
  b.show()
  await has(b, 1)
})
test("a tab that is hidden and shown again and again has everything once at the end", async () => {
  const all = site()
  const { a, b, shared } = await twoTabs(all)
  for (let turn = 0; turn < 20; turn++) {
    b.hide()
    if (turn % 3 === 0) await Bun.sleep(turn % 5)
    b.show()
    if (turn % 4 === 0) await Bun.sleep(turn % 3)
  }
  await quiet()
  expect(namesOf(b)).toEqual([shared.id])
  only(b).write(bytesOf("x"))
  // The question who leads, and one view.
  expect([a, b].map((tab) => all.channels.openChannels(tab))).toEqual([2, 2])
})

test("the browser's word that a tab is gone frees its size", async () => {
  const all = site()
  const { a, b, terminal, shared } = await twoTabs(all)
  shared.local.resize(100, 30)
  only(b).resize(80, 24)
  only(b).write(bytesOf("x"))
  await until(() => terminal.sizes.length === 2, "the size of b")
  b.close()
  await until(() => terminal.sizes.length === 3, "the size of a")
  expect([terminal.sizes.at(-1), all.channels.openChannels(a)]).toEqual(["100x30", 1])
})
test("a tab whose lock the browser has taken by mistake asks again", async () => {
  const all = site()
  const { a, b, shared } = await twoTabs(all)
  const goesOn = a.locks.suspend("b")
  await until(() => b.views === 2, "b asks again")
  goesOn()
  await has(b, 1)
  expect(namesOf(b)).toEqual([shared.id])
  expect(all.channels.openChannels(a)).toBe(2)
})
test("a leader that is hidden on a computer goes on serving", async () => {
  const { a, b, terminal, shared } = await twoTabs(site())
  const [output] = [new Reader(only(b).output), new Reader(shared.local.output)]
  a.hide()
  only(b).write(bytesOf("x"))
  terminal.print("typed\n")
  await output.sees("typed\n")
  expect(terminal.typed).toBe("x")
})
test("when the leader parks its terminals end in the other tabs, and it has to grant them again", async () => {
  const all = site()
  const a = all.open("a", { parks: true })
  await a.leads()
  const shared = make()
  grant(a, true, shared)
  const b = await follower(all, "b", a)
  await has(b, 1)
  const [first, lease] = [only(b), a.presence.lease!]
  const output = new Reader(first.output)
  // It would take the volume while the leader is away.
  const app = Promise.withResolvers<void>()
  b.before = () => app.promise
  a.hide()
  await output.isOver()
  a.show()
  await a.leads()
  app.resolve()
  await b.follows(a)
  // That one is over.
  lease.serve(() => ({ terminals: [{ terminal: shared, writable: true }] }))
  await quiet()
  expect(b.presence.view!.terminals).toEqual([])
  grant(a, true, shared)
  await has(b, 1)
  expect(only(b)).not.toBe(first)
})
test("a hidden tab hears that its leader has parked, and shows nothing until it is granted again", async () => {
  const all = site()
  const a = all.open("a", { parks: true })
  await a.leads()
  const shared = make()
  grant(a, true, shared)
  const b = await follower(all, "b", a)
  await has(b, 1)
  b.hide()
  a.hide()
  a.show()
  await a.leads()
  await has(b, 0)
  b.show()
  grant(a, true, shared)
  await has(b, 1)
})
test("when the leader goes, its terminals end in the other tab, which then leads", async () => {
  const all = site()
  const { a, b } = await twoTabs(all)
  const { view } = b.presence
  const output = new Reader(only(b).output)
  const lists: number[] = []
  view!.onTerminalsChange = (list) => lists.push(list.length)
  await a.presence.leave()
  await output.isOver()
  await b.leads()
  expect([lists, view!.terminals, b.presence.view, a.left]).toEqual([[0], [], undefined, {}])
  await b.presence.leave()
  expect(b.left).toEqual({})
})
test("a tab that leaves when its terminals end with its leader has left for good", async () => {
  const all = site()
  const { a, b } = await twoTabs(all)
  const c = await follower(all, "c", a)
  await has(c, 1)
  // It isn't in line, so it goes on as a follower when it hears of the next leader.
  c.hide()
  for (const tab of [b, c]) {
    const { view } = tab.presence
    view!.onTerminalsChange = (list) => {
      if (list.length === 0) void tab.presence.leave()
    }
  }
  a.close()
  await b.ends()
  expect(c.role).toBe("follower")
  const d = all.open("d")
  await d.leads()
  await c.ends()
  await quiet()
  for (const { presence, story, left } of [b, c]) {
    expect([presence.state.role, presence.view, story.at(-1), left]).toEqual([
      "ended",
      undefined,
      "ended",
      {},
    ])
  }
})
test("a leader that goes lets go at once of a tab that hears nothing", async () => {
  const all = site()
  const { a, b } = await twoTabs(all)
  all.channels.hold(b)
  await a.presence.leave()
  expect(a.left).toEqual({})
  all.channels.release(b)
  await b.leads()
})
test("a tab that disconnects its view has no terminals any more", async () => {
  const all = site()
  const { a, b, shared } = await twoTabs(all)
  const { view } = b.presence
  view!.disconnect()
  expect(view!.terminals).toEqual([])
  grant(a, true, shared, make())
  await quiet()
  b.hide()
  b.show()
  await quiet()
  expect([view!.terminals, all.channels.openChannels(b)]).toEqual([[], 1])
})
test("another version asks for no terminals", async () => {
  const all = site()
  const a = all.open("a")
  await a.leads()
  grant(a, true, make())
  const b = all.open("b", { revision: 99 })
  await b.waits("other-version")
  await quiet()
  expect([b.views, b.presence.view]).toEqual([0, undefined])
})

test.each([
  ["a terminal that is not shared", () => ({ terminals: [{ terminal: {}, writable: true }] })],
  [
    "a terminal twice",
    (one: SharedTerminal) => ({
      terminals: [
        { terminal: one, writable: true },
        { terminal: one, writable: false },
      ],
    }),
  ],
  [
    "nothing, because it throws",
    () => {
      throw new Error("the app's mistake")
    },
  ],
])(
  "an app that grants %s hears of its mistake, and the other tab shows nothing",
  async (_, grants) => {
    const report = spyOn(globalThis, "reportError").mockImplementation(() => {})
    // Another file of the same process may have counted there before.
    report.mockClear()
    try {
      const { a, b, shared } = await twoTabs(site())
      a.presence.lease!.serve(() => grants(shared) as never)
      await has(b, 0)
      await until(() => report.mock.calls.length > 0, "the report")
      expect(report).toHaveBeenCalledTimes(1)
      grant(a, true, shared)
      await has(b, 1)
    } finally {
      report.mockRestore()
    }
  },
)

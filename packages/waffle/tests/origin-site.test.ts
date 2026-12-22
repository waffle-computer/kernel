import { expect, test } from "bun:test"
import { ChannelHub, type ChannelPeer } from "../../../tools/waffle-sim/origin/channels.ts"
import { ClientFiles, Origin } from "../../../tools/waffle-sim/origin/origin.ts"
import { OriginPage, type PageEvent } from "../../../tools/waffle-sim/origin/page.ts"
import { OriginTaskKind } from "../../../tools/waffle-sim/origin/tasks.ts"
import { HeldTasks } from "./fixtures/held-tasks.ts"

function peer(name: string) {
  return { name, suspended: false, closed: false } satisfies ChannelPeer
}

function listener(hub: ChannelHub, page: ChannelPeer, channel = "c") {
  const heard: unknown[] = []
  return { heard, ...hub.open<unknown>(page, channel, (data) => heard.push(data)) }
}

test("a post reaches every other subscriber of its channel, each in its own task, in order", () => {
  const tasks = new HeldTasks()
  const hub = new ChannelHub(tasks)
  const [a, b, c] = ["a", "b", "c"].map((name) => listener(hub, peer(name)))
  const other = listener(hub, peer("b"), "other")
  const message = { n: 1 }
  a!.post(message)
  message.n = 2
  a!.post(message)
  expect(b!.heard).toEqual([])
  expect(tasks.waiting.map(({ client, why }) => [client, why])).toEqual([
    ["b", OriginTaskKind.Message],
    ["c", OriginTaskKind.Message],
    ["b", OriginTaskKind.Message],
    ["c", OriginTaskKind.Message],
  ])
  tasks.run("c")
  expect([b!.heard, c!.heard]).toEqual([[], [{ n: 1 }]])
  tasks.run("b")
  tasks.run("b")
  // Each subscriber hears the message as it was when posted.
  expect([a!.heard, b!.heard, other.heard]).toEqual([[], [{ n: 1 }, { n: 2 }], []])
})

test("a subscriber that closed or was suspended before a message's task never hears it", () => {
  const tasks = new HeldTasks()
  const hub = new ChannelHub(tasks)
  const sender = listener(hub, peer("sender"))
  const closing = listener(hub, peer("closing"))
  const page = { name: "page", suspended: false, closed: false }
  const suspended = listener(hub, page)
  sender.post("late")
  closing.close()
  page.suspended = true
  while (tasks.waiting.length > 0) tasks.run(tasks.clients[0]!)
  expect(closing.heard).toEqual([])
  expect(suspended.heard).toEqual([])
  suspended.post("unsaid")
  expect(tasks.waiting).toEqual([])
  expect(() => closing.post("closed")).toThrow("closed")
})

test("a held page gets its messages in order once released", () => {
  const tasks = new HeldTasks()
  const hub = new ChannelHub(tasks)
  const busy = peer("busy")
  const sender = listener(hub, peer("sender"))
  const { heard } = listener(hub, busy)
  hub.hold(busy)
  sender.post(1)
  sender.post(2)
  expect(tasks.waiting).toEqual([])
  hub.release(busy)
  while (tasks.waiting.length > 0) tasks.run("busy")
  expect(heard).toEqual([1, 2])
})

test("clearing site data gives later clients other locks and an empty localStorage", () => {
  const origin = new Origin()
  const before = origin.locks
  const files = new ClientFiles(origin)
  origin.localStorage.setItem("led", "")
  origin.clearSiteData()
  expect(origin.locks).not.toBe(before)
  expect(origin.localStorage.getItem("led")).toBeNull()
  expect(files.current).toBe(false)
  expect(new ClientFiles(origin).current).toBe(true)
})

test("closing files from before a clear deletes those opened since, unless the locks were kept", () => {
  const origin = new Origin()
  const old = new ClientFiles(origin)
  old.hold()
  origin.clearKeepingLocks()
  const kept = new ClientFiles(origin)
  kept.hold()
  old.close()
  expect(old.current).toBe(false)
  expect(kept.current).toBe(true)

  origin.clearSiteData()
  const open = new ClientFiles(origin)
  const later = new ClientFiles(origin)
  open.hold()
  kept.close()
  later.hold()
  expect([open.deleted, later.deleted]).toEqual([true, false])
  expect(open.current).toBe(false)
})

test("a page reports each visibility and back/forward cache change to every listener", () => {
  const page = new OriginPage("hidden")
  const events: PageEvent[] = []
  const states: DocumentVisibilityState[] = []
  page.listen((event) => events.push(event))
  page.listen(() => states.push(page.visibilityState))
  expect(page.visibilityState).toBe("hidden")
  page.setVisibility("visible")
  page.setVisibility("hidden")
  page.stash()
  page.restore()
  page.focus()
  expect(states).toEqual(["visible", "hidden", "hidden", "hidden", "hidden"])
  expect(events).toEqual([
    { type: "visibilitychange", persisted: false },
    { type: "visibilitychange", persisted: false },
    { type: "pagehide", persisted: true },
    { type: "pageshow", persisted: true },
    { type: "focus", persisted: false },
  ])
})

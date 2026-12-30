/** What a tab does with its own runtime: when it starts, parks, comes back, loses its volume, fails and ends. */
import { afterEach, beforeEach, describe, expect, type Mock, spyOn, test } from "bun:test"
import { Fate, type VolumeNews } from "../../../../../kernel/page/api/life/volume-news.ts"
import type { PresenceState } from "../../../../../kernel/page/types/tabs.ts"
import { OwnerLossReason } from "../../../../../vfs/runtime-error.ts"
import { IMPATIENT, LOCK, type PlayedRuntime, PlayedSite, quiet, until } from "./played-site.ts"

const sites: PlayedSite[] = []
function site(): PlayedSite {
  const one = new PlayedSite()
  sites.push(one)
  return one
}
afterEach(async () => {
  for (const one of sites.splice(0)) await one.end()
})

test("a leader that is hidden parks, and leads again if nobody has written meanwhile", async () => {
  const a = site().open("a", { parks: true })
  await a.leads()
  const { lease } = a.presence
  a.hide()
  expect([a.presence.state, a.presence.lease]).toEqual([
    { role: "parked", leaderId: "a" },
    undefined,
  ])
  expect([lease!.signal.aborted, String(lease!.signal.reason)]).toEqual([
    true,
    expect.stringContaining("parked"),
  ])
  lease!.publish("nobody hears this")
  a.show()
  await a.leads()
  expect(a.presence.lease!.signal.aborted).toBe(false)
  expect(a.starts).toBe(1)
})
test("another tab goes on with a parked workspace, and the first one follows it when it is back", async () => {
  const all = site()
  const a = all.open("a", { parks: true })
  await a.leads()
  const b = all.open("b", { parks: true })
  await b.follows(a)
  a.hide()
  await b.leads()
  a.show()
  await a.follows(b)
  await until(() => a.runtimes[0]!.isGone, "the old runtime has ended")
  expect([a.starts, b.starts]).toEqual([1, 1])
  expect(a.presence.state.error).toBeUndefined()
})
test("a parked leader that is back before another tab has started leads again, and that one follows it", async () => {
  const all = site()
  const a = all.open("a", { parks: true })
  await a.leads()
  a.hide()
  const b = all.open("b", IMPATIENT)
  const { promise, resolve } = Promise.withResolvers<void>()
  b.before = () => promise
  await until(() => b.starts === 1, "the other tab's start")
  a.show()
  await a.leads()
  await b.follows(a)
  expect(b.signals[0]!.aborted).toBe(true)
  resolve()
  await quiet()
  expect([a.role, a.starts, b.role, b.starts]).toEqual(["leader", 1, "follower", 1])
})
test("a tab whose volume another one has written to starts anew when that one is gone", async () => {
  const all = site()
  const a = all.open("a", { ...IMPATIENT, parks: true })
  await a.leads()
  const { promise, resolve } = Promise.withResolvers<void>()
  a.runtimes[0]!.slowEnd = promise
  a.hide()
  const b = all.open("b", IMPATIENT)
  await b.leads()
  b.close()
  a.show()
  // Its old runtime still ends, and a page has one at a time.
  await a.waits("retirement")
  expect(a.starts).toBe(1)
  resolve()
  await a.leads()
  expect(a.starts).toBe(2)
})
test("a start that its page gives up because it is hidden is made again when it is seen", async () => {
  const all = site()
  const holder = all.locks.as("someone", () => all.locks.request(LOCK, () => new Promise(() => {})))
  holder.catch(() => {})
  const a = all.open("a", { ...IMPATIENT, parks: true, silenceMs: 1e6 })
  await until(() => a.runtimes.length === 1, "the start")
  a.hide()
  await until(() => a.runtimes[0]!.isGone, "it was given up")
  await quiet()
  expect([a.role, a.starts]).toEqual(["joining", 1])
  all.locks.exit("someone")
  a.show()
  await a.leads()
  expect(a.starts).toBe(2)
})
test("a start whose page was hidden before it had made its runtime is made again too", async () => {
  const a = site().open("a", { ...IMPATIENT, parks: true })
  const { promise, resolve } = Promise.withResolvers<void>()
  a.before = () => promise
  await until(() => a.starts === 1, "the start")
  a.hide()
  expect(a.role).toBe("starting")
  resolve()
  await until(() => a.role === "joining", "it was given up")
  expect(a.signals[0]!.aborted).toBe(true)
  a.show()
  await a.leads()
  expect(a.starts).toBe(2)
})
test("a start that gets in line while its page is hidden leaves it until the page is seen", async () => {
  const all = site()
  const holder = all.open("holder")
  await holder.leads()
  holder.freeze()
  const a = all.open("a", IMPATIENT)
  const { promise, resolve } = Promise.withResolvers<void>()
  a.before = () => promise
  await until(() => a.starts === 1, "the start")
  a.hide()
  resolve()
  await until(() => a.role === "joining", "it was put off")
  await quiet()
  expect([all.locks.queued(LOCK), a.starts]).toEqual([[], 1])
  holder.close()
  a.show()
  await a.leads()
})
test("a tab waits with its start until the page's runtime before it has ended", async () => {
  const all = site()
  const { promise, resolve } = Promise.withResolvers<void>()
  const a = all.open("a")
  a.held = promise
  await a.waits("retirement")
  a.hide()
  expect(a.presence.state).toEqual({ role: "joining" })
  a.show()
  await a.waits("retirement")
  await quiet()
  expect(a.starts).toBe(0)
  a.held = undefined
  resolve()
  await a.leads()
  expect(a.starts).toBe(1)
})
const FAULT = { reason: OwnerLossReason.Fault, message: "the one before" } as const
test.each<[string, VolumeNews]>([
  ["ends", { fate: Fate.Ended }],
  ["fails", { fate: Fate.Lost, loss: FAULT }],
  ["parks", { fate: Fate.Away }],
])(
  "a tab that waits until the page's runtime before it is gone goes on when that one %s",
  async (_, news) => {
    const a = site().open("a")
    const { promise, resolve } = Promise.withResolvers<void>()
    a.held = promise
    // Such an app says nothing that would put right what the tab believes.
    a.app = ({ signal }) => a.startOne({ signal, onStartupStage: () => {} })
    await a.waits("retirement")
    a.tell(news)
    expect(a.presence.state).toEqual({ role: "starting", wait: "retirement" })
    a.held = undefined
    resolve()
    await a.leads()
    await quiet()
    expect([a.story.at(-1), a.starts, a.runtimes[0]!.hasVolume]).toEqual(["leader", 1, true])
  },
)
test("a tab whose page gets the next runtime right after the last one waits for that too", async () => {
  const a = site().open("a")
  const [first, second] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
  a.held = first.promise
  await a.waits("retirement")
  a.held = second.promise
  first.resolve()
  await quiet()
  expect([a.starts, a.presence.state.wait]).toEqual([0, "retirement"])
  a.held = undefined
  second.resolve()
  await a.leads()
  expect(a.starts).toBe(1)
})
test("a tab that hides just when its page is free starts nothing until it is seen", async () => {
  const a = site().open("a")
  const { promise, resolve } = Promise.withResolvers<void>()
  a.held = promise
  await a.waits("retirement")
  a.presence.onChange = ({ role, wait }) => {
    if (role === "starting" && !wait && a.starts === 0 && !a.view.isHidden()) a.hide()
  }
  a.held = undefined
  resolve()
  await until(() => a.role === "joining", "it was put off")
  await quiet()
  expect(a.starts).toBe(0)
  a.presence.onChange = undefined
  a.show()
  await a.leads()
  expect(a.starts).toBe(1)
})
test("a tab that waits for its page follows a leader that comes meanwhile", async () => {
  const all = site()
  const a = all.open("a")
  a.held = new Promise(() => {})
  await a.waits("retirement")
  const b = all.open("b")
  await a.follows(b)
  expect(a.starts).toBe(0)
})
test("a start that fails ends the membership with its error, and the next tab may try", async () => {
  const all = site()
  const a = all.open("a")
  const mine = new Error("mine")
  a.before = () => Promise.reject(mine)
  await a.ends()
  expect(a.presence.state).toEqual({ role: "ended", error: mine })
  await a.presence.leave()
  expect(a.left).toEqual({})
  await all.open("b").leads()
})
test("a start that throws at once is a failed one, and what is no error becomes one", async () => {
  const a = site().open("a")
  a.before = () => {
    throw "a text"
  }
  await a.ends()
  expect(a.presence.state.error).toEqual(new Error("a text"))
})
test("a start that fails after it had the volume lets the others have it", async () => {
  const all = site()
  const a = all.open("a")
  const failing = Promise.withResolvers<void>()
  a.after = () => failing.promise
  await a.leads()
  const { signal } = a.presence.lease!
  const b = all.open("b")
  await b.follows(a)
  failing.reject(new Error("no programs"))
  await a.ends()
  expect([signal.aborted, a.presence.state.error?.message]).toEqual([true, "no programs"])
  await b.leads()
})
test("an app that makes a second runtime because its first one failed leads with that", async () => {
  const a = site().open("a")
  const heard: unknown[] = []
  a.app = async (startup) => {
    const first = await a.startOne(startup)
    heard.push(a.role)
    await first.dispose()
    heard.push(a.role, a.presence.lease)
    return a.startOne(startup)
  }
  await until(() => a.runtimes[1]?.hasVolume === true, "the second one")
  await quiet()
  expect([heard, a.role]).toEqual([["leader", "starting", undefined], "leader"])
})
test.each([
  { reason: OwnerLossReason.StorageLost, code: "OWNER_LOST", says: "Reload" },
  { reason: OwnerLossReason.Fault, code: undefined, says: "lost: fault" },
])("a volume that is lost ($reason) ends the membership and says why", async (one) => {
  const a = site().open("a")
  await a.leads()
  const { signal } = a.presence.lease!
  a.runtimes[0]!.lose(one.reason)
  await a.ends()
  const error = a.presence.state.error as Error & { readonly code?: string }
  expect([error.code, signal.aborted]).toEqual([one.code, true])
  expect(error.message).toContain(one.says)
  await a.presence.leave()
  expect([a.runtimes[0]!.isGone, a.left]).toEqual([true, {}])
})
test("a volume that is lost while the app still starts ends that start too", async () => {
  const a = site().open("a")
  const going = Promise.withResolvers<void>()
  a.after = () => going.promise
  await a.leads()
  a.runtimes[0]!.lose(OwnerLossReason.StorageLost)
  await a.ends()
  expect([a.presence.state.error?.message, a.signals[0]!.aborted]).toEqual([
    expect.stringContaining("Reload"),
    true,
  ])
  going.reject(new Error("only what came of it"))
  await a.presence.leave()
  expect([a.presence.state.error?.message, a.left]).toEqual([expect.stringContaining("Reload"), {}])
})
test("a tab that loses its volume to another one while the app still starts joins again", async () => {
  const all = site()
  const a = all.open("a", { parks: true })
  const going = Promise.withResolvers<void>()
  a.after = () => going.promise
  await a.leads()
  a.hide()
  const b = all.open("b", IMPATIENT)
  await b.leads()
  a.show()
  await a.follows(b)
  going.resolve()
  await until(() => a.runtimes[0]!.isGone, "its runtime has ended")
  expect([a.role, a.starts]).toEqual(["follower", 1])
})
test("an app that ends its runtime itself ends the membership without an error", async () => {
  const all = site()
  const a = all.open("a")
  await a.leads()
  await a.runtimes[0]!.dispose()
  await a.ends()
  expect(a.presence.state).toEqual({ role: "ended" })
  await all.open("b", IMPATIENT).leads()
})
test("an app that tells no stages leads once its start has answered", async () => {
  const a = site().open("a")
  const going = Promise.withResolvers<void>()
  a.app = async ({ signal }) => {
    const runtime = await a.startOne({ signal, onStartupStage: () => {} })
    await going.promise
    return runtime
  }
  await until(() => a.runtimes[0]?.hasVolume === true, "the volume")
  expect(a.role).toBe("starting")
  going.resolve()
  await a.leads()
})
test.each<[string, boolean, PresenceState["role"]]>([
  ["is parked", false, "parked"],
  ["leads", true, "leader"],
])(
  "an app that tells no stages %s when it was hidden before its start has answered and is seen again: %p",
  async (_, isSeen, role) => {
    const a = site().open("a", { parks: true })
    const going = Promise.withResolvers<void>()
    a.app = async ({ signal }) => {
      const runtime = await a.startOne({ signal, onStartupStage: () => {} })
      await going.promise
      return runtime
    }
    await until(() => a.runtimes[0]?.hasVolume === true, "the volume")
    a.hide()
    if (isSeen) a.show()
    await quiet()
    going.resolve()
    await until(() => a.role === role, role)
    await quiet()
    const { lease } = a.presence
    expect([a.role, a.runtimes[0]!.hasVolume, lease !== undefined]).toEqual([role, isSeen, isSeen])
    a.show()
    await a.leads()
    expect(a.starts).toBe(1)
  },
)

test("leaving ends the runtime, and then the volume is free and nothing is left", async () => {
  const all = site()
  const a = all.open("a")
  await a.leads()
  const { signal } = a.presence.lease!
  const { promise, resolve } = Promise.withResolvers<void>()
  a.runtimes[0]!.slowEnd = promise
  let hasLeft = false
  const leaving = a.presence.leave().then(() => (hasLeft = true))
  expect([a.presence.state, signal.aborted]).toEqual([{ role: "ended" }, true])
  await quiet()
  expect([all.locks.held(LOCK), hasLeft]).toEqual([true, false])
  resolve()
  await leaving
  await all.locks.whenFree(LOCK)
  expect(a.left).toEqual({})
  await a.presence.leave()
  expect(a.story.at(-1)).toBe("ended")
})
describe("a runtime that could not save at its end", () => {
  const lost = new Error("not saved")
  /** What the page's error handler hears. */
  let report: Mock<typeof reportError>
  beforeEach(() => {
    report = spyOn(globalThis, "reportError").mockImplementation(() => {})
    // Another file of the same process may have counted there before.
    report.mockClear()
  })
  afterEach(() => report.mockRestore())
  const reports = (): unknown[] => report.mock.calls.flat()
  function failsAtItsEnd(runtime: PlayedRuntime): void {
    runtime.slowEnd = Promise.reject(lost)
    // It counts once it is waited for.
    runtime.slowEnd.catch(() => {})
  }

  test("is told to whoever leaves, each time, and the tab has left all the same", async () => {
    const all = site()
    const a = all.open("a")
    await a.leads()
    const { promise, reject } = Promise.withResolvers<void>()
    a.runtimes[0]!.slowEnd = promise
    const leaving = Promise.allSettled([a.presence.leave(), a.presence.leave()])
    reject(lost)
    const refused = { status: "rejected", reason: lost } as const
    expect(await leaving).toEqual([refused, refused])
    await expect(a.presence.leave()).rejects.toBe(lost)
    await quiet()
    expect([reports(), a.presence.state]).toEqual([[], { role: "ended" }])
    expect(all.channels.openChannels(a)).toBe(0)
    a.close()
  })
  test("is told so also when the app's start had not answered yet", async () => {
    const a = site().open("a")
    const { promise, resolve } = Promise.withResolvers<void>()
    a.after = () => promise
    await a.leads()
    failsAtItsEnd(a.runtimes[0]!)
    const leaving = a.presence.leave()
    resolve()
    await expect(leaving).rejects.toBe(lost)
    a.close()
  })
  test("is reported to the page when the tab ends by itself, and told again to whoever leaves then", async () => {
    const a = site().open("a")
    await a.leads()
    failsAtItsEnd(a.runtimes[0]!)
    a.runtimes[0]!.lose(OwnerLossReason.StorageLost)
    await until(() => reports().length > 0, "the report")
    expect([reports(), a.role]).toEqual([[lost], "ended"])
    await expect(a.presence.leave()).rejects.toBe(lost)
    a.close()
  })
})
test("leaving waits for a start that goes on, and tells it that nobody waits for it", async () => {
  const a = site().open("a")
  const { promise, resolve } = Promise.withResolvers<void>()
  a.before = () => promise
  await until(() => a.starts === 1, "the start")
  let hasLeft = false
  const leaving = a.presence.leave().then(() => (hasLeft = true))
  expect(a.signals[0]!.aborted).toBe(true)
  await Bun.sleep(5)
  expect(hasLeft).toBe(false)
  resolve()
  await leaving
  expect([a.runtimes.every(({ isGone }) => isGone), a.left]).toEqual([true, {}])
})
test.each(["starting", "leader", "follower", "parked"] as const)(
  "an app may leave as soon as it hears `%s`",
  async (role) => {
    const all = site()
    const first = all.open("first")
    if (role === "follower") await first.leads()
    else await first.presence.leave()
    const a = all.open("a", { parks: true })
    const heard: string[] = []
    let leaving: Promise<void> | undefined
    a.presence.onChange = (state) => {
      heard.push(state.role)
      if (state.role === role) leaving = a.presence.leave()
    }
    if (role === "parked") {
      await a.leads()
      a.hide()
    }
    await until(() => leaving !== undefined, role)
    await leaving
    await quiet()
    expect(heard.slice(heard.indexOf(role))).toEqual([role, "ended"])
    expect(a.left).toEqual({})
  },
)
test("a tab that leaves before it knows whether anybody leads starts nothing", async () => {
  const a = site().open("a")
  await a.presence.leave()
  await quiet()
  expect([a.story, a.starts, a.left]).toEqual([["ended"], 0, {}])
})
test("an app may leave when it hears that its start is given up for another tab's", async () => {
  const all = site()
  const a = all.open("a")
  const leaving = Promise.withResolvers<void>()
  a.app = ({ signal }) =>
    new Promise((_, reject) => {
      signal.addEventListener("abort", () => {
        leaving.resolve(a.presence.leave())
        reject(signal.reason)
      })
    })
  await until(() => a.starts === 1, "the start")
  await all.open("b").leads()
  await leaving.promise
  await quiet()
  expect([a.story, a.left]).toEqual([["starting", "ended"], {}])
})
test("a tab can join again after it has left", async () => {
  const all = site()
  const a = all.open("a")
  await a.leads()
  await a.presence.leave()
  await all.open("a again").leads()
})

test("after a clear a new tab follows nobody whose lock it can't see, and leads at once", async () => {
  const all = site()
  const old = all.open("old")
  await old.leads()
  all.clear()
  const next = all.open("next")
  await next.leads()
  await quiet()
  expect([old.role, next.role, next.starts]).toEqual(["leader", "leader", 1])
})
test("an old tab that followed starts by itself after a clear, and says what its page can't do", async () => {
  const all = site()
  const old = all.open("old")
  await old.leads()
  const other = all.open("other")
  await other.follows(old)
  const gone = new Error("this page has to be loaded again")
  other.before = () => Promise.reject(gone)
  all.clear()
  const next = all.open("next")
  await next.leads()
  old.runtimes[0]!.lose(OwnerLossReason.StorageLost)
  await Promise.all([old.ends(), other.ends()])
  expect(other.presence.state.error).toBe(gone)
  expect([next.role, next.starts]).toEqual(["leader", 1])
})

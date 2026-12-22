import { expect, test } from "bun:test"
import type { Actor } from "../actor.ts"
import { Browser, Engine, type BrowserOptions } from "../browser/browser.ts"
import { StepFate, StorageCall, type StorageStep } from "../browser/storage.ts"
import { TICKS_PER_MS, type Tick } from "../events.ts"
import { Verdict } from "../trace.ts"
import type { World } from "../world.ts"
import { simulate, testProgram } from "./simulate.ts"
import type * as siteProgram from "./programs/site.ts"

type Site = typeof siteProgram
type SiteActor = Actor<Site>
const program = await testProgram<Site>("site")
const DELAYS = [0, 30, 400]
const LOCK = "lock"
const FILE = "disk/meta"

function pause(world: World, delay: Tick): Promise<void> {
  return new Promise((resolve) => {
    world.schedule("pause", delay, resolve)
  })
}

/** Longer than anything takes that is under way. */
const settled = (world: World) => pause(world, 100 * TICKS_PER_MS)

const hold = (world: World, actor: SiteActor, options?: LockOptions) =>
  world.call(actor, "hold", (site) => site.hold(LOCK, options))
const holders = (world: World, actor: SiteActor) =>
  world.call(actor, "holders", (site) => site.holders(LOCK))
const openFile = (world: World, actor: SiteActor) =>
  world.call(actor, "open", (site) => site.openFile(FILE))

/** Run `scenario` in a browser, from several seeds. */
async function inBrowser(
  scenario: (world: World, browser: Browser) => Promise<void>,
  options?: BrowserOptions,
): Promise<void> {
  for (const seed of [1n, 2n, 3n, 4n, 5n]) {
    const { verdict, violation } = await simulate(
      (world) => scenario(world, new Browser(world, options)),
      { seed, delays: DELAYS },
    )
    expect(violation).toBeUndefined()
    expect(verdict).toBe(Verdict.PASSED)
  }
}

/** A page's Worker, and the object the page holds it by. */
async function startWorker(world: World, browser: Browser, page: SiteActor, id: string) {
  let actor: SiteActor | undefined
  const worker = await world.call(page, "start", () =>
    browser.startWorker(page as Actor, id, program, (site, scope) => {
      actor = world.running as SiteActor
      site.serve(scope as unknown as MessagePort)
    }),
  )
  await world.call(page, "talk", (site) => site.talkTo(worker as unknown as Worker))
  await settled(world)
  return { worker, actor: actor! }
}

test("each client asks for locks under its own name, and one that dies gives them up later", async () => {
  await inBrowser(async (world, browser) => {
    const [first, second] = ["first", "second"].map((id) => browser.openPage(id, program))
    expect(await hold(world, first!)).toBe(true)
    expect(await hold(world, second!, { ifAvailable: true })).toBe(false)
    expect(await holders(world, second!)).toEqual(["first#1"])
    const waiting = hold(world, second!)
    await settled(world)
    browser.kill(first as Actor)
    // Nobody has noticed yet.
    expect(browser.origin.locks.holder(LOCK)).toBe("first#1")
    expect(await waiting).toBe(true)
    expect(await holders(world, second!)).toEqual(["second#1"])
  })
})

test("a lock goes to whoever asked first, also when the other heard of it", async () => {
  await inBrowser(async (world, browser) => {
    const [first, second] = ["first", "second"].map((id) => browser.openPage(id, program))
    await world.call(first!, "ask", (site) => void site.hold(LOCK))
    expect(await hold(world, second!, { ifAvailable: true })).toBe(false)
  })
})

test("another script can take a client's locks for good", async () => {
  await inBrowser(async (world, browser) => {
    const [first, second] = ["first", "second"].map((id) => browser.openPage(id, program))
    await hold(world, first!)
    expect(await world.call(second!, "rob", () => browser.stealLocks(first as Actor, LOCK))).toBe(
      true,
    )
    await settled(world)
    expect(await world.call(first!, "seen", (site) => site.seen)).toContain(
      `${LOCK} lost: AbortError`,
    )
    browser.kill(first as Actor)
    await settled(world)
    expect(await hold(world, second!, { ifAvailable: true })).toBe(false)
  })
})

test("a lock can look taken while its holder lets it go", async () => {
  let refusals = 0
  let grants = 0
  await inBrowser(async (world, browser) => {
    const [first, second] = ["first", "second"].map((id) => browser.openPage(id, program))
    await hold(world, first!)
    const released = world.call(first!, "release", (site) => site.release(LOCK))
    const taken = await hold(world, second!, { ifAvailable: true })
    await released
    if (taken) grants += 1
    else refusals += 1
    await settled(world)
    expect(browser.origin.locks.held(LOCK)).toBe(taken)
  })
  expect(refusals).toBeGreaterThan(0)
  expect(grants).toBeGreaterThan(0)
})

test("a file stays held after its client is gone, until the browser frees it", async () => {
  const LAG = 5_000 * TICKS_PER_MS
  await inBrowser(
    async (world, browser) => {
      const first = browser.openPage("first", program)
      const second = browser.openPage("second", program)
      expect(await openFile(world, first)).toBe("opened")
      expect(await openFile(world, second)).toBe("NoModificationAllowedError")
      browser.kill(first as Actor)
      await settled(world)
      expect(await openFile(world, second)).toBe("NoModificationAllowedError")
      await pause(world, LAG)
      expect(await openFile(world, second)).toBe("opened")
    },
    { unlockDelay: () => LAG },
  )
})

test("a file whose open outlives its client is freed as well", async () => {
  let orphans = 0
  await inBrowser(async (world) => {
    let first: SiteActor | undefined
    const browser: Browser = new Browser(world, {
      storage: {
        // The open is on its way to the browser.
        asked: ({ client, call }) => {
          if (call !== StorageCall.OPEN || client !== first?.name) return
          world.schedule("crash", world.transit(), () => browser.kill(first as Actor))
        },
      },
    })
    first = browser.openPage("first", program)
    const outcome = await openFile(world, first).catch((error: Error) => error.name)
    if (outcome === "ActorKilledError") orphans += 1
    await settled(world)
    const second = browser.openPage("second", program)
    expect(await openFile(world, second)).toBe("opened")
  })
  expect(orphans).toBeGreaterThan(0)
})

test("WebKit names a held file its own way", async () => {
  await inBrowser(
    async (world, browser) => {
      const [first, second] = ["first", "second"].map((id) => browser.openPage(id, program))
      await openFile(world, first!)
      expect(await openFile(world, second!)).toBe("InvalidStateError")
    },
    { engine: Engine.WEBKIT },
  )
})

test("a client that dies inside a write leaves part of it, and does nothing more", async () => {
  const watch = {
    fate: ({ call }: StorageStep) =>
      call === StorageCall.WRITE ? ({ kind: StepFate.DIE, kept: 3 } as const) : undefined,
  }
  await inBrowser(
    async (world, browser) => {
      const writer = browser.openPage("writer", program)
      await openFile(world, writer)
      const writing = world.call(writer, "write", (site) => site.writeTwice("whole"))
      expect(await writing.catch((error: Error) => error.name)).toBe("ActorKilledError")
      expect(writer.program.seen).toEqual(["ActorKilledError", "ActorKilledError"])
      const reader = browser.openPage("reader", program)
      expect(await world.call(reader, "read", (site) => site.readFile(FILE))).toBe("who")
      await settled(world)
      expect(browser.holding(writer as Actor)).toBe(false)
    },
    { storage: watch },
  )
})

test("a step can fail without changing anything", async () => {
  const error = new DOMException("no room", "QuotaExceededError")
  const watch = {
    fate: ({ call, creates }: StorageStep) =>
      call === StorageCall.FILE && creates ? ({ kind: StepFate.FAIL, error } as const) : undefined,
  }
  await inBrowser(
    async (world, browser) => {
      const page = browser.openPage("page", program)
      expect(await openFile(world, page)).toBe("QuotaExceededError")
      expect(browser.origin.opfs.peekDirectory("disk")!.hasFile("meta")).toBe(false)
      expect(await world.call(page, "list", (site) => site.list())).toEqual(["disk"])
      expect(await world.call(page, "compare", (site) => site.sameRoot())).toBe(true)
    },
    { storage: watch },
  )
})

test("a terminated Worker is heard no more, and lets go", async () => {
  await inBrowser(async (world, browser) => {
    const page = browser.openPage("page", program)
    const { worker, actor } = await startWorker(world, browser, page, "worker")
    expect(page.program.seen).toEqual(["heard hello"])
    await hold(world, actor)
    await world.call(page, "terminate", () => {
      worker.postMessage("too late")
      worker.terminate()
    })
    await settled(world)
    expect(actor.alive).toBe(false)
    expect(page.program.seen).toEqual(["heard hello"])
    expect(browser.holding(actor as Actor)).toBe(false)
  })
})

test("a terminated Worker does nothing more, but keeps its lock until its thread is gone", async () => {
  const LAG = 5_000 * TICKS_PER_MS
  await inBrowser(
    async (world, browser) => {
      const page = browser.openPage("page", program)
      const { worker, actor } = await startWorker(world, browser, page, "worker")
      await hold(world, actor)
      await world.call(page, "terminate", () => worker.terminate())
      await settled(world)
      const asked = world.call(actor, "hold", (site) => site.hold("another"))
      browser.freeze(page as Actor)
      browser.thaw(page as Actor)
      await settled(world)
      expect(browser.origin.locks.holder(LOCK)).toBe("worker#1")
      expect(await asked.catch((error: Error) => error.name)).toBe("ActorKilledError")
      expect(browser.origin.locks.held("another")).toBe(false)
      await settled(world)
      expect(browser.origin.locks.held(LOCK)).toBe(false)
    },
    { stopDelay: () => LAG },
  )
})

test("a page takes its Workers with it", async () => {
  await inBrowser(async (world, browser) => {
    const page = browser.openPage("page", program)
    const { actor } = await startWorker(world, browser, page, "worker")
    await hold(world, actor)
    browser.kill(page as Actor)
    expect(actor.alive).toBe(true)
    await settled(world)
    expect(actor.alive).toBe(false)
    expect(browser.origin.locks.held(LOCK)).toBe(false)
  })
})

test("a Worker's code can still run for a moment after its page is gone", async () => {
  let ran = 0
  await inBrowser(async (world, browser) => {
    const page = browser.openPage("page", program)
    const { actor } = await startWorker(world, browser, page, "worker")
    browser.kill(page as Actor)
    const late = world.call(actor, "late", () => ran++)
    late.catch(() => {})
    await settled(world)
    expect(actor.alive).toBe(false)
  })
  expect(ran).toBeGreaterThan(0)
})

test("a frozen page does nothing, and WebKit takes its locks but not its Worker's", async () => {
  for (const engine of Object.values(Engine)) {
    await inBrowser(
      async (world, browser) => {
        const page = browser.openPage("page", program)
        const { actor } = await startWorker(world, browser, page, "worker")
        await world.call(actor, "hold", (site) => site.hold("worker lock"))
        await hold(world, page)
        browser.freeze(page as Actor)
        await settled(world)
        const { locks } = browser.origin
        const taken = engine === Engine.WEBKIT
        expect([locks.held(LOCK), locks.held("worker lock")]).toEqual([!taken, true])
        expect(page.program.seen).not.toContain("lock lost: AbortError")
        browser.thaw(page as Actor)
        await settled(world)
        expect(page.program.seen.includes("lock lost: AbortError")).toBe(taken)
      },
      { engine },
    )
  }
})

test("a page hears of the user, of other pages and of what they stored", async () => {
  await inBrowser(async (world, browser) => {
    const page = browser.openPage("page", program)
    const other = browser.openPage("other", program)
    await world.call(page, "listen", (site) => {
      site.watchPage()
      site.listenTo("news")
    })
    await world.call(other, "broadcast", (site) => site.broadcast("news", "hello"))
    await settled(world)
    browser.tellPage(page as Actor, (shown) => shown.setVisibility("hidden"))
    browser.tellPage(page as Actor, (shown) => shown.stash())
    await settled(world)
    expect(page.program.seen).toEqual(["news: hello", "hidden", "stashed"])
    await world.call(page, "remember", (site) => site.remember("kept"))
    expect(await world.call(other, "recall", (site) => site.recall())).toBe("kept")
  })
})

test("messages of one page arrive in order, and those of two pages in any order", async () => {
  const overtakes: boolean[] = []
  await inBrowser(async (world, browser) => {
    const [first, second, listener] = ["first", "second", "listener"].map((id) =>
      browser.openPage(id, program),
    )
    const posted: string[] = []
    const say = (page: SiteActor, text: string) =>
      world.call(page, "broadcast", (site) => {
        posted.push(`news: ${text}`)
        site.broadcast("news", text)
      })
    await world.call(listener!, "listen", (site) => site.listenTo("news"))
    await Promise.all([say(first!, "1"), say(first!, "2"), say(second!, "other")])
    // A message on its way arrives although its sender is gone.
    browser.kill(second as Actor)
    await settled(world)
    const { seen } = listener!.program
    expect(seen.toSorted()).toEqual(posted.toSorted())
    expect(seen.filter((news) => news !== "news: other")).toEqual(["news: 1", "news: 2"])
    overtakes.push(seen.join() !== posted.join())
  })
  expect(overtakes).toContain(true)
})

test("clearing a site's data leaves old pages their locks, and in Chromium splits them from new ones", async () => {
  for (const engine of Object.values(Engine)) {
    await inBrowser(
      async (world, browser) => {
        const old = browser.openPage("old", program)
        const idle = browser.openPage("idle", program)
        await hold(world, old)
        await openFile(world, old)
        browser.clearSiteData()
        const fresh = browser.openPage("fresh", program)
        const splits = engine === Engine.CHROMIUM
        expect(await hold(world, fresh, { ifAvailable: true })).toBe(splits)
        expect(await holders(world, old)).toEqual(["old#1"])
        // It was open before the clear, and never used a lock until now.
        expect(await holders(world, idle)).toEqual([splits ? "fresh#1" : "old#1"])
        // The old page's handle is on a file that no path reaches any more.
        expect(await openFile(world, fresh)).toBe("opened")
      },
      { engine },
    )
  }
})

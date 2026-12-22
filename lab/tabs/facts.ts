/**
 * What the browsers do when a workspace is open in two tabs. Usage: bun facts.ts ENGINE [PART...]
 * Prints one line of JSON per fact.
 */
import type { Page } from "playwright"
import { type Engine, ISOLATED, NETWORK_PROCESS, openTabs, PAGE_PROCESS } from "./browser.ts"

const [engine = "chromium", ...parts] = process.argv.slice(2) as [Engine?, ...string[]]
const HERE = import.meta.dir
const files: Readonly<Record<string, string>> = { "/": "facts.html", "/facts-worker.js": "facts-worker.js", "/facts-shared.js": "facts-shared.js" }
const tabs = await openTabs(engine, (_, path) => {
  if (path === "/clear") return new Response("cleared", { headers: { ...ISOLATED, "Clear-Site-Data": '"storage"' } })
  const name = files[path]
  return name ? new Response(Bun.file(`${HERE}/${name}`), { headers: { ...ISOLATED, "cache-control": "no-store" } }) : new Response("", { status: 404 })
})
const say = (fact: string, value: unknown): void => console.log(JSON.stringify({ engine, version: tabs.version, fact, value }))
const js = <T>(page: Page, code: string): Promise<T> => page.evaluate(code) as Promise<T>
const wants = (part: string): boolean => parts.length === 0 || parts.includes(part)
const CLOSES = 6
const LET_GO_LIMIT_MS = 8000

const all: Record<string, () => Promise<void>> = {
  /** Can the kernel live in a SharedWorker, and does shared memory reach another tab? */
  async shared() {
    const page = await tabs.tab()
    say("SharedWorker", await js(page, `new Promise((done) => {
      const seen = {}
      const w = new SharedWorker("/facts-shared.js")
      w.onerror = (e) => (seen.error = e.message || "error")
      w.port.onmessage = ({ data }) => Object.assign(seen, data)
      try { w.port.postMessage({ memory: new SharedArrayBuffer(8) }) } catch (e) { seen.send = e.name + ": " + e.message }
      setTimeout(() => done(seen), 2000)
    })`))
    const other = await tabs.tab()
    await js(other, `globalThis.memory = new Promise((r) => { const c = new BroadcastChannel("memory"); c.onmessage = ({ data }) => r(Object.prototype.toString.call(data)); c.onmessageerror = () => r("messageerror"); setTimeout(() => r("nothing came"), 2000) }), 0`)
    say("shared memory to another tab", [await js(page, `settle(() => new BroadcastChannel("memory").postMessage(new SharedArrayBuffer(8)))`), await js(other, "memory")])
    // A window that the first tab opened itself.
    say("shared memory to a window that this tab opened", await js(page, `new Promise((done) => {
      const w = open("/", "", "popup")
      if (!w) return done("no window")
      const look = setInterval(() => {
        if (w.document.readyState !== "complete" || !w.crossOriginIsolated) return
        clearInterval(look)
        const m = new Int32Array(new SharedArrayBuffer(4))
        w.addEventListener("message", ({ data }) => { new Int32Array(data)[0] = 7; done(m[0] === 7 ? "same memory" : "a copy"); w.close() })
        w.addEventListener("messageerror", () => { done("messageerror"); w.close() })
        try { w.postMessage(m.buffer, "*") } catch (e) { done(e.name) ; w.close() }
      }, 20)
      setTimeout(() => done("nothing came"), 3000)
    })`))
    await page.close()
    await other.close()
  },
  /** Whether two tabs can have one file open at once, if both ask for it. */
  async modes() {
    const [page, other] = [await tabs.tab(), await tabs.tab()]
    for (const mode of ["readwrite", "readwrite-unsafe", "read-only"]) {
      const args = `{ name: "shared-${mode}", mode: "${mode}" }`
      say(`two tabs open one file as ${mode}`, [await js(page, `run("share", ${args})`), await js(other, `run("share", ${args})`)])
    }
    await page.close()
    await other.close()
  },
  /** The price of asking another tab, which would be the price of a file call there. */
  async trips() {
    const [asks, answers] = [await tabs.tab(), await tabs.tab()]
    await js(answers, "globalThis.echo = true, 0")
    say("round trip to another tab, 64 bytes", await js(asks, "roundTrips(1000, 64)"))
    say("round trip to another tab, 64 KiB", await js(asks, "roundTrips(300, 65536)"))
    await asks.close()
    await answers.close()
  },
  /** What a Worker hears from the browser's storage while WebKit's network process ends and starts again. */
  async question() {
    if (engine !== "webkit") return
    for (let i = 0; i < 3; i++) {
      const page = await tabs.tab()
      await js(page, `hold("question-${i}")`)
      const said = js<{ what: string }[]>(page, `run("question", { ms: 4000, limit: 1000 })`)
      await Bun.sleep(500)
      const at = Date.now()
      for (const pid of await tabs.processes(NETWORK_PROCESS)) process.kill(pid, "SIGKILL")
      say(`the network process ended ${Date.now() - at} ms ago, about 500 ms after the start`, "")
      for (const row of await said) say(`round ${i}, ${row.what}`, { ...row, what: undefined })
      await page.close()
    }
  },
  /** The disk Worker of a page that is left has to finish while that page waits without returning to its event loop. */
  async beside() {
    const page = await tabs.tab()
    await js(page, `hold("beside")`)
    for (const what of ["flush", "ask for the root", "ask for the root and compare it", "take a lock", "close and open the file"]) {
      const ms: number[] = []
      for (let i = 0; i < 5; i++) ms.push(await js(page, `beside("${what}", 300)`))
      say(`the page is busy for 300 ms, its Worker: ${what}, ms`, ms.join(" "))
    }
    await page.close()
  },
  /** A file that another tab has open, and how soon it is free once that tab is closed or killed. */
  async contention() {
    const next = await tabs.tab()
    const rows = new Map<string, string[]>()
    // Awake, asleep with breaks as the disk Worker, and asleep until somebody wakes it.
    const naps = [undefined, 100, 0]
    for (let i = 0; i < CLOSES * naps.length * 2; i++) {
      const way = i % 2 === 0 ? "close" : "kill"
      const nap = naps[(i >> 1) % naps.length]
      const label = `${way}, ${nap === undefined ? "awake" : nap === 0 ? "asleep for good" : `naps of ${nap} ms`}`
      const before = await tabs.processes(PAGE_PROCESS[engine])
      const first = await tabs.tab()
      const own = (await tabs.processes(PAGE_PROCESS[engine])).filter((pid) => !before.includes(pid))
      await js(first, `hold("busy-${i}")`)
      if (nap !== undefined) await js(first, `fallAsleep(${nap})`)
      if (i === 0) say("opening a file that another tab has open", await js(next, `run("contend", { name: "busy-0", count: 100 })`))
      const taken = js<{ lockAt: number; openAt: number }>(next, `run("take", { name: "busy-${i}" })`)
      await Bun.sleep(150)
      const at = Date.now()
      if (way === "kill") for (const pid of own) process.kill(pid, "SIGKILL")
      if (way === "close" || own.length === 0) void first.close()
      const got = await Promise.race([taken, Bun.sleep(LET_GO_LIMIT_MS)])
      const text = got ? `${got.lockAt - at}/${got.openAt - at}` : `>${LET_GO_LIMIT_MS}`
      const kept = own.length === 0 && way === "kill" ? "kill, no process of its own" : label
      rows.set(kept, (rows.get(kept) ?? []).concat(text))
      if (way === "kill") await Promise.race([first.close().catch(() => undefined), Bun.sleep(500)])
      if (!got) break
    }
    for (const [way, list] of rows) say(`after ${way}, ms until lock / file`, list.join(" "))
    await next.close()
  },
  /** Which signs an open tab gets when the site's data is cleared. */
  async clear() {
    for (const way of engine === "chromium" ? ["header", "developer tools"] : ["header"]) {
      const old = await tabs.tab()
      const openMs = await js(old, `watch("w-${way}")`)
      await js(old, `hold("old")`)
      await js(old, `run("watch", { name: "w-${way}" })`)
      const at = Date.now()
      const clearer = await tabs.context.newPage()
      if (way === "header") await clearer.goto(`${tabs.origin}clear`)
      else {
        const cdp = await tabs.context.newCDPSession(clearer)
        await cdp.send("Storage.clearDataForOrigin", { origin: tabs.origin.slice(0, -1), storageTypes: "all" })
      }
      const doneMs = Date.now() - at
      await Bun.sleep(500)
      const since = (list: [string, number][]): string[] => list.map(([what, when]) => `${what} after ${when - at} ms`)
      say(`clear by ${way}`, {
        dbOpenMs: openMs, clearMs: doneMs,
        page: since(await js(old, "events")), worker: since(await js(old, `run("events")`)),
        database: await js(old, `look("w-${way}")`), rootSame: await js(old, "rootSame()"),
        write: await js(old, `run("write")`),
      })
      await clearer.close()
      await old.close()
    }
  },
  /** Chromium's developer tools can also delete the files alone. */
  async filesOnly() {
    if (engine !== "chromium") return
    const old = await tabs.tab()
    await js(old, `watch("files-only")`)
    await js(old, `hold("files-only")`)
    const cdp = await tabs.context.newCDPSession(old)
    await cdp.send("Storage.clearDataForOrigin", { origin: tabs.origin.slice(0, -1), storageTypes: "file_systems" })
    await Bun.sleep(300)
    const compared = await js(old, `(async () => { const from = performance.now(); const said = await rootSame(); return { said, ms: performance.now() - from } })()`)
    say("only the files cleared", { events: await js(old, "events"), database: await js(old, `look("files-only")`), rootSame: compared, write: await js(old, `run("write")`) })
    await old.close()
  },
  /** WebKit only: its network process goes away under an open tab. */
  async network() {
    if (engine !== "webkit") return
    const page = await tabs.tab()
    await js(page, `watch("net")`)
    await js(page, `hold("net")`)
    await js(page, `run("watch", { name: "net" })`)
    await js(page, `globalThis.own = new MessageChannel(), own.port1.onmessage = () => (globalThis.heard = (globalThis.heard ?? 0) + 1), 0`)
    const pids = await tabs.processes(NETWORK_PROCESS)
    if (pids.length !== 1) throw new Error(`one network process expected, not ${pids}`)
    const at = Date.now()
    process.kill(pids[0]!, "SIGKILL")
    await Bun.sleep(1000)
    await js(page, "own.port2.postMessage(1)")
    await Bun.sleep(300)
    const since = (list: [string, number][]): string[] => list.map(([what, when]) => `${what} after ${when - at} ms`)
    say("network process killed", {
      page: since(await js(page, "events")), worker: since(await js(page, `run("events")`)),
      portWithinPage: (await js(page, "globalThis.heard ?? 0")) === 1 ? "works" : "silent",
      database: await js(page, `look("net")`), rootSame: await js(page, "rootSame()"),
      file: await js(page, `run("back", { name: "net" })`),
      locks: await js(page, `navigator.locks.query().then(({ held }) => held.map((l) => l.name).join())`),
    })
    await page.close()
  },
  /** WebKit only: the same while the Worker sleeps, so that no event reaches it. Can two tabs write one file? */
  async asleep() {
    if (engine !== "webkit") return
    for (let round = 0; round < 3; round++) {
      const [page, other] = [await tabs.tab(), await tabs.tab()]
      const name = `asleep-${round}`
      await js(page, `watch("${name}")`)
      await js(page, `hold("${name}")`)
      await js(page, "fallAsleep(100)")
      const [pid] = await tabs.processes(NETWORK_PROCESS)
      const at = Date.now()
      process.kill(pid!, "SIGKILL")
      const opened = await js(other, `(async () => { for (;;) { const said = await run("peek", { name: "${name}" }); if (said.includes("opened")) return { said, at: Date.now() } ; await later(1) } })()`) as { said: string; at: number }
      const wrote = await js(page, "order(1)")
      say("network process killed under a sleeping Worker", {
        otherTabOpensAfterMs: opened.at - at, sleeperWrites: wrote, sleeperGrowsFile: await js(page, "order(3)"), otherTabThenReads: await js(other, `run("read")`),
        otherTabWrites: await js(other, `run("write")`),
        event: (await js<[string, number][]>(page, "events")).map(([what, when]) => `${what} after ${when - at} ms`),
        lock: await js(other, `navigator.locks.request("file:${name}", { ifAvailable: true }, (l) => (l ? "free" : "still with the first tab"))`),
      })
      await page.close()
      await other.close()
    }
  },
  /** Does a new tab keep its first files, when the old tab lets go as soon as it hears of the clear? */
  async newcomer() {
    for (const way of ["at the event", "after the new tab wrote", "at the event, handle closed by the Worker"]) {
      const kept: string[] = []
      for (let round = 0; round < 6; round++) {
        const old = await tabs.tab()
        const id = `${way.length}-${round}`
        await js(old, `watch("n-${id}")`)
        await js(old, `hold("old-${id}")`)
        await js(old, "fallAsleep(100)")
        const letGo = way.includes("handle") ? `order(2).then(() => run("shut"))` : `(order(2), worker.terminate())`
        if (way.startsWith("at")) await js(old, `(db.onclose = () => { globalThis.heard = Date.now(); void ${letGo} }), 0`)
        const fresh = await tabs.context.newPage()
        const at = Date.now()
        await fresh.goto(`${tabs.origin}clear`)
        await fresh.goto(tabs.origin)
        await js(fresh, `run("found", { name: "new-${id}" })`)
        const wroteMs = Date.now() - at
        if (!way.startsWith("at")) await js(old, letGo).catch(() => undefined)
        await Bun.sleep(700)
        const looked = await js(fresh, `run("exists", { name: "new-${id}" })`)
        const heard = await js<number | undefined>(old, "globalThis.heard")
        await old.close()
        await Bun.sleep(300)
        kept.push(`${looked} / ${await js(fresh, `run("exists", { name: "new-${id}" })`)} (heard ${heard === undefined ? "-" : heard - at}, wrote ${wroteMs})`)
        await fresh.close()
      }
      say(`old tab lets go ${way}: the new tab's file, before / after the old tab closes`, kept)
    }
  },
}
let failed = 0
try {
  for (const [part, work] of Object.entries(all)) {
    if (!wants(part)) continue
    try {
      await work()
    } catch (error) {
      failed++
      say(`${part} FAILED`, String((error as Error).stack ?? error).slice(0, 600))
    }
  }
} finally {
  await tabs.close()
}
process.exit(failed)

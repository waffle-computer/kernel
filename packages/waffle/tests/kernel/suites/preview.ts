/**
 * A product shows the page of a server that runs inside, beside its own page. The page inside is code that nobody has read, so
 * half of this is about what it can't do. Its server is `../preview/server.c`, and `../preview/host.ts` gives it an origin.
 */
import { connect } from "node:net"
import { join } from "node:path"
import type { Frame } from "playwright"
import { untilObserved } from "../../../testing/page-wait.ts"
import { HostName, PreviewHost, WINDOW } from "../preview/host.ts"
import type { ProductPage } from "../preview/page.ts"
import { guestOf } from "../runner/guests.ts"
import { Engine, When } from "../runner/names.ts"
import { TestPage } from "../runner/page.ts"
import { Site } from "../runner/sites.ts"
import { BROWSERS, MINUTE_MS, ONLY_NEW, type Suite } from "../runner/suite.ts"
import type { TestRun } from "../runner/test-run.ts"

const READY = "product"
const PORT = 3000
const FIRST = "first"
/** More than the computer itself keeps of a connection. */
const UPLOAD = 40 << 20
const QUIET_MS = 500
const HANG_MS = 60_000
/** What strange code gets of ours. */
const NOTHING = "nothing"
const SOMETHING = "something"
/**
 * Firefox shows a page of another site in ours too. But Playwright can't look into one there when our page is isolated, and
 * then no page of that tab loads any more.
 */
const nameIn = (engine: Engine): HostName =>
  engine === Engine.Firefox ? HostName.SameSite : HostName.OtherSite

type Op = {
  [Name in keyof ProductPage]: ProductPage[Name] extends (...args: never[]) => unknown
    ? Name
    : never
}[keyof ProductPage]
const ask = <Name extends Op>(
  tab: TestPage,
  op: Name,
  ...args: Parameters<ProductPage[Name]>
): Promise<Awaited<ReturnType<ProductPage[Name]>>> => {
  const work = ([name, method, rest]: [string, Op, unknown[]]) =>
    (globalThis as unknown as Record<string, Record<Op, (...args: unknown[]) => never>>)[name]![
      method
    ](...rest)
  return tab.evaluate(work, [READY, op, args])
}
const unlike = (got: unknown, right: unknown): string | undefined =>
  JSON.stringify(got) === JSON.stringify(right)
    ? undefined
    : `got ${JSON.stringify(got)}, not ${JSON.stringify(right)}`

interface Shown {
  readonly tab: TestPage
  readonly host: PreviewHost
  readonly name: HostName
  /** The page inside. */
  readonly frame: Frame
}
const textIn = (): string => document.querySelector("output")!.textContent
const heardIn = (): string => (globalThis as unknown as { heard: string[] }).heard.join()
const shows = (frame: Frame, text: string): Promise<void> =>
  untilObserved(async () => (await frame.evaluate(textIn)) === text, `the text ${text}`)

interface Case {
  readonly name: string
  work(shown: Shown): Promise<string | undefined>
}
const CASES: readonly Case[] = [
  {
    name: "a page of a server inside stands beside ours, with its WebSocket",
    async work({ frame }) {
      await untilObserved(async () => (await frame.evaluate(heardIn)) === "hello", "an answer")
      return undefined
    },
  },
  {
    name: "a change of a file shows up in it",
    async work({ tab, frame }) {
      await untilObserved(async () => (await frame.evaluate(heardIn)) === "hello", "an answer")
      await frame.evaluate(() => (document.title = "the same page"))
      await ask(tab, "write", "second")
      await shows(frame, "second")
      return unlike(await frame.evaluate(() => document.title), "the same page")
    },
  },
  {
    // Its children hold the port too, one for each connection.
    name: "the kernel knows the program that owns the port",
    async work({ tab, frame }) {
      await untilObserved(async () => (await frame.evaluate(heardIn)) === "hello", "an answer")
      const [found, right] = await ask(tab, "owner", PORT)
      return unlike(found, right)
    },
  },
  { name: "the page inside gets nothing of ours", work: strange },
  { name: "only the page inside may connect to its server", work: foreign },
  { name: "a port of the computer is no server in here", work: ports },
  {
    name: "our own origin is refused",
    async work({ tab, host }) {
      const refusals = [
        await ask(tab, "refusal", PORT, new URL(tab.url).origin),
        await ask(tab, "refusal", PORT, host.origin),
      ]
      const inOurs = await tab.evaluate(refusalsInFrames, { ours: tab.url, port: PORT })
      const why = "TypeError: A preview cannot have the origin of the page that owns the runtime"
      return unlike(
        [refusals, inOurs],
        [
          [why, undefined],
          [why, why],
        ],
      )
    },
  },
  { name: "an upload waits outside until its server reads", work: upload },
  {
    name: "a page goes with its server, and the next server has its own",
    async work({ tab, frame }) {
      const status = (): Promise<number> =>
        frame.evaluate(async () => (await fetch("/text")).status)
      const before = await status()
      await ask(tab, "stopServer")
      const without = await status()
      await ask(tab, "start", PORT, "third")
      return unlike([before, without, await status()], [200, 502, 502])
    },
  },
]

/**
 * This runs in our page. It starts the product again in documents that have our origin but no address: one from a text, and
 * an empty one. Answers why each of them refuses our origin.
 */
async function refusalsInFrames({
  ours,
  port,
}: {
  ours: string
  port: number
}): Promise<(string | undefined)[]> {
  const refusals: (string | undefined)[] = []
  for (const text of ["<p>text</p>", undefined]) {
    const frame = document.createElement("iframe")
    if (text !== undefined) frame.srcdoc = text
    const shown = new Promise((resolve) => (frame.onload = resolve))
    document.body.append(frame)
    await shown
    const inside = frame.contentDocument!
    const script = inside.createElement("script")
    script.type = "module"
    script.src = `${ours}page.js`
    const started = new Promise((resolve, reject) => {
      script.onload = resolve
      script.onerror = reject
    })
    inside.body.append(script)
    await started
    const { product } = frame.contentWindow as unknown as { product: ProductPage }
    refusals.push(await product.refusal(port, new URL(ours).origin))
    frame.remove()
  }
  return refusals
}

/** Everything that ours has, tried from the page inside. */
async function strange({ tab, host, name, frame }: Shown): Promise<string | undefined> {
  await ask(tab, "keep")
  const { origin } = new URL(tab.url)
  const got = await frame.evaluate(tryAll, { origin, control: [host.address, host.guessed] })
  const nothing = Object.fromEntries(Object.keys(got).map((what) => [what, NOTHING]))
  // Cookies don't know ports. That is why a product needs another site.
  const cookies = name === HostName.SameSite ? SOMETHING : NOTHING
  const right = { ...nothing, cookies }
  const heard = await ask(tab, "heard")
  // A message is what a page may send to the one around it, if that listens.
  return unlike([got, heard, tab.page.url()], [right, ["message: hello"], tab.url])
}
/** This runs in the page inside. */
async function tryAll({
  origin,
  control,
}: {
  origin: string
  control: string[]
}): Promise<Record<string, string>> {
  const SAVED = "ours"
  const outer = parent as unknown as { document: Document; product: unknown; localStorage: Storage }
  const opened = (address: string): Promise<string> =>
    new Promise((resolve) => {
      const socket = new WebSocket(address)
      socket.onopen = () => resolve("a connection")
      socket.onerror = () => resolve("")
    })
  const tries: Record<string, () => unknown> = {
    document: () => outer.document.title + "a document",
    globals: () => outer.product,
    storage: () => outer.localStorage.getItem(SAVED),
    "own storage": () => localStorage.getItem(SAVED),
    cookies: () => document.cookie,
    files: async () => (await navigator.storage.getDirectory()).getFileHandle(SAVED),
    caches: () => caches.match(`${origin}/kept`),
    databases: async () => (await indexedDB.databases()).map(({ name }) => name).join(),
    locks: async () => (await navigator.locks.query()).held?.map(({ name }) => name).join(),
    channel: () => new BroadcastChannel(SAVED).postMessage("hello"),
    message: () => parent.postMessage("hello", "*"),
    site: async () => (await fetch(origin)).text(),
    program: async () => (await fetch(`${origin}/page.js`)).text(),
    "the host's door": () => opened(control[0]!),
    "the host's door without its key": () => opened(control[1]!),
    window: () => open("about:blank"),
    "another page in our place": () => void (top!.location.href = `${location.origin}/asked`),
  }
  const got: Record<string, string> = {}
  for (const [what, work] of Object.entries(tries)) {
    try {
      got[what] = (await work()) ? "something" : "nothing"
    } catch {
      got[what] = "nothing"
    }
  }
  return got
}

/** The first line that the host answers to this request, and the body. */
function raw(port: number, lines: readonly string[]): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>()
  const socket = connect({ host: "127.0.0.1", port })
  let text = ""
  socket.on("data", (bytes) => {
    text += bytes.toString()
    // This one stays open.
    if (text.startsWith("HTTP/1.1 101 ")) socket.destroy()
  })
  socket.on("error", reject)
  socket.on("close", () => {
    const [head = "", body = ""] = text.split("\r\n\r\n")
    resolve([head.split("\r\n")[0]!.split(" ")[1], body].join(" ").trim())
  })
  socket.write(lines.concat("", "").join("\r\n"))
  return promise
}
/** Sends more than anybody keeps, while the server reads nothing yet. */
async function upload({ tab, host }: Shown): Promise<string | undefined> {
  const socket = connect({ host: "127.0.0.1", port: host.port })
  let text = ""
  socket.on("data", (bytes) => (text += bytes.toString()))
  // The host says the same by closing it.
  socket.on("error", () => {})
  const closed = new Promise((resolve) => socket.once("close", resolve))
  const head = [`GET /count/${UPLOAD} HTTP/1.1`, `Host: ${new URL(host.origin).host}`]
  const before = host.passed
  socket.write(head.concat("Connection: Upgrade", "Upgrade: count", "", "").join("\r\n"))
  socket.write(new Uint8Array(UPLOAD))
  let seen = -1
  await untilObserved(async () => {
    const last = seen
    seen = host.passed
    await Bun.sleep(QUIET_MS)
    return seen > before && seen === last
  }, "a host that waits")
  const passed = seen - before
  await ask(tab, "write", "go")
  await closed
  // What the kernel itself holds, not quite the window, and the piece that has filled it, which can be 512 KiB.
  const isLittle = passed < WINDOW + (1 << 19) + (1 << 17)
  return unlike([isLittle || passed, text.split("\r\n\r\n")[1]], [true, `${UPLOAD}`])
}
async function foreign({ tab, host }: Shown): Promise<string | undefined> {
  const { port, origin } = host
  const own = `Host: ${new URL(origin).host}`
  const upgrade = (...more: readonly string[]): readonly string[] =>
    ["GET /changes HTTP/1.1", own, "Connection: Upgrade", "Upgrade: websocket"].concat(
      "Sec-WebSocket-Version: 13",
      "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
      more,
    )
  const ours = new URL(tab.url).origin
  const got = [
    await raw(port, upgrade(`Origin: ${origin}`)),
    await raw(port, upgrade(`Origin: ${ours}`)),
    await raw(port, upgrade("Origin: null")),
    await raw(port, upgrade(`Origin: http://localhost:${PORT}`)),
    // A name that somebody else has pointed at this computer.
    await raw(port, ["GET /text HTTP/1.1", "Host: evil.example.test"]),
    await tab.evaluate(connects, `${origin.replace("http", "ws")}/changes`),
  ]
  const refused = "403 Unauthorized preview upgrade Origin"
  return unlike(got, ["101", refused, refused, refused, "421", false])
}
/** This runs in our page, which is foreign to the server inside. */
const connects = (address: string): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = new WebSocket(address)
    socket.onopen = () => resolve(true)
    socket.onerror = () => resolve(false)
  })

/** Two servers of the computer that do exist: the one of our site, and the host. */
async function ports({ tab, host }: Shown): Promise<string | undefined> {
  const site = Number(new URL(tab.url).port)
  const own = `Host: ${new URL(host.origin).host}`
  const other = "502 Preview request does not match its bound origin"
  const got = [
    await ask(tab, "reaches", site),
    await ask(tab, "reaches", host.port),
    await ask(tab, "show", site, host.address, host.origin).catch((error: Error) =>
      error.message.includes(`no server listens on ${site}`),
    ),
    // Somebody asks the host for another place than its own.
    await raw(host.port, [`GET http://127.0.0.1:${site}/ HTTP/1.1`, own]),
    await raw(host.port, [`GET //127.0.0.1:${site}/ HTTP/1.1`, own]),
    await raw(host.port, ["GET /text HTTP/1.1", own]),
  ]
  return unlike(got, [false, false, true, other, other, `200 ${FIRST}`])
}

async function preview(run: TestRun): Promise<void> {
  const chosen = run.choose(CASES)
  if (chosen.length === 0) return
  const tab = await TestPage.open(run, Site.Preview, { ready: READY })
  for (const { name, work } of chosen) {
    await run.test(name, () => inShown(tab, nameIn(run.plan.engine), work), {
      limitMs: HANG_MS,
      recover: () => tab.reload(),
    })
    await tab.reload()
  }
}
async function inShown(
  tab: TestPage,
  name: HostName,
  work: Case["work"],
): Promise<string | undefined> {
  const host = await PreviewHost.open(new URL(tab.url).origin, name)
  try {
    await ask(tab, "start", PORT, FIRST)
    await ask(tab, "show", PORT, host.address, host.origin)
    const inside = (): Frame | undefined =>
      tab.page.frames().find((one) => one.url().startsWith(`${host.origin}/`))
    await untilObserved(async () => inside() !== undefined, "the page inside")
    const frame = inside()!
    await shows(frame, FIRST)
    const problem = await work({ tab, host, name, frame })
    await ask(tab, "stop")
    return problem
  } finally {
    await host.close()
  }
}

const suite: Suite = {
  about: "The page of a server inside, beside ours, and what it can't do",
  engines: BROWSERS,
  kernels: ONLY_NEW,
  parts: ["all"],
  limitMs: 5 * MINUTE_MS,
  when: When.Change,
  site: () => Site.Preview,
  guests: () => [guestOf(join(import.meta.dir, "../preview/server.c"))],
  run: preview,
}
export default suite

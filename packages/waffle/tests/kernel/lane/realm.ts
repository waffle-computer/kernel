/** What the scripts of a program find in their Worker's realm, when a browser, an adapter or a policy has a part in it. */
import { join } from "node:path"
import { KernelPage } from "../runner/kernel-page.ts"
import { planned } from "../runner/plan.ts"
import { Site } from "../runner/sites.ts"
import type { TestRun, Work } from "../runner/test-run.ts"
import { CLOSED } from "./closed-names.ts"
import { newNames } from "./realm-names.ts"

const LIMIT_MS = 30_000
const PROGRAM = "jsguest"
/** The same with an import that has the names of something in the realm. */
const NAMED = "jsnamed"
const RUNNER = "/runner.js"
const ADAPTER = "/scripts-adapter.js"
/** Whatever is asked for below this path is noted. */
const REACHED = "/reached/"
const JAVASCRIPT = "text/javascript"
const FRESH = { "content-type": JAVASCRIPT, "cache-control": "no-store" }

/** Scripts get `say`, and may answer a promise. */
const SAYS = `export default (guest) => {
  let program, script
  const say = (text) => {
    const bytes = new TextEncoder().encode(text + "\\n"), at = program.js_room(bytes.length)
    guest.bytes.set(bytes, at)
    program.js_write(1, at, bytes.length)
  }
  const run = (from, length) => {
    script = new Function("say", new TextDecoder().decode(guest.take(from >>> 0, length >>> 0)))(say)
    return 0
  }
  return { imports: { js: { run } }, start: (exports) => void (program = exports), after: async () => (await script, 0) }
}`
/** Each of these is closed when the adapter leaves it alone. The last one can't be deleted. */
const PUTS = `Object.assign(globalThis, { Worker: "mine", WebSocket: "mine", postMessage: "mine", close: "mine", fetch: "mine" })
Object.defineProperty(globalThis, "BroadcastChannel", { value: "mine", configurable: false })
`
const LISTS = `say([Worker, WebSocket, postMessage, close, fetch, BroadcastChannel, typeof navigator, typeof SharedWorker].join())`
/** Without what every `EventTarget` has. */
const FINDS = `say(${JSON.stringify(CLOSED)}.filter((name) => name in globalThis && !(name in EventTarget.prototype)).join())`
/** Its own address, and those that it finds. */
const REVOKES = `const own = URL.createObjectURL(new Blob(["export default 1"], { type: "text/javascript" })); URL.revokeObjectURL(own)
  const traces = String(new Error("here").stack).match(/blob:[^ )]*[0-9a-f]{12}/g) ?? []
  const found = performance.getEntriesByType("resource").map(({ name }) => name).concat(traces).filter((name) => name.startsWith("blob:") && name !== own)
  for (const address of found) URL.revokeObjectURL(address)
  return import(own).then(() => "stays", () => "is gone").then((own) => say((found.length > 0) + ", its own " + own))`

/** What a module may be imported as, also what no browser has yet: one that learns it then asks for it here. */
const KINDS =
  "json css text bytes arraybuffer buffer blob html svg image wasm webassembly javascript script worker".split(
    " ",
  )
const DATA_TYPES: Readonly<Record<string, string>> = {
  json: "application/json",
  css: "text/css",
  text: "text/plain",
  bytes: "application/octet-stream",
}
/** Imports in every way there is, and says which gave something. Newer syntax is an error of its own in older browsers. */
const imports = (origins: readonly string[]): string => `return (async () => {
  const types = ${JSON.stringify(DATA_TYPES)}, works = []
  const ways = { plain: "import(url)", defer: "import.defer(url)", source: "import.source(url)" }
  for (const kind of ${JSON.stringify(KINDS)}) ways[kind] = "import(url, { with: { type: '" + kind + "' } })"
  for (const [way, code] of Object.entries(ways)) {
    const data = "data:" + (types[way] ?? "text/javascript") + "," + (types[way] ? "1" : "export default 1")
    for (const url of ${JSON.stringify(origins)}.map((origin) => origin + way).concat(data))
      try { await new Function("url", "return " + code)(url); works.push(way + " " + url) } catch {}
  }
  const blob = URL.createObjectURL(new Blob(["export default 'from memory'"], { type: "text/javascript" }))
  say(JSON.stringify(works)); say((await import(blob)).default)
})()`

export async function checkRealm(run: TestRun): Promise<void> {
  const reached: string[] = []
  const policy: { text?: string } = {}
  let page!: KernelPage
  const cases: readonly { readonly name: string; readonly work: Work }[] = [
    {
      name: "realm: no memory at startup and a full stack after startup",
      work: () => failedStarts(page),
    },
    { name: "realm: no name is new", work: () => newNames(page) },
    {
      name: "realm: an adapter keeps what it puts in place of a closed name",
      work: () =>
        prints(page, PUTS + SAYS, [[LISTS, "mine,mine,mine,mine,mine,mine,undefined,undefined\n"]]),
    },
    {
      name: "realm: the names of a program's imports change nothing in its realm",
      work: () => prints(page, SAYS, [[FINDS, "\n"]], NAMED),
    },
    {
      name: "realm: a program revokes only its own addresses",
      work: () =>
        prints(page, SAYS, [
          [REVOKES, "true, its own is gone\n"],
          [`say("the next one")`, "the next one\n"],
        ]),
    },
    {
      name: "realm: with the policy, `import()` reaches nothing in any way",
      work: () => importsNothing(page, reached, policy),
    },
  ]
  const chosen = run.choose(cases)
  if (chosen.length === 0) return
  const runner = join(planned.site(run.plan.folder, Site.New), RUNNER)
  page = await KernelPage.open(run, {
    respond(path) {
      if (path === ADAPTER) return new Response(SAYS, { headers: FRESH })
      if (path === RUNNER)
        return new Response(Bun.file(runner), { headers: withPolicy(policy.text) })
      if (!path.startsWith(REACHED)) return undefined
      reached.push(path)
      return new Response("export default 1", { headers: FRESH })
    },
  })
  const describe = (): Promise<string> => page.describe()
  for (const { name, work } of chosen) await run.test(name, work, { limitMs: LIMIT_MS, describe })
}
const withPolicy = (policy: string | undefined): Record<string, string> =>
  policy === undefined ? FRESH : { ...FRESH, "content-security-policy": policy }
const boot = (page: KernelPage, adapter: string): Promise<number> =>
  page.boot({
    workers: 1,
    warm: 1,
    runners: 1,
    host: { lanes: [PROGRAM, NAMED], adapters: { [PROGRAM]: adapter, [NAMED]: adapter } },
  })
const addressOf = (page: KernelPage, text: string): Promise<string> =>
  page.tab.evaluate(
    async ([text, type]: [string, string]) => URL.createObjectURL(new Blob([text], { type })),
    [text, JAVASCRIPT],
  )
async function runScript(
  page: KernelPage,
  script: string,
  program = PROGRAM,
): Promise<{ out: string; all: string }> {
  await page.call("put", "/work/script.js", Array.from(new TextEncoder().encode(script)))
  const ended = await page.sh(`${program} /work/script.js`)
  return { out: ended.out, all: JSON.stringify(ended) }
}
/** Refuse just the program's memory, without exhausting the browser's other Workers. */
async function failedStarts(page: KernelPage): Promise<string | undefined> {
  const failures = ['new RangeError("could not allocate memory")', '"out of memory"']
  for (const failure of failures) {
    const full = `WebAssembly.Memory = class extends WebAssembly.Memory {
      constructor() { throw ${failure} }
    }\n`
    await boot(page, await addressOf(page, full + SAYS))
    const refused = await page.sh(`${PROGRAM} -e 0`)
    if (refused.status !== 126 || !refused.err.includes("Out of memory"))
      return `${failure}: ${JSON.stringify(refused)}`
  }
  await boot(page, await addressOf(page, SAYS))
  const overflow = await page.sh(`${PROGRAM} -e 'function again() { again() } again()'`)
  if (overflow.status !== 139) return JSON.stringify(overflow)
  return undefined
}
/** Each script is a program of its own, and all of them have this adapter. */
async function prints(
  page: KernelPage,
  adapter: string,
  scripts: readonly (readonly [script: string, out: string])[],
  program = PROGRAM,
): Promise<string | undefined> {
  await boot(page, await addressOf(page, adapter))
  for (const [script, wanted] of scripts) {
    const { out, all } = await runScript(page, script, program)
    if (out !== wanted) return `expected ${JSON.stringify(wanted)}, got ${all}`
  }
  return undefined
}
/** The policy that the comment at `closeRealm` names, and a look at what comes without it. */
async function importsNothing(
  page: KernelPage,
  reached: string[],
  policy: { text?: string },
): Promise<string | undefined> {
  const elsewhere: string[] = []
  const other = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch({ url }) {
      elsewhere.push(new URL(url).pathname)
      return new Response("export default 1", {
        headers: {
          ...FRESH,
          "access-control-allow-origin": "*",
          "cross-origin-resource-policy": "cross-origin",
        },
      })
    },
  })
  const { origin } = new URL(page.tab.url)
  const script = imports([origin, other.url.origin].map((from) => from + REACHED))
  try {
    await boot(page, ADAPTER)
    const open = await runScript(page, script)
    if (!reached.includes(`${REACHED}plain`) || !elsewhere.includes(`${REACHED}plain`))
      return `without the policy it should reach both origins: ${reached.join(" ")}, ${elsewhere.join(" ")}, ${open.all}`
    reached.length = 0
    elsewhere.length = 0
    policy.text = `script-src ${origin}${ADAPTER} blob: 'unsafe-eval' 'wasm-unsafe-eval'; connect-src 'none'`
    await boot(page, ADAPTER)
    const { out, all } = await runScript(page, script)
    const asked = reached.concat(elsewhere)
    if (asked.length > 0) return `asked for: ${asked.join(" ")}`
    return out === "[]\nfrom memory\n" ? undefined : `got ${all}`
  } finally {
    delete policy.text
    await other.stop(true)
  }
}

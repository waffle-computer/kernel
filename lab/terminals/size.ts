/**
 * What this folder adds to the download, and what main spends on the same things.
 * Usage: size.ts [CHECKOUT OF THE PROTOTYPE WITHOUT IT [CHECKOUT OF MAIN]]
 */
import { gzipSync } from "node:zlib"
import type { BunPlugin } from "bun"

const HERE = import.meta.dir
const [without, main] = process.argv.slice(2)

interface Bundle {
  readonly min: number
  readonly gzip: number
  /** Bytes in the bundle, by source file. */
  readonly inputs: ReadonlyMap<string, number>
}
/** Leaves out what the page loads only when somebody may ask for a name. */
const later: BunPlugin = { name: "later", setup: (build) => void build.onResolve({ filter: /^\.\/names\.ts$/ }, ({ path }) => ({ path, external: true })) }
async function bundle(entry: string, plugins: BunPlugin[] = [later]): Promise<Bundle> {
  const built = await Bun.build({ entrypoints: [entry], plugins, target: "browser", format: "esm", minify: true, metafile: true })
  if (!built.success) throw new Error(built.logs.map(String).join("\n"))
  const code = Buffer.from(await built.outputs[0]!.arrayBuffer())
  const inputs = new Map<string, number>()
  for (const { inputs: used } of Object.values(built.metafile!.outputs))
    for (const [path, { bytesInOutput }] of Object.entries(used)) inputs.set(path, (inputs.get(path) ?? 0) + bytesInOutput)
  return { min: code.length, gzip: gzipSync(code, { level: 9 }).length, inputs }
}
async function entryOf(lines: readonly string[], plugins?: BunPlugin[]): Promise<Bundle> {
  const file = `${HERE}/.size-${crypto.randomUUID()}.ts`
  await Bun.write(file, lines.join("\n"))
  return bundle(file, plugins).finally(() => Bun.file(file).delete())
}
const say = (what: string, { min, gzip }: Pick<Bundle, "min" | "gzip">): void => console.log(`| ${what} | ${min.toLocaleString("en")} | ${gzip.toLocaleString("en")} |`)
const less = (a: Bundle, b: Bundle): Bundle => ({ min: a.min - b.min, gzip: a.gzip - b.gzip, inputs: a.inputs })

console.log("| | minified | gzip -9 |\n|---|---:|---:|")
const worker = await bundle(`${HERE}/../combined/worker.ts`)
const kernel = await entryOf([`export { Kernel } from "../combined/kernel/kernel.ts"`])
const added = await entryOf([`import "./install.ts"`, `import "../combined/worker.ts"`])
if (without) {
  say("Worker, before", await bundle(`${without}/lab/combined/worker.ts`))
  say("Worker, changes to shared code", less(worker, await bundle(`${without}/lab/combined/worker.ts`)))
}
say("Worker, terminals + waiting + sockets", less(added, worker))
const [kernelOnly] = [`import { Kernel } from "../combined/kernel/kernel.ts"\n`]
for (const [what, from, name] of [["terminals", "tty", "Terminals"], ["epoll", "epoll", "Epolls"], ["events and timers", "events", "Timers"], ["sockets", "sockets", "Sockets"], ["locks", "locks", "Locks"], ["FIFOs", "fifos", "Fifos"], ["watched files", "watches", "FileWatches"]] as const)
  say(`tables of ${what}, alone`, less(await entryOf([kernelOnly, `import { ${name} } from "./kernel/${from}.ts"`, `console.log(Kernel, ${name})`]), await entryOf([kernelOnly, "console.log(Kernel)"])))
say("page: tables and a screen", await entryOf([`export { Kernel } from "../combined/kernel/kernel.ts"`, `export { Terminals } from "./kernel/tty.ts"`, `export { Screens } from "./screen.ts"`]))
say("page: of it the tables", kernel)
/** What the page already has when it holds connections: the tables with sockets in them. */
const withSockets = await entryOf([`export { addedTo } from "./install.ts"`, `export { Lookout } from "./lookout.ts"`])
const above = async (lines: readonly string[], base: Bundle): Promise<Bundle> => less(await entryOf([`export { addedTo } from "./install.ts"`, `export { Lookout } from "./lookout.ts"`].concat(lines)), base)
const OUTSIDE = `export { Outside } from "./outside.ts"`
const RELAY = `export { createRelayConnect } from "../../packages/waffle-relay/src/tcp-client.ts"`
const holds = await above([OUTSIDE], withSockets)
say("page: watching files, above the tables", await above([`export { PageWatches } from "./page-watch.ts"`], withSockets))
say("page or Worker: connections to other computers, above the tables", holds)
const holding = await entryOf([`export { addedTo } from "./install.ts"`, `export { Lookout } from "./lookout.ts"`, OUTSIDE])
const names = await entryOf([`export { addedTo } from "./install.ts"`, `export { Lookout } from "./lookout.ts"`, OUTSIDE], [])
say("page or Worker: the name server, when the first way out can answer for names", less(names, holding))
say("main: its name server and what that needs", await entryOf([`export { DnsForwarder } from "../../packages/waffle/browser/net/dns-forwarder.ts"`]))
say("page: requests to servers in here, above that, with main's http1.ts", await above([OUTSIDE, `export { answerOf, request, watchServers } from "./servers.ts"`], holding))
say("page or Worker: main's relay client as it is, above that", await above([OUTSIDE, RELAY], holding))

if (main) {
  const parts = { terminals: /\/tty\/|terminal/i, sockets: /browser\/net\/(?!network|dns|http)|preview1-socket|socket/i, "waiting: poll, epoll, notifications": /poll|epoll|notification|waiters/i, "idle sleep": /sleep|suspend|idle|resume|parked/i, "watched files": /watch/i, names: /browser\/net\/(dns-|name-hints|address|lookup\/)/, "network as a whole": /browser\/net\/|preview1-socket|socket/i }
  console.log("\n| main, minified bytes by source file | " + Object.keys(parts).join(" | ") + " | all |\n|---|" + "---:|".repeat(Object.keys(parts).length + 1))
  for (const entry of ["runtime.ts", "browser/process-owner-worker.ts", "browser/worker.ts", "browser/notification-worker.ts", "browser/fs-worker.ts"]) {
    const { inputs, min, gzip } = await bundle(`${main}/packages/waffle/${entry}`)
    const cells = Object.values(parts).map((part) => Array.from(inputs).filter(([path]) => part.test(path.slice(path.lastIndexOf("packages/waffle/")))).reduce((sum, [, bytes]) => sum + bytes, 0).toLocaleString("en"))
    console.log(`| ${entry} | ${cells.join(" | ")} | ${min.toLocaleString("en")} (${gzip.toLocaleString("en")} gzip) |`)
  }
}

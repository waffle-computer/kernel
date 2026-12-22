/**
 * What this folder adds to the download, and what main spends on the same things.
 * Usage: size.ts [CHECKOUT OF THE PROTOTYPE WITHOUT IT [CHECKOUT OF MAIN]]
 */
import { gzipSync } from "node:zlib"

const HERE = import.meta.dir
const [without, main] = process.argv.slice(2)

interface Bundle {
  readonly min: number
  readonly gzip: number
  /** Bytes in the bundle, by source file. */
  readonly inputs: ReadonlyMap<string, number>
}
async function bundle(entry: string): Promise<Bundle> {
  const built = await Bun.build({ entrypoints: [entry], target: "browser", format: "esm", minify: true, metafile: true, define: { "process.env.LAB_FIVE": '""' } })
  if (!built.success) throw new Error(built.logs.map(String).join("\n"))
  const code = Buffer.from(await built.outputs[0]!.arrayBuffer())
  const inputs = new Map<string, number>()
  for (const { inputs: used } of Object.values(built.metafile!.outputs))
    for (const [path, { bytesInOutput }] of Object.entries(used)) inputs.set(path, (inputs.get(path) ?? 0) + bytesInOutput)
  return { min: code.length, gzip: gzipSync(code, { level: 9 }).length, inputs }
}
async function entryOf(lines: readonly string[]): Promise<Bundle> {
  const file = `${HERE}/.size-${crypto.randomUUID()}.ts`
  await Bun.write(file, lines.join("\n"))
  return bundle(file).finally(() => Bun.file(file).delete())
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
for (const [what, from, name] of [["terminals", "tty", "Terminals"], ["epoll", "epoll", "Epolls"], ["events and timers", "events", "Timers"], ["sockets", "sockets", "Sockets"], ["locks", "locks", "Locks"], ["FIFOs", "fifos", "Fifos"]] as const)
  say(`tables of ${what}, alone`, less(await entryOf([kernelOnly, `import { ${name} } from "./kernel/${from}.ts"`, `console.log(Kernel, ${name})`]), await entryOf([kernelOnly, "console.log(Kernel)"])))
say("page: tables and a screen", await entryOf([`export { Kernel } from "../combined/kernel/kernel.ts"`, `export { Terminals } from "./kernel/tty.ts"`, `export { Screens } from "./screen.ts"`]))
say("page: of it the tables", kernel)

if (main) {
  const parts = { terminals: /\/tty\/|terminal/i, sockets: /browser\/net\/(?!network|dns|http)|preview1-socket|socket/i, "waiting: poll, epoll, notifications": /poll|epoll|notification|waiters/i, "idle sleep": /sleep|suspend|idle|resume|parked/i }
  console.log("\n| main, minified bytes by source file | " + Object.keys(parts).join(" | ") + " | all |\n|---|" + "---:|".repeat(Object.keys(parts).length + 1))
  for (const entry of ["runtime.ts", "browser/process-owner-worker.ts", "browser/worker.ts", "browser/notification-worker.ts", "browser/fs-worker.ts"]) {
    const { inputs, min, gzip } = await bundle(`${main}/packages/waffle/${entry}`)
    const cells = Object.values(parts).map((part) => Array.from(inputs).filter(([path]) => part.test(path.slice(path.lastIndexOf("packages/waffle/")))).reduce((sum, [, bytes]) => sum + bytes, 0).toLocaleString("en"))
    console.log(`| ${entry} | ${cells.join(" | ")} | ${min.toLocaleString("en")} (${gzip.toLocaleString("en")} gzip) |`)
  }
}

/**
 * What a command leaves for the garbage collector, by the kind of object. Bun runs on WebKit's engine, which can count
 * them. Usage: garbage.ts [SCRIPT] [COMMANDS]
 */
import { gcAndSweep, heapStats } from "bun:jsc"
import { boot } from "./check.ts"
import { sh } from "./driver.ts"

const [command = "clear", many = "200"] = process.argv.slice(2)
const count = Number(many)
const loop = `i=0; while [ $i -lt ${count} ]; do ${command} >/dev/null; i=$((i+1)); done`
const host = await boot()
await sh(host, loop)
type Counts = Readonly<Record<string, number>>
function countsNow(): { objects: Counts; bytes: number } {
  const { objectTypeCounts, heapSize } = heapStats()
  return { objects: objectTypeCounts, bytes: heapSize }
}
async function measure(script: string): Promise<{ objects: Map<string, number>; bytes: number }> {
  gcAndSweep()
  const before = countsNow()
  await sh(host, script)
  const after = countsNow()
  return { objects: new Map(Object.entries(after.objects).map(([name, n]) => [name, n - (before.objects[name] ?? 0)])), bytes: after.bytes - before.bytes }
}
const empty = await measure(loop.replace(command, ":"))
const full = await measure(loop)
console.log(`${command}: ${((full.bytes - empty.bytes) / count / 1024).toFixed(2)} KiB per command, and an empty round of the loop ${(empty.bytes / count / 1024).toFixed(2)} KiB`)
const perCommand = Array.from(full.objects, ([name, n]) => [name, (n - (empty.objects.get(name) ?? 0)) / count] as const).filter(([, n]) => n > 0.2)
for (const [name, n] of perCommand.toSorted((a, b) => b[1] - a[1])) console.log(n.toFixed(1).padStart(7), name)
process.exit(0)

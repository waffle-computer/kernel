/**
 * Let a version of the lab repeat calls inside a command, for `measure.ts`. It changes the copy that `freeze.sh` made, not the lab.
 * Usage: bun ready.ts LAB_DIRECTORY
 */
const [directory] = process.argv.slice(2) as [string]
type Change = readonly [after: string, added: string]
const CHANGES: Readonly<Record<string, readonly Change[]>> = {
  "combined/guest-names.ts": [[`"vforks"`, `, "core"`]],
  "combined/host.ts": [
    [`import type { Files } from "./files.ts"\n`, `import { Repeater } from "./repeat.ts"\n`],
    [`  readonly trace?: (line: string) => void\n`, `  readonly repeat?: string\n`],
    [`  readonly meteredCalls: number\n`, `  readonly repeater: Repeater | undefined\n`],
    [`    this.calls = options.trace ? traced(calls, kernel.worker, options.trace) : calls\n`, `    this.repeater = options.repeat ? new Repeater(Uint8Array.fromBase64(options.repeat)) : undefined\n`],
    [`  private make(program: Program): Image {\n`, `    const place = makePlace(program, this.calls, this.five, this.placement)\n    this.repeater?.between(place.imports, place.guest)\n    if (this.repeater) return instantiate(program, place, this.entrance)\n`],
  ],
  "combined/worker.ts": [
    [`import { auditFiles } from "./audit.ts"\n`, `import type { Again } from "./repeat.ts"\n`],
    [`  counters: async () => ({ ...host.counters }),\n`, `  again: async (again: Again) => host.repeater!.set(again),\n  seen: async () => host.repeater!.take(),\n`],
  ],
}
for (const [name, changes] of Object.entries(CHANGES)) {
  const path = `${directory}/${name}`
  let text = await Bun.file(path).text()
  for (const [after, added] of changes) {
    if (text.split(after).length !== 2) throw new Error(`${name} has no single ${after}`)
    text = text.replace(after, () => after + added)
  }
  await Bun.write(path, text)
}
const repeat = await Bun.file(`${import.meta.dir}/repeat.ts`).text()
await Bun.write(`${directory}/combined/repeat.ts`, repeat)
export {}

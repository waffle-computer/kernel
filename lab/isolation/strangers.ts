/**
 * The hostile programs in a browser, beside a pipeline that must not notice them. `hostile.ts` looks deeper, but only under Bun.
 * Usage: bun strangers.ts ENGINE... Exit status: how many programs did harm.
 */
import { type Engine, type Lab, openLab } from "../combined/browsers.ts"
import { HOSTILE } from "./hostile-cases.ts"
import { large } from "./hog-programs.ts"

const LIMIT_MS = 10_000
const HEAD_START_MS = 50
/** Large enough that another Worker prepares it. */
const LARGE = 1 << 20
const NEIGHBOUR = "x=$(seq 1 3000); echo \"$x\" | cat | sha256sum"
interface Result { readonly status: number; readonly out: string; readonly err: string }
interface Stranger { readonly name: string; readonly programs: readonly Uint8Array[]; readonly script?: string; readonly out?: string }

const STRANGERS: readonly Stranger[] = [
  { name: "a large program, three times", programs: [large(LARGE)], script: "for i in 1 2 3; do /work/h0; echo $?; done", out: "0\n0\n0\n" },
  { name: "a large program that is not valid", programs: [large(LARGE).fill(0xff, LARGE >> 1)], script: "/work/h0 2>/dev/null; echo $?", out: "2\n" },
]

async function sh(lab: Lab, script: string): Promise<Result | undefined> {
  return Promise.race([lab.call<Result>("sh", script), Bun.sleep(LIMIT_MS).then(() => undefined)])
}
async function put(lab: Lab, path: string, bytes: Uint8Array): Promise<void> {
  await lab.run(`globalThis.lab("put", "${path}", Uint8Array.from(atob("${Buffer.from(bytes).toString("base64")}"), (c) => c.charCodeAt(0)), 0o755)` as never)
}
/** Answers what went wrong. */
async function meet(lab: Lab, { programs, script, out }: Stranger, expected: string): Promise<string[]> {
  for (const [i, bytes] of programs.entries()) await put(lab, `/work/h${i}`, bytes)
  const chosen = script ?? programs.map((_, i) => `/work/h${i}`).join("; ")
  await lab.call("hogStart", chosen)
  await Bun.sleep(HEAD_START_MS)
  const wrong: string[] = []
  const beside = await sh(lab, NEIGHBOUR)
  if (beside?.out !== expected) wrong.push(`the neighbour says ${JSON.stringify(beside)}`)
  await lab.call("hogStop")
  if (out !== undefined) {
    const got = await sh(lab, chosen)
    if (got?.out !== out) wrong.push(`it says ${JSON.stringify(got)}`)
  }
  const after = await sh(lab, NEIGHBOUR)
  if (after?.out !== expected) wrong.push(`afterwards the neighbour says ${JSON.stringify(after)}`)
  return wrong.concat(await lab.call<string[]>("pageAudit"))
}

let bad = 0
for (const engine of process.argv.slice(2) as Engine[]) {
  const lab = await openLab(engine)
  await lab.call("boot", { workers: 1, warm: 1, host: { spread: "none", checked: true } })
  const expected = (await sh(lab, NEIGHBOUR))!.out
  const all = STRANGERS.concat(HOSTILE)
  let harmless = 0
  for (const stranger of all) {
    const wrong = await meet(lab, stranger, expected)
    if (wrong.length === 0) harmless++
    else console.log(`${engine} | ${stranger.name} | ${wrong.join("; ").slice(0, 400)}`)
  }
  console.log(`${engine} ${lab.version} | ${harmless} of ${all.length} programs are harmless`)
  bad += all.length - harmless
  await lab.crash()
  await lab.close()
}
process.exit(bad)

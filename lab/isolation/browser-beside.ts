/** Programs in a browser beside a pipeline that must not notice them, for `strangers.ts` and `threaded-browsers.ts`. */
import type { Lab } from "../combined/browsers.ts"

const LIMIT_MS = 10_000
const HEAD_START_MS = 50
const NEIGHBOUR = "x=$(seq 1 3000); echo \"$x\" | cat | sha256sum"
export interface Result { readonly status: number; readonly out: string; readonly err: string }
export interface Stranger { readonly name: string; readonly programs: readonly Uint8Array[]; readonly script?: string; readonly out?: string }

/** Starts a system, and answers what the neighbour says when it is alone. */
export async function boot(lab: Lab): Promise<string> {
  await lab.call("boot", { workers: 1, warm: 1, host: { spread: "none", checked: true } })
  return (await sh(lab, NEIGHBOUR))!.out
}
export async function sh(lab: Lab, script: string): Promise<Result | undefined> {
  return Promise.race([lab.call<Result>("sh", script), Bun.sleep(LIMIT_MS).then(() => undefined)])
}
async function put(lab: Lab, path: string, bytes: Uint8Array): Promise<void> {
  await lab.run(`globalThis.lab("put", "${path}", Uint8Array.from(atob("${Buffer.from(bytes).toString("base64")}"), (c) => c.charCodeAt(0)), 0o755)` as never)
}
/** Answers what went wrong. */
export async function meet(lab: Lab, { programs, script, out }: Stranger, expected: string): Promise<string[]> {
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

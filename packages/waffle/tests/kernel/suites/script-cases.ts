/** Scripts with what they must print, for the suites that run them in several ways. */
import type { KernelPage } from "../runner/kernel-page.ts"
import { newLibrary } from "../runner/places.ts"
import type { TestRun } from "../runner/test-run.ts"

export type Script = readonly [script: string, out: string | undefined, status?: number]
export type Groups = Readonly<Record<string, readonly Script[]>>
interface NamedScript {
  readonly name: string
  readonly script: Script
}
/** A command that prints these bytes. */
export const print = (bytes: Uint8Array): string =>
  `printf '${Array.from(bytes, (byte) => `\\${byte.toString(8).padStart(3, "0")}`).join("")}'`
const NAME_LENGTH = 100
/** A disk may be slow, and that is no hang. */
const LIMIT_MS = 30_000

/** The name is the script's beginning, in one line. */
export function named(where: string, groups: Groups): NamedScript[] {
  const counts = new Map<string, number>()
  return Object.entries(groups).flatMap(([group, scripts]) =>
    scripts.map((script) => {
      const start = script[0].replaceAll(/\s+/g, " ").slice(0, NAME_LENGTH)
      const name = `${where}: ${group}: ${start}`
      const count = (counts.get(name) ?? 0) + 1
      counts.set(name, count)
      return { name: count === 1 ? name : `${name} (${count})`, script }
    }),
  )
}

/** Today's C library changes arguments that are not text, sorts the environment and has no `vfork`. */
export function withNewLibrary(run: TestRun, groups: Groups, needed: Groups): Groups {
  if (newLibrary()) return { ...groups, ...needed }
  const left = Object.keys(needed).join(", ")
  if (left) run.note(`${left} not run: they need the new C library`)
  return groups
}

interface Checked {
  readonly bad: readonly { readonly got: { out: string; err: string; status: number } }[]
  readonly diagnostics: string
}
/** Answers what is wrong with one script. */
async function check(page: KernelPage, script: Script): Promise<string | undefined> {
  const { bad, diagnostics } = await page.call<Checked>("check", [script])
  if (bad.length === 0) return undefined
  const { out, err, status } = bad[0]!.got
  const [text, wanted, wantedStatus = 0] = script
  return [
    `script:   ${text}`,
    `expected: ${JSON.stringify(wanted)}, status ${wantedStatus}`,
    `got:      ${JSON.stringify(out)}, status ${status}`,
    `errors:   ${JSON.stringify(err)} ${diagnostics.slice(-600)}`,
  ].join("\n")
}
async function runScripts(page: KernelPage, scripts: readonly NamedScript[]): Promise<void> {
  for (const { name, script } of scripts) await page.test(name, () => check(page, script), LIMIT_MS)
}
/** Opens a page in this way and runs those of the scripts that are wanted. Answers the page if there were any. */
export async function runInPage(
  run: TestRun,
  scripts: readonly NamedScript[],
  open: () => Promise<KernelPage>,
): Promise<KernelPage | undefined> {
  const chosen = run.choose(scripts)
  if (chosen.length === 0) return undefined
  const page = await open()
  await runScripts(page, chosen)
  await page.audit(`${run.plan.part}: the kernel's tables afterwards`)
  return page
}

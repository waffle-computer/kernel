/** Scripts with what they must print, for the suites that run them in several ways. */
import type { KernelPage } from "../runner/kernel-page.ts"
import type { TestRun } from "../runner/test-run.ts"

export type Script = readonly [script: string, out: string | undefined, status?: number]
interface NamedScript {
  readonly name: string
  readonly script: Script
}
const NAME_LENGTH = 100
/** A disk may be slow, and that is no hang. */
const LIMIT_MS = 30_000

/** The name is the script's beginning, in one line. */
export function named(
  where: string,
  groups: Readonly<Record<string, readonly Script[]>>,
): NamedScript[] {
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
export async function runScripts(page: KernelPage, scripts: readonly NamedScript[]): Promise<void> {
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

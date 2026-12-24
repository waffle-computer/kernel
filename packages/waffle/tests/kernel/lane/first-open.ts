/** A program behind a lane opens what is not in memory: a name that is only on disk, and files that the page brings late. */
import { OPENED } from "../../programs/lane/cases.ts"
import { KernelPage } from "../runner/kernel-page.ts"
import { Site } from "../runner/sites.ts"
import type { TestRun, Work } from "../runner/test-run.ts"

const FOLDER = "/work/deep"
/** Those that open files in the cases of the suite `late`. */
const OPENERS = ["late", "cat", "sha256sum", "wc", "cp"]
const LIMIT_MS = 20_000

interface Checked {
  readonly bad: readonly (readonly [name: string, wrong: readonly string[]])[]
}
/** `path` leads to `programs`, all of which run behind a lane. `lateCases` are names of cases that the page has. */
export async function openFirst(
  run: TestRun,
  programs: readonly string[],
  path: string,
  lateCases: readonly string[],
): Promise<void> {
  let page!: KernelPage
  const first = `${path}/first`
  const fifo: Work = async () => {
    // In one page a name stays in memory.
    await page.sh(`mkdir -p ${FOLDER}; ${first} make ${FOLDER}/fifo; sync`)
    await page.again()
    const { out, err } = await page.sh(`${first} read ${FOLDER}/fifo`)
    return out === OPENED ? undefined : `it prints ${JSON.stringify(out)} ${err}`
  }
  const late = (name: string): Work => {
    return async () => {
      const { bad } = await page.call<Checked>("cases", name)
      return bad.find(([other]) => other === name)?.[1].join("\n")
    }
  }
  const chosen = run.choose(
    [{ name: "first: a FIFO whose name is only on disk", work: fifo }].concat(
      lateCases.map((name) => ({ name: `first: late: ${name}`, work: late(name) })),
    ),
  )
  if (chosen.length === 0) return
  page = await KernelPage.open(run, { site: Site.Late })
  const lanes = programs.concat(OPENERS)
  await page.boot({ workers: 3, warm: 2, runners: 2, volume: "first", host: { lanes } })
  for (const { name, work } of chosen) await page.test(name, work, LIMIT_MS)
}

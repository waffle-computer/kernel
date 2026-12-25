/** The names that a browser gives to a Worker. A program's scripts get only those of `MAY_STAY`, and somebody has to know about each other one. */
import { MAY_STAY } from "../../../kernel/lane/realm-names.ts"
import { KernelPage } from "../runner/kernel-page.ts"
import type { TestRun } from "../runner/test-run.ts"
import { CLOSED } from "./closed-names.ts"

const LIMIT_MS = 20_000
const known: ReadonlySet<string> = new Set(CLOSED)
const LIST = `postMessage((function names(owner) {
  return owner === Object.prototype ? [] : Object.getOwnPropertyNames(owner).concat(names(Object.getPrototypeOf(owner)))
})(globalThis))`

export async function checkNames(run: TestRun): Promise<void> {
  const cases = run.choose([{ name: "realm: no name is new" }])
  if (cases.length === 0) return
  const page = await KernelPage.open(run)
  for (const { name } of cases) await run.test(name, () => newNames(page), { limitMs: LIMIT_MS })
}
/** What is wrong when this browser has a name that no list has. */
async function newNames(page: KernelPage): Promise<string | undefined> {
  const names = await page.tab.evaluate(async (script: string) => {
    const url = URL.createObjectURL(new Blob([script], { type: "text/javascript" }))
    const worker = new Worker(url, { type: "module" })
    try {
      return await new Promise<string[]>((resolve, reject) => {
        worker.onmessage = ({ data }) => resolve(data as string[])
        worker.onerror = ({ message }) => reject(new Error(message))
      })
    } finally {
      worker.terminate()
      URL.revokeObjectURL(url)
    }
  }, LIST)
  const added = names.filter((name) => !MAY_STAY.has(name) && !known.has(name))
  if (added.length === 0) return undefined
  return `new here, and closed for programs: ${added.join(" ")}. Those that do no harm can go into MAY_STAY, all others into CLOSED`
}

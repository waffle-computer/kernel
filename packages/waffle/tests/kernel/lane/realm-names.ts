/** The names that a browser gives to a Worker. A program's scripts get only those of `MAY_STAY`, and somebody has to know about each other one. */
import { MAY_STAY } from "../../../kernel/lane/realm-names.ts"
import type { KernelPage } from "../runner/kernel-page.ts"
import { CLOSED } from "./closed-names.ts"

const known: ReadonlySet<string> = new Set(CLOSED)
const LIST = `postMessage((function names(owner) {
  return owner === Object.prototype ? [] : Object.getOwnPropertyNames(owner).concat(names(Object.getPrototypeOf(owner)))
})(globalThis))`

/** What is wrong when this browser has a name that no list has. */
export async function newNames(page: KernelPage): Promise<string | undefined> {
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

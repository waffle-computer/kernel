/** What a bundler for browsers finds in the place of `machine.ts`, so that a page's files name nothing of Node. */
import type { StartMachine } from "../page/api/page.ts"

const refuse = (): Promise<never> =>
  Promise.reject(new Error("A runtime needs a page, Node or Bun"))
export const startMachine: StartMachine = refuse
export const fetchFile: (href: string) => Promise<Response> = refuse

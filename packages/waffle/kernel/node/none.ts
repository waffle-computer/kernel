/** What a bundler for browsers finds in the place of `machine.ts`, so that a page's files name nothing of Node. */
import type { StartMachine } from "../page/api/page.ts"

const refuse = (why: string) => (): Promise<never> => Promise.reject(new Error(why))
export const startMachine: StartMachine = refuse("A runtime needs a page, Node or Bun")
export const fetchFile: (href: string) => Promise<Response> = refuse(
  "Only in Node and Bun a program can come from a file: address",
)

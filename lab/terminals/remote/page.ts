/** What the page does for a test with programs that reach another computer. Its programs all have the same way out. */
import { createRelayConnect } from "../../../packages/waffle-relay/src/tcp-client.ts"
import { M, MAX_MEMORIES, MEMORY_BASE, MemoryState } from "../../combined/kernel/layout.ts"
import type { Kernel } from "../../combined/kernel/kernel.ts"
import { current, ops } from "../../combined/page.ts"
import { place, screens } from "../page.ts"
import { ENV } from "../env.ts"
import type { Held } from "../held.ts"
import { pythonModules } from "../../programs/python.ts"

const PAGE = 65536
const LOOK_MS = 20
/** Longer than any script here should take. */
const LONGEST_MS = 600_000
export interface Ran {
  readonly text: string
  readonly ms: number
  /** The most that programs with threads had, one alone, and all other programs together, in bytes. */
  readonly threaded: number
  readonly others: number
}
export interface Limits {
  /** It gets no way to other computers. */
  readonly isAlone?: boolean | undefined
  readonly withinMs?: number
}
let gateway = 0
/** The largest shared memory that a program has now, in pages. */
function largest({ words }: Kernel): number {
  let most = 0
  for (let row = MEMORY_BASE; row < MEMORY_BASE + MAX_MEMORIES * M.WORDS; row += M.WORDS) if (words[row + M.State] === MemoryState.Used) most = Math.max(most, words[row + M.Pages]!)
  return most
}
Object.assign(ops, {
  /** From here on programs can reach what this relay reaches. */
  async reach({ endpoint, token }: Held): Promise<void> {
    screens()
    const outside = await place.outside()
    gateway = await outside.gateway(createRelayConnect({ endpoint, getToken: () => token, carriers: ["websocket"] }))
  },
  /** A file of the system. */
  put: (path: string, text: string): Promise<void> => current().call("put", [path, new TextEncoder().encode(text)]),
  /** Python's own modules, as they are in its release. */
  async python(): Promise<void> {
    const archive = await (await fetch("/programs/python-stdlib.tgz")).arrayBuffer()
    for (const [path, bytes] of await pythonModules(new Uint8Array(archive))) await current().call("put", [path, bytes])
  },
  /** Runs a script in the released `bash`, at a terminal. */
  async run(script: string, { isAlone = false, withinMs = LONGEST_MS }: Limits = {}): Promise<Ran> {
    const { kernel } = current()
    const [before, most] = [kernel.memoryHeld(), { threaded: 0, others: 0 }]
    const look = setInterval(() => {
      most.threaded = Math.max(most.threaded, largest(kernel))
      most.others = Math.max(most.others, kernel.memoryHeld() - before)
    }, LOOK_MS)
    const from = performance.now()
    const { talk, ended, close } = await place.open(["/usr/bin/bash", "-c", `${script}\necho; echo over`], ENV, isAlone ? 0 : gateway)
    try {
      // What it printed last may arrive after its end.
      await Promise.all([talk.see("\nover\r\n", withinMs), ended])
      return { text: talk.text.slice(0, talk.text.lastIndexOf("over")).replaceAll("\r\n", "\n").trimEnd(), ms: performance.now() - from, threaded: most.threaded * PAGE, others: most.others * PAGE }
    } finally {
      clearInterval(look)
      close()
    }
  },
})

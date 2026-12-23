/** What the pages with main's kernel share: the programs' receipts, and running a shell. */
import type { PreparedReceipt, Runtime } from "@waffle-os/runtime"
import { bytesOf, type Ran, type RunOptions } from "../programs/machine.ts"

export interface ProgramRow {
  readonly id: string
  readonly path: string
  readonly aliases: readonly string[]
}
const decoder = new TextDecoder()
export const jsonOf = async <T>(url: string): Promise<T> => JSON.parse(decoder.decode(await bytesOf(url))) as T
export const directoryOf = (path: string): string => path.slice(0, path.lastIndexOf("/")) || "/"

/** By the name of the program. `onCopies` hears of each copy for forks that is fetched. Without it there are none, as with the released programs. */
export async function receiptsOf(onCopies?: (id: string) => void): Promise<ReadonlyMap<string, PreparedReceipt>> {
  const receipts = await jsonOf<Record<string, PreparedReceipt>>("/programs/receipts.json")
  const withCopies = (id: string, receipt: PreparedReceipt): PreparedReceipt => {
    if (!receipt.fork || !onCopies) return receipt
    const copies = (): Promise<Uint8Array> => {
      onCopies(id)
      return bytesOf(`/programs/${id}.fork-all.wasm`)
    }
    return { ...receipt, copies } as PreparedReceipt
  }
  return new Map(Object.entries(receipts).map(([id, receipt]) => [id, withCopies(id, receipt)] as const))
}
export async function runShell(rt: Runtime, { shell, script, cwd, env, limitMs }: RunOptions): Promise<Ran> {
  const started = performance.now()
  let out = ""
  let err = ""
  const [forOut, forErr] = [new TextDecoder(), new TextDecoder()]
  const ran = (status: number, more = ""): Ran => ({ out, err: err + more, status, ms: performance.now() - started })
  try {
    const { exit } = await rt.run(`/usr/bin/${shell}`, ["-c", script], {
      cwd, env, deadlineMs: limitMs,
      stdout: { limitBytes: 0, onChunk: (bytes) => void (out += forOut.decode(bytes, { stream: true })) },
      stderr: { limitBytes: 0, onChunk: (bytes) => void (err += forErr.decode(bytes, { stream: true })) },
    })
    return exit?.kind === "exited" ? ran(exit.code) : ran(-1, JSON.stringify(exit))
  } catch (error) {
    return ran(-1, String(error))
  }
}

/** Where a kernel gets its programs from. */
import type { ProgramRow } from "./machine.ts"

export interface Programs {
  rows(): Promise<readonly ProgramRow[]>
  bytes(id: string): Promise<Uint8Array<ArrayBuffer>>
  /** What today's kernel wants to know about prepared programs. */
  receipts(): Promise<readonly unknown[]>
  /** Python's modules in one archive. */
  python(): Promise<Uint8Array<ArrayBuffer>>
}

/** The files that a server or a folder has. */
export const MANIFEST = "manifest.json"
export const RECEIPTS = "receipts.json"
export const PYTHON = "python-stdlib.tgz"

type Read = (name: string) => Promise<ArrayBuffer>
export function programsFrom(read: Read): Programs {
  const json = async <T>(name: string): Promise<T> =>
    JSON.parse(new TextDecoder().decode(await read(name))) as T
  return {
    rows: async () => (await json<{ programs: ProgramRow[] }>(MANIFEST)).programs,
    bytes: async (id) => new Uint8Array(await read(`${id}.wasm`)),
    receipts: () => json(RECEIPTS),
    python: async () => new Uint8Array(await read(PYTHON)),
  }
}
export const fetchedPrograms = programsFrom(async (name) => {
  const response = await fetch(`/programs/${name}`)
  if (!response.ok) throw new Error(`GET ${name}: ${response.status}`)
  return response.arrayBuffer()
})

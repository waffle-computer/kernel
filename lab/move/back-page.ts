/** What a page of either kernel answers to `back.ts`. Both work on the volume `BACK_VOLUME`, and only one of them at a time. */
import { bytesOf, type Ran } from "../programs/machine.ts"
import type { Placement } from "./back-names.ts"

const ENV = { PATH: "/usr/bin:/bin", HOME: "/home/user", TERM: "xterm-256color", TMPDIR: "/tmp", LC_ALL: "C" }
const LIMIT_MS = 60_000

export interface Late {
  readonly sha256: string
  readonly size: number
  readonly mode: number
}
export interface BackKernel {
  /** Opens the volume, and puts the programs there that this release has. */
  boot(placement: Placement): Promise<void>
  run(shell: string, script: string, env: Readonly<Record<string, string>>, limitMs: number): Promise<Ran>
  /** Write a file as the page does, with all rights. */
  put(path: string, bytes: Uint8Array, mode: number): Promise<void>
  /** A new file whose contents come when a program first wants them. */
  late(path: string, file: Late): Promise<void>
  /** A pipe with a name, open to all. Only the new kernel's page makes one. */
  fifo?(path: string): Promise<void>
  /** The mode of each file, without following a link. The programs see the same mode for all, so they cannot tell. */
  modes(paths: readonly string[]): Promise<number[]>
  /** Save everything and close the volume. False when that did not work. */
  save(): Promise<boolean>
}
const asked: string[] = []
/** Contents by their hash, also those that only the other release has. The server keeps them all. */
export function bytesFor(sha256: string): Promise<Uint8Array> {
  asked.push(sha256)
  return bytesOf(`/by-hash/${sha256}`)
}
export const hashOf = async (bytes: Uint8Array): Promise<string> => new Uint8Array(await crypto.subtle.digest("SHA-256", bytes.slice())).toHex()

export function exposeBack(kernel: BackKernel): void {
  const ops = {
    boot: (placement: Placement) => kernel.boot(placement),
    run: (script: string, shell = "dash") => kernel.run(shell, script, ENV, LIMIT_MS),
    put: async (path: string, url: string, mode: number) => kernel.put(path, await bytesOf(url), mode),
    late: (path: string, file: Late) => kernel.late(path, file),
    fifo: async (path: string) => kernel.fifo!(path),
    modes: (paths: readonly string[]) => kernel.modes(paths),
    save: () => kernel.save(),
    /** The hashes that were asked for since the last time. */
    asked: async () => asked.splice(0),
  }
  Object.assign(globalThis, { back: (op: keyof typeof ops, ...args: unknown[]): Promise<unknown> => (ops[op] as (...args: unknown[]) => Promise<unknown>)(...args) })
}

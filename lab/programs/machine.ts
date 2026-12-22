/** What the scripts of this directory need from a kernel in a page, and what a test asks the page to do with it. */
import { pythonModules, PYTHON_PATH } from "./python.ts"

export enum Storage {
  MEMORY = "memory",
  OPFS = "opfs",
}
export interface BootOptions {
  readonly storage: Storage
  /** Only the new kernel knows these. */
  readonly workers?: number
  readonly warm?: number
  readonly spread?: string
  readonly wait?: string
  /** Pages of 4 KiB for the files' contents. */
  readonly pages?: number
}
export interface Ran {
  readonly out: string
  readonly err: string
  readonly status: number
  readonly ms: number
}
export interface RunOptions {
  readonly shell: string
  readonly script: string
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
  readonly limitMs: number
}
export interface Machine {
  readonly name: string
  boot(options: BootOptions): Promise<void>
  run(options: RunOptions): Promise<Ran>
  put(path: string, bytes: Uint8Array, mode?: number): Promise<void>
  /** What is wrong or left over after the programs ended, and numbers worth knowing. */
  state(): Promise<{ readonly wrong: readonly string[]; readonly numbers: Readonly<Record<string, number>> }>
  dispose(): Promise<void>
}

const ENV = { PATH: "/usr/bin:/bin", HOME: "/home/user", TERM: "xterm-256color", TMPDIR: "/tmp", LC_ALL: "C", PYTHONPATH: PYTHON_PATH }
const DIR = "/work"
const LIMIT_MS = 20_000
const STAND_INS = ["ar", "cc", "chmod", "expr", "make", "ranlib", "uname"]
const DATA = ["board.tar", "long.sh", "readline.tar", "starts.py", "tree.tar"]
const EXECUTABLE = 0o755
const CLEAN = `cd /; rm -rf ${DIR} /tmp; mkdir ${DIR} /tmp`

export interface Script {
  readonly id: string
  readonly script: string
  readonly shell: string
}
export async function bytesOf(url: string): Promise<Uint8Array> {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`GET ${url}: ${response.status}`)
  return new Uint8Array(await response.arrayBuffer())
}

export function expose(machine: Machine): void {
  let booted: BootOptions | undefined
  const run = (script: string, shell = "dash", limitMs = LIMIT_MS): Promise<Ran> => machine.run({ shell, script, cwd: DIR, env: ENV, limitMs })
  async function boot(options: BootOptions): Promise<number> {
    const started = performance.now()
    if (booted) await machine.dispose()
    await machine.boot(options)
    booted = options
    return performance.now() - started
  }
  const ops = {
    boot,
    run,
    async python() {
      for (const [path, bytes] of await pythonModules((await bytesOf("/python-stdlib.tgz")) as Uint8Array<ArrayBuffer>)) await machine.put(path, bytes)
    },
    /** What the works need: tools that the release lacks, and files to read. */
    async works() {
      for (const name of STAND_INS) await machine.put(`/usr/bin/${name}`, await bytesOf(`/stand-ins/${name}`), EXECUTABLE)
      for (const name of DATA) await machine.put(`/data/${name}`, await bytesOf(`/data/${name}`))
    },
    put: (path: string, text: string) => machine.put(path, new TextEncoder().encode(text)),
    /** Each script in an empty directory. */
    async scripts(all: readonly Script[]): Promise<Ran[]> {
      const results: Ran[] = []
      for (const { script, shell } of all) {
        await machine.run({ shell: "dash", script: CLEAN, cwd: "/", env: ENV, limitMs: LIMIT_MS })
        results.push(await run(script, shell))
      }
      return results
    },
    /** The time of a script, as often as wanted. `before` is not in the time. */
    async times(script: string, shell: string, count: number, before = "", limitMs = LIMIT_MS): Promise<Ran[]> {
      const results: Ran[] = []
      for (let i = 0; i < count; i++) {
        if (before) await run(before, "dash", limitMs)
        results.push(await run(script, shell, limitMs))
      }
      return results
    },
    state: () => machine.state(),
  }
  Object.assign(globalThis, { machine: (op: keyof typeof ops, ...args: unknown[]): Promise<unknown> => (ops[op] as (...args: unknown[]) => Promise<unknown>)(...args) })
}

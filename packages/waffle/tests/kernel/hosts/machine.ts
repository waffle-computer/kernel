/** What a case needs from a computer: real Linux, or one of the kernels, in Bun or in a page. */
import { toStore } from "../../../kernel/page/own/files/paths.ts"
import type { Terminal } from "../../programs/case.ts"

/** A program that was made for the tests, or a released one. */
export interface ProgramRow {
  readonly id: string
  readonly path: string
  readonly aliases: readonly string[]
}
export interface Run {
  readonly argv: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly input?: string
  /** `/work` when nothing is said. */
  readonly cwd?: string | undefined
  /** For a program that writes where only the system may. Today's kernel has no users. */
  readonly asRoot?: boolean | undefined
  readonly limitMs: number
}
export interface Ran {
  readonly out: string
  readonly err: string
  readonly status: number
}
/** Files that a case brings, by path. */
export type TextFiles = Readonly<Record<string, string>>

export interface Machine {
  boot(): Promise<void>
  /** Python's modules, which are large. */
  addPython(): Promise<void>
  /** Empties `/work` and `/tmp`, and puts these files there. */
  begin(files: TextFiles): Promise<void>
  run(run: Run): Promise<Ran>
  /** Whoever waits on this terminal waits until `limitMs` from now at most. */
  open(
    argv: readonly string[],
    env?: Readonly<Record<string, string>>,
    limitMs?: number,
  ): Promise<Terminal>
  /** What a case has left behind: processes that go on. */
  left(): Promise<readonly string[]>
  /** What is wrong with the kernel's tables and files. */
  audit(): Promise<readonly string[]>
  /** Where every process is, for whoever looks for what hangs. */
  describe(): Promise<string>
  dispose(): Promise<void>
}

export const WORK = "/work"
/** The C programs of an area are in a folder of their own, so two areas may use the same name. */
export const programsOf = (area: string): string => `/tests/${area}`
export const ENV = {
  PATH: "/usr/bin:/bin",
  HOME: "/home/user",
  TERM: "xterm-256color",
  TMPDIR: "/tmp",
  LC_ALL: "C",
  PS1: "@> ",
} as const
/** The two folders stay, because only the system may make them. */
export const EMPTY = "rm -rf /work/* /work/.[!.]* /tmp/* /tmp/.[!.]*"
export const EMPTY_MS = 20_000
const EXECUTABLE = 0o755
const PLAIN = 0o644
export const modeOf = (text: string): number => (text.startsWith("#!") ? EXECUTABLE : PLAIN)
export const placeOf = (path: string): string => (path.startsWith("/") ? path : `${WORK}/${path}`)
export const ROOT = 0
/** The status that a shell would show. */
export const SIGNALLED = 128
/** The status of a program that did not end in time. */
export const HUNG = -1
export const DIRECTORY = /\/[^/]*$/
export const ROWS = 24
export const COLUMNS = 80

type Put = (path: string, bytes: Uint8Array, mode: number) => Promise<unknown>
/** `begin` for a kernel of ours, which empties its folders with its own shell. */
export async function beginWith(run: Machine["run"], put: Put, files: TextFiles): Promise<void> {
  const { err } = await run({ argv: ["/usr/bin/dash", "-c", EMPTY], cwd: "/", limitMs: EMPTY_MS })
  if (err) throw new Error(`cannot empty ${WORK}: ${err}`)
  const encoder = new TextEncoder()
  // Case paths are Unicode. The store expects one character per byte of the UTF-8 name.
  for (const [path, text] of Object.entries(files))
    await put(toStore(placeOf(path)), encoder.encode(text), modeOf(text))
}
/** What the new kernel starts for `run`. */
export const launchOf = ({ argv, env, input, cwd = WORK, asRoot }: Run) => ({
  argv,
  cwd,
  env: { ...ENV, ...env },
  ...(input !== undefined && { stdin: new TextEncoder().encode(input) }),
  ...(asRoot && { user: ROOT }),
})
/** Nothing, if it takes longer. */
export async function inTime<T>(work: Promise<T>, limitMs: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), limitMs)
  })
  try {
    return await Promise.race([work, late])
  } finally {
    clearTimeout(timer)
  }
}

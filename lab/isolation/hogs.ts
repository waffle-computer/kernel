/**
 * Programs that take all there is of one thing, as another user, and what the owner's shell can do meanwhile and after
 * they were killed. Usage: bun hogs.ts [NAME...]. Exit status: how many hogs left something behind.
 */
import { boot } from "../combined/check.ts"
import { sh } from "../combined/driver.ts"
import { F, FileKind, I, MAX_FILES, MAX_PIPES, MAX_PROCS, P, PIPE_BASE, ProcState } from "../combined/kernel/layout.ts"
import type { SuspendHost } from "../combined/suspend-host.ts"
import { I32, Op, VOID } from "../combined/wasm-code.ts"
import { Head } from "../files/src/shared/layout.ts"
import { build, call, constant, DROP, I64, type Import, wide } from "./module.ts"
import { liveIn, makeStranger, NOT_DONE, OWNER, pause, within } from "./neighbour.ts"
import { brokenRules } from "./rules.ts"

const WASI = "wasi_snapshot_preview1"
const SLEEP: Import = { module: "runtime_proc", name: "clock_nanosleep", params: [I32, I32, I32, I32], results: [I32] }
const WRITE: Import = { module: WASI, name: "fd_write", params: [I32, I32, I32, I32], results: [I32] }
const DUP: Import = { module: "runtime_proc", name: "fd_dup", params: [I32, I32, I32], results: [I32] }
const PIPE: Import = { module: "runtime_proc", name: "pipe2", params: [I32, I32], results: [I32] }
const OPEN: Import = { module: WASI, name: "path_open", params: [I32, I32, I32, I32, I32, I64, I64, I32, I32], results: [I32] }
const CLOSE: Import = { module: WASI, name: "fd_close", params: [I32], results: [I32] }
const [TIME, PIECE, LETTER, NAME, OUT] = [0, 16, 32, 64, 128]
/** Seen from the directory that the program is given as descriptor 3. Its digits change. */
const FILE = "work/n00000000"
const DIGITS = 8
const LOWEST = 33
/** Calls `take` until it answers something else than 0, or below 0, prints that as a letter, and sleeps. */
function hog(imports: readonly Import[], take: readonly number[], pages = 1): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(OUT)
  const view = new DataView(bytes.buffer)
  view.setUint32(TIME, 1000, true)
  view.setUint32(PIECE, LETTER, true)
  view.setUint32(PIECE + 4, 1, true)
  bytes.set(new TextEncoder().encode(FILE), NAME)
  const report = constant(LETTER).concat([Op.LOCAL_GET, 0], constant(LOWEST), Op.I32_ADD, 0x3a, 0, 0, constant(1), constant(PIECE), constant(1), constant(OUT), call(1), DROP)
  const code = [Op.LOOP, VOID].concat(take, Op.LOCAL_TEE, 0, 0x45, Op.BR_IF, 0, Op.END, report, constant(1), constant(0), constant(TIME), constant(0), call(0), DROP)
  return build({ imports: [SLEEP, WRITE].concat(imports), functions: [{ code, locals: [I32], export: "_start" }], pages, data: [{ at: 0, bytes }] })
}
/** 0 while the answer is not negative, and then the errno. */
const errnoOf = (code: readonly number[]): number[] => code.concat(Op.LOCAL_TEE, 0, constant(0), 0x48, 0x04, I32, constant(0), Op.LOCAL_GET, 0, Op.I32_SUB, 0x05, constant(0), Op.END)
/** The next name: eight digits in base 16, letters from `0` on. */
const nextName = Array.from({ length: DIGITS }, (_, i) => i).flatMap((i) => {
  const at = NAME + FILE.length - DIGITS + i
  // digit = '0' + ((count >> 4 * i) & 15), where the count is at `OUT + 8`.
  return constant(at).concat(constant(OUT + 8), 0x28, 2, 0, constant(4 * i), Op.I32_SHR_U, constant(15), 0x71, constant(48), Op.I32_ADD, 0x3a, 0, 0)
}).concat(constant(OUT + 8), constant(OUT + 8), 0x28, 2, 0, constant(1), Op.I32_ADD, 0x36, 2, 0)
const CREATE = 1 | 4
const makeFile = nextName.concat(constant(3), constant(1), constant(NAME), constant(FILE.length), constant(CREATE), wide(0x42n), wide(0n), constant(0), constant(OUT), call(2))

interface Hog {
  readonly script: string
  readonly program?: Uint8Array<ArrayBuffer>
  /** How long it needs to take everything. */
  readonly restMs?: number
}
const many = (count: number): string => `i=0; while [ $i -lt ${count} ]; do /work/h & i=$((i+1)); done; wait`
const HOGS: Readonly<Record<string, Hog>> = {
  nothing: { script: "sleep 1000; :" },
  "sleeping processes": { script: "while :; do sleep 1000 & done" },
  "a fork bomb": { script: "b() { b | b & }; b; sleep 1000" },
  "a loop that never waits, in eight processes": { script: many(8), program: build({ functions: [{ code: [Op.LOOP, VOID, Op.BR, 0, Op.END], export: "_start" }] }) },
  descriptors: { script: many(20), program: hog([DUP], errnoOf(constant(0).concat(constant(0), constant(0), call(2)))) },
  // The same file again and again needs one row. These need a row each.
  "open files": { script: many(20), program: hog([OPEN], constant(3).concat(constant(1), constant(NAME), constant(FILE.length), constant(CREATE), wide(0x42n), wide(0n), constant(0), constant(OUT), call(2))) },
  pipes: { script: many(4), program: hog([PIPE], errnoOf(constant(OUT).concat(constant(0), call(2)))) },
  "files without bytes": { script: many(1), program: hog([OPEN, CLOSE], makeFile.concat(Op.LOCAL_TEE, 0, 0x04, I32, Op.LOCAL_GET, 0, 0x05, constant(OUT), 0x28, 2, 0, call(3), Op.END)), restMs: 6000 },
  "bytes in files": { script: "cat /dev/zero >/work/big; sleep 1000", restMs: 3000 },
  "memory, 1 GiB at a time": { script: many(12), program: hog([], constant(16384).concat(Op.MEMORY_GROW, 0, constant(-1), Op.I32_EQ), 1) },
}
/** What the owner wants to do. */
const PROBES: Readonly<Record<string, readonly [script: string, out: string]>> = {
  "start a program": ["clear >/dev/null; echo $?", "0\n"],
  "a pipeline of three": ["echo a | cat | cat", "a\n"],
  "write a file": ["echo a >/neighbour-new && cat /neighbour-new && rm /neighbour-new", "a\n"],
  "end the hog": ["kill -9 $HOG && echo ended", "ended\n"],
}
const PROBE_MS = 3000
/** 64 MiB, so that filling it does not take long. */
process.env.LAB_PAGES ??= "16384"

async function probe(host: SuspendHost, [script, right]: readonly [string, string], hogPid = 0): Promise<string> {
  const ran = sh(host, script.replace("$HOG", String(hogPid)), OWNER).catch((error: unknown) => ({ out: "", err: String(error), status: -1, ms: 0 }))
  const got = await within(ran, PROBE_MS)
  if (got === NOT_DONE) return `nothing after ${PROBE_MS} ms`
  return got.out === right ? `yes, ${got.ms.toFixed(1)} ms` : `NO: ${(got.err || got.out).trim().split("\n")[0]!.slice(0, 90)}`
}
function inUse({ kernel, files }: SuspendHost): Record<string, number> {
  const count = (length: number, is: (row: number) => boolean): number => Array.from({ length }, (_, row) => row).filter(is).length
  return {
    processes: count(MAX_PROCS, (slot) => kernel.proc(slot, P.State) !== ProcState.Free),
    files: count(MAX_FILES, (row) => kernel.fileWord(row, F.Kind) !== FileKind.Free),
    pipes: count(MAX_PIPES, (row) => kernel.words[PIPE_BASE + row * I.WORDS + I.State] !== 0),
    freePages: kernel.words[files.at.base + Head.PAGES_LEFT]!,
  }
}

let bad = 0
const wanted = process.argv.slice(2)
for (const [name, { script, program, restMs = 700 }] of Object.entries(HOGS)) {
  if (wanted.length > 0 && !wanted.includes(name)) continue
  const host = await boot(undefined, { diagnostic: () => {} })
  const { kernel, files } = host
  if (program) await files.put("/work/h", program, 0o755)
  for (const path of ["/work", "/tmp", "/home/user"]) {
    files.makeDirs(path)
    files.chown(1, path, 1000, 1000)
  }
  const free = inUse(host)
  const before = liveIn(kernel)
  let said = ""
  const running = sh(host, script, { stdout: (bytes) => void (said += new TextDecoder("latin1").decode(bytes)) })
  makeStranger(kernel, before)
  await pause(restMs)
  const full = inUse(host)
  const errnos = Array.from(new Set(said)).map((letter) => letter.charCodeAt(0) - LOWEST)
  console.log(`== ${name}: ${JSON.stringify(full)}${errnos.length > 0 ? `, it got errno ${errnos.join(", ")}` : ""}`)
  for (const [what, each] of Object.entries(PROBES)) console.log(`   ${what}: ${await probe(host, each, kernel.proc(liveIn(kernel).find((slot) => !before.includes(slot) && kernel.proc(slot, P.Parent) >= 0) ?? 0, P.Pid))}`)
  // All of its processes, again until none is left: a fork bomb makes new ones meanwhile.
  for (let round = 0; round < 50 && liveIn(kernel).length > before.length; round++) {
    for (const slot of liveIn(kernel)) if (kernel.proc(slot, P.Uid) === 1000) kernel.kill(kernel.proc(slot, P.Pid), 9)
    await pause(10)
  }
  await within(running, PROBE_MS)
  const left = inUse(host)
  const wrong = brokenRules(kernel, files)
  const leaks = (["processes", "files", "pipes"] as const).filter((what) => left[what] !== free[what])
  if (leaks.length > 0) wrong.push(`left in use: ${JSON.stringify(left)}, before: ${JSON.stringify(free)}`)
  const again = await probe(host, PROBES["a pipeline of three"]!)
  if (!again.startsWith("yes")) wrong.push(`afterwards, a pipeline: ${again}`)
  if (wrong.length > 0) bad++
  console.log(wrong.length > 0 ? `   WRONG afterwards: ${wrong.slice(0, 5).join("; ").slice(0, 600)}` : "   right afterwards")
}
process.exit(bad)

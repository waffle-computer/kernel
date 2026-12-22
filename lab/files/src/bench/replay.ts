import { newTime, setMs, type Time } from "../../../abi/time.ts"
import { newStat, ROOT_INO, Store } from "../store.ts"
import { seedTree, TreeFile } from "../tree-input.ts"
import { TreeStore } from "../tree-store.ts"
import { CallKind, runProgram, TraceRow } from "../wasi.ts"

export type Row = Omit<TraceRow, "args"> & { args: (string | number)[] }
export const COPY_NAME = "x"

/** What the real `cp` asks for, with every path made absolute. */
export async function record(files: readonly TreeFile[]): Promise<Row[]> {
  const cp = await WebAssembly.compileStreaming(fetch("/cp.wasm"))
  const store = new TreeStore()
  seedTree(store, files)
  const trace: TraceRow[] = []
  const got = runProgram({ module: cp, args: ["cp", "-r", "tree", COPY_NAME], store, cwd: "/work", trace })
  if (got.code !== 0) throw new Error(got.stderr)
  const paths = new Map<number, string>([[ROOT_INO, ""]])
  const visit = (ino: number): void => {
    for (const [name, entry] of store.nodes.get(ino)!.entries!) {
      if (!entry.node.entries) continue
      paths.set(entry.node.ino, `${paths.get(ino)}/${name}`)
      visit(entry.node.ino)
    }
  }
  visit(ROOT_INO)
  const pathed = new Set<string>([CallKind.OPEN, CallKind.STAT, CallKind.MKDIR, CallKind.CHMOD, CallKind.READLINK])
  return trace.map((row) => {
    if (!pathed.has(row.call)) return row as Row
    const [dir, path, ...rest] = row.args as [number, string, ...number[]]
    return { ...row, args: [path.startsWith("/") ? path : `${paths.get(dir)}/${path}`, ...rest] }
  })
}

/** The same calls again on `store`, without the program: what the store itself takes. Throws at a different answer. */
export function replayOn(store: Store, trace: readonly Row[]): void {
  const open = new Map<number, number>()
  for (const row of trace) {
    const got = again(store, open, row)
    if (got < 0 !== row.result < 0) throw new Error(`${row.call} ${row.args.join(" ")}: ${got}, not ${row.result}`)
    if (row.call === CallKind.OPEN && got >= 0) open.set(row.result, got)
  }
}
const buffer = new Uint8Array(1 << 20)
const stat = newStat()
/** A trace has milliseconds, or NaN for a time that stays. */
function timeOf(ms: number): Time | undefined {
  if (Number.isNaN(ms)) return undefined
  const time = newTime()
  setMs(time, ms)
  return time
}
/** The trace does not say which mode a call asked for. */
const MODE = 0o755
function again(store: Store, open: Map<number, number>, { call, args }: Row): number {
  const path = args[0] as string
  const n = args[1] as number
  switch (call) {
    case CallKind.STAT: return store.stat(ROOT_INO, path, n !== 0, stat)
    case CallKind.MKDIR: return store.mkdir(ROOT_INO, path, MODE)
    case CallKind.CHMOD: return store.chmod(ROOT_INO, path, MODE)
    case CallKind.READLINK: { const text = store.readlink(ROOT_INO, path); return typeof text === "number" ? text : 0 }
    case CallKind.OPEN: return store.open(ROOT_INO, path, n, args[2] as number)
  }
  const handle = open.get(args[0] as number)!
  switch (call) {
    case CallKind.FSTAT: return store.fstat(handle, stat)
    case CallKind.READ: return store.read(handle, buffer.subarray(0, Math.min(buffer.length, n)), args[2] as number)
    case CallKind.WRITE: return store.write(handle, buffer.subarray(0, n), args[2] as number)
    case CallKind.READDIR: return store.readdir(handle, n, () => true)
    case CallKind.CLOSE: return store.close(handle)
    case CallKind.UTIMES: return store.utimes(handle, timeOf(n), timeOf(args[2] as number))
    default: throw new Error(`no replay for ${call}`)
  }
}

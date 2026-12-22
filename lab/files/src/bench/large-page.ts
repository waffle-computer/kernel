import { Head, layoutOf, type Sizes } from "../shared/layout.ts"
import type { DiskOrder } from "./lab-disk-worker.ts"
import { type LargeOrder, LargeTask, type TreeList } from "./large-worker.ts"

const MIB = 1 << 20
const PROGRAM = 2
/** Page cache of the design: 8 MiB. */
const PAGES = 2048
interface Arg {
  /** `tree` is the list that LAB_TREE names, `files` has `count` of 2 KiB in directories of 100, `big` is one file of `mib`. */
  kind: "tree" | "files" | "big"
  count?: number
  mib?: number
  cap?: number
  /** Kept in the browser's cache and the system's, unless this is set. */
  cold?: boolean
  /** Rows for files in memory. Without this, all have one. */
  rows?: number
  /** Only open it this many times and walk through it twice, instead of everything else. */
  opens?: number
}
const forget = (): Promise<void> => (globalThis as unknown as { forgetCache?: () => Promise<void> }).forgetCache?.() ?? Promise.resolve()

function hear<T>(worker: Worker, key: string, message: unknown): Promise<T> {
  return new Promise((resolve, reject) => {
    worker.onerror = (e) => reject(new Error(e.message))
    worker.onmessage = (e: MessageEvent<Record<string, unknown>>) => {
      if (e.data.error) reject(new Error(String(e.data.error)))
      else if (key in e.data) resolve((key === "ready" ? e.data : e.data[key]) as T)
    }
    worker.postMessage(message)
  })
}

const numbered = (count: number): TreeList => ({
  directories: Array.from({ length: Math.ceil(count / 100) }, (_, i) => [0, `directory-${i}`]),
  files: Array.from({ length: count }, (_, i) => [1 + Math.floor(i / 100), `file-${i}.txt`, 2048]),
  links: [],
})
function sizesFor(tree: TreeList | undefined, rows = Infinity): Sizes {
  const files = tree ? tree.files.length + tree.directories.length + tree.links.length : 100
  // A long name, and what a link says, take slots of 56 bytes.
  const slots = tree ? tree.files.concat(tree.links as never, tree.directories as never).reduce((sum, [, name, more]) => sum + 1 + (name.length > 28 ? Math.ceil(name.length / 56) : 0) + (typeof more === "string" ? Math.ceil((more as string).length / 56) : 0), 0) : 100
  return { inodes: Math.min(rows, Math.ceil(files * 1.05) + 100), dentries: Math.min(rows * 2, Math.ceil(slots * 1.05) + 100), handles: 256, pages: PAGES }
}

interface Session { readonly mounted: object; run(task: LargeTask): Promise<object>; counted(): object; stop(): Promise<void> }
async function open(name: string, sizes: Sizes, arg: Arg, tree?: TreeList): Promise<Session> {
  const at = layoutOf(sizes)
  const memory = new SharedArrayBuffer(at.bytes)
  const w = new Int32Array(memory)
  const disk = new Worker("/lab-disk-worker.js", { type: "module" })
  const program = new Worker("/large-worker.js", { type: "module" })
  const started = performance.now()
  const mounted = await hear<object>(disk, "ready", { memory, at, name } satisfies DiskOrder)
  const mountMs = performance.now() - started
  let isFirst = true
  return {
    mounted: { mountMs, sharedMiB: at.bytes / MIB, ...mounted },
    run(task) {
      const order: LargeOrder = { memory, at, owner: PROGRAM, task, tree: isFirst ? tree : undefined, cap: arg.cap ?? Infinity, mib: arg.mib ?? 0 }
      isFirst = false
      return hear<object>(program, "done", order)
    },
    counted: () => ({ commits: w[Head.COMMITS], checkpoints: w[Head.CHECKPOINTS], checkpointMs: w[Head.CHECKPOINT_US]! / 1000, checkpointMiB: w[Head.CHECKPOINT_BYTES]! / MIB, writeMs: w[Head.WRITE_US]! / 1000, flushMs: w[Head.FLUSH_US]! / 1000, longestFlushMs: w[Head.FLUSH_MAX_US]! / 1000, lockHeldMs: w[Head.LOCK_US]! / 1000, lockHeldMostMs: w[Head.LOCK_MAX_US]! / 1000, pagesIn: w[Head.PAGES_IN], pagesOut: w[Head.PAGES_OUT], directoriesIn: w[Head.NAMES_IN], directoriesOut: w[Head.NAMES_OUT] }),
    async stop() {
      program.terminate()
      disk.terminate()
      Atomics.add(w, Head.DISK_WAKE, 1)
      Atomics.notify(w, Head.DISK_WAKE)
    },
  }
}

;(globalThis as unknown as { lab: unknown }).lab = async (arg: Arg) => {
  const tree = arg.kind === "tree" ? ((await (await fetch("/tree.json")).json()) as TreeList) : arg.kind === "files" ? numbered(arg.count!) : undefined
  const sizes = sizesFor(tree, arg.rows)
  const out: Record<string, unknown> = { arg, files: tree?.files.length, directories: tree?.directories.length, links: tree?.links.length }
  const visit = async (what: string, tasks: LargeTask[], isNew: boolean): Promise<void> => {
    if (arg.cold && !isNew) await forget()
    const session = await open("large", sizes, arg, isNew ? tree : undefined)
    const part: Record<string, unknown> = { mounted: session.mounted }
    out[what] = part
    try {
      for (const [i, task] of tasks.entries()) part[`${i} ${task}`] = await session.run(task)
      part.disk = session.counted()
    } finally {
      await session.stop()
    }
  }
  try {
    if (arg.kind === "big") {
      await visit("write", [LargeTask.WRITE_BIG], true)
      await visit("again", [LargeTask.READ_BIG, LargeTask.CUT_BIG], false)
      await visit("deleted", [LargeTask.SYNC], false)
    } else if (arg.opens) {
      await visit("fill", [LargeTask.FILL], true)
      for (let i = 0; i < arg.opens; i++) await visit(`open ${i}`, [LargeTask.WALK, LargeTask.WALK], false)
    } else {
      await visit("fill", [LargeTask.FILL, LargeTask.WALK, LargeTask.STAT], true)
      await visit("again", [LargeTask.WALK, LargeTask.WALK, LargeTask.STAT, LargeTask.READ, LargeTask.SYNC], false)
      await visit("delete", [LargeTask.WALK, LargeTask.DELETE], false)
      await visit("deleted", [LargeTask.WALK], false)
    }
  } catch (error) {
    out.failed = { ok: false, error: String((error as Error).message).slice(0, 1500) }
  }
  return out
}

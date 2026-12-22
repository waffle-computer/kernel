/// <reference lib="webworker" />
import { askLoad } from "../shared/disk-loop.ts"
import { Layout } from "../shared/layout.ts"
import { LogWriter } from "../shared/log-file.ts"
import type { DiskFile } from "../shared/disk-file.ts"
import { OwnerStore } from "../shared/owner-store.ts"
import { ReadMode, SharedStore } from "../shared/shared-store.ts"
import { newStat, OpenFlag, ROOT_INO, Store } from "../store.ts"
import { buildTree, checkCopy, must, seedTree } from "../tree-input.ts"
import { TreeLog } from "../tree-log.ts"
import { TreeStore } from "../tree-store.ts"
import { runProgram } from "../wasi.ts"
import { COPY_NAME, record, replayOn } from "./replay.ts"
import { summary, Summary } from "./stats.ts"

export interface CallsOrder {
  kind: "tree" | "shared" | "owner"
  lane?: SharedArrayBuffer
  bell?: SharedArrayBuffer
  readMode?: ReadMode
  durable: boolean
  memory?: SharedArrayBuffer
  at?: Layout
  owner: number
  budget: number
}
const CALLS_PER_SAMPLE = 200

async function makeStore(order: CallsOrder): Promise<Store> {
  if (order.kind === "shared") {
    const store = new SharedStore(order.memory!, order.at!, order.owner)
    store.readMode = order.readMode ?? ReadMode.SEQUENCE
    store.onSync = () => store.waitSync(store.askSync())
    store.loader = { load: (ino, first, count) => askLoad(store.w, store.owner, ino, first, count) }
    return store
  }
  if (order.kind === "owner") return new OwnerStore(order.memory!, order.at!, order.owner, order.lane!, order.bell!)
  const store = new TreeStore()
  if (!order.durable) return store
  const root = await navigator.storage.getDirectory()
  const file = await root.getFileHandle("tree-log", { create: true })
  const handle = await (file as unknown as { createSyncAccessHandle(): Promise<DiskFile> }).createSyncAccessHandle()
  new TreeLog(store, LogWriter.create(handle, 1))
  return store
}

async function run(order: CallsOrder): Promise<unknown> {
  const names = ["cp", "find", "rg", "rm"] as const
  const modules = await Promise.all(names.map(async (n) => WebAssembly.compileStreaming(fetch(`/${n}.wasm`))))
  const [cp, find, rg, rm] = modules as [WebAssembly.Module, WebAssembly.Module, WebAssembly.Module, WebAssembly.Module]
  const store = await makeStore(order)
  const { files } = buildTree()
  seedTree(store, files)
  must(store.sync(), "first sync")
  const program = (module: WebAssembly.Module, args: string[]): Uint8Array => {
    const got = runProgram({ module, args, store, cwd: "/work" })
    if (got.code !== 0) throw new Error(`${args.join(" ")}: ${got.code} ${got.stderr}`)
    return got.stdout
  }
  const lines = (out: Uint8Array): number => out.reduce((n, b) => n + (b === 10 ? 1 : 0), 0)
  const times: Record<string, number[]> = { cp: [], sync: [], "cp and sync": [], find: [], rg: [], rm: [] }
  const timed = <T>(name: string, what: () => T): T => {
    const t = performance.now()
    const result = what()
    times[name]!.push(performance.now() - t)
    return result
  }
  const first: Record<string, number> = {}
  const end = performance.now() + order.budget
  for (let i = 0; i < 60 && (i < 8 || performance.now() < end); i++) {
    const t = performance.now()
    timed("cp", () => program(cp, ["cp", "-r", "tree", "x"]))
    if (order.durable) timed("sync", () => must(store.sync(), "sync"))
    times["cp and sync"]!.push(performance.now() - t)
    // Right results before times: every byte of the first and last copies, and the counts of each round.
    if (i < 2) checkCopy(store, "x", files)
    const found = lines(timed("find", () => program(find, ["find", "tree", "-type", "f"])))
    const matched = lines(timed("rg", () => program(rg, ["rg", "-o", "WAFFLE_NEEDLE_", "tree"])))
    if (found !== 200 || matched !== 481) throw new Error(`find ${found}, rg ${matched}`)
    if (i === 0) for (const [name, t] of Object.entries(times)) if (t.length > 0) first[name] = t[0]!
    timed("rm", () => program(rm, ["rm", "-r", "x"]))
    if (order.durable) must(store.sync(), "sync")
  }
  const out: Record<string, unknown> = { first }
  for (const [name, t] of Object.entries(times)) if (t.length > 0) out[name] = summary(t.slice(3))
  const trace = await record(files)
  const replays: number[] = []
  const until = performance.now() + order.budget / 3
  for (let i = 0; i < 40 && (i < 8 || performance.now() < until); i++) {
    const t = performance.now()
    replayOn(store, trace)
    replays.push(performance.now() - t)
    program(rm, ["rm", "-r", COPY_NAME])
    if (order.durable) must(store.sync(), "sync")
  }
  out["the calls of cp without cp"] = summary(replays.slice(3))
  out["one call (us)"] = singleCalls(store, order.budget / 2)
  return out
}

/** One call at a time, in batches of 200, after the programs have warmed the store up. */
function singleCalls(store: Store, budget: number): Record<string, Summary> {
  const dir = must(store.open(ROOT_INO, "work/tree", OpenFlag.READ | OpenFlag.DIRECTORY, 0), "open tree")
  const root = ROOT_INO
  const first = nameIn(store, dir)
  const sub = must(store.open(ROOT_INO, `work/tree/${first}`, OpenFlag.READ | OpenFlag.DIRECTORY, 0), "open sub")
  const path = `/work/tree/${first}/${nameIn(store, sub)}`
  const s = newStat()
  const page = new Uint8Array(4096).fill(3)
  const little = new Uint8Array(100).fill(4)
  const into = new Uint8Array(65536)
  must(store.mkdir(root, "/work/one", 0o755), "mkdir")
  const h = must(store.open(root, path, OpenFlag.READ, 0), "open")
  const own = must(store.open(root, "/work/one/file", OpenFlag.CREAT | OpenFlag.WRITE | OpenFlag.READ, 0o644), "open own")
  must(store.write(own, new Uint8Array(65536), 0), "write own")
  let n = 0
  const calls: Record<string, (i: number) => unknown> = {
    "stat, 4 names deep": () => store.stat(root, path, true, s),
    "stat, no such name": () => store.stat(root, "/work/tree/none", true, s),
    fstat: () => store.fstat(h, s),
    "open and close": () => store.close(store.open(root, path, OpenFlag.READ, 0)),
    "read a whole 5.5 KB file": () => store.read(h, into, 0),
    "read 100 bytes": () => store.read(h, little, 500),
    "write 4 KiB in place": (i) => store.write(own, page, (i & 15) * 4096),
    "write 100 bytes in place": (i) => store.write(own, little, i * 100),
    "list 10 names": () => store.readdir(sub, 0, () => true),
    "create, write 5.5 KB and close": () => {
      const made = store.open(root, `/work/one/n${n++}`, OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
      store.write(made, into.subarray(0, 5500), 0)
      store.close(made)
    },
    "rename over": (i) => store.rename(root, `/work/one/n${n - 1 - (i % 100)}`, root, "/work/one/target"),
    unlink: () => 0,
  }
  // Every created file is removed again, so "unlink" times real names.
  const out: Record<string, number[]> = {}
  const end = performance.now() + budget
  for (let round = 0; round < 40 && (round < 8 || performance.now() < end); round++) {
    const from = n
    for (const [name, call] of Object.entries(calls)) {
      const count = name === "rename over" ? 100 : CALLS_PER_SAMPLE
      const run = name === "unlink" ? (i: number) => store.unlink(root, `/work/one/n${from + i}`) : call
      const t = performance.now()
      for (let i = 0; i < count; i++) run(i)
      ;(out[name] ??= []).push(((performance.now() - t) * 1000) / count)
    }
    store.sync()
  }
  return Object.fromEntries(Object.entries(out).map(([name, t]) => [name, summary(t.slice(2))]))
}
function nameIn(store: Store, handle: number): string {
  let found = ""
  store.readdir(handle, 2, (name) => ((found = name), false))
  return found
}

addEventListener("message", (event: MessageEvent<CallsOrder>) => {
  run(event.data).then((ok) => postMessage({ ok }), (error: unknown) => postMessage({ error: String((error as Error).stack ?? error) }))
})

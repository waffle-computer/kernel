import { layoutOf, LAB_SIZES } from "./shared/layout.ts"
import { SharedStore, ReadMode } from "./shared/shared-store.ts"
import { buildTree, checkCopy, seedTree } from "./tree-input.ts"
import { TreeStore } from "./tree-store.ts"
import { runProgram } from "./wasi.ts"
import type { Store } from "./store.ts"
const PROGRAMS = "/work/reports/waffle-speed/harness-scoreboard/.cache/programs/programs-v0.0.43/"
const load = async (n: string) => new WebAssembly.Module(await Bun.file(`${PROGRAMS}${n}.wasm`).arrayBuffer())
const { files } = buildTree()
const [cp, find, rg, rm] = await Promise.all(["cp", "find", "rg", "rm"].map(load))
const sizes = LAB_SIZES
function shared(durable: boolean) { const at = layoutOf(sizes); const mem = new SharedArrayBuffer(at.bytes); SharedStore.format(mem, at, durable); return new SharedStore(mem, at, 1) }
const run = (name: string, store: Store) => {
  seedTree(store, files)
  const c = runProgram({ module: cp!, args: ["cp", "-r", "tree", "t"], store, cwd: "/work" })
  if (c.code !== 0) throw new Error(c.stderr)
  checkCopy(store, "t", files)
  const f = runProgram({ module: find!, args: ["find", "tree", "-type", "f"], store, cwd: "/work" })
  const g = runProgram({ module: rg!, args: ["rg", "-o", "WAFFLE_NEEDLE_", "tree"], store, cwd: "/work" })
  const lines = (r: { stdout: Uint8Array }) => new TextDecoder().decode(r.stdout).split("\n").length - 1
  if (lines(f) !== 200 || lines(g) !== 481) throw new Error(`${lines(f)} ${lines(g)} ${f.stderr} ${g.stderr}`)
  const times: number[] = []
  for (let i = 0; i < 60; i++) {
    const t = performance.now()
    const c = runProgram({ module: cp!, args: ["cp", "-r", "tree", "x"], store, cwd: "/work" })
    times.push(performance.now() - t)
    if (c.code !== 0) throw new Error(c.stderr)
    const d = runProgram({ module: rm!, args: ["rm", "-r", "x"], store, cwd: "/work" })
    if (d.code !== 0) throw new Error(d.stderr)
  }
  const s = times.slice(20).sort((a, b) => a - b)
  console.log(name, "cp -r 200 files: p50", s[s.length >> 1]!.toFixed(2), "min", s[0]!.toFixed(2), "ms (first", times[0]!.toFixed(2), ")")
}
run("tree      ", new TreeStore())
run("shared    ", shared(false))
const locked = shared(false); locked.readMode = ReadMode.LOCK
run("shared, lock for reads", locked)

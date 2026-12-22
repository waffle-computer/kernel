import { buildTree, checkCopy, seedTree } from "./tree-input.ts"
import { TreeStore } from "./tree-store.ts"
import { runProgram, TraceRow } from "./wasi.ts"
const PROGRAMS = "/work/reports/waffle-speed/harness-scoreboard/.cache/programs/programs-v0.0.43/"
const load = async (n: string) => new WebAssembly.Module(await Bun.file(`${PROGRAMS}${n}.wasm`).arrayBuffer())
const { files, needles } = buildTree()
console.log("tree bytes", files.reduce((s, f) => s + f.bytes.length, 0), "file 0", files[0]!.bytes.length, "needles", needles)
const store = new TreeStore()
seedTree(store, files)
const [cp, find, rg] = await Promise.all(["cp", "find", "rg"].map(load))
for (const [name, module, args] of [["cp", cp!, ["cp", "-r", "tree", "t"]], ["find", find!, ["find", "tree", "-type", "f"]], ["rg", rg!, ["rg", "-o", "WAFFLE_NEEDLE_", "tree"]]] as const) {
  const trace: TraceRow[] = []
  const counts = new Map<string, number>()
  const r = runProgram({ module, args, store, cwd: "/work", trace, counts })
  const lines = new TextDecoder().decode(r.stdout).split("\n").length - 1
  console.log(name, "exit", r.code, "stdout lines", lines, r.stderr.slice(0, 300))
  console.log("  imports", [...counts].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}:${v}`).join(" "))
  const by = new Map<string, number>()
  for (const t of trace) by.set(t.call, (by.get(t.call) ?? 0) + 1)
  console.log("  store calls", trace.length, JSON.stringify(Object.fromEntries(by)))
  if (name === "cp") { checkCopy(store, "t", files); console.log("  copy ok"); console.log(trace.slice(0, 40).map((t) => `${t.call}(${t.args.join(",")})=${t.result}`).join("\n")) }
}
const times: number[] = []
for (let i = 0; i < 30; i++) { const t = performance.now(); runProgram({ module: cp!, args: ["cp", "-r", "tree", `t${i}`], store, cwd: "/work" }); times.push(performance.now() - t) }
console.log("cp ms (JSC)", times.map((t) => t.toFixed(2)).join(" "))

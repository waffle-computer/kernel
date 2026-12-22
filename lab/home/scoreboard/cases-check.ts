/** Run the scoreboard's cases on the prototype under Bun and compare with the harness's expected results. */
import { boot } from "../check.ts"
import { ENV } from "../load.ts"
import { buildInputs, CaseId, GEN_AWK, GUEST_SCRIPT, PYTHON_SCRIPT } from "./board/lib/cases.ts"
import { buildExpected } from "./board/lib/expected.ts"

const kernel = await boot()
const inputs = buildInputs()
const text = new TextEncoder()
const files: readonly (readonly [string, Uint8Array])[] = [
  ["b.sh", text.encode(GUEST_SCRIPT)], ["gen.awk", text.encode(GEN_AWK)], ["bench.py", text.encode(PYTHON_SCRIPT)],
  ["data4m", inputs.data4m], ["lines20k", inputs.lines20k],
]
for (const [rel, bytes] of files) kernel.tree.install(`/work/${rel}`, bytes)
for (const { rel, bytes } of inputs.tree) kernel.tree.install(`/work/tree/${rel}`, bytes)
const expected = buildExpected(inputs)
const wanted = (process.argv[2] ?? "check,clear1,clear20,ext20,pmin,pdata,loop50k,sha,sort,create200,copy200,walk,grep,rg,git").split(",") as CaseId[]
for (const id of wanted) {
  for (let i = 1; i <= 3; i++) {
    let out = ""
    let err = ""
    let started = 0
    let ms = 0
    const exit = await kernel.run({
      argv: ["/usr/bin/dash", "/work/b.sh", id, String(i)], env: ENV, cwd: "/work",
      stdout: (bytes) => {
        const more = new TextDecoder().decode(bytes)
        if (more.includes(`@S${i}@`)) started = performance.now()
        if (more.includes(`@E${i}:`)) ms = performance.now() - started
        out += more
      },
      stderr: (bytes) => void (err += new TextDecoder().decode(bytes)),
    })
    const result = new RegExp(`@R${i}:([^@]*)@`).exec(out)?.[1]?.trim()
    const right = result === (id === CaseId.CLEAR1 ? "11" : expected[id]) && /@E\d+:0@/.test(out)
    console.log(id, `${ms.toFixed(1)} ms`, right ? "right" : `WRONG ${JSON.stringify({ result, want: expected[id], out: out.slice(0, 300), err: err.slice(0, 500), exit })}`, kernel.processCount)
  }
}
process.exit(0)

/** What `both.sh` found. Usage: bun both-read.ts [--all] FILE.jsonl... */
import { basename } from "node:path"

interface Row {
  readonly name?: string
  readonly right?: boolean
  readonly ms?: number
  readonly problem?: string
  readonly numbers?: object
  readonly total?: number
  readonly bad?: number
}
const isAll = process.argv[2] === "--all"
const all = new Map<string, { right: number; wrong: number }>()
for (const path of process.argv.slice(isAll ? 3 : 2)) {
  const file = basename(path, ".jsonl")
  const side = file.replace(/-\d+$/, "")
  const sum = all.get(side) ?? { right: 0, wrong: 0 }
  all.set(side, sum)
  const rows = (await Bun.file(path).text()).split("\n").filter(Boolean).map((line) => JSON.parse(line) as Row)
  if (!rows.some(({ total }) => total !== undefined)) console.log(file, "DID NOT END")
  for (const { name, right, ms, problem, numbers } of rows) {
    if (name === undefined) {
      if (isAll) console.log(file, JSON.stringify(numbers))
      continue
    }
    if (right) sum.right++
    else sum.wrong++
    if (!right || isAll) console.log(file, right ? "right" : "WRONG", JSON.stringify(name).slice(0, 90), ms, problem?.slice(0, 700) ?? "")
  }
}
for (const [side, { right, wrong }] of all) console.log(side, `${right} of ${right + wrong} right`)

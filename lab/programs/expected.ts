/** Keep what the cases print on this Linux machine. Usage: bun expected.ts [WORDS that a script must contain] */
import { CASES } from "./cases.ts"
import { type Answer, onLinux } from "./linux.ts"

const FILE = `${import.meta.dir}/expected.json`
const known = (await Bun.file(FILE).exists()) ? ((await Bun.file(FILE).json()) as Record<string, Answer>) : {}
const words = process.argv[2]
const answers: Record<string, Answer> = {}
await Promise.all(CASES.map(async ({ script }) => {
  if (words !== undefined && !script.includes(words) && known[script]) return void (answers[script] = known[script])
  const { out, err, status } = await onLinux(script)
  if (err) console.log(JSON.stringify(script).slice(0, 100), err.slice(0, 300))
  answers[script] = { out, status }
}))
await Bun.write(FILE, `${JSON.stringify(Object.fromEntries(CASES.map(({ script }) => [script, answers[script]!])), null, 1)}\n`)

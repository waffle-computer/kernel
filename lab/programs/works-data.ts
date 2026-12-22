/** What the works of `works.ts` read. Usage: bun works-data.ts READLINE_CHECKOUT OUT_DIRECTORY. The page gets it as `/data`. */
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { SCRATCH } from "../combined/places.ts"
import { buildInputs, PYTHON_SCRIPT } from "../home/scoreboard/board/lib/cases.ts"

const [readline, out] = process.argv.slice(2) as [string, string]
const PACK = ["--sort=name", "--mtime=@1700000000", "--owner=0", "--group=0", "--format=ustar"]
const UNUSED = ["doc", "examples/rlfe", "CHANGELOG", "CHANGES"]
/** The only thing in `doc` that `configure` reads. */
const KEPT = "doc/Makefile.in"
/** With a copy of the tree beside it, all fits in the 4,096 files that the new kernel's store has room for today. */
const DIRECTORIES = 120
const FILES_EACH = 12
const LONGEST = 6000
/** The steps of its `make static`, as `make -n` printed them after `./configure CC=cc --disable-shared`. */
const STEPS = `${import.meta.dir}/works/steps`

const scratch = await mkdtemp(`${SCRATCH}/redesign-programs-`)
try {
  const [source, tree] = [`${scratch}/readline`, `${scratch}/tree`]
  await mkdir(source)
  await Bun.$`git -C ${readline} archive HEAD | tar -x -C ${source}`
  for (const name of UNUSED) await rm(`${source}/${name}`, { recursive: true })
  await Bun.write(`${source}/${KEPT}`, Bun.file(`${readline}/${KEPT}`))
  await Bun.write(`${source}/steps`, Bun.file(STEPS))
  await Bun.$`tar ${PACK} -cf ${out}/readline.tar -C ${source} .`
  let random = 42
  const next = (below: number): number => (random = (random * 69069 + 1) % 2147483648) % below
  for (let d = 0; d < DIRECTORIES; d++) {
    const dir = `${tree}/tree/p${d % 10}/d${d}`
    await mkdir(dir, { recursive: true })
    for (let f = 0; f < FILES_EACH; f++) {
      const lines = Array.from({ length: next(LONGEST) >> 5 }, (_, i) => `line ${i} of ${f} in ${d}: ${next(1e9)}`)
      await Bun.write(`${dir}/file${f}.txt`, `${lines.join("\n")}\n`)
    }
  }
  await Bun.$`tar ${PACK} -cf ${out}/tree.tar -C ${tree} tree`
  const { data4m, lines20k, tree: board } = buildInputs()
  const inputs = `${scratch}/inputs`
  for (const { rel, bytes } of board) await Bun.write(`${inputs}/tree/${rel}`, bytes)
  await Bun.write(`${inputs}/data4m`, data4m)
  await Bun.write(`${inputs}/lines20k`, lines20k)
  await Bun.write(`${inputs}/bench.py`, PYTHON_SCRIPT)
  await Bun.$`tar ${PACK} -cf ${out}/board.tar -C ${inputs} .`
} finally {
  await rm(scratch, { recursive: true, force: true })
}

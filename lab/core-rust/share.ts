/**
 * How many of the five calls a command makes, and how many of them the Rust module leaves to TypeScript. The command runs as in
 * a page that has been in use for a while: everything once before it counts. Usage: LAB_CORE=rust-checked bun share.ts [NAME...]
 */
import { boot } from "../combined/check.ts"
import { sh } from "../combined/driver.ts"
import { PYTHON_MODULES } from "../combined/places.ts"
import type { SuspendHost } from "../combined/suspend-host.ts"
import { type Tally, tallyOf } from "./checked.ts"

const PYTHON_LIB = "/usr/local/lib/python3.15"
async function installPython(host: SuspendHost): Promise<void> {
  const files = await new Bun.Archive(await Bun.file(PYTHON_MODULES).bytes()).files()
  for (const [path, file] of files) await host.files.put(path.replace("Lib", PYTHON_LIB), await file.bytes())
  host.files.makeDirs(`${PYTHON_LIB}/lib-dynload`)
}
/** A tree of 1,000 small files, 200 larger ones, and a repository. */
const PREPARE = `cd /work; export HOME=/work
mkdir many tree text; i=0; while [ $i -lt 1000 ]; do echo $i >many/f$i; i=$((i+1)); done
for a in 1 2 3 4 5 6 7 8 9 10; do mkdir tree/$a; for b in 1 2 3 4 5 6 7 8 9 10; do mkdir tree/$a/$b; for c in 1 2 3 4 5; do echo x >tree/$a/$b/$c.ts; done; done; done
i=0; while [ $i -lt 200 ]; do seq $i $((i+300)) >text/t$i; i=$((i+1)); done
git config --global user.name a; git config --global user.email a@b; git init -q -b main repo && cp -r tree repo/tree && cd repo && git add . && git commit -q -m one && echo 1 >new && echo 2 >tree/1/1/1.ts`
const ROUND = `for i in 1 2 3 4 5 6 7 8 9 10; do mkdir -p s/$i; cp text/t$i s/$i/a; wc -l <s/$i/a >s/$i/n; grep -c 1 s/$i/a >>s/$i/n; cat s/$i/n | head -n 1; x=$(ls s/$i); [ -f s/$i/n ] && echo "$x"; done; rm -r s`
const COMMANDS: Readonly<Record<string, string>> = {
  "ls -l": "ls -l many | wc -l",
  "find": "find tree -name '*3.ts' | wc -l",
  "grep -r": "grep -r 299 text | wc -l",
  "dash script": ROUND,
  "bash script": `bash -c '${ROUND}'`,
  "pipeline": "cat text/* | grep 9 | sort | wc -l",
  "git status": "cd repo; HOME=/work git status --short | cat",
  "git log": "cd repo; HOME=/work git log --oneline | wc -l",
  "python3 sum": "python -c 'print(sum(range(100000)))'",
  "python3 modules": "python -c 'import json, re, argparse, collections, dataclasses, pathlib; print(1)'",
  "clear": "i=0; while [ $i -lt 100 ]; do clear >/dev/null; i=$((i+1)); done; echo $i",
  "cp -r": "cp -r text copy; ls copy | wc -l; rm -r copy",
}
async function checked(host: SuspendHost, script: string): Promise<string> {
  const { out, err, status } = await sh(host, script)
  if (status !== 0) throw new Error(`${script}: ${status} ${out.slice(0, 300)} ${err.slice(0, 600)}`)
  return out
}
function row(name: string, { calls, paths }: Tally, out: string): void {
  const text = Object.entries(calls).filter(([, { taken, missed }]) => taken + missed > 0).map(([call, { taken, missed }]) => `${call} ${taken}+${missed}`)
  const all = Object.values(calls)
  const inRust = all.reduce((sum, { taken }) => sum + taken, 0)
  const others = all.reduce((sum, { missed }) => sum + missed, 0)
  console.log(`${name}: ${inRust} in Rust, ${others} in TypeScript (${((100 * others) / (inRust + others)).toFixed(1)}%) | ${text.join(", ")} | ${JSON.stringify(out.slice(0, 40))}`)
  for (const [path, count] of Array.from(paths).sort(([, a], [, b]) => b - a).slice(0, 8)) console.log(`    ${count} ${path}`)
}
const host = await boot()
const tally = tallyOf(host.core)
if (!tally) throw new Error("only the build for tests counts: LAB_CORE=rust-checked")
await installPython(host)
await checked(host, PREPARE)
const wanted = process.argv.slice(2)
for (const [name, script] of Object.entries(COMMANDS)) {
  if (wanted.length > 0 && !wanted.includes(name)) continue
  await checked(host, script)
  tally.clear()
  row(name, tally, await checked(host, script))
}
process.exit(0)

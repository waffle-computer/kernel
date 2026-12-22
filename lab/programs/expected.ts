/**
 * Run the cases on this Linux machine, where the directories have the names they have in the page, and keep what they
 * print. Usage: bun expected.ts [WORDS that a script must contain]
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { ENV } from "../combined/driver.ts"
import { CASES } from "./cases.ts"

export interface Answer { readonly out: string; readonly status: number }
const FILE = `${import.meta.dir}/expected.json`
const known = (await Bun.file(FILE).exists()) ? ((await Bun.file(FILE).json()) as Record<string, Answer>) : {}
const words = process.argv[2]
const answers: Record<string, Answer> = {}
await Promise.all(CASES.map(async ({ script }) => {
  if (words !== undefined && !script.includes(words) && known[script]) return void (answers[script] = known[script])
  const scratch = await mkdtemp("/work/tmp/redesign-programs-")
  try {
    for (const name of ["work", "tmp"]) await mkdir(`${scratch}/${name}`)
    const system = ["--ro-bind", "/usr", "/usr", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib", "/lib64", "--symlink", "usr/bin", "/bin", "--symlink", "usr/bin", "/sbin", "--ro-bind", "/etc", "/etc"]
    const run = Bun.spawn(["bwrap", ...system, "--dev", "/dev", "--proc", "/proc", "--bind", `${scratch}/work`, "/work", "--bind", `${scratch}/tmp`, "/tmp", "--dir", "/home/user", "--chdir", "/work", "--unshare-pid", "--die-with-parent", "bash", "-c", script], { env: ENV, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
    const [out, err, status] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited])
    if (err) console.log(JSON.stringify(script).slice(0, 100), err.slice(0, 300))
    answers[script] = { out, status }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}))
await Bun.write(FILE, `${JSON.stringify(Object.fromEntries(CASES.map(({ script }) => [script, answers[script]!])), null, 1)}\n`)

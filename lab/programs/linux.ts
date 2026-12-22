/** Run a script on this Linux machine, where the directories have the names they have in the page. */
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { ENV } from "../combined/driver.ts"

export interface Answer { readonly out: string; readonly status: number }
const SYSTEM = ["--ro-bind", "/usr", "/usr", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib", "/lib64", "--symlink", "usr/bin", "/bin", "--symlink", "usr/bin", "/sbin", "--ro-bind", "/etc", "/etc", "--dev", "/dev", "--proc", "/proc", "--dir", "/home/user", "--unshare-pid", "--die-with-parent"]
export interface Extra {
  /** Directories of this machine and where the script sees them. */
  readonly seen?: Readonly<Record<string, string>>
  readonly path?: string
  /** What goes before the script, in the same directory. */
  readonly before?: string
}
export async function onLinux(script: string, { seen = {}, path = ENV.PATH, before }: Extra = {}): Promise<Answer & { readonly err: string }> {
  const scratch = await mkdtemp("/work/tmp/redesign-programs-")
  try {
    for (const name of ["work", "tmp"]) await mkdir(`${scratch}/${name}`)
    const own = Object.entries(seen).flatMap(([from, to]) => ["--ro-bind", from, to])
    const start = async (text: string): Promise<Answer & { readonly err: string }> => {
      const run = Bun.spawn(["/usr/bin/bwrap", ...SYSTEM, "--bind", `${scratch}/work`, "/work", "--bind", `${scratch}/tmp`, "/tmp", ...own, "--chdir", "/work", "/usr/bin/bash", "-c", text], { env: { ...ENV, PATH: path }, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
      const [out, err, status] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited])
      return { out, err, status }
    }
    if (before) await start(before)
    return await start(script)
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

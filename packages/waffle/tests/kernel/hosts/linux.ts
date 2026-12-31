/** Real Linux, with the folders that a case has in the kernels. It shows whether a case expects the right thing. */
import { existsSync, readlinkSync } from "node:fs"
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import type { Terminal } from "../../programs/case.ts"
import {
  COLUMNS,
  ENV,
  HUNG,
  type Machine,
  modeOf,
  placeOf,
  type Ran,
  ROWS,
  type Run,
  type TextFiles,
  WORK,
} from "./machine.ts"
import { Talk } from "./talk.ts"

const SYSTEM = [
  "/usr/bin/bwrap --die-with-parent --unshare-user --unshare-pid --unshare-net --unshare-uts",
  "--uid 1000 --gid 1000 --hostname waffle --ro-bind /usr /usr --ro-bind /etc /etc",
  "--dev /dev --proc /proc",
]
  .join(" ")
  .split(" ")
/** Links to folders in `/usr`, which not every Linux has in the same way. */
const LINKS = ["/bin", "/sbin", "/lib", "/lib64"]
const links = (): string[] =>
  LINKS.filter((path) => existsSync(path)).flatMap((path) => [
    "--symlink",
    readlinkSync(path),
    path,
  ])
/** The folder for `programsOf` an area, and for a stand-in. */
const MADE = "/tests"
const STAND_IN = "bin"
/** What a page starts leads a session of its own. */
const LEADS = "/usr/bin/setsid"
const DASH = "/usr/bin/dash"
/** Not every Linux has `dash`. Then `bash` answers as a POSIX shell, which is the same for most scripts. */
const LIKE_DASH = ["/bin/bash", "--posix", "--norc", "--noediting"]
const BOUND = [WORK, "/tmp", "/home/user"]

export class LinuxMachine implements Machine {
  private folder = ""
  private readonly programs: string
  private readonly hasDash = existsSync(DASH)
  constructor(
    private readonly scratch: string,
    /** Programs that were made for the tests, with their whole paths in it. */
    programs: string,
  ) {
    this.programs = join(programs, MADE)
  }
  async boot(): Promise<void> {
    if (!existsSync(SYSTEM[0]!)) throw new Error("this needs Linux with bubblewrap (bwrap)")
    const folder = join(this.programs, STAND_IN)
    await mkdir(folder, { recursive: true })
    if (this.hasDash) return
    await writeFile(join(folder, "dash"), `#!/bin/bash\nexec ${LIKE_DASH.join(" ")} "$@"\n`, {
      mode: 0o755,
    })
  }
  async addPython(): Promise<void> {}
  async begin(files: TextFiles): Promise<void> {
    await this.dispose()
    this.folder = await mkdtemp(join(this.scratch, "linux-"))
    for (const place of BOUND) await mkdir(join(this.folder, place), { recursive: true })
    for (const [path, text] of Object.entries(files)) {
      const at = join(this.folder, placeOf(path))
      await mkdir(dirname(at), { recursive: true })
      await writeFile(at, text)
      await chmod(at, modeOf(text))
    }
  }
  private command(
    [program, ...args]: readonly string[],
    cwd = WORK,
    before: readonly string[] = [],
  ): string[] {
    const folders = BOUND.flatMap((place) => ["--bind", join(this.folder, place), place])
    return SYSTEM.concat(
      links(),
      folders,
      ["--ro-bind", this.programs, MADE, "--chdir", cwd],
      before,
      program === DASH && !this.hasDash ? LIKE_DASH : [program!],
      args,
    )
  }
  private env(more: Readonly<Record<string, string>> = {}): Record<string, string> {
    return { ...ENV, PYTHONPATH: "", ...more, PATH: `${more.PATH ?? ENV.PATH}:${MADE}/${STAND_IN}` }
  }
  async run({ argv, env, input, cwd, limitMs }: Run): Promise<Ran> {
    const child = Bun.spawn(this.command(argv, cwd, [LEADS]), {
      env: this.env(env),
      stdin: input === undefined ? "ignore" : new Blob([input]),
      stdout: "pipe",
      stderr: "pipe",
    })
    let isLate = false
    const timer = setTimeout(() => {
      isLate = true
      child.kill("SIGKILL")
    }, limitMs)
    const texts = [new Response(child.stdout).text(), new Response(child.stderr).text()]
    const [out, err] = (await Promise.all(texts)) as [string, string]
    const status = await child.exited
    clearTimeout(timer)
    return { out, err, status: isLate ? HUNG : status }
  }
  async open(
    argv: readonly string[],
    env?: Readonly<Record<string, string>>,
    limitMs?: number,
  ): Promise<Terminal> {
    const talk = new Talk(limitMs)
    const child = Bun.spawn(this.command(argv), {
      env: this.env(env),
      terminal: { cols: COLUMNS, rows: ROWS, data: (_, bytes) => talk.onOutput(bytes) },
    })
    const terminal = child.terminal!
    talk.screen = {
      type: (bytes) => void terminal.write(bytes),
      resize: (rows, columns) => terminal.resize(columns, rows),
      close: () => {
        terminal.close()
        child.kill("SIGKILL")
      },
    }
    talk.exit = child.exited
    return talk
  }
  /** Whatever goes on ends with the case, because each has its own process numbers. */
  left = async (): Promise<readonly string[]> => []
  audit = async (): Promise<readonly string[]> => []
  /** Nobody there knows. */
  async describe(): Promise<string> {
    return ""
  }
  async dispose(): Promise<void> {
    if (this.folder) await rm(this.folder, { recursive: true, force: true })
  }
}

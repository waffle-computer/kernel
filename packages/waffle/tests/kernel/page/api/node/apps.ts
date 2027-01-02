/**
 * Small apps on Node and Bun, each in a process of its own, because how the process ends is a part of what they show. The suite
 * `host-calls` starts one by its name and reads what it prints.
 */
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { InterruptProfile } from "../../../../../core/interrupt-profile.ts"
import {
  type PreparedReceipt,
  WAFFLIFY_REVISION,
} from "../../../../../core/wasi/prepared-receipt.ts"
import { createRuntime, type Runtime } from "../../../../../index.ts"
import { installPrograms } from "../../../../../programs/index.ts"
import type { HostSetup } from "./host.ts"

const [, script, setup, name, folder] = process.argv
const ENDLESS = "/usr/bin/endless"
const LATER_MS = 500
const LOOK_MS = 20
const COMPUTED_US = 1_000_000

const hashOf = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex")
/** Says of a program that its build has prepared it. The runtime then trusts it to look for signals. */
function falseReceipt(bytes: Uint8Array): PreparedReceipt {
  const sha256 = hashOf(bytes)
  const identity = { bytes: bytes.length, sha256 }
  const what = { source: identity, output: identity, profile: InterruptProfile.Ordinary }
  return { revision: WAFFLIFY_REVISION, ...what, fork: null, functions: [] }
}
/**
 * What the program prints is no proof yet: it could still be in that call when the runtime ends it, and would end there like any other.
 * Only its loop uses the processor for so long.
 */
async function untilItComputes(runtime: Runtime): Promise<void> {
  const seen: { before?: NodeJS.CpuUsage; end?: string } = {}
  const onChunk = (): undefined => void (seen.before ??= process.cpuUsage())
  runtime.run(ENDLESS, [], { stdout: { onChunk } }).then(
    ({ exit }) => (seen.end = JSON.stringify(exit)),
    (error) => (seen.end = String(error)),
  )
  const computes = (): boolean =>
    seen.before !== undefined && process.cpuUsage(seen.before).user >= COMPUTED_US
  while (seen.end === undefined && !computes()) await sleep(LOOK_MS)
  if (seen.end !== undefined) console.log(`the program has ended: ${seen.end}`)
}
/** Something else than the runtime's end has to end this process, if a thread is still there. */
function exitLater(): void {
  const exit = (): void => {
    console.log("the process is still there")
    process.exit()
  }
  // It keeps nothing alive itself.
  setTimeout(exit, LATER_MS).unref()
}

/** What is mounted in the folder: other files of the same disk, a file system in memory, and a part of the folder in itself. */
const MOUNTS = [
  'mount --bind "$1/other" "$1/top/sub"',
  'mount --bind "$1/other/file" "$1/top/bound"',
  'mount -t ramfs ramfs "$1/top/ram"',
  'mount --bind "$1/top/a" "$1/top/a/again"',
  'mount -t tmpfs tmpfs "$1/top/tmp"',
  'printf ram > "$1/top/ram/file"',
  'printf tmp > "$1/top/tmp/file"',
  'mkdir "$1/top/tmp/deep"',
]
/** The folder is an overlay, as the root of a container is. With `userxattr` a user may mount one. */
const OVERLAY = [
  'cd "$1"',
  "mount -t overlay overlay -o lowerdir=lower,upperdir=upper,workdir=work,userxattr top",
]
/** A directory of the overlay's own that nobody can read. */
const OF_OVERLAY = "work/work"
/** The app that goes on in the mounts. */
const GO_ON = 'exec "$2" "$3" "$4" "$5" "$1"'
interface Mounts {
  readonly directories: readonly string[]
  readonly files: Readonly<Record<string, string>>
  readonly mount: readonly string[]
  readonly next: string
}
/** Real mounts, which are only there for a process that this one starts. */
function withMounts({ directories, files, mount, next }: Mounts): void {
  const base = mkdtempSync(join(tmpdir(), "waffle-mounts-"))
  try {
    for (const path of directories) mkdirSync(join(base, path), { recursive: true })
    for (const [path, text] of Object.entries(files)) writeFileSync(join(base, path), text)
    const given = [base, process.execPath, script!, setup!, next]
    const args = ["-Urm", "sh", "-c", mount.concat(GO_ON).join(" && "), "sh"].concat(given)
    spawnSync("unshare", args, { stdio: "inherit" })
  } finally {
    const closed = join(base, OF_OVERLAY)
    if (existsSync(closed)) chmodSync(closed, 0o700)
    rmSync(base, { recursive: true })
  }
}
/** What `asks` prints for these calls, in a runtime that has the folder at `/host`. */
async function asksIn(
  hostPath: string,
  options: { readonly readOnly?: boolean; readonly crossMounts?: boolean },
  calls: string,
): Promise<string> {
  const { files, receipts } = JSON.parse(await readFile(setup!, "utf8")) as HostSetup
  const bytes = new Uint8Array(await readFile(files.asks!))
  const prepared = receipts.find(({ output }) => output.sha256 === hashOf(bytes))!
  const asks = { path: "/usr/bin/asks", source: async () => bytes, prepared }
  const runtime = createRuntime()
  await installPrograms(runtime, [{ name: "asks", programs: [asks] }])
  const what = { type: "host", at: "/host", hostPath, createMountPoint: true } as const
  await runtime.mounts.mount({ ...what, ...options })
  const { stdout } = await runtime.run(asks.path, calls.split(" "))
  await runtime.dispose()
  return new TextDecoder().decode(stdout.bytes).trimEnd()
}
/** Paths that lead into each of them, and out again. */
const IN_MOUNTS =
  "open /host/sub/file . read 9 open /host/bound . read 9 open /host/ram/file . open /host/tmp/file . read 9 open /host/a/again/file . read 9 open /host/a/again/../file . read 9 open /host/sub/../a/file . read 9 open /host/sub d read 9 pread 9 0 dir names 9 same /host /host/sub same /host /host/tmp"
/** Directories that a program tries to make there. Which error it gets must not tell what a hidden mount has in it. */
const MADE_IN_MOUNTS =
  "mkdir /host/a/x mkdir /host/a/none/x mkdir /host/tmp/x mkdir /host/tmp/deep/x mkdir /host/tmp/none/x symlink x /host/tmp/deep/x open /host/tmp/deep/x wc open /host/tmp/none/x wc"
/** What a program tries to change of the mounts, and of the places where they are. */
const CHANGED_IN_MOUNTS =
  "access /host/sub w mode 700 chmod /host/sub times /host/sub date /host/tmp 1 1 open /host/tmp d fchmod futimes mkdir /host/sub/x open /host/sub/file w unlink /host/sub/file truncate /host/bound chmod /host/bound rmdir /host/tmp unlink /host/bound rename /host/ram /host/x link /host/bound /host/x"
/** All files are in the lower layer at first, and a change makes a copy in the upper one. */
const LOWER = ["cut", "gone", "held", "linked", "moved", "private"]
const IN_OVERLAY =
  "open /host/held . flock x open /host/held b flock x write H open /host/held . read 9 mode 600 chmod /host/private rename /host/moved /host/other link /host/linked /host/second open /host/second . read 9 open /host/d/new wc write new rename /host/d /host/e unlink /host/gone lstat /host/gone size 2 truncate /host/cut"

export const apps = {
  /** Its program never looks for signals, so only the host can stop the thread. */
  async endless(): Promise<void> {
    const { files } = JSON.parse(await readFile(setup!, "utf8")) as HostSetup
    const bytes = new Uint8Array(await readFile(files.endless!))
    const runtime = createRuntime({ onError: (error) => console.log(String(error)) })
    const program = { path: ENDLESS, source: async () => bytes, prepared: falseReceipt(bytes) }
    await installPrograms(runtime, [{ name: "endless", programs: [program] }])
    await untilItComputes(runtime)
    await runtime.dispose()
    console.log("disposed")
    exitLater()
  },
  async listener(): Promise<void> {
    const onStateChange = (): never => {
      throw new Error("the listener's own")
    }
    const runtime = createRuntime({ filesystem: { onStateChange } })
    await runtime.filesystem.writeFile("/work/file", "written")
    console.log(await runtime.filesystem.readText("/work/file"))
    await runtime.dispose()
    console.log("disposed")
  },
  /** Mounts in a folder. */
  mounts(): void {
    withMounts({
      directories: ["other", "top/sub", "top/ram", "top/tmp", "top/a/again"],
      files: { "top/a/file": "a", "top/bound": "", "other/file": "other" },
      mount: MOUNTS,
      next: "inMounts",
    })
  },
  async inMounts(): Promise<void> {
    const calls = `${IN_MOUNTS} ${MADE_IN_MOUNTS}`
    const top = join(folder!, "top")
    for (const crossMounts of [false, true]) {
      const said = await asksIn(top, { readOnly: true, crossMounts }, calls)
      console.log(`crossMounts: ${crossMounts}\n${said}`)
    }
    const places = ["sub", "sub/file", "tmp", "ram"].map((path) => join(top, path))
    const hidden = (): string =>
      places.map((path) => String(statSync(path, { bigint: true }).ctimeNs)).join(" ")
    const before = hidden()
    console.log(`not readOnly\n${await asksIn(top, {}, CHANGED_IN_MOUNTS)}`)
    console.log(`what is hidden is ${hidden() === before ? "as it was" : "another"}`)
    const own = "mode 700 chmod /host/sub mkdir /host/sub/x link /host/a/file /host/sub/y"
    console.log(`with crossMounts\n${await asksIn(top, { crossMounts: true }, own)}`)
  },
  overlay(): void {
    withMounts({
      directories: ["lower/d", "upper", "work", "top"],
      files: Object.fromEntries(LOWER.map((name) => [`lower/${name}`, name])),
      mount: OVERLAY,
      next: "inOverlay",
    })
  },
  async inOverlay(): Promise<void> {
    console.log(await asksIn(join(folder!, "top"), {}, IN_OVERLAY))
    const read = (path: string): string => readFileSync(join(folder!, path), "utf8")
    const isSame = LOWER.every((name) => read(`lower/${name}`) === name)
    console.log(`the lower layer is ${isSame ? "as it was" : "another"}`)
    const names = ["cut", "d/new", "held", "linked", "other", "private", "second"]
    console.log(names.map((name) => read(`top/${name}`)).join(" "))
    console.log((statSync(join(folder!, "top/private")).mode & 0o777).toString(8))
  },
}
await apps[name as keyof typeof apps]()

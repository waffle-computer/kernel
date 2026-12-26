/**
 * Small apps on Node and Bun, each in a process of its own, because how the process ends is a part of what they show. The suite
 * `host-calls` starts one by its name and reads what it prints.
 */
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { InterruptProfile } from "../../../../../core/interrupt-profile.ts"
import {
  type PreparedReceipt,
  WAFFLIFY_REVISION,
} from "../../../../../core/wasi/prepared-receipt.ts"
import { createRuntime } from "../../../../../index.ts"
import { installPrograms } from "../../../../../programs/index.ts"
import type { HostSetup } from "./host.ts"

const [, script, setup, name, folder] = process.argv
const ENDLESS = "/usr/bin/endless"
const LATER_MS = 500

const hashOf = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex")
/** Says of a program that its build has prepared it. The runtime then trusts it to look for signals. */
function falseReceipt(bytes: Uint8Array): PreparedReceipt {
  const sha256 = hashOf(bytes)
  const identity = { bytes: bytes.length, sha256 }
  const what = { source: identity, output: identity, profile: InterruptProfile.Ordinary }
  return { revision: WAFFLIFY_REVISION, ...what, fork: null, functions: [] }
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
  'exec "$2" "$3" "$4" inMounts "$1"',
].join(" && ")
/** Paths that lead into each of them, and out again. */
const IN_MOUNTS =
  "open /host/sub/file . read 9 open /host/bound . read 9 open /host/ram/file . open /host/tmp/file . read 9 open /host/a/again/file . read 9 open /host/a/again/../file . read 9 open /host/sub/../a/file . read 9 open /host/sub d read 9 pread 9 0 dir names 9 same /host /host/sub same /host /host/tmp"
/** Directories that a program tries to make there. Which error it gets must not tell what a hidden mount has in it. */
const MADE_IN_MOUNTS =
  "mkdir /host/a/x mkdir /host/a/none/x mkdir /host/tmp/x mkdir /host/tmp/deep/x mkdir /host/tmp/none/x symlink x /host/tmp/deep/x open /host/tmp/deep/x wc open /host/tmp/none/x wc"

export const apps = {
  /** Its program never looks for signals, so only the host can stop the thread. */
  async endless(): Promise<void> {
    const { files } = JSON.parse(await readFile(setup!, "utf8")) as HostSetup
    const bytes = new Uint8Array(await readFile(files.endless!))
    const runtime = createRuntime({ onError: (error) => console.log(String(error)) })
    const program = { path: ENDLESS, source: async () => bytes, prepared: falseReceipt(bytes) }
    await installPrograms(runtime, [{ name: "endless", programs: [program] }])
    const computes = Promise.withResolvers<void>()
    const onChunk = (): undefined => void computes.resolve()
    runtime.run(ENDLESS, [], { stdout: { onChunk } }).catch(() => {})
    await computes.promise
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
  /** Real mounts in a folder. They are only there for a process that this one starts. */
  mounts(): void {
    const base = mkdtempSync(join(tmpdir(), "waffle-mounts-"))
    try {
      for (const path of ["other", "top/sub", "top/ram", "top/tmp", "top/a/again"])
        mkdirSync(join(base, path), { recursive: true })
      for (const [path, text] of Object.entries({
        "top/a/file": "a",
        "top/bound": "",
        "other/file": "other",
      }))
        writeFileSync(join(base, path), text)
      const given = [base, process.execPath, script!, setup!]
      const args = ["-Urm", "sh", "-c", MOUNTS, "sh"].concat(given)
      spawnSync("unshare", args, { stdio: "inherit" })
    } finally {
      rmSync(base, { recursive: true })
    }
  },
  async inMounts(): Promise<void> {
    const { files, receipts } = JSON.parse(await readFile(setup!, "utf8")) as HostSetup
    const bytes = new Uint8Array(await readFile(files.asks!))
    const prepared = receipts.find(({ output }) => output.sha256 === hashOf(bytes))!
    const asks = { path: "/usr/bin/asks", source: async () => bytes, prepared }
    for (const crossMounts of [false, true]) {
      const runtime = createRuntime()
      await installPrograms(runtime, [{ name: "asks", programs: [asks] }])
      const hostPath = join(folder!, "top")
      const what = { type: "host", at: "/host", hostPath, readOnly: true, crossMounts } as const
      await runtime.mounts.mount({ ...what, createMountPoint: true })
      const { stdout } = await runtime.run(asks.path, `${IN_MOUNTS} ${MADE_IN_MOUNTS}`.split(" "))
      console.log(
        `crossMounts: ${crossMounts}\n${new TextDecoder().decode(stdout.bytes).trimEnd()}`,
      )
      await runtime.dispose()
    }
  },
}
await apps[name as keyof typeof apps]()

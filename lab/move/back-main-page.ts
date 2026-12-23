/** Main's process kernel on the step-2 file store, for `back.ts`. Its programs are where today's users of the kernel have them, see `Placement`. */
import { createRuntime, type PreparedReceipt, type RootedFilesystem, type Runtime } from "@waffle-os/runtime"
import { installPrograms } from "@waffle-os/runtime/programs"
import { bytesOf } from "../programs/machine.ts"
import { BACK_CHANNEL, BackMessage, PACKAGE, Placement } from "./back-names.ts"
import { bytesFor, exposeBack, hashOf, type Late } from "./back-page.ts"
import { directoryOf, jsonOf, type ProgramRow, receiptsOf, runShell } from "./main-run.ts"

const EXECUTABLE = 0o755
const OURS = 0o777
const PERMISSIONS = 0o7777
const PARENTS = ["/tmp", "/home/user", "/work"]
const IMAGE = "/.waffle/images/1"
const CURRENT = "/.waffle/current"
const TREES = ["usr", "bin", "sbin"]
let rt: Runtime
let root: RootedFilesystem

const has = async (path: string): Promise<boolean> => (await root.stat(path.slice(1), { follow: false }).catch(() => undefined)) !== undefined
/** The links and folders that Waffle OS makes. False when the volume has programs, also those that a new kernel has put there. */
async function makeImage(): Promise<boolean> {
  if ((await has(CURRENT)) || (await has("/usr"))) return false
  for (const tree of TREES) await rt.filesystem.mkdirp(`${IMAGE}/${tree}`)
  await root.symlink("images/1", CURRENT.slice(1))
  for (const tree of TREES) await root.symlink(`${CURRENT}/${tree}`, tree)
  return true
}

const namesOf = ({ id, path, aliases }: ProgramRow): string[] => Array.from(new Set([path].concat(aliases, id === "dash" ? "/bin/sh" : [])))
/** The files of a new image, whose contents come later. */
async function fillImage(programs: readonly ProgramRow[]): Promise<void> {
  if (!(await makeImage())) return
  for (const program of programs) {
    const bytes = await bytesOf(`/programs/${program.id}.wasm`)
    const file: Late = { sha256: await hashOf(bytes), size: bytes.length, mode: EXECUTABLE }
    for (const name of namesOf(program)) {
      await rt.filesystem.mkdirp(directoryOf(name))
      await late(name, file)
    }
  }
}
async function register(programs: readonly ProgramRow[], receipts: ReadonlyMap<string, PreparedReceipt>): Promise<void> {
  const all = programs.map((program) => {
    const [path, ...aliases] = namesOf(program) as [string, ...string[]]
    const prepared = receipts.get(program.id)
    return { path, aliases, source: () => bytesOf(`/programs/${program.id}.wasm`), ...(prepared && { prepared }) }
  })
  for (const name of all.flatMap(({ path, aliases }) => [path].concat(aliases))) await rt.filesystem.mkdirp(directoryOf(name))
  await installPrograms(rt, [{ name: PACKAGE, programs: all }])
}
const late = (path: string, { sha256, size, mode }: Late): Promise<void> => root.createPending(path.slice(1), { mode, size: BigInt(size), sha256 })

exposeBack({
  async boot(placement) {
    const { programs } = await jsonOf<{ programs: ProgramRow[] }>("/programs/manifest.json")
    const receipts = await receiptsOf(() => {})
    rt = createRuntime({ filesystem: { storage: "memory" }, preparedReceipts: Array.from(receipts.values()) })
    root = await rt.filesystem.root("/")
    rt.filesystem.servePending(async (file) => {
      const stage = await root.stageFile()
      await stage.write(await bytesFor(file.sha256))
      await stage.finish()
      await root.fillPending(file, stage, { durability: "visible" })
    })
    for (const directory of PARENTS) {
      await rt.filesystem.mkdirp(directory)
      await rt.filesystem.chmod(directory, OURS)
    }
    await (placement === Placement.IN_IMAGE ? fillImage(programs) : register(programs, receipts))
  },
  run: (shell, script, env, limitMs) => runShell(rt, { shell, script, cwd: "/work", env, limitMs }),
  async put(path, bytes, mode) {
    await rt.filesystem.mkdirp(directoryOf(path))
    await rt.filesystem.writeFile(path, bytes.slice(), { mode })
  },
  late,
  modes: (paths) => Promise.all(paths.map(async (path) => PERMISSIONS & Number((await root.stat(path.slice(1), { follow: false })).mode))),
  async save() {
    const channel = new BroadcastChannel(BACK_CHANNEL)
    const answer = new Promise<BackMessage>((resolve) => (channel.onmessage = ({ data }) => resolve(data)))
    channel.postMessage(BackMessage.SAVE)
    return (await answer) === BackMessage.SAVED
  },
})

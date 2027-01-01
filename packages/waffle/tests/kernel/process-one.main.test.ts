/**
 * Process number 1, and how a whole system ends. A case for programs can't begin as that, so this starts
 * `tests/programs/processes/init.c` itself: in the kernel, and for what any Linux does also there, in a system of its own.
 * It needs Linux: the WASI SDK, and `bwrap` with the right to make namespaces. What it doesn't have is left out, but not where `WAFFLE_TEST_ALL` is set.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { BootOutcomeKind, PowerAction } from "../../core/control/boot-types.ts"
import { stopByForce, whenOver } from "../../kernel/page/over.ts"
import type { BootOutcome } from "../../kernel/page/types/boot.ts"
import { run } from "./worker/driver.ts"
import type { SuspendHost } from "../../kernel/worker/suspend-host.ts"
import { ProcessExitKind } from "../../proc/types.ts"
import { lines } from "../programs/case.ts"
import { bootWith, pageFor } from "./check.ts"
// As every kernel in Bun has them: locks on files come with the terminals.
import "./hosts/new-bun.ts"
import { ENV, inTime, WORK } from "./hosts/machine.ts"
import { SCRATCH } from "./places.ts"
import { buildForKernels, buildForLinux, type Guest } from "./runner/guests.ts"
import { PROGRAM_CASES } from "./runner/places.ts"

const PROGRAM = "/tests/processes/init"
const INIT: Guest = {
  name: "init",
  path: PROGRAM,
  source: join(PROGRAM_CASES, "processes/init.c"),
}
const BUILD_MS = 120_000
const CASE_MS = 60_000
/** These systems end by themselves. */
const NEVER = new AbortController().signal
const HANG_MS = 30_000
/** What `init` exits with. */
const EXITS_WITH = 42
const CRASHED_WITH = 1
/** A system of its own, with this computer's programs and libraries. */
const SYSTEM = [
  "/usr/bin/bwrap --unshare-all --as-pid-1 --die-with-parent --uid 1000 --gid 1000",
  "--ro-bind /usr /usr --symlink usr/lib /lib --symlink usr/lib64 /lib64 --dev /dev --proc /proc",
]
  .join(" ")
  .split(" ")
/** The step of CI for this file sets it. Nobody would notice there that tests are left out. */
const isWhole = Boolean(process.env.WAFFLE_TEST_ALL)
const isBuilt = isWhole || (process.platform === "linux" && Boolean(process.env.WASI_SDK_PATH))
const hasLinux =
  isWhole || spawnSync(SYSTEM[0]!, SYSTEM.slice(1).concat("/usr/bin/true")).status === 0

let folder = ""
beforeAll(async () => {
  folder = await mkdtemp(join(SCRATCH, "process-one-"))
  if (isBuilt) await buildForKernels([INIT], folder)
  if (hasLinux) await buildForLinux([INIT], join(folder, "linux"))
  await mkdir(join(folder, "work"))
}, BUILD_MS)
afterAll(() => rm(folder, { recursive: true, force: true }))

/** Boots a system with this scene as its process number 1. `text` is what it has printed so far. */
async function begin(...scene: readonly string[]) {
  const rows = [{ id: INIT.name, path: PROGRAM, aliases: [] }]
  const host: SuspendHost = await bootWith(rows, (id) => join(folder, `${id}.wasm`))
  const said = { text: "" }
  const decoder = new TextDecoder()
  const hear = (bytes: Uint8Array): void => {
    said.text += decoder.decode(bytes, { stream: true })
  }
  const ended = run(host, {
    argv: [PROGRAM, ...scene],
    env: ENV,
    cwd: WORK,
    stdout: hear,
    stderr: hear,
    atOnce: true,
    isFirst: true,
  })
  return { host, said, ended }
}
async function played(...scene: readonly string[]) {
  const { host, said, ended } = await begin(...scene)
  const end = await inTime(whenOver(pageFor(host.files).page, { signal: NEVER }), HANG_MS)
  if (!end) throw new Error(`it hangs after "${said.text}": ${host.describe()}`)
  await ended
  return { said: said.text, ...end }
}
async function onLinux(scene: string) {
  const work = await mkdtemp(join(folder, "work/"))
  const programs = join(folder, "linux/tests")
  const command = SYSTEM.concat(
    ["--bind", work, WORK, "--ro-bind", programs, "/tests", "--chdir", WORK],
    [PROGRAM, scene],
  )
  const child = Bun.spawn(command, { stdout: "pipe", stderr: "inherit", timeout: CASE_MS })
  const said = await new Response(child.stdout).text()
  return { said, status: await child.exited }
}

const exited = (code: number): BootOutcome => ({
  kind: BootOutcomeKind.INIT_EXITED,
  exit: { kind: ProcessExitKind.EXITED, code, status: code },
})
/** What process number 1 is on every Linux, with the status that it ends with. */
const SCENES = [
  {
    scene: "immune",
    about: "only signals that it handles do anything to it, and one for all spares it",
    status: 0,
    out: [
      ...[0, 9, 15, 19, 11].map((signal) => `a child sends ${signal}: ok`),
      "and to all: ok",
      "the one that sent: exited with 0",
      "the other: ended by 10, and number 1 heard nothing: 1",
      "itself: ok",
      "raise: 0",
    ],
  },
  {
    scene: "timer",
    about: "a timer that it doesn't handle does nothing to it",
    status: 0,
    out: ["a timer that nobody handles has come: 1", "a handler runs: 1"],
  },
  {
    scene: "orphans",
    about: "it gets the children of a process that has ended",
    status: 0,
    out: [
      "the parent: exited with 0",
      "its parent is now 1",
      "the orphan: ended with 77",
      "its lock is free: ok",
      "nobody is left: ECHILD",
    ],
  },
  {
    scene: "broken-pipe",
    about: "a write that nobody reads is an error and doesn't end it",
    status: 0,
    out: ["nobody reads: EPIPE", "with a handler: EPIPE, it ran 1 time"],
  },
  {
    scene: "replaced",
    about: "it stays number 1 when it runs another program",
    status: EXITS_WITH,
    out: [
      "a child knows it: exited with 0",
      "still 1 below 0, the handler is gone: 1",
      "SIGTERM: ok",
      "status: Pid 1, PPid 0",
      "cmdline: next-init",
    ],
  },
] as const

describe.skipIf(!hasLinux)("process number 1 on Linux", () => {
  for (const { scene, about, status, out } of SCENES)
    test(
      about,
      async () => expect(await onLinux(scene)).toEqual({ said: lines(...out), status }),
      CASE_MS,
    )
})
describe.skipIf(!isBuilt)("process number 1 of the kernel", () => {
  for (const { scene, about, status, out } of SCENES)
    test(
      about,
      async () =>
        expect(await played(scene)).toEqual({
          said: lines(...out),
          outcome: exited(status),
          left: 0,
        }),
      CASE_MS,
    )

  test(
    "its exit ends the system, with everybody who is still there",
    async () => {
      expect(await played("leaves", "exits")).toEqual({
        said: "",
        outcome: exited(EXITS_WITH),
        left: 0,
      })
    },
    CASE_MS,
  )
  test(
    "so does its crash",
    async () => {
      const { outcome, left } = await played("leaves", "breaks")
      expect({ outcome, left }).toEqual({ outcome: exited(CRASHED_WITH), left: 0 })
    },
    CASE_MS,
  )
  test(
    "the page can stop it, although no signal can",
    async () => {
      const { host, said, ended } = await begin("stays")
      while (!said.text) await Bun.sleep(1)
      await stopByForce(pageFor(host.files).page)
      expect(await whenOver(pageFor(host.files).page, { signal: NEVER })).toEqual({
        outcome: { kind: BootOutcomeKind.STOPPED },
        left: 0,
      })
      await ended
      expect(said.text).toBe("it stays\n")
    },
    CASE_MS,
  )

  const ENDS = [
    { how: "restart", action: PowerAction.Reboot },
    { how: "halt", action: PowerAction.Halt },
    { how: "off", action: PowerAction.PowerOff },
  ] as const
  for (const { how, action } of ENDS)
    test(
      `it can end the system: ${how}`,
      async () => {
        expect(await played("ends", how)).toEqual({
          said: "nonsense: EINVAL\n",
          outcome: { kind: BootOutcomeKind.POWER_ACTION, action },
          left: 0,
        })
      },
      CASE_MS,
    )
})

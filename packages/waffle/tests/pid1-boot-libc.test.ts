import { expect, onTestFinished, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { readWasiLibcPin, resolveWasiSdk } from "../../../tools/wasi-libc-install.ts"
import { BootOutcomeKind, createRuntime, PowerAction } from "../index.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { ProcessExitKind } from "../proc/types.js"
import { developmentSysroot, pinnedFixtureSysroot } from "../scripts/fixture-sysroot.ts"
import { startOwned } from "../scripts/owned-command.ts"

const packageRoot = resolve(import.meta.dir, "..")
const canCompileLibc = Boolean(process.env.WASI_SDK_PATH)
const DECODER = new TextDecoder()

async function compileBootGuest(): Promise<{
  readonly bytes: Uint8Array<ArrayBuffer>
  readonly cleanup: () => void
}> {
  const { sdk } = resolveWasiSdk(readWasiLibcPin(packageRoot), process.env)
  const sysroot =
    developmentSysroot("wasm32-wasip1") ?? (await pinnedFixtureSysroot("wasm32-wasip1", undefined))
  const scratchRoot = process.env.WASI_LIBC_SCRATCH_ROOT ?? tmpdir()
  const dir = mkdtempSync(join(scratchRoot, "waffle-pid1-boot-libc-"))
  const outPath = join(dir, "pid1-boot-guest.wasm")
  const clang = join(sdk, "bin/clang")
  try {
    const result = await startOwned(
      [
        clang,
        "--no-wasm-opt",
        "--target=wasm32-wasip1",
        `--sysroot=${sysroot.path}`,
        "-O2",
        "-Wall",
        "-Werror",
        "-ffunction-sections",
        "-Wl,--gc-sections",
        "-Wl,--max-memory=268435456",
        join(import.meta.dir, "fixtures/pid1-boot-guest.c"),
        join(sysroot.path, "lib/wasm32-wasip1/waffle-process.o"),
        "-o",
        outPath,
      ],
      { cwd: packageRoot, env: process.env, timeoutMs: 120_000, output: "pipe" },
    ).result
    expect(result.stopped).toBe(false)
    expect(result.exitCode, result.stderr).toBe(0)
    return {
      bytes: Uint8Array.from(readFileSync(outPath)),
      cleanup: () => rmSync(dir, { recursive: true, force: true }),
    }
  } catch (error) {
    rmSync(dir, { recursive: true, force: true })
    throw error
  }
}

test.skipIf(!canCompileLibc)(
  "compiled C guest against waffle-v0.4.26 verifies library-mode ENOSYS and booted PID 1 lifecycle",
  async () => {
    const built = await compileBootGuest()
    onTestFinished(built.cleanup)

    // Verify exact runtime_fs.sync and runtime_proc.reboot import wiring in compiled C binary.
    const imports = WebAssembly.Module.imports(new WebAssembly.Module(built.bytes))
    expect(imports.some((i) => i.module === "runtime_fs" && i.name === "sync")).toBe(true)
    expect(imports.some((i) => i.module === "runtime_proc" && i.name === "reboot")).toBe(true)

    // 1. Library mode: kill(-1, ...) and reboot() return ENOSYS, sync() succeeds.
    const libRuntime = createRuntime()
    onTestFinished(() => libRuntime.dispose())
    await installPrograms(libRuntime, [
      defineProgramPackage({
        name: "pid1-boot-guest-lib",
        programs: [{ path: "/bin/pid1-boot-guest", source: async () => built.bytes }],
      }),
    ])
    const libRun = await libRuntime.run("/bin/pid1-boot-guest", ["library"])
    expect(libRun.exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: 0 })
    expect(DECODER.decode(libRun.stdout.bytes)).toContain("library-mode: ok")
    await libRuntime.dispose()

    // 2. Booted PID 1 mode: /dev/console, sync(), invalid reboot -> EINVAL, orphan reparenting,
    //    PID 1 signal immunity, kill(-1, SIGTERM), and reboot(RB_POWER_OFF).
    const bootRuntime = createRuntime()
    onTestFinished(() => bootRuntime.dispose())
    await installPrograms(bootRuntime, [
      defineProgramPackage({
        name: "pid1-boot-guest-boot",
        programs: [{ path: "/sbin/init", source: async () => built.bytes }],
      }),
    ])
    const booted = await bootRuntime.boot("/sbin/init", { args: ["init"] })
    let consoleOut = ""
    const reader = booted.console.output.getReader()
    const drain = (async () => {
      for (;;) {
        const next = await reader.read()
        if (next.done) break
        consoleOut += DECODER.decode(next.value, { stream: true })
      }
      consoleOut += DECODER.decode()
    })()

    const outcome = await booted.result
    expect(outcome).toEqual({ kind: BootOutcomeKind.POWER_ACTION, action: PowerAction.PowerOff })
    await booted.console.closeAndDrain()
    await drain
    expect(consoleOut).toContain("c-console-ok")
  },
  120_000,
)

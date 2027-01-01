import { expect } from "bun:test"
import type { CommandResult, Runtime } from "../../packages/waffle/index.ts"
import { GETCWD_IMPORT } from "../program-build-tools.ts"
import { WasmImportModule } from "../wasm-format.ts"
import { withCommand } from "./command.ts"
import type { profiles, stdFixture } from "./std.ts"

const command = "/bin/command-cwd"
const cwd = "/work/深"
const moved = "/work/moved"
const forged = "/forged"
const decoys = ["", forged]
const steps = ["ctor", "main", "moved"]
const decoder = new TextDecoder()

async function seedFiles(fs: Runtime["filesystem"]) {
  await fs.mkdirp(cwd)
  await fs.mkdirp(forged)
  for (const dir of decoys.concat(cwd)) {
    await fs.writeFile(`${dir}/rel.txt`, dir || "/")
    for (const step of steps) await fs.writeFile(`${dir}/${step}-from.txt`, `${dir}/${step}`)
  }
}

async function verifyRenames(fs: Runtime["filesystem"]) {
  expect(await fs.lookup(cwd)).toBeUndefined()
  for (const step of steps) {
    expect(decoder.decode(await fs.readFile(`${moved}/${step}-to.txt`))).toBe(`${cwd}/${step}`)
    expect(await fs.lookup(`${moved}/${step}-from.txt`)).toBeUndefined()
    for (const dir of decoys) {
      const base = `${dir}/${step}`
      expect(decoder.decode(await fs.readFile(`${base}-from.txt`))).toBe(base)
      expect(await fs.lookup(`${base}-to.txt`)).toBeUndefined()
    }
  }
}

async function exerciseCwd(runtime: Runtime, pwd: string | undefined) {
  await seedFiles(runtime.filesystem)
  const env: Record<string, string> = pwd === undefined ? {} : { PWD: pwd }
  const run = await runtime.run(command, ["--rename-cwd", cwd, moved], {
    cwd,
    env,
    deadlineMs: 60_000,
  })
  await verifyRenames(runtime.filesystem)
  return run
}

function verifyReport(run: CommandResult, pwd: string | undefined) {
  expect(run).toBeDefined()
  expect(decoder.decode(run.stderr.bytes)).toBe("")
  expect(run.exit).toMatchObject({ kind: "exited", code: 0 })
  expect(decoder.decode(run.stdout.bytes)).toBe(
    `ctor_cwd=${cwd}\nctor_rel=${cwd}\nctor_rename=0\n` +
      `main_cwd=${cwd}\nmain_rel=${cwd}\nmain_rename=0\npwd=${pwd ?? "<unset>"}\n` +
      `cwd_rename=0\nmoved_cwd=${moved}\nmoved_rel=${cwd}\nmoved_rename=0\n`,
  )
}

export async function testCwd(
  build: Awaited<ReturnType<typeof stdFixture>>,
  profile: (typeof profiles)[number],
) {
  const bytes = await build({
    project: "unix",
    bin: "command-cwd",
    profile,
    requiredImports: [`${WasmImportModule.RuntimeFs}.${GETCWD_IMPORT}`],
  })
  for (const pwd of [undefined, forged]) {
    const run = await withCommand(command, bytes, (runtime) => exerciseCwd(runtime, pwd))
    verifyReport(run, pwd)
  }
}

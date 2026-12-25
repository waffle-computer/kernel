/** Installed scripts: their text, the programs that run them, and the modes of their files. */
import { afterEach, expect, test } from "bun:test"
import type { ProgramPackage } from "../../../kernel/page/types/programs.ts"
import {
  endWorlds,
  failureOf,
  one,
  tell,
  until,
  WASM,
  World,
} from "../../kernel/page/api/catalog/world.ts"

afterEach(endWorlds)

const ECHO = "/bin/echo"
const PATHS = ["/usr/bin/tool", "/bin/tool"] as const
const MODES = [0o711, 0o644]

/** Installs the program that runs the scripts, and counts its loads. */
async function worldWithEcho() {
  const world = new World({ [ECHO]: tell })
  let loads = 0
  const source = async (): Promise<Uint8Array> => {
    loads++
    return WASM
  }
  await world.runtime.programs.onDemand(one("echo", { source }))
  return { world, programs: world.runtime.programs, loadsOfEcho: () => loads }
}
/** A script with two names that counts how often somebody asks for its text. */
class Script {
  asked = 0
  disposals = 0
  readonly pkg: ProgramPackage
  constructor(interpreter: string, text: () => Promise<string> = async () => "text\n") {
    const source = (): Promise<string> => {
      this.asked++
      return text()
    }
    const [path, alias] = PATHS
    this.pkg = {
      name: "tool",
      programs: [{ path, aliases: [alias], script: { interpreter, source } }],
      dispose: async () => void this.disposals++,
    }
  }
}
const inner = (interpreter: string): ProgramPackage => ({
  name: "inner",
  programs: [{ path: "/bin/inner", script: { interpreter, source: async () => "inner\n" } }],
})

test("everybody who wants a script shares one load of its text and of what runs it", async () => {
  const { world, programs, loadsOfEcho } = await worldWithEcho()
  const script = new Script(ECHO)
  await programs.onDemand(script.pkg)
  expect([script.asked, loadsOfEcho()]).toEqual([0, 0])
  await Promise.all([programs.preload("tool"), programs.preload("/bin/tool")])
  expect([script.asked, loadsOfEcho(), world.started]).toEqual([1, 1, []])
  const printed = await Promise.all(PATHS.map((path) => world.print(path, ["a"])))
  expect(printed).toEqual(PATHS.map((path) => `${ECHO} ${path} a`))
  for (const path of PATHS)
    expect(await world.runtime.filesystem.readText(path)).toBe(`#!${ECHO}\ntext\n`)
  expect([script.asked, loadsOfEcho()]).toEqual([1, 1])
  await programs.get("tool")!.remove()
  for (const path of PATHS) expect(await world.mode(path)).toBeUndefined()
  expect(await world.print(ECHO)).toBe(ECHO)
})
test("a script that is removed before its text comes stays away, and what runs it stays", async () => {
  const gate = Promise.withResolvers<string>()
  const { world, programs } = await worldWithEcho()
  const script = new Script(ECHO, () => gate.promise)
  await programs.onDemand(script.pkg)
  const loading = failureOf(programs.preload("tool"))
  await until(() => script.asked > 0)
  const gone = programs.get("tool")!.remove()
  gate.resolve("late\n")
  expect(await loading).toBeInstanceOf(Error)
  await gone
  expect(script.disposals).toBe(1)
  for (const path of PATHS) expect(await world.mode(path)).toBeUndefined()
  expect(await world.print(ECHO)).toBe(ECHO)
})
test.each([
  ["inner", "tool"],
  ["tool", "inner"],
])("of a script that runs another one, %s can be removed first", async (first, second) => {
  const { world, programs } = await worldWithEcho()
  const outer = new Script("/bin/inner")
  await programs.onDemand(inner(ECHO), outer.pkg)
  await programs.preload("tool")
  expect(await world.print("/bin/tool")).toBe(`${ECHO} /bin/inner /bin/tool`)
  await programs.get(first)!.remove()
  const left = await world.exit(first === "inner" ? "/bin/tool" : "/bin/inner")
  expect(left).toMatchObject(first === "inner" ? { error: "ENOENT" } : { code: 0 })
  await programs.get(second)!.remove()
  expect(programs.status().map(({ name }) => name)).toEqual(["echo"])
  expect(outer.disposals).toBe(1)
})
test("a script whose text can't be had takes nothing from the script that would run it", async () => {
  const { world, programs } = await worldWithEcho()
  const outer = new Script("/bin/inner", () => Promise.reject(new Error("no text")))
  await programs.onDemand(inner(ECHO), outer.pkg)
  expect(String(await failureOf(programs.preload("tool")))).toContain("no text")
  expect(programs.get("tool")!.state.kind).toBe("error")
  expect(await world.exit("/bin/tool")).toMatchObject({ kind: "start-failed", error: "EIO" })
  expect(await world.print("/bin/inner")).toBe(`${ECHO} /bin/inner`)
  await programs.get("inner")!.remove()
  await programs.get("tool")!.remove()
  expect(outer.disposals).toBe(1)
})
test("a script whose interpreter is missing doesn't start, and does once that is installed", async () => {
  const world = new World({ [ECHO]: tell })
  const { programs } = world.runtime
  await programs.onDemand(new Script(ECHO).pkg)
  expect(await world.exit("/bin/tool")).toMatchObject({ kind: "start-failed", error: "ENOENT" })
  expect(await world.mode(ECHO)).toBeUndefined()
  await programs.onDemand(one("echo"))
  expect(await world.print("/bin/tool")).toBe(`${ECHO} /bin/tool`)
})
// The preload loads the text and says that the script is there, but the next start fails.
test.failing("a preload says so when a script's interpreter is missing", async () => {
  const { programs } = new World().runtime
  await programs.onDemand(new Script(ECHO).pkg)
  expect(await failureOf(programs.preload("tool"))).toBeInstanceOf(Error)
})
test("each name of a script keeps the mode that somebody gave it before its text came", async () => {
  const { world, programs } = await worldWithEcho()
  const { filesystem } = world.runtime
  await programs.onDemand(new Script(ECHO).pkg)
  const modes = (): Promise<unknown> => Promise.all(PATHS.map((path) => world.mode(path)))
  expect(await modes()).toEqual([0o755, 0o755])
  for (const [at, path] of PATHS.entries()) await filesystem.chmod(path, MODES[at]!)
  await programs.preload("tool")
  expect(await modes()).toEqual(MODES)
  expect(await world.exit("/bin/tool")).toMatchObject({ kind: "start-failed", error: "EACCES" })
  expect(await world.print("/usr/bin/tool")).toBe(`${ECHO} /usr/bin/tool`)
  expect(await modes()).toEqual(MODES)
})

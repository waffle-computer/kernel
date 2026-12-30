/** Who still runs a program, when that changes between two looks at the tables. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { type UserTables, Users } from "../../../../../kernel/page/api/catalog/users.ts"
import { P, ProcState } from "../../../../../kernel/tables/layout.ts"
import { chooseForFile } from "../../../scene.ts"
import { afterNextLook, changeNames, endWorlds, settle, World } from "./world.ts"

await chooseForFile(afterAll)
afterEach(endWorlds)

const PATH = "/bin/tool"
/** At each look at the tables, whether the only process runs the program. Later it doesn't. */
function tablesOf(looks: readonly boolean[]) {
  const seen = { looks: 0 }
  const never = (): never => {
    throw new Error("nobody needs the files")
  }
  const tables: UserTables = {
    kernel: {
      procHigh: 1,
      proc: (_slot, field) =>
        field === P.State && looks[seen.looks++] ? ProcState.Running : ProcState.Free,
      commands: { of: () => ({ path: PATH, args: PATH, name: PATH, started: 0 }) },
    },
    files: {
      patient: never,
      get inRust() {
        return never()
      },
    },
  }
  return { tables, seen }
}
const USED = { paths: [PATH], interpreters: undefined }

test("a program that begins just after nobody was seen is waited for", async () => {
  const { tables, seen } = tablesOf([false, true, true, false])
  await new Users(tables).areGone(USED)
  expect(seen.looks).toBe(5)
})
test("nobody is waited for after the end of the programs", async () => {
  const { tables, seen } = tablesOf(Array.from({ length: 1000 }, () => true))
  const users = new Users(tables)
  const gone = users.areGone(USED)
  users.stop()
  await gone
  await users.areGone(USED)
  expect(seen.looks).toBe(1)
})

/** What the tables say about the only process, and the files of a page. */
interface Seen {
  state: ProcState
  path: string
  args: string
}
/** `/bin/sh` is a link to the program that runs scripts. */
async function linkedShell() {
  const { runtime, files, beside } = new World()
  const { filesystem } = runtime
  for (const path of [PATH, "/usr/bin/shell", "/usr/bin/reader"])
    await filesystem.writeFile(path, "")
  beside.root.symlink("/usr/bin/shell", "/bin/sh")
  const seen: Seen = { state: ProcState.Free, path: "", args: "" }
  const users = new Users({
    kernel: {
      procHigh: 1,
      proc: (_slot, field) => (field === P.State ? seen.state : 0),
      commands: { of: () => ({ ...seen, name: "", started: 0 }) },
    },
    files,
  })
  return { users, seen, files, filesystem }
}
/** The core in TypeScript notes the path as the script says it, and the one in Rust that of the file. */
for (const path of ["/bin/sh", "/usr/bin/shell"])
  test(`a script is in use while a link runs it, for a process that is seen as ${path} only after the look at the files`, async () => {
    const { users, seen } = await linkedShell()
    const [paths, interpreters] = [await users.namesOf([PATH]), await users.namesOf(["/bin/sh"])]
    Object.assign(seen, { state: ProcState.Running, path, args: `/bin/sh\0${PATH}` })
    let isGone = false
    const gone = users.areGone({ paths, interpreters }).then(() => (isGone = true))
    await settle()
    expect(isGone).toBe(false)
    seen.state = ProcState.Free
    await gone
  })
test("a program that only gets the path of a script is no user of it", async () => {
  const { users, seen } = await linkedShell()
  Object.assign(seen, {
    state: ProcState.Running,
    path: "/usr/bin/reader",
    args: `/usr/bin/reader\0${PATH}`,
  })
  const interpreters = await users.namesOf(["/bin/sh"])
  await users.areGone({ paths: [PATH], interpreters })
  expect(interpreters).toEqual(["/bin/sh", "/usr/bin/shell"])
})
test("names are found while a Worker is in the middle of a change of names", async () => {
  const { users, files } = await linkedShell()
  afterNextLook(files, () => changeNames(files))
  expect(await users.namesOf(["/bin/sh", PATH])).toEqual(["/bin/sh", PATH, "/usr/bin/shell"])
})
test("a file that goes between two looks keeps its name, also when another one gets its row", async () => {
  const { users, files, filesystem } = await linkedShell()
  afterNextLook(files, async () => {
    await filesystem.remove("/usr/bin/shell")
    for (const name of ["a", "b", "c", "d"]) await filesystem.writeFile(`/usr/bin/${name}`, "")
  })
  expect(await users.namesOf(["/bin/sh", PATH])).toEqual(["/bin/sh", PATH, "/usr/bin/shell"])
})

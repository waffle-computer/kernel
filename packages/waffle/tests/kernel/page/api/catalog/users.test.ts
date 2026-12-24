/** Who still runs a program, when that changes between two looks at the tables. */
import { expect, test } from "bun:test"
import { type UserTables, Users } from "../../../../../kernel/page/api/catalog/users.ts"
import { P, ProcState } from "../../../core.ts"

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
    files: { actFor: never, identityOf: never, patient: never, stat: never },
  }
  return { tables, seen }
}
const USED = { paths: [PATH], interpreter: undefined }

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

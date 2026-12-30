/** What somebody may do with a file, without trying it: as the mode says for its owner, its group and all others. */
import "../../../kernel/core-install.ts"
import { afterAll, expect, test } from "bun:test"
import { EACCES, ENOENT } from "../../../kernel/abi/wire.ts"
import { FOLLOW } from "../../../kernel/abi/file-calls.ts"
import { CWD, GROUP, OWNER, ROOT, STRANGER } from "../compare/case.ts"
import { type Answer, Program } from "../compare/program.ts"
import { makeWorld } from "../world.ts"
import { chooseForFile } from "../scene.ts"

await chooseForFile(afterAll)

const RIGHTS = { r: 4, w: 2, x: 1 }
const ask = (p: Program, path: string, mode: number): Answer =>
  p.call("path_access", CWD, path, mode, FOLLOW)
const USERS = { root: ROOT, "the owner": OWNER, "the group": GROUP, "a stranger": STRANGER }

/** Root needs no right, but nobody can start what isn't a program. */
const ROWS: [user: keyof typeof USERS, path: string, wanted: string][] = [
  ["root", "/etc/shadow", "rw-"],
  ["root", "/home/u/ro", "rw-"],
  ["root", "/dev/null", "rw-"],
  ["root", "/bin/tool", "rwx"],
  ["root", "/search", "rwx"],
  ["the owner", "/home/u", "rwx"],
  ["the owner", "/home/u/ro", "r--"],
  ["the owner", "/home/u/group", "rw-"],
  ["the group", "/home/u", "r-x"],
  ["the group", "/home/u/group", "r--"],
  ["a stranger", "/etc/passwd", "r--"],
  ["a stranger", "/etc/shadow", "---"],
  ["a stranger", "/dev/null", "rw-"],
  ["a stranger", "/search", "--x"],
  ["a stranger", "/list", "r--"],
]
test.each(ROWS)("%s has these rights to %s: %s", (user, path, wanted) => {
  const p = new Program(makeWorld(), false).as(USERS[user])
  const answers = Object.entries(RIGHTS).map(([name, mode]) => [name, ask(p, path, mode)] as const)
  for (const [, answer] of answers) expect(answer === 0 || answer === EACCES).toBe(true)
  const found = answers.map(([name, answer]) => (answer === 0 ? name : "-")).join("")
  expect(found).toBe(wanted)
})
test("all that is asked has to be allowed, and nothing is asked of a file that only has to be there", () => {
  const p = new Program(makeWorld(), false).as(STRANGER)
  expect(ask(p, "/etc/passwd", RIGHTS.r | RIGHTS.w)).toBe(EACCES)
  expect(ask(p, "/etc/shadow", 0)).toBe(0)
  expect(ask(p, "/etc/missing", 0)).toBe(ENOENT)
})

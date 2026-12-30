/** Read the stable paths before the shell starts changing the directory below busy. */
import { Errno } from "../../packages/waffle/kernel/tables/layout.ts"
import { FileType } from "../../packages/waffle/kernel/tables/files.ts"
import type { Tables } from "../../packages/waffle/tests/kernel/audit/tables.ts"
import { ownFacts, storedFacts, storedFile } from "../../packages/waffle/tests/kernel/core/page-facts.ts"
import { FileRows } from "../../packages/waffle/tests/kernel/core/file-rows.ts"

export const LINKS = [
  { path: "/tmp/asked/link", target: "file" },
  { path: "/tmp/asked/none", target: "missing" },
] as const
export interface Lookup {
  readonly path: string
  readonly entry: string
  readonly followed: string
}
const MISSING = `errno ${Errno.NOENT}`
const NOT_DIRECTORY = `errno ${Errno.NOTDIR}`

export function fileChecks(files: Tables, inRust: boolean): Lookup[] {
  const rows = new FileRows(files)
  const plain = (path: string): Lookup => {
    const file = storedFile(rows, path)
    if (!file || file.type === FileType.LINK) throw new Error(`missing file or unexpected link at ${path}`)
    const entry = storedFacts(file, inRust)
    return { path, entry, followed: entry }
  }
  const link = ({ path, target }: (typeof LINKS)[number], followed: string): Lookup => {
    const file = storedFile(rows, path)
    if (file?.type !== FileType.LINK || rows.linkText(file.row) !== target)
      throw new Error(`expected a link from ${path} to ${target}`)
    return { path, entry: ownFacts(file), followed }
  }
  const target = plain("/tmp/asked/file")
  if (storedFile(rows, "/tmp/asked/missing")) throw new Error("the dangling link has a target")
  const passwd = storedFile(rows, "/etc/passwd")
  const entry = passwd ? ownFacts(passwd) : MISSING
  const slash = passwd ? NOT_DIRECTORY : MISSING
  return [
    plain("/"),
    plain("/tmp"),
    { path: "/etc/passwd", entry, followed: entry },
    { path: "/etc/passwd/", entry: slash, followed: slash },
    { path: "/etc/none", entry: MISSING, followed: MISSING },
    plain("/usr/bin/dash"),
    plain("/dev/null"),
    plain("/dev/tty"),
    link(LINKS[0], target.entry),
    link(LINKS[1], MISSING),
  ]
}

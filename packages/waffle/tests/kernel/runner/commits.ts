/** Checkouts of other commits of this repository. */
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { REPOSITORY } from "./places.ts"

/** The files of a commit as they were. What an installation makes is missing. */
export async function checkOut(commit: string, to: string): Promise<void> {
  await mkdir(to, { recursive: true })
  const got = await Bun.$`git -C ${REPOSITORY} archive ${commit} | tar -x -C ${to}`
    .nothrow()
    .quiet()
  if (!(await Bun.file(join(to, "package.json")).exists()))
    throw new Error(`cannot get the commit ${commit}: ${got.stderr.toString().trim()}`)
}

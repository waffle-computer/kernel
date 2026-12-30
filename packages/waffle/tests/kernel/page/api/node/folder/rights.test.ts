/** What somebody may do whom only the bits in the files' modes let do anything. */
import { expect, test } from "bun:test"
import { EPERM } from "../../../../../../kernel/abi/wire.ts"
import { type Seen, Type } from "../../../../../../kernel/node/folder/computer.ts"
import { Rights } from "../../../../../../kernel/node/folder/rights.ts"

/** Users of the computer: the one of this process, whose files are the mount's owner's, and another, whom the program's system doesn't know. */
const OURS = process.getuid!()
const THEIRS = OURS + 1
/** Users of the program's system. */
const OWNER = 1000
const NOBODY = 65534
const STRANGER = 1002

const seen = (uid: number, mode: number): Seen => ({
  dev: 0n,
  ino: 0n,
  mode: BigInt(mode),
  nlink: 1n,
  uid: BigInt(uid),
  gid: BigInt(uid),
  size: 0n,
  blocks: 0n,
  rdev: 0n,
  atimeNs: 0n,
  mtimeNs: 0n,
  ctimeNs: 0n,
})

test("in a directory like /tmp only the owner of a file or of the directory takes its name away", () => {
  const rights = new Rights({ uid: OWNER, gid: OWNER })
  const removes = (uid: number, directory: number, file: number): number =>
    rights.refusesRemoval(seen(directory, Type.DIRECTORY | 0o1777), seen(file, Type.FILE | 0o666), {
      uid,
      gid: uid,
    })
  expect(removes(NOBODY, OURS, THEIRS)).toBe(0)
  expect(removes(NOBODY, THEIRS, OURS)).toBe(0)
  expect(removes(NOBODY, OURS, OURS)).toBe(-EPERM)
  expect(removes(STRANGER, THEIRS, THEIRS)).toBe(-EPERM)
})

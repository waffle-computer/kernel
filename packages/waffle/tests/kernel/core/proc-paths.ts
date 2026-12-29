/** Examples for the recorded path histories. Keep the expected answers visible here. */
import { Open } from "../../../kernel/abi/wire.ts"
import { Errno, P, StoreErrno } from "../core.ts"
import { AT_CWD, USERS } from "../world.ts"
import type { Cases } from "./findings.ts"
import { LOOK, Look } from "./proc-look.ts"
import { OUT } from "./program.ts"
import { thread } from "./relatives.ts"

const OWNER = 1
const LONG_NAME = "x".repeat(256)
const PROC_FD = "/proc/self/fd"

export const pathCases: Cases = {
  "a child that has ended still lists cmdline until collected"(f) {
    const look = new Look(f)
    const child = look.child()
    const path = `/proc/${child.pid}`
    look.end(child)
    f.isTrue("cmdline is still listed", look.names(path).includes("cmdline"))
    look.collect(child)
    f.equal("collected", look.program.stat(path), Errno.NOENT)
    f.isWhole(look.h)
  },
  "a task directory belongs to the thread group, also when reached through a sibling"(f) {
    const look = new Look(f)
    const { h, program } = look
    h.as(OWNER)
    const child = look.child()
    const tid = (): number => h.world.kernel.proc(thread(h, child, true), P.Pid)
    const sibling = tid()
    const target = tid()
    const { uid, gid } = USERS[OWNER]!
    for (const path of [`/proc/${target}`, `/proc/${sibling}/task/${target}`]) {
      const fd = look.open(path)
      f.equal(`stat ${path}`, program.stat(path), 0)
      const { file } = program.facts
      f.equal(`fstat ${path}`, program.fstat(fd), 0)
      f.equal("file number", program.facts.file, file)
      f.equal("user", program.facts.uid, uid)
      f.equal("group", program.facts.gid, gid)
      f.equal("link count", program.facts.links, 2)
      f.equal("close", program.close(fd), 0)
    }
    f.isWhole(h)
  },
  "dot and dot-dot under proc name the directories returned by stat"(f) {
    const look = new Look(f)
    const { program } = look
    for (const path of ["/proc/sys/kernel", "/proc/self/task", PROC_FD]) {
      const fd = look.open(path)
      const names = program.names(fd)
      f.equal("close", program.close(fd), 0)
      if (typeof names !== "object") throw new Error(`readdir ${path}: ${names}`)
      for (const name of [".", ".."]) {
        const item = `${path}/${name}`
        f.equal(item, program.stat(item), 0)
        f.equal(`inode of ${item}`, names.get(name), Number(program.facts.file.split(":")[1]))
      }
    }
    f.isWhole(look.h)
  },
  "a pipe link cannot be a directory even when its caller cannot change it"(f) {
    const { h, program } = new Look(f)
    h.as(OWNER)
    f.equal("pipe", program.pipe(), 0)
    const path = `${PROC_FD}/${program.view.getInt32(OUT, true)}`
    f.equal("child", program.stat(`${path}/x`), Errno.NOTDIR)
    f.equal("trailing slash", h.world.by.unlink(h.task, AT_CWD, `${path}/`), -Errno.NOTDIR)
    f.isWhole(h)
  },
  "an O_PATH proc descriptor gives metadata but cannot read or change the file"(f) {
    const look = new Look(f)
    const { h, program } = look
    const fd = look.open("/proc/self/comm", { flags: Open.PATH })
    f.equal("metadata", program.fstat(fd), 0)
    f.equal("read", h.world.by.read(h.task, fd, new Uint8Array(1)), -Errno.BADF)
    f.equal("chmod", program.fchmod(fd, 0o600), Errno.BADF)
    f.equal("close", program.close(fd), 0)
    f.isWhole(h)
  },
  "the executable name is visible without search rights in its parent"(f) {
    const look = new Look(f)
    look.h.as(OWNER)
    const path = "/home/v/secret"
    const child = look.child({ ...LOOK, path })
    f.equal("directory denies search", look.program.stat(path), Errno.ACCES)
    f.equal("executable", look.program.readlink(`/proc/${child.pid}/exe`), path)
    f.isWhole(look.h)
  },
  "rename resolves both directories before the long final name under proc"(f) {
    const { h, program } = new Look(f)
    const target = `${PROC_FD}/${LONG_NAME}`
    const rename = (from: string) => program.rename(AT_CWD, from, AT_CWD, target)
    f.equal("different volumes", rename("/open/a"), StoreErrno.XDEV)
    f.equal("missing parent", rename("/open/missing/a"), Errno.NOENT)
    f.isWhole(h)
  },
}

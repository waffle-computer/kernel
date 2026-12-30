/** Examples for the recorded path histories. Keep the expected answers visible here. */
import { Open } from "../../../kernel/abi/wire.ts"
import { Errno, P } from "../../../kernel/tables/layout.ts"
import { Errno as StoreErrno } from "../../../kernel/tables/files.ts"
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
    for (const link of ["/dev/stdin/", "/dev/fd/", `${path}/`])
      f.equal(link, h.world.by.unlink(h.task, AT_CWD, link), -Errno.NOTDIR)
    f.isWhole(h)
  },
  "rmdir sees the descriptor link itself, even for an open directory"(f) {
    const look = new Look(f)
    const { h } = look
    const path = `${PROC_FD}/${look.open("/open")}`
    const rmdir = (name: string) => h.world.by.rmdir(h.task, AT_CWD, name)
    f.equal("without slash", rmdir(path), -Errno.NOTDIR)
    f.equal("with slash", rmdir(`${path}/`), -Errno.NOTDIR)
    f.equal("unlink the link", h.world.by.unlink(h.task, AT_CWD, `${path}/`), -Errno.NOTDIR)
    f.equal("unlink the directory", h.world.by.unlink(h.task, AT_CWD, `${PROC_FD}/`), -Errno.ISDIR)
    f.equal("missing", rmdir(`${PROC_FD}/missing/`), -Errno.NOENT)
    f.isWhole(h)
  },
  "rmdir checks permission before the type of a descriptor link in another process"(f) {
    const look = new Look(f)
    const { h, program } = look
    h.as(OWNER)
    f.equal("pipe", program.pipe(), 0)
    const fd = program.view.getInt32(OUT, true)
    const child = look.child()
    const path = `/proc/${child.pid}/fd/${fd}/`
    f.equal("child", h.world.by.rmdir(h.task, AT_CWD, path), -Errno.ACCES)
    f.equal("own", h.world.by.rmdir(h.task, AT_CWD, `${PROC_FD}/${fd}/`), -Errno.NOTDIR)
    look.ends(child)
    f.isWhole(h)
  },
  "rename checks ancestry before slashes on either proc name"(f) {
    const { h, program } = new Look(f)
    h.as(OWNER)
    f.equal("pipe", program.pipe(), 0)
    const link = `${PROC_FD}/${program.view.getInt32(OUT, true)}`
    const rename = (a: string, b: string) => program.rename(AT_CWD, a, AT_CWD, b)
    for (const parent of [PROC_FD, `/proc/${h.task.pid}`]) {
      f.equal("over ancestor", rename(link, parent), StoreErrno.NOTEMPTY)
      f.equal("source slash", rename(`${link}/`, parent), StoreErrno.NOTEMPTY)
      f.equal("target slash", rename(link, `${parent}/`), StoreErrno.NOTEMPTY)
      f.equal("both slashes", rename(`${link}/`, `${parent}/`), StoreErrno.NOTEMPTY)
      f.equal("into descendant", rename(parent, link), Errno.INVAL)
      f.equal("missing descendant", rename(parent, `${PROC_FD}/missing`), Errno.NOENT)
    }
    f.equal("same link", rename(link, link), 0)
    f.equal("same link with slash", rename(link, `${link}/`), Errno.NOTDIR)
    f.equal("same directory", rename(PROC_FD, `${PROC_FD}/`), 0)
    f.isWhole(h)
  },
  "permission to change proc names depends on the parent directory"(f) {
    const look = new Look(f)
    const { h, program } = look
    h.as(OWNER)
    f.equal("pipe", program.pipe(), 0)
    const fd = program.view.getInt32(OUT, true)
    const child = look.child()
    const own = `${PROC_FD}/${fd}`
    const other = `/proc/${child.pid}/fd/${fd}`
    const rename = (a: string, b: string) => program.rename(AT_CWD, a, AT_CWD, b)
    f.equal("into child", rename(own, other), Errno.ACCES)
    f.equal("from child", rename(other, own), Errno.ACCES)
    f.equal("same child link", rename(other, other), 0)
    f.equal("slash before permission", rename(own, `${other}/`), Errno.NOTDIR)
    for (const path of ["/proc/self", `/proc/${h.task.pid}`])
      f.equal(path, h.world.by.rmdir(h.task, AT_CWD, path), -Errno.ACCES)
    look.ends(child)
    f.isWhole(h)
  },
  "rename checks the mounts before a slash on either descriptor link"(f) {
    const { h, program } = new Look(f)
    f.equal("pipe", program.pipe(), 0)
    const from = `${PROC_FD}/${program.view.getInt32(OUT, true)}`
    const to = `${PROC_FD}/${program.view.getInt32(OUT + 4, true)}`
    const rename = (a: string, b: string) => program.rename(AT_CWD, a, AT_CWD, b)
    f.equal("source slash", rename(`${from}/`, to), Errno.NOTDIR)
    f.equal("target slash", rename(from, `${to}/`), Errno.NOTDIR)
    f.equal("missing target", rename(`${from}/`, `${PROC_FD}/missing`), Errno.NOENT)
    f.equal("another mount", rename(`${from}/`, "/open/new"), StoreErrno.XDEV)
    f.equal("link from", program.link(`${from}/`, "/open/new"), Errno.NOTDIR)
    f.equal("link to", program.link("/open/a", `${to}/`), Errno.EXIST)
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

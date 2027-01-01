/** Several file systems in one tree: `/dev`, `/proc`, and one in memory that a case mounts itself. Run by `check.ts` and in browsers. */
import type { Result } from "../combined/driver.ts"
import type { MountOptions } from "../../packages/waffle/kernel/tables/mounts.ts"
import { Errno } from "../../packages/waffle/kernel/tables/files.ts"
import { type Machine, pause } from "./cases.ts"

/** The steps of a case. Each notes what is wrong and goes on. */
export class Steps {
  readonly wrong: string[] = []
  constructor(readonly machine: Machine) {}
  private expect(what: string, got: unknown, want: unknown): void {
    if (JSON.stringify(got) !== JSON.stringify(want)) this.wrong.push(`${what}: ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`)
  }
  async sh(script: string, out = "", err = ""): Promise<void> {
    const got = await this.machine.sh(script)
    this.expect(script, [got.out, got.err], [out, err])
  }
  /** One that goes on while other steps happen. */
  start(script: string): Promise<Result> {
    return this.machine.sh(script)
  }
  async mount(path = M, options?: MountOptions, errno = 0): Promise<void> {
    this.expect(`mount ${path}`, Math.min(0, await this.machine.mount(path, options)), 0 - errno)
  }
  async unmount(path = M, errno = 0): Promise<void> {
    this.expect(`unmount ${path}`, await this.machine.unmount(path), 0 - errno)
  }
}
export type VolumeCase = readonly [name: string, run: (t: Steps) => Promise<void>]

const M = "/work/m"
const NAP_MS = 300
const PAGE = 4096
/** So few pages that a program does not fit into them. */
const LITTLE = 8
const FORBIDDEN = "Operation not permitted\n"
const MISSING = "No such file or directory\n"
const APART = "Cross-device link\n"
const BUSY = "Resource busy\n"
/** What programs hear in the directories of the system. */
const REFUSED = "Permission denied\n"

export const VOLUME_CASES: readonly VolumeCase[] = [
  ["what a mount hides comes back", async (t) => {
    await t.sh("mkdir -p m/x; echo old >m/a")
    await t.mount()
    await t.sh("ls m; echo new >m/b; cat m/b; ls m", "new\nb\n")
    await t.unmount()
    await t.sh("cat m/a; ls m", "old\na\nx\n")
  }],
  ["`..` and names across a mount", async (t) => {
    await t.sh("mkdir m")
    await t.mount()
    await t.sh("mkdir -p m/d; late same m/.. . -- same m/d/.. m -- same m . -- same m/d m -- same m/d/../../m m", "one system same\none system same\ntwo systems other\none system other\none system same\n")
    await t.sh("cd m/d; pwd -P; cd ..; pwd -P; cd ..; pwd -P; late where m/d/../.. -- where /work/m/d -- where ../.. -- where ..", "/work/m/d\n/work/m\n/work\n/work\n/work/m/d\n/work\n/\n")
    await t.sh("echo one >a; cat m/../a; cat m/d/../../a; late symlink /work/a m/l -- symlink ../a m/r; cat m/l m/r; ls -a m", "one\none\none\none\n.\n..\nd\nl\nr\n")
    await t.unmount()
  }],
  ["rename and link stay in one volume", async (t) => {
    await t.sh("mkdir m")
    await t.mount()
    await t.sh("mkdir d m/d; echo one >a; echo two >m/a; late mv a m/b -- mv m/a b -- mv d m/e -- mv m/d e -- mv nothing m/b -- link a m/b -- link m/a b", APART.repeat(7))
    await t.sh("late link a m/a -- link nothing m/b -- mv m/nothing m/b -- mv m/a m/c -- link m/c m/d/c; ls m m/d; cat a m/c", `File exists\n${MISSING}${MISSING}m:\nc\nd\n\nm/d:\nc\none\ntwo\n`)
    await t.sh("cp -r d m/copy; cp m/c b; cat b; ls m", "two\nc\ncopy\nd\n")
    await t.unmount()
  }],
  ["a mount point is busy", async (t) => {
    await t.sh("mkdir m d; echo one >a")
    await t.mount()
    await t.sh("late rmdir m -- mv m n -- mv d m -- rmdir /work/m/../m -- rm m; ls; ls m", `${BUSY}${BUSY}${BUSY}${BUSY}Is a directory\na\nd\nm\n`)
    await t.mount(M, undefined, Errno.BUSY)
    await t.mount("/", undefined, Errno.BUSY)
    await t.mount("/work/a", undefined, Errno.NOTDIR)
    await t.mount("/work/none", undefined, Errno.NOENT)
    await t.unmount("/work/d", Errno.INVAL)
    await t.unmount("/", Errno.INVAL)
    await t.unmount()
    await t.unmount(M, Errno.INVAL)
    await t.sh("late mv d m; ls", "a\nm\n")
  }],
  ["no unmount while somebody uses it", async (t) => {
    await t.sh("mkdir m")
    await t.mount()
    await t.sh("mkdir -p m/d; echo one >m/a")
    for (const use of ["exec 3<m/a; rm m/a", "cd m/d", "exec 3<m"]) {
      const user = t.start(`${use}; late nap ${NAP_MS}`)
      await pause(NAP_MS / 2)
      await t.unmount(M, Errno.BUSY)
      await user
      await t.sh("echo one >m/a")
    }
    await t.mount("/work/m/d")
    await t.unmount(M, Errno.BUSY)
    await t.sh("echo two >m/d/a; cat m/d/a; late same m/d/.. m -- same m/d m", "two\none system same\ntwo systems other\n")
    await t.unmount("/work/m/d")
    await t.unmount()
  }],
  ["the directory that it hides can go on being used", async (t) => {
    await t.sh("mkdir m; echo old >m/a")
    const user = t.start(`cd m; late nap ${NAP_MS}; cat a; echo new >b; pwd -P`)
    await pause(NAP_MS / 2)
    await t.mount()
    const { out } = await user
    if (out !== "old\n/work/m\n") t.wrong.push(`the one inside saw ${JSON.stringify(out)}`)
    await t.sh("ls m")
    await t.unmount()
    await t.sh("ls m", "a\nb\n")
  }],
  ["a full one does not fill the others", async (t) => {
    await t.sh("mkdir m")
    await t.mount(M, { pages: LITTLE })
    await t.sh("cat /usr/bin/dash >m/big", "", "cat: write error: No space left on device\n")
    // A write may leave the part that fits.
    await t.sh(`late stat m/big | { read size rest; [ $size -le ${LITTLE * PAGE} ] && echo "small $rest"; }`, "small 100644 1\n")
    await t.sh("cat /usr/bin/dash >big; rm m/big; echo fits >m/a; cat m/a", "fits\n")
    await t.unmount()
    // It says that it may have more than there is.
    await t.mount(M, { pages: 1e9 })
    // What it leaves to the others is one step of a write, and how much of that depends on the files in it. So all files have a fixed size.
    await t.sh("head -c 170000 /usr/bin/dash >big")
    await t.sh("i=0; while cat big 2>/dev/null >m/$i; do i=$((i+1)); done; [ $i -gt 9 ] && echo full; cat big >other && echo room", "full\nroom\n")
    await t.unmount()
  }],
  ["a large one is freed", async (t) => {
    await t.sh("mkdir m")
    await t.mount()
    await t.sh("i=0; while [ $i -lt 60 ]; do mkdir -p m/$i/a/b; echo $i >m/$i/a/b/a-name-that-is-too-long-for-one-row-of-the-table; echo $i >m/$i/f; i=$((i+1)); done; ls m | wc -l", "60\n")
    await t.unmount()
    await t.mount()
    await t.sh("ls m")
    await t.unmount()
  }],
  ["/dev is a volume", async (t) => {
    await t.sh("echo gone >/dev/null; cat /dev/null; late same /dev/null /work -- mv /dev/null /work/null -- rmdir /dev -- target /dev/fd", `two systems other\n${APART}${REFUSED}/proc/self/fd\n`)
    await t.sh("echo one | cat /dev/stdin; echo two >/dev/stdout; echo three >/dev/stderr; echo four >a; cat /dev/fd/3 3<a; late same /dev/fd/3 a 3<a", "one\ntwo\nfour\none system same\n", "three\n")
  }],
  ["/proc/self", async (t) => {
    await t.sh("cat /proc/self/comm; cat /proc/self/cmdline; echo; dash -c 'cat /proc/$$/comm; exec cat /proc/self/comm'", "cat\ncat\0/proc/self/cmdline\0\ndash\ncat\n")
    await t.sh("late target /proc/self/exe -- target /proc/self/cwd -- target /proc/self/root -- where /proc/self/cwd/.. -- stat /proc/self/cwd/none", `/usr/bin/late\n/work\n/\n/\n${MISSING}`)
    await t.sh("echo one >a; cat /proc/self/cwd/a /proc/self/root/work/a; cat /proc/self/fd/3 3<a; read x </proc/self/fd/3 3<a; echo two | cat /proc/self/fd/0", "one\none\none\ntwo\n")
    await t.sh("exec 3<a; rm a; cat /proc/self/fd/3; late target /proc/self/fd/3; [ -e /proc/self/task/$$/comm ] && ls /proc/$$/task/$$", "one\n/ (deleted)\ncomm\nstat\nstatus\n")
  }],
  ["the name of a script", async (t) => {
    await t.sh("printf '#!/bin/sh\\ncat /proc/$$/comm\\nlate target /proc/$$/exe\\n' >run; late chmod run 755; ./run", "run\n/bin/sh\n")
  }],
  ["nothing can be made in /proc", async (t) => {
    await t.sh("late mkdir /proc/x -- mkdir /proc/self -- rm /proc/self/comm -- rmdir /proc/self/fd -- mv /proc/self/comm /work/x -- mv /proc/self/comm /proc/x -- link /proc/self/comm /work/x -- symlink a /proc/x -- link /work /proc/x -- chmod /proc/self/comm 777 -- rmdir /proc",
      `${MISSING}File exists\n${FORBIDDEN}${FORBIDDEN}${APART}${MISSING}${APART}${MISSING}${MISSING}${FORBIDDEN}${REFUSED}`)
    await t.sh("echo x >/proc/x", "", "/usr/bin/dash: 1: cannot create /proc/x: No such file or directory\n".replace("No such file or directory", "Directory nonexistent"))
    await t.sh("echo x >/proc/self/stat", "", "/usr/bin/dash: 1: cannot create /proc/self/stat: Permission denied\n")
  }],
  ["other processes in /proc", async (t) => {
    await t.sh("late nap 5000 & p=$!; late nap 50; cat /proc/$p/comm; late target /proc/$p/exe; kill -9 $p; wait $p 2>/dev/null; [ -e /proc/$p ] || echo gone", "late\n/usr/bin/late\ngone\n")
  }],
  ["a working directory in /proc", async (t) => {
    await t.sh("cd /proc/self; cat comm; cd fd; [ -e 0 ] && echo there; cd ../../..; pwd -P; ls -d proc; cd /proc; cd sys/kernel; cat osrelease; late where ../../self/cwd/..", "dash\nthere\n/\nproc\n6.18.0-waffle\n/proc/sys\n")
    await t.unmount("/work/none", Errno.NOENT)
    const user = t.start(`cd /proc/self; late nap ${NAP_MS}`)
    await pause(NAP_MS / 2)
    await t.unmount("/proc", Errno.BUSY)
    await user
    await t.unmount("/proc")
    await t.sh("ls /proc; cat /proc/self/comm", "", `cat: /proc/self/comm: ${MISSING}`)
    await t.mount("/proc", { computed: true })
    await t.sh("cat /proc/self/comm", "cat\n")
  }],
]

/** What is wrong with one case, or nothing. */
export async function runVolumeCase(machine: Machine, [, run]: VolumeCase): Promise<string[]> {
  await machine.unmount(M)
  await machine.sh("rm -rf /work/*")
  const steps = new Steps(machine)
  await run(steps)
  return steps.wrong.concat(await machine.audit())
}

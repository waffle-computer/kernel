/**
 * Faults that an earlier kernel had, each as cases for this one. They look at what comes out, never at how long it took.
 */
import type { Result } from "../combined/driver.ts"

/** Somebody whom others wait for, and who is alive but does not answer any more. */
export enum Helper {
  /** The Worker that saves files and brings them back. */
  Disk = "disk",
  /** The one that answers programs with a Worker of their own. */
  Lanes = "lanes",
  /** The download of the module that forked processes go on in. */
  ForkModule = "fork module",
}
/** A program that no system image has. */
export interface Outsider {
  /** Too large to be checked in the Worker that wants to run it. */
  readonly isLarge?: boolean
  /** Whoever checks it never comes back. */
  readonly neverChecked?: boolean
  /** Instead of `PROGRAM_MODE`. */
  readonly mode?: number
}
export const PROGRAM_MODE = 0o755
export interface Plan {
  readonly workers?: number
  readonly volume?: string
  /** Programs with a Worker of their own that has no tables. */
  readonly lanes?: readonly string[]
}
/** A computer under Bun, or in a page. */
export interface Place {
  /** A new system. One that ran before is given up. */
  start(plan?: Plan): Promise<void>
  sh(script: string): Promise<Result>
  /** Puts a program from outside at `path`. */
  bring(path: string, about?: Outsider): Promise<void>
  /** Puts a script there. */
  write(path: string, script: string): Promise<void>
  silence(helper: Helper): Promise<void>
}
/** One in a page has Workers. */
export interface Page extends Place {
  /** The browser gives the page no more Workers from now on. */
  refuseWorkers(): void
  /** The same for Workers that programs run in, or not any more. */
  refuseWorkersInside(isRefused: boolean): Promise<void>
  /** The engine has no room for the second module of a program, with which forked processes go on. The first `but` in each Worker still come. */
  refuseCopies(but: number): Promise<void>
  /** Workers go on after they were ended, until the case is over. */
  keepWorkers(): void
  /** Gives the system up, and says whether its files were saved. */
  stop(): Promise<boolean>
}
/** What whoever knows the names in `LATER` does when a program asks for one. */
export enum Loader {
  /** Writes the file. */
  Writes = "writes",
  /** The same, but it takes its time. */
  WritesSlowly = "writes slowly",
  /** Writes it, and then fails. */
  WritesAndFails = "writes and fails",
  Fails = "fails",
  /** Says that there is no such file. */
  HasNone = "has none",
  NeverAnswers = "never answers",
}
export const LATER = "/later"
/** One with a directory whose files come when they are wanted. Each contains `LOADED`. */
export interface LatePlace extends Place {
  load(names: Readonly<Record<string, Loader>>): void
}
export const LOADED = "loaded\n"
interface Fault {
  /** Its number in the report. */
  readonly fault: number
  readonly name: string
}
export type Case = (Fault & { readonly run: (place: Place) => Promise<void> }) | (Fault & { readonly inPage: (page: Page) => Promise<void> }) | (Fault & { readonly late: (place: LatePlace) => Promise<void> })

/** Each of these is right. */
function same(got: string, ...wanted: readonly string[]): void {
  if (!wanted.includes(got)) throw new Error(`got ${JSON.stringify(got)}, wanted ${wanted.map((each) => JSON.stringify(each)).join(" or ")}`)
}
async function prints(place: Place, script: string, ...wanted: readonly string[]): Promise<void> {
  const { out, err } = await place.sh(script)
  try {
    same(out, ...wanted)
  } catch (error) {
    throw new Error(`${(error as Error).message}, and on the other stream ${JSON.stringify(err)}`)
  }
}
/** The only Worker has something to do all the time. */
const beside = (script: string): string => `faults spin & busy=$!; ${script}; kill -9 $busy`
/** `script` waits for somebody who does not answer. The shell can end it, and goes on. */
const killed = (script: string): string => `${script} & p=$!; faults nap 300; kill -9 $p; wait $p; echo $?; echo on | cat`
const KILLED = "137\non\n"
const LONG_NAME = "n".repeat(300)
const TOO_LONG = "stat ENAMETOOLONG, access ENAMETOOLONG, open ENAMETOOLONG, spawn ENAMETOOLONG, chdir ENAMETOOLONG, exec ENAMETOOLONG\n"
/** In a directory of root, so it belongs to root. */
const UNREADABLE = "/usr/bin/unreadable"
const NOT_FOR_ALL = "/usr/bin/not-for-all"
/** In the same Worker, from a second thread, from a child of `posix_spawn`, and from a process with one thread. */
const startedBy = (program: string): string => `${program} one; faults from-thread ${program} two; faults spawn ${program} three; faults exec ${program} four`
const STARTED = "plain one\nplain two\nplain three\nended 0\nplain four\n"
async function unreadable(place: Place, plan: Plan): Promise<void> {
  await place.start(plan)
  await place.bring(UNREADABLE, { mode: 0o711 })
  await prints(place, `cat ${UNREADABLE} 2>/dev/null; echo $?; ${startedBy(UNREADABLE)}`, `1\n${STARTED}`)
}
async function withFullTable(place: Place, plan: Plan): Promise<void> {
  await place.start(plan)
  await place.bring("/work/plain")
  await prints(place, "for how in exec from-thread spawn; do faults full $how ./plain $how; done", "plain exec\nplain from-thread\nplain spawn\nended 0\n")
}

export const CASES: readonly Case[] = [
  // 1. `exec` with no Worker left
  { fault: 1, name: "exec in the only Worker", async run(place) {
    await place.start({ workers: 1 })
    await prints(place, beside("dash -c 'exec echo one'; echo $?; (exec echo two) | cat; faults spawn /usr/bin/echo three"), "one\n0\ntwo\nthree\nended 0\n")
  } },
  { fault: 1, name: "exec of one of several threads in the only Worker", async run(place) {
    await place.start({ workers: 1 })
    await prints(place, beside("faults from-thread /usr/bin/echo one two; echo $?"), "one two\n0\n")
  } },
  { fault: 1, name: "exec of a program from outside in the only Worker", async run(place) {
    await place.start({ workers: 1 })
    await place.bring("/work/plain")
    await place.bring("/work/large", { isLarge: true })
    await prints(place, beside("./plain one; ./large two; dash -c 'exec ./plain three'; faults spawn ./plain four; echo $?"), "plain one\nplain two\nplain three\nplain four\nended 0\n0\n")
  } },
  { fault: 1, name: "exec of a program from outside by one of several threads", async run(place) {
    await place.start({ workers: 1 })
    await place.bring("/work/plain")
    await prints(place, "faults from-thread ./plain one; echo $?", "plain one\n0\n", "exec EAGAIN, and this thread goes on\n3\n")
  } },
  { fault: 1, name: "a program that may be started and not read", run: (place) => unreadable(place, {}) },
  { fault: 1, name: "a program that only its owner may start", async run(place) {
    await place.start()
    await place.bring(NOT_FOR_ALL, { mode: 0o744 })
    await prints(place, `faults errors ${NOT_FOR_ALL}; faults from-thread ${NOT_FOR_ALL}`, "stat ok, access EACCES, open ok, spawn EACCES, chdir ENOTDIR, exec EACCES\nexec EACCES, and this thread goes on\n")
  } },
  { fault: 1, name: "exec with no descriptor left", run: (place) => withFullTable(place, {}) },
  { fault: 1, name: "exec while another thread closes all descriptors", async run(place) {
    await place.start()
    await place.bring("/work/plain")
    const rounds = Array.from({ length: 20 }, (_, round) => round)
    await prints(place, `for i in ${rounds.join(" ")}; do faults closing from-thread ./plain $i; done`, rounds.map((round) => `plain ${round}\n`).join(""))
  } },
  { fault: 1, name: "exec of a program with a Worker of its own when there are no more", async inPage(page) {
    await page.start({ workers: 1, lanes: ["cat"] })
    await prints(page, "echo one | cat", "one\n")
    page.refuseWorkers()
    // One Worker may be ready before anybody asks, for the first of them.
    await prints(page, "echo two | cat >/dev/null; echo three | cat; echo $?", "126\n")
  } },
  { fault: 1, name: "a program from outside that no Worker can check", async inPage(page) {
    await page.start({ workers: 1 })
    await page.bring("/work/large", { isLarge: true })
    await page.refuseWorkersInside(true)
    await prints(page, "./large one; echo $?", "126\n")
    await page.refuseWorkersInside(false)
    // The program is as it was, so what failed for want of a Worker works now.
    await prints(page, "./large two; echo $?", "plain two\n0\n")
  } },
  { fault: 1, name: "a fork beside other threads when the engine has no room for the child", async inPage(page) {
    await page.start({ workers: 2 })
    // The shell doesn't fork for this. The first module is for the program itself.
    await page.refuseCopies(1)
    await prints(page, "exec faults fork-beside", "fork ENOMEM, and the other thread goes on\n")
    await page.refuseCopies(Infinity)
    await prints(page, "faults fork-beside; echo on | cat", "fork ok, and the other thread goes on\non\n")
  } },
  { fault: 1, name: "a fork of a program that has broken its saved stack, beside others", async inPage(page) {
    await page.start({ workers: 2 })
    // The second Worker knows the program then.
    await prints(page, "faults fork-beside | cat", "fork ok, and the other thread goes on\n")
    await prints(page, "faults fork-broken 2>/dev/null | cat; echo on | cat", "heard 20 lines\non\n")
  } },

  // 2. Somebody who does not answer
  { fault: 2, name: "the disk is silent", async inPage(page) {
    await page.start({ volume: "faults-silent" })
    await page.sh("echo before >kept")
    await page.silence(Helper.Disk)
    await prints(page, killed("faults sync saved"), KILLED)
    await prints(page, "cat kept saved; echo after >new; cat new; ls", "before\nsaved\nafter\nkept\nnew\nsaved\n")
  } },
  { fault: 2, name: "the disk is silent, and a name is not in memory", async inPage(page) {
    await page.start({ volume: "faults-names" })
    await page.sh("mkdir -p far/away; echo there >far/away/file; faults sync far/done")
    same(String(await page.stop()), "true")
    await page.start({ volume: "faults-names" })
    await page.sh("faults nap 1; echo a | cat")
    await page.silence(Helper.Disk)
    await prints(page, killed("cat far/away/file"), KILLED)
  } },
  { fault: 2, name: "the Worker that answers lanes is silent", async inPage(page) {
    await page.start({ lanes: ["cat"] })
    await prints(page, "echo works | cat", "works\n")
    await page.silence(Helper.Lanes)
    await prints(page, "echo lost | cat & p=$!; faults nap 300; kill -9 $p; wait $p; echo $?; echo on", KILLED)
  } },
  { fault: 2, name: "a program from outside is never checked", async run(place) {
    await place.start({ workers: 1 })
    await place.bring("/work/never", { isLarge: true, neverChecked: true })
    await place.bring("/work/large", { isLarge: true })
    await prints(place, killed("./never one"), KILLED)
    await prints(place, "./large two; echo $?", "plain two\n0\n")
  } },
  { fault: 2, name: "the module for forked processes never arrives", async run(place) {
    await place.start({ workers: 1 })
    // All that the script needs is there before, except what bash needs to fork.
    await prints(place, "faults nap 1; bash -c 'echo a'; echo b | cat", "a\nb\n")
    await place.silence(Helper.ForkModule)
    await prints(place, killed("bash -c '(echo inside); echo never'"), KILLED)
  } },
  { fault: 2, name: "a file on demand never arrives", async late(place) {
    await place.start()
    place.load({ never: Loader.NeverAnswers, other: Loader.Writes })
    await prints(place, killed(`cat ${LATER}/never`), KILLED)
    await prints(place, `cat ${LATER}/other`, LOADED)
  } },

  // 3. Giving a system up
  { fault: 3, name: "a system is given up while its Workers do not end", async inPage(page) {
    await page.start({ workers: 2, volume: "faults-stop" })
    await page.sh("echo one >kept")
    const waits = page.sh("faults spin").then(() => "an answer", () => "an error")
    await page.sh("(while :; do echo x >>grows; done) >/dev/null 2>&1 & faults nap 100; echo two >>kept")
    page.keepWorkers()
    same(String(await page.stop()), "true")
    same(await waits, "an error")
    await page.start({ volume: "faults-stop" })
    await prints(page, "cat kept; a=$(wc -c <grows); faults nap 200; [ $a = $(wc -c <grows) ] && echo same", "one\ntwo\nsame\n")
  } },
  { fault: 3, name: "a system is given up while its disk is silent", async inPage(page) {
    await page.start({ volume: "faults-lost" })
    await page.sh("echo one >kept; faults sync kept-too")
    await page.silence(Helper.Disk)
    await page.sh("echo two >lost")
    same(String(await page.stop()), "false")
    await page.start({ volume: "faults-lost" })
    await prints(page, "cat kept; ls; echo on", "one\nkept\nkept-too\non\n")
  } },

  // 4. Two who write to one terminal
  { fault: 4, name: "two processes write to one terminal", run: (place) => alone(place, "faults order", "200001 bytes, the short one last\n") },
  { fault: 4, name: "two threads write to one terminal", run: (place) => alone(place, "faults order threads", "200001 bytes, the short one last\n") },
  { fault: 4, name: "who may not wait for another writer", run: (place) => alone(place, "faults order-nonblocking", "without waiting: EAGAIN\n") },
  { fault: 4, name: "the writer in front is killed", run: (place) => alone(place, "faults order-killed", "the second one wrote: ok\n") },

  // 5. A loader that fails
  { fault: 5, name: "a loader writes the file and then fails", async late(place) {
    await place.start()
    place.load({ made: Loader.WritesAndFails })
    const twice = `cat ${LATER}/made; echo $?; cat ${LATER}/made; echo $?`
    await prints(place, twice, `${LOADED}0\n${LOADED}0\n`)
  } },
  { fault: 5, name: "a loader fails, and answers the next time", async late(place) {
    await place.start()
    place.load({ made: Loader.Fails })
    await prints(place, `cat ${LATER}/made; echo $?; cat ${LATER}/made; echo $?`, "1\n1\n")
    place.load({ made: Loader.Writes })
    await prints(place, `cat ${LATER}/made`, LOADED)
  } },

  // 9. Found later: a call goes on with the file that it began with, whatever its descriptor means by then.
  { fault: 9, name: "openat waits while another thread swaps the directory", async late(place) {
    await place.start()
    place.load({ slow0: Loader.WritesSlowly, slow1: Loader.WritesSlowly, slow2: Loader.WritesSlowly })
    await place.sh("mkdir swapped; for n in 0 1 2; do echo wrong >swapped/slow$n; done")
    await prints(place, `faults openat ${LATER} swapped`, LOADED)
  } },

  // 6. A search for a program
  { fault: 6, name: "a search for a program in a directory whose loader fails", async late(place) {
    await place.start()
    const search = `PATH=${LATER}:/usr/bin /usr/bin/faults search echo found; echo $?`
    place.load({ echo: Loader.HasNone })
    await prints(place, search, "found\n0\n")
    // As `execvp` does on Linux: only a program that is missing or not allowed makes it look further.
    place.load({ echo: Loader.Fails })
    await prints(place, search, "execvp EIO\n0\n")
  } },

  // 7. Names that are too long
  { fault: 7, name: "a link to a name that is too long", run: (place) => alone(place, `faults link ${LONG_NAME} l; faults errors ./l; rm l`, `link ok\n${TOO_LONG}`) },
  { fault: 7, name: "a script whose interpreter has a name that is too long", async run(place) {
    await place.start()
    await place.write("/work/script", "#!/work/l\n")
    await prints(place, `faults link ${LONG_NAME} l; faults search ./script; rm l`, "link ok\nexecvp ENAMETOOLONG\n")
  } },
]
async function alone(place: Place, script: string, wanted: string): Promise<void> {
  await place.start()
  await prints(place, script, wanted)
}

export interface Verdict extends Fault {
  readonly error?: string
}
/** Runs those whose number or a part of their name is `wanted`, or all of them. */
export const chosen = (wanted: readonly string[]): readonly Case[] => CASES.filter(({ fault, name }) => wanted.length === 0 || wanted.some((each) => String(fault) === each || name.includes(each)))

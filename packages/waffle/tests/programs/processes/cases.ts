/** How programs start, what they keep and share, and how they end. Most cases are C programs beside this. */
import { type Case, lines } from "../case.ts"

const SHOW = "/tests/processes/show"
const OK = "exited with 0"
/** What `try` prints for a program that it could start in both of its ways. */
const twice = (said: string, end = OK): readonly string[] => [
  said,
  `exec: ${end}`,
  said,
  `spawn: ${end}`,
]
const refused = (error: string): readonly string[] => [`exec: ${error}`, `spawn: ${error}`]
const shown = (...args: readonly string[]): string =>
  `${args.length}${args.map((each) => ` [${each}]`).join("")}`

/** Each is a script of `/work`, and `show` is its interpreter. */
const FIRST_LINES = [
  { about: "without an argument", line: `#!${SHOW}\n`, optional: [] },
  { about: "with one argument", line: `#!${SHOW} one\n`, optional: ["one"] },
  // The kernel doesn't split it.
  { about: "with two words", line: `#!${SHOW} one two\n`, optional: ["one two"] },
  { about: "with blanks behind the argument", line: `#!${SHOW} one \t \n`, optional: ["one"] },
  { about: "with nothing but blanks behind it", line: `#!${SHOW} \t \n`, optional: [] },
  { about: "with blanks before it", line: `#! \t${SHOW} \t one\n`, optional: ["one"] },
  { about: "without an end of the line", line: `#!${SHOW} one`, optional: ["one"] },
] as const
const firstLines = FIRST_LINES.map(({ about, line, optional }): Case => ({
  name: `a script names its interpreter ${about}`,
  files: { script: line },
  script: "try ./script a 'b c'",
  out: lines(...twice(shown(SHOW, ...optional, "./script", "a", "b c"))),
}))

/** Linux looks at the first 256 bytes only. A path that could go on behind them is no path. */
const HEAD = 256
const filled = (length: number, end = ""): string =>
  `#!${"/".repeat(length - `#!${SHOW}${end}`.length)}${SHOW}${end}`
const pathIn = (length: number): string => filled(length).slice(2)
const longArgument = `#!${SHOW} ${"a".repeat(HEAD)}`

/** `last` scripts, each the interpreter of the next one. */
const chain = (last: number): Readonly<Record<string, string>> =>
  Object.fromEntries(
    Array.from({ length: last }, (_, at) => [`s${at + 1}`, `#!${at === 0 ? SHOW : `./s${at}`}\n`]),
  )
const MOST_SCRIPTS = 5
const deepest = Array.from({ length: MOST_SCRIPTS }, (_, at) => `./s${at + 1}`)

const scripts: readonly Case[] = firstLines.concat([
  {
    name: "a first line of 255 bytes needs no end",
    files: { script: filled(HEAD - 1) },
    script: "try ./script",
    out: lines(...twice(shown(pathIn(HEAD - 1), "./script"))),
  },
  {
    name: "a first line of 256 bytes has to have its end among them",
    files: {
      ended: `${filled(HEAD - 1)}\n`,
      open: filled(HEAD),
      longer: `${filled(HEAD)}\n`,
    },
    script: "try ./ended; try ./open; try ./longer",
    out: lines(
      ...twice(shown(pathIn(HEAD - 1), "./ended")),
      ...refused("ENOEXEC"),
      ...refused("ENOEXEC"),
    ),
  },
  {
    name: "an argument that is too long for the first 256 bytes is cut",
    files: { script: `${longArgument}\n` },
    script: "try ./script",
    out: lines(...twice(shown(SHOW, longArgument.slice(`#!${SHOW} `.length, HEAD - 1), "./script"))),
  },
  {
    name: "a zero byte ends the path of an interpreter",
    files: { script: `#!${SHOW}\0more\n` },
    script: "try ./script a",
    out: lines(...twice(shown(SHOW, "./script", "a"))),
  },
  {
    name: "a file without a format that the kernel knows is refused",
    files: { empty: "", text: "echo hello\n", nothing: "#!\n", blanks: "#! \t\n", half: "#" },
    script:
      "for each in empty text nothing blanks half; do nodes mode 755 $each; echo $each; try ./$each; done",
    out: lines(
      ...["empty", "text", "nothing", "blanks", "half"].flatMap((each) =>
        [each].concat(refused("ENOEXEC")),
      ),
    ),
  },
  {
    name: "five scripts may be each other's interpreters, and a sixth is too much",
    files: chain(MOST_SCRIPTS + 1),
    script: "try ./s5 a; try ./s6 a",
    out: lines(...twice(shown(SHOW, ...deepest, "a")), ...refused("ELOOP")),
  },
  {
    name: "a script that is its own interpreter in the end is refused",
    files: { one: "#!./two\n", two: "#!./one\n", self: "#!./self\n" },
    script: "try ./one; try ./self",
    out: lines(...refused("ELOOP"), ...refused("ELOOP")),
  },
  {
    name: "a script whose interpreter can't run gives the reason of the interpreter",
    files: {
      missing: "#!/work/nothing\n",
      plain: "#!/work/text\n",
      text: "hello\n",
      folder: "#!/work\n",
      below: "#!/work/text/more\n",
    },
    script: "for each in missing plain folder below; do try -x ./$each; done",
    out: lines(
      "access: ok",
      ...refused("ENOENT"),
      "access: ok",
      ...refused("EACCES"),
      "access: ok",
      ...refused("EACCES"),
      "access: ok",
      ...refused("ENOTDIR"),
    ),
  },
  {
    name: "a relative interpreter is looked up where the process is, not where the script is",
    files: { "bin/script": "#!./here\n" },
    script: `nodes link ${SHOW} bin/here; nodes link bin/script linked; try bin/script; cd bin; try ./script; try ../linked`,
    out: lines(
      ...refused("ENOENT"),
      ...twice(shown("./here", "./script")),
      ...twice(shown("./here", "../linked")),
    ),
  },
  {
    name: "a script of a package runs through its link, and keeps the name that was asked for",
    files: { "node_modules/tool/cli.js": `#!${SHOW} -s\n`, "node_modules/.bin/README": "" },
    script:
      "nodes link ../tool/cli.js node_modules/.bin/tool; try ./node_modules/.bin/tool a; PATH=$PATH:/work/node_modules/.bin try -p tool b",
    out: lines(
      ...twice(shown(SHOW, "-s", "./node_modules/.bin/tool", "a")),
      ...twice(shown(SHOW, "-s", "/work/node_modules/.bin/tool", "b")),
    ),
  },
])

const paths: readonly Case[] = [
  {
    name: "a program runs through links to links, with the name that was asked for",
    script: `nodes link ${SHOW} one; nodes link /work/one two; nodes link ./two three; nodes link /tests tests; try ./three a; try tests/processes/show b`,
    out: lines(...twice(shown("./three", "a")), ...twice(shown("tests/processes/show", "b"))),
  },
  {
    name: "a link to nothing, to itself or to a folder is no program",
    script: `nodes link nothing dangling; nodes link loop loop; nodes link . folder; cat ${SHOW} >prog; nodes mode 755 prog; nodes link prog last; try ./last; rm prog; for each in dangling loop folder last; do try -x ./$each; done`,
    out: lines(
      ...twice(shown("./last")),
      "access: ENOENT",
      ...refused("ENOENT"),
      "access: ELOOP",
      ...refused("ELOOP"),
      "access: ok",
      ...refused("EACCES"),
      "access: ENOENT",
      ...refused("ENOENT"),
    ),
  },
  {
    name: "a path can't leave the root",
    script: `try /../../tests/../..${SHOW}`,
    out: lines(...twice(shown(`/../../tests/../..${SHOW}`))),
  },
  {
    name: "only a regular file that may be run is run",
    files: { plain: "#!/tests/processes/show\n", text: "hello\n", "closed/script": "#!/bin/sh\n" },
    script: `nodes pipe pipe; nodes socket socket; nodes mode 644 plain; nodes mode 0 closed; for each in /dev/null . pipe socket plain closed/script text/more ''; do echo "$each"; try -x "$each"; done; nodes mode 755 closed`,
    out: lines(
      ...[
        ["/dev/null", "EACCES", "EACCES"],
        [".", "ok", "EACCES"],
        ["pipe", "ok", "EACCES"],
        ["socket", "ok", "EACCES"],
        ["plain", "EACCES", "EACCES"],
        ["closed/script", "EACCES", "EACCES"],
        ["text/more", "ENOTDIR", "ENOTDIR"],
        ["", "ENOENT", "ENOENT"],
      ].flatMap(([path, access, error]) => [path!, `access: ${access}`].concat(refused(error!))),
    ),
  },
  {
    name: "a program runs as the file is now",
    files: { prog: `#!${SHOW} one\n` },
    script: `try ./prog; nodes mode 644 prog; try ./prog; printf '#!${SHOW} two\\n' >prog; nodes mode 755 prog; try ./prog; cat ${SHOW} >prog; try ./prog; try ./prog; nodes mode 111 prog; try ./prog; nodes mode 600 prog; try ./prog; rm prog; try ./prog`,
    out: lines(
      ...twice(shown(SHOW, "one", "./prog")),
      ...refused("EACCES"),
      ...twice(shown(SHOW, "two", "./prog")),
      ...twice(shown("./prog")),
      ...twice(shown("./prog")),
      ...twice(shown("./prog")),
      ...refused("EACCES"),
      ...refused("ENOENT"),
    ),
  },
]

/**
 * Programs that can't start, as base64. Their texts are:
 *
 * - `import`: imports a function that nobody has
 * - `signature`: imports `proc_exit` with an i64
 * - `begin`: exports `begin` and no `_start`
 * - `argument`: its `_start` wants an argument
 * - `memory`: has no memory
 */
const BROKEN = {
  import:
    "AGFzbQEAAAABBAFgAAACEwEHbm93aGVyZQdub3RoaW5nAAADAgEABQMBAAEHEwIGbWVtb3J5AgAGX3N0YXJ0AAEKBAECAAs=",
  signature:
    "AGFzbQEAAAABCAJgAX4AYAAAAiQBFndhc2lfc25hcHNob3RfcHJldmlldzEJcHJvY19leGl0AAADAgEBBQMBAAEHEwIGbWVtb3J5AgAGX3N0YXJ0AAEKBAECAAs=",
  begin: "AGFzbQEAAAABBAFgAAADAgEABQMBAAEHEgIGbWVtb3J5AgAFYmVnaW4AAAoEAQIACw==",
  argument: "AGFzbQEAAAABBQFgAX8AAwIBAAUDAQABBxMCBm1lbW9yeQIABl9zdGFydAAACgQBAgAL",
  memory: "AGFzbQEAAAABBAFgAAADAgEABwoBBl9zdGFydAAACgQBAgAL",
} as const
/**
 * Two programs that catch everything around `proc_exit(7)`, and then would exit with 99. The first has the exceptions of
 * the standard (`try_table`), the second the older ones (`try`).
 */
const CATCHING = [
  "AGFzbQEAAAABCAJgAX8AYAAAAiQBFndhc2lfc25hcHNob3RfcHJldmlldzEJcHJvY19leGl0AAADAgEBBQMBAAEHEwIGbWVtb3J5AgAGX3N0YXJ0AAEKFwEVAAJAH0ABAgBBBxAACw8LQeMAEAALABsEbmFtZQEHAQAEZXhpdAMLAQEBAAZjYXVnaHQ=",
  "AGFzbQEAAAABCAJgAX8AYAAAAiQBFndhc2lfc25hcHNob3RfcHJldmlldzEJcHJvY19leGl0AAADAgEBBQMBAAEHEwIGbWVtb3J5AgAGX3N0YXJ0AAEKEQEPAAZAQQcQABlB4wAQAAsLAA4EbmFtZQEHAQAEZXhpdA==",
] as const
const NO_WASM = "it runs no WebAssembly"
/** `docs/host-abi.md`: a trap ends a program with status 1 and one message. On Linux it is a signal without one. */
const NO_MESSAGE = "a signal ends it, and nobody writes a message"
const UNREACHABLE = "grep -ci unreachable"

const failures: readonly Case[] = [
  {
    // Nothing is on stderr either: only who starts it hears of it.
    name: "a program that can't start tells only its parent",
    script: `(${Object.entries(BROKEN)
      .map(([name, text]) => `nodes program ${name} ${text}; try ./${name}`)
      .join("; ")}; head -c 60 import >cut; nodes mode 755 cut; try ./cut) 2>&1`,
    out: lines(...Array.from({ length: 6 }, () => refused("ENOEXEC")).flat()),
  },
  {
    name: "a program that catches everything still exits",
    script: CATCHING.map((text, at) => `nodes program p${at} ${text}; try ./p${at}`).join("; "),
    out: lines(...CATCHING.flatMap(() => refused("exited with 7"))),
    fails: { linux: NO_WASM },
  },
  {
    name: "a trap ends the program with status 1 and one message behind its own",
    script: `crash mine 2>err; echo status $?; head -n 1 err; ${UNREACHABLE} err; crash other 2>>err; head -n 1 err; ${UNREACHABLE} err; crash 2>&1 >/dev/null | ${UNREACHABLE}; echo and the shell goes on`,
    out: lines(
      "before",
      "status 1",
      "mine",
      1,
      "before",
      "mine",
      2,
      1,
      "and the shell goes on",
    ),
    fails: { linux: NO_MESSAGE },
  },
  {
    name: "an exception that nobody catches ends the program with status 1 and a message",
    script: "crash-jump 2>err; echo status $?; test -s err; echo $?",
    out: lines("before", "status 1", 0),
    fails: { linux: "it has no exceptions there, and what happens is undefined" },
  },
  {
    name: "a message about a trap is on the terminal, and not when stderr is elsewhere",
    async talk(terminal) {
      await terminal.see("@> ")
      const seen = await terminal.command("crash")
      if (!/unreachable/i.test(seen)) throw new Error(`no message on the terminal: ${seen}`)
      const quiet = await terminal.command("crash 2>err; crash 2>>err")
      if (/unreachable/i.test(quiet)) throw new Error(`a message on the terminal: ${quiet}`)
      const count = await terminal.command(`${UNREACHABLE} err`)
      if (!count.includes("2")) throw new Error(`not two messages in the file: ${count}`)
    },
    fails: { linux: NO_MESSAGE },
  },
  {
    name: "a trap of any thread ends the program, with one message",
    script: `for each in one both; do crash-threads $each 2>err; echo status $?; ${UNREACHABLE} err; done`,
    out: lines("before", "status 1", 1, "before", "status 1", 1),
    fails: { linux: NO_MESSAGE },
  },
  {
    name: "a stack that ends in a second thread ends the program by SIGSEGV",
    script: "crash-threads stack 2>/dev/null; echo status $?; echo hello | cat",
    out: lines("before", "status 139", "hello"),
  },
  {
    name: "a stack that ends anywhere ends the program by SIGSEGV, and only that program",
    script:
      "(for each in plain asking writing opening failing; do stack $each; echo $each $?; done) 2>/dev/null; echo hello | cat",
    out: lines(
      ...["plain", "asking", "writing", "opening", "failing"].flatMap((each) => [
        "it begins",
        `${each} 139`,
      ]),
      "hello",
    ),
  },
  {
    // The handler would need the stack that is used up.
    name: "neither a handler nor ignoring it saves a program whose stack ends",
    script: "(for each in handler ignored; do stack asking $each; echo $each $?; done) 2>/dev/null",
    out: lines("it begins", "handler 139", "it begins", "ignored 139"),
  },
  {
    name: "a forked process whose stack ends leaves its parent alone",
    script: "for each in plain asking writing; do stack $each fork; done",
    out: lines(
      ...Array.from({ length: 3 }, () => ["it begins", "the child ended by 11, and its parent goes on"]).flat(),
    ),
  },
]

/** One scene of a C program, with what it prints. */
const scene = (name: string, script: string, ...out: readonly string[]): Case => ({
  name,
  script,
  out: lines(...out),
})
const MASKS = Array.from({ length: 8 }, (_, mask) => mask)
const without = (way: string, mask: number): string => {
  const closed = [0, 1, 2].filter((fd) => mask & (1 << fd))
  const names = closed.map((fd) => ` ${fd}`).join("")
  return `${way} without${names}, the next one is ${closed.length > 0 ? "the lowest" : "above"}`
}

const shared: readonly Case[] = [
  scene(
    "a forked process has the same descriptors, and each closes its own",
    "fork-has table",
    "child: 5 kept by exec, 8 closed by exec, and 6 is EBADF",
    "child reads a",
    "parent reads b, waits no more: 1",
    "the parent closed 8, child: ok",
    "child reads c from the other",
    "the child closed 5, parent: ok, reads d",
    "after exec: 7",
    OK,
  ),
  scene(
    "a forked process is in the same folder, although it has another name now",
    "fork-has place",
    "child is in /work/renamed",
    "then in /work/again",
    "makes a file: ok, mode 640, its own: 1",
    OK,
    "parent is in /work, its mask is 27",
  ),
  scene(
    "a forked process shares the locks of open files, and not those of the process",
    "locks fork",
    "parent: process ok, open file ok, whole file ok",
    "child: byte 0 has the parent, taking it: EAGAIN",
    "child: byte 1 has nobody through the same open file, an open file through another",
    "child lets byte 1 go: ok",
    "parent: byte 1 has nobody",
    "parent, whole file through another open file: EAGAIN",
    "child lets the whole file go: ok",
    "and now: ok",
    "child closed its files, byte 0 has the parent",
    "the parent closed another file on it, byte 0 has nobody",
    OK,
  ),
  scene(
    "a lock of an open file lasts until the last process has closed it",
    "locks outlives",
    "the parent closed it, the child has it: EAGAIN, byte 1 has an open file",
    OK,
    "the child has ended: ok, byte 1 has nobody",
    OK,
    "a child that ends takes no lock of its parent along: EAGAIN",
  ),
  scene(
    "a folder keeps its lock under another name",
    "locks folder",
    "child, a folder that was renamed: EAGAIN through another, ok through its own",
    OK,
  ),
  scene(
    "exec keeps the locks of the files that stay open",
    "locks exec",
    "before: EAGAIN, EAGAIN",
    "after exec: the kept file ok, the marked one EBADF",
    "the kept file: EAGAIN, the one that exec closed: ok",
    OK,
    "at the end: ok",
  ),
  scene(
    "a handled signal ends the wait for a lock",
    "locks waits",
    "a signal ends the wait: EINTR",
    "then it gets the lock: ok",
    OK,
  ),
  scene(
    "a forked process begins with the memory of its parent, whatever was written",
    "copies",
    "children that began with other memory: 0, parents that changed: 0",
  ),
  {
    name: "a process without some of the first three descriptors gets no others for them",
    script: "closed masks",
    out: lines(...MASKS.flatMap((mask) => [without("exec", mask), without("spawn", mask)])),
  },
]

/** `failed` says after each failure what is still there, which has to be everything. */
const UNCHANGED = "  in /work/here, files ok and ok, locks 1 and 1, the pipe says p"
const starts: readonly Case[] = [
  scene(
    "an exec that fails changes nothing",
    "echo hello >plain; echo hello >text; nodes mode 755 text; failed exec",
    "/work/nothing: ENOENT",
    UNCHANGED,
    "/work/plain: EACCES",
    UNCHANGED,
    "/work/text: ENOEXEC",
    UNCHANGED,
    "/work/other: EACCES",
    UNCHANGED,
    "/work/text/more: ENOTDIR",
    UNCHANGED,
  ),
  scene(
    "a spawn that fails changes nothing and leaves no child",
    "failed spawn",
    "an action fails: ENOENT",
    UNCHANGED,
    "the program is missing: ENOENT",
    UNCHANGED,
    "children: ECHILD",
  ),
  scene(
    "a spawn opens devices and files of the system",
    "actions usual",
    "5 has text: 1",
    "6 has text: 1",
    "the usual files: ok",
  ),
  scene(
    "a spawn fails when one of its files can't be opened",
    "actions errors",
    "a device as a folder: ENOTDIR",
    "a device made anew: EEXIST",
    "a file of the system, to write: EACCES",
    "nothing: ENOENT",
    "a descriptor that isn't open: ENOENT",
    "into a device: ENOTDIR",
  ),
  scene(
    "a spawn opens descriptors by their names",
    "actions names",
    "names of descriptors: ok",
    "4 goes on with b, 5 begins at a, 6 at a, and 4 stays at c",
    "through /dev/stdout",
  ),
  scene(
    "a spawn empties a file only when it may be written",
    "actions emptied",
    "it may be written",
    ...["file", "/dev/fd/4", "/proc/self/fd/4"].flatMap((path) => [`${path}: ok`, "  size 0"]),
    "it may only be read",
    ...["file", "/dev/fd/4", "/proc/self/fd/4"].flatMap((path) => [`${path}: EACCES`, "  size 5"]),
  ),
  scene(
    "a copy of a descriptor in a spawn shares its flags, and a second open doesn't",
    "actions flags",
    "set for 5: 1, its copy 6: 1, opened by itself 7: 0",
    "copies and files of their own: ok",
  ),
  scene(
    "a spawn that doesn't wait opens a named pipe only for reading when nobody has it",
    "actions nobody-reads",
    "a writer that doesn't wait: ENXIO",
    "a reader that doesn't wait: ok",
  ),
  ...["", " signals"].map((more) =>
    scene(
      `a spawn waits for the other side of a named pipe${more && ", also when signals come"}`,
      `actions meets${more}`,
      "start: ok",
      "0 reads x, and 3 is EBADF",
      OK,
      OK,
      `the parent's 3 is still open: ok, handlers ran: ${more ? 1 : 0}`,
    ),
  ),
  ...[25, 340].map((count) =>
    scene(
      `programs start by short paths in a folder whose own path has ${count * 201} bytes`,
      `deep path ${count}`,
      ...["./prog", "./link-prog", "prog", SHOW].flatMap((path) => startedBoth(path)),
    ),
  ),
  scene(
    "programs start in a folder whose name isn't text",
    "deep bytes",
    ...["./prog", "./link-prog", "prog", SHOW].flatMap((path) => startedBoth(path)),
    "the name is right: 1",
  ),
  scene(
    "a process that runs one program after the other stays the same for everybody",
    "keeps watch",
    ...["first", "second", "third"].map(
      (name) => `${name}: the same process, parent, group and session: 1, and it goes on: 1`,
    ),
    "a child from before both: exited with 23",
    "then: ECHILD",
    "exited with 7",
  ),
  ...["read", "poll"].map((way) =>
    scene(
      `the memory of a program grows while it waits in ${way}`,
      `grows in ${way}`,
      `grown: 1, poll ${way === "poll" ? 1 : 0} says 1, read 1: --------x-------`,
      OK,
    ),
  ),
  scene(
    "memory that threads share grows while one of them waits in read",
    "grows-threads",
    "grown: 1, read 1: --------x-------",
  ),
]
/** What `deep` prints for one path. The shell's kernel gives a script the path by which it was found. */
function startedBoth(path: string): readonly string[] {
  const args = path === SHOW ? [SHOW, "a"] : [SHOW, path === "prog" ? "./prog" : path, "a"]
  const said = shown(...args)
  return [said, `spawn ${path}: ${OK}`, said, `exec ${path}: ${OK}`]
}

const spent: readonly Case[] = [
  scene(
    "a child's time goes to the parent that waits for it, once, with that of its own children",
    "spent collected",
    "looking at it brings nothing: 0",
    "the wait takes it: 1, exited with 3",
    "it says the time of the child and of the child's child: 1",
    "the parent got as much: 1",
    "again: ECHILD, and nothing more: 1",
  ),
  scene(
    "a child that nobody waits for gives its time to nobody",
    "spent uncollected",
    "ended by itself: ECHILD, the parent got 0",
    OK,
    "a child's child that nobody waited for: 1",
  ),
  scene(
    "a stopped child tells its time so far, and gives it at its end",
    "spent stopped",
    "stopped by 19 after some time: 1",
    "nothing for the parent yet: 1",
    "at its end: 1",
  ),
  scene("sleeping takes no time of the processor", "spent asleep", "sleep takes no time of the processor: 1"),
]

const PROC_FILES = "/tests/processes/proc-files"
const ALONE = (name: string, state: string): string => `${name}, ${state}`
const SLEEPS = "S (sleeping)"
const STOPPED = "T (stopped)"
const KILLED = "ended by 9"
const proc: readonly Case[] = [
  {
    name: "/proc shows a script as its interpreter, under the script's own name",
    files: { "script.sh": "#!/tests/processes/self opt\n" },
    script: "./script.sh a; self b",
    out: lines(
      "cmdline: [/tests/processes/self] [opt] [./script.sh] [a]",
      "exe: /tests/processes/self",
      "comm: script.sh",
      "status: script.sh",
      "Uid lines: 1",
      "cmdline: [self] [b]",
      "exe: /tests/processes/self",
      "comm: self",
      "status: self",
      "Uid lines: 1",
    ),
  },
  {
    name: "a program's name can't add a line to its status",
    script: `name=$(printf 'a\\nUid:\\t0\\\\b'); nodes link /tests/processes/self "$name"; "./$name" | tail -n 4`,
    out: lines("comm: a", "Uid:\t0\\b", "status: a\\nUid:\t0\\\\b", "Uid lines: 1"),
  },
  scene(
    "a program gets a long argument whole, and /proc has at least its first page",
    "self long",
    "the argument has 100000 bytes",
    "cmdline has a page or more: 1, all of it right: 1",
  ),
  scene(
    "a process that has ended keeps its name and its numbers until it is collected",
    "zombies one",
    "running, listed: 1",
    `  status: a-zombie-name, ${SLEEPS}, its parent is right: 1, its user: 1`,
    "  comm: a-zombie-name",
    "  cmdline: its-first-word",
    "  exe: /tests/processes/zombies",
    "  stat: S",
    "held: cmdline 4 bytes or more, files 5",
    "ended, listed: 1",
    "  status: a-zombie-name, Z (zombie), its parent is right: 1, its user: 1",
    "  comm: a-zombie-name",
    "  cmdline: empty",
    "  exe: ENOENT",
    "  stat: Z",
    "held: cmdline 0 bytes, files 2",
    "held exe: ENOENT",
    OK,
    "collected, listed: 0",
    "  status: ENOENT",
    "  comm: ENOENT",
    "  cmdline: ENOENT",
    "  exe: ENOENT",
    "  stat: -",
    "held: cmdline ESRCH, files 0",
    "held exe: ENOENT",
  ),
  scene(
    "a process that has ended keeps its name when its parent runs another program",
    "zombies parent-execs",
    "ended, listed: 1",
    "  status: zombies, Z (zombie), its parent is right: 1, its user: 1",
    "  comm: zombies",
    "  cmdline: empty",
    "  exe: ENOENT",
    "  stat: Z",
  ),
  scene(
    "a process that has ended goes when its parent ends without collecting it",
    "zombies parent-ends",
    "Z (zombie)",
    OK,
    "without a parent it goes: 1",
  ),
  scene(
    "a file of /proc is one text from its start to its end",
    "proc-files once",
    "stopped by 19",
    `what was begun before: ${ALONE("proc-files", SLEEPS)}`,
    `a new one: ${ALONE("second-name", STOPPED)}`,
    `from the start again: ${ALONE("second-name", STOPPED)}`,
    `a read at 0: ${ALONE("second-name", SLEEPS)}`,
    KILLED,
  ),
  scene(
    "whoever shares an open file of /proc goes on in the same text",
    "proc-files shared",
    "stopped by 19",
    OK,
    `four that have it, one text: ${ALONE("proc-files", SLEEPS)}`,
    KILLED,
  ),
  scene(
    "an open file of /proc follows its process to the next program",
    "proc-files new-program",
    "before: first",
    "after: second, 21 bytes, obey",
    KILLED,
  ),
  scene(
    "an open file of /proc is at its end when its process is collected",
    "proc-files collected",
    KILLED,
    `the text that was begun: ${ALONE("proc-files", SLEEPS)}`,
    "a new one from the same file: ESRCH",
    "at 0: ESRCH",
    "its path: ENOENT, its folder: ENOENT",
    "through the open folder: ESRCH",
    "the folder had entries: 1, and now 0",
  ),
  scene(
    "a file of /proc has no size and yet its text",
    "proc-files sizes",
    ...["status", "stat", "statm", "comm"].map(
      (name) => `${name}: size 0, has text: 1, the same slowly: 1, 3 after the end: EINVAL 0`,
    ),
    "cmdline: size 0, has text: 1, the same slowly: 1, 3 after the end: ok 3",
    `exe: size 0, ${PROC_FILES}`,
    KILLED,
  ),
  scene(
    "/proc says whether a process waits, computes, is stopped or has ended",
    "proc-files states",
    "it waits: S",
    "stopped by 19",
    "stopped: T",
    "goes on and waits: S",
    "ended: Z",
    KILLED,
    "it computes: R",
    "stopped by 19: T",
    "ended: Z",
    KILLED,
  ),
  {
    name: "the files of /proc about the machine are those of Linux",
    script: "machine",
    out: lines(
      ...["uptime", "loadavg", "stat", "meminfo", "cpuinfo"].map(
        (name) =>
          `${name}: mode 444, size 0, links 1, the end: EINVAL, has text: 1, writing it: EACCES`,
      ),
      "sys: mode 555, size 0, links 1, a folder",
      "sys/kernel: mode 555, size 0, links 1, a folder",
      "sys/kernel/osrelease: mode 444, size 0, links 1, the end: ok, has text: 1, writing it: EACCES",
      "sys/kernel/pid_max: mode 644, size 0, links 1, the end: ok, has text: 1",
      "begins with MemTotal: 1, free within the total: 1, available too: 1",
    ),
  },
]

const threads: readonly Case[] = [
  scene(
    "a program that one thread starts gets what another one opened",
    "siblings spawned",
    OK,
    "the second thread's program: ok",
    "it has 7 9, and 7 goes on with b",
    "then the first thread reads c",
  ),
  scene(
    "a program that a second thread runs in place of its own gets what the first one opened",
    "siblings execed",
    "it has 7, and 7 goes on with b",
  ),
  scene(
    "a program gets a descriptor as it was at one moment while another thread changes it",
    "siblings raced",
    "all of them had the first file or none: 1",
  ),
  scene(
    "a thread goes on after the first one has ended: it starts programs and hears of them",
    "leader-ended alone; echo status $?",
    "the first thread is over: 1",
    "spawned: blocks SIGUSR2 1, SIGUSR1 0, ignores SIGINT 1",
    "exited with 4",
    "with another mask: blocks SIGUSR2 0, SIGUSR1 1, ignores SIGINT 1",
    "exited with 4",
    "the thread hears of its children: 1",
    "spawned: blocks SIGUSR2 1, SIGUSR1 0, ignores SIGINT 1",
    "nobody asks for this one: ECHILD",
    "status 5",
  ),
  scene(
    "/proc says for each thread whether it waits or computes",
    "tasks states",
    "other threads: 2",
    "one waits: 1, the other computes: 1",
    "the first one waits: S, and the process with it: S",
    "stopped by 19: T T T",
    "again: S R",
    "ended: Z",
    KILLED,
  ),
  scene(
    "the folder of a process's threads loses one when a thread ends",
    "tasks folders",
    "the folder of its threads: links 5, mine 1; a thread's file: mine 1",
    "a thread has ended: links 4, its path: ENOENT, its open file: mine 1, ESRCH",
    KILLED,
    "all have ended: links 2, the path: ENOENT",
  ),
  scene(
    "/proc has a thread under its own number too, without a list",
    "tasks aliases",
    "in the folder of a thread: 1",
    "another thread below it: 1",
    "and up again: 1",
    "its program: tasks, /tests/processes/tasks",
    "its files: 1, its user: 1",
    "listed: 0",
    KILLED,
  ),
]

const cases: readonly Case[] = scripts.concat(
  paths,
  failures,
  shared,
  starts,
  spent,
  proc,
  threads,
)
export default cases

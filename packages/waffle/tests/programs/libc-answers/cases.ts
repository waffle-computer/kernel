/** Calls of the C library that answer as with glibc. Every line is what Linux prints. */
import { type Case, lines, PROMPT } from "../case.ts"

const TIMES = 20
const again = (command: string): string =>
  `n=0; while [ $n -lt ${TIMES} ]; do ${command}; echo " $?"; n=$((n + 1)); done`
const everyTime = (line: string): string => lines(...Array.from({ length: TIMES }, () => line))

const question = (name: string, command: string): Case => ({
  name,
  async talk(terminal) {
    await terminal.see(PROMPT)
    await terminal.type(`${command}\n`)
    await terminal.see("a line\r\nName? ", 20_000)
    await terminal.type("Ann\n")
    await terminal.see("Hello Ann\r\n")
  },
})

const cases: readonly Case[] = [
  {
    name: "threads check and free each other's allocations",
    script: "allocations",
    out: lines("checked and freed 2048 blocks"),
  },
  {
    name: "iconv leaves the rest of a file name for a UTF-8 fallback",
    files: { "café.txt": "A" },
    script: "encoding ASCII",
    out: lines("EILSEQ after caf, left: é.txt", "café.txt: A"),
  },
  {
    name: "iconv opens a file named with NEC and IBM characters in CP932",
    files: { "①㈱髙.txt": "B" },
    script: "encoding CP932",
    out: lines("①㈱髙.txt: B"),
  },
  {
    name: "a forked call runs the atfork handlers on the calling thread",
    script: "forked",
    out: lines("child: T+C, exited with 7, parent: T+P", "main: M"),
  },
  {
    name: "poll and select find the last of 900 descriptors on a small stack",
    script: "readiness",
    out: lines(
      "poll: 1, last readable: 1",
      "select: 1, last readable: 1",
      "memory below the stack intact",
    ),
  },
  {
    // On Linux this needs glibc 2.42. Older versions keep the pushed byte when the seek fails.
    name: "fflush drops the byte pushed before the start of redirected input",
    files: { input: "abc" },
    script: "answers pushed < input",
    out: lines("fflush: EINVAL", "first byte: a"),
  },
  {
    name: "lockf sees and waits for a lock of another process",
    script: "answers locks",
    out: lines(
      "before it: ok",
      "over it: EACCES",
      "taking it: EAGAIN",
      "waiting for it: ok",
      "letting go: ok",
    ),
  },
  {
    name: "options come before operands",
    script: "answers options a --value=3 b -a -b x c",
    out: lines("v 3", "a -", "b x", "operand a", "operand b", "operand c"),
  },
  {
    name: "options end at the first operand with POSIXLY_CORRECT",
    script: "POSIXLY_CORRECT=1 answers options -a b -a",
    out: lines("a -", "operand b", "operand -a"),
  },
  {
    name: "a stream reads 4,096 bytes ahead, and fflush goes back",
    script: "answers streams",
    out: lines("read ahead: 4096", "fflush: ok", "after it: 1", "the next one: 0"),
  },
  {
    name: "a time zone changes its clock at an hour above 24 or below 0",
    script: "answers times",
    out: lines(
      "2024-07-03 12:46 +0300 IDT",
      "2024-01-11 21:06 +0200 IST",
      "2024-07-03 08:46 -0100 -01",
      "2024-01-11 17:06 -0200 -02",
      "2024-07-03 09:46 +0000 UTC",
      "2024-01-11 19:06 +0000 UTC",
      "[ 8] [ 8] [am] [3] [ 1] [WED] [00003]",
    ),
  },
  {
    name: "a program knows its name, and err prints it",
    script: "answers names",
    status: 3,
    out: lines(
      "answers, as it was called",
      "answers: a file 1: No such file or directory",
      "answers: no error",
      "answers: the end: Permission denied",
    ),
  },
  {
    name: "a copy of a directory entry has the longest name",
    script: "answers folder",
    out: lines("255 bytes, the same: yes", "room for a name: 256"),
  },
  {
    name: "signal 0 is no error, and the waits know their options",
    script: "answers signals",
    out: lines(
      "raise(0): ok",
      "raise(-1): EINVAL",
      "waitid with an unknown option: EINVAL",
      "waitpid without a child: ECHILD",
    ),
  },
  {
    name: "execlp starts a script without its first line in a shell, and execl doesn't",
    files: { plain: 'echo "a shell with $# arguments: $1, $2"\n' },
    script: 'PATH=$PWD:$PATH answers start plain; answers "start as it is" ./plain',
    status: 98,
    out: lines("a shell with 2 arguments: one, two words", "execl: Exec format error"),
  },
  {
    name: "exit ends a program while another thread reads a file",
    files: { input: "a line of the file\n".repeat(700) },
    script: again("exits reads input"),
    out: everyTime("reads, then exit 7"),
  },
  {
    name: "exit ends a program while another thread writes a file",
    script: again("exits writes output"),
    out: everyTime("writes, then exit 7"),
  },
  {
    name: "exit waits for a thread that reads stdin",
    script: "exits waits watched",
    out: lines("waits, then exit, which waits for stdin, exited with 7"),
  },
  {
    // The input neither comes nor ends until the program has. So a child that waited for stdin would never end.
    name: "a child of fork flushes and exits while a thread of its parent reads stdin",
    script:
      'until [ -s done ]; do sleep 0.1; done | { exits waits fork; echo " $?"; echo x > done; }',
    out: lines("waits, fork: child, fflush(NULL): 0", " 6"),
  },
  {
    name: "three programs write to one pipe without cutting each other's pieces",
    script: "for n in 1 2 3; do streams writers; done",
    out: lines(...Array.from({ length: 3 }, () => "pieces: 180, cut: 0, failed writers: 0")),
  },
  {
    name: "fork copies what waits in stdout",
    script: "streams order | cat",
    out: lines("before", "the child", "before", "the parent"),
  },
  {
    name: "what was flushed before fork comes once, in order",
    script: "streams flushed | cat",
    out: lines(...[0, 1, 2].map((round) => `round ${round}: the parent, the child, the end`)),
  },
  {
    // On Linux this needs glibc 2.42. An older fflush(NULL) doesn't give a file's unread input back.
    name: "fflush keeps the unread input of a pipe and gives a file's back to a child",
    files: { input: lines("one", "two", "three") },
    script: "cat input | streams unread pipe; streams unread file < input",
    out: lines(
      "pipe, one: one",
      "fflush(NULL): 0",
      "then here: two",
      "file, one: one",
      "two",
      "three",
      "fflush(NULL): 0",
      "then here: nothing",
    ),
  },
  question("a question is on the terminal after fflush", "streams prompt flushed"),
  {
    ...question("a question is on the terminal once the program reads", "streams prompt"),
    fails: {
      new: "musl writes a line without its newline only when the buffer is full or flushed",
    },
  },
]
export default cases

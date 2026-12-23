/** What reaches a program through `execve` and `posix_spawn`. All but "bad" was taken from the same program on Linux. */
import type { Script } from "./file-cases.ts"

const SELF = "/usr/bin/execs"
const bytes = String.raw`9 [name] [show] [] [two words] ["q\] [tab\x09here] [\xff\x80\xc3] [caf\xc3\xa9] [] |`
const list = String.raw`${bytes} B=1 A=2 B=3 no equals =x A= C=\xfe\x0a`
const script = (path: string, ...before: readonly string[]): string =>
  `${[SELF, "show"].concat(before, path, "one", "", String.raw`\xff`).reduce((line, text) => `${line} [${text}]`, String(6 + before.length))} | A=1 A=2\n`
const twice = (line: string): string => `${line}\n${line}\nspawn: ok\n`
const found = (path: string): string => `4 [${SELF}] [show] [${path}] [first] | A=1\n`

export const EXEC_CASES: readonly Script[] = [
  ["execs bytes", `${list}\n${list}\nspawn: ok\n${bytes}\n`],
  // glibc crashes on the lists that posix_spawn gets here. The kernel answers as it does for execve.
  [
    "execs bad",
    `${"execve: EFAULT\n".repeat(5)}execve: ENOENT\nexecve: ENOENT\nexecve: EACCES\nexecve: ENAMETOOLONG\nspawn list: EFAULT\nspawn string: EFAULT\nspawn nothing: ENOENT\n2 [name] [show] |\n`,
  ],
  ["execs many 3 5", twice("5 arguments, 1 entries, 25 bytes, hash 3007540121")],
  ["execs many 2000 100", twice("2002 arguments, 1 entries, 200010 bytes, hash 2445185211")],
  ["execs many 1 131071", twice("3 arguments, 1 entries, 131081 bytes, hash 2204857242")],
  ["execs many 1 131072", "execve: E2BIG\nspawn: E2BIG\n"],
  ["execs many 40 131000", "execve: E2BIG\nspawn: E2BIG\n"],
  [
    "mkdir d; cd d; execs actions; cd ..; rm -r d",
    "in /work/d/inner, open 0 1 2 5 8 9, blocked 10 15, ignored 12\nall: ok\nmade: ok\nin /work/d, open 0 1 2, blocked, ignored 10 12\nnone: ok\nbad descriptor: EBADF\nno file: ENOENT\nin /work/d/inner, open 0 1 2, blocked, ignored 10 12\ndirectory: ok\n",
  ],
  [
    "mkdir d; cd d; execs search; cd ..; rm -r d",
    `${found("b/tool")}second: ok\n${found("b/tool")}empty entry: ok\ndenied: EACCES\nmissing: ENOENT\n${found("b/dir")}a directory first: ok\n${found("b/tool")}not a path: ok\n${found("tool")}`,
  ],
  [
    "mkdir d; cd d; execs scripts; cd ..; rm -r d",
    `${script("./plain").repeat(2)}spawn: ok\n${script(String.raw`./caf\xc3\xa9 \xff`)}${script("./outer", "./plain", "a  b")}execve: ELOOP\nspawn circle: ELOOP\nexecve: ENOENT\nexecve: ENOEXEC\nexecve: ENOEXEC\n3 [${SELF}] [show] [./plain] | A=1 A=2\n`,
  ],
  [
    "execs places",
    "nothing asked: group inherited, session inherited, terminal of others\na group of its own: group of its own, session inherited, terminal of others\nthe group of another child: group asked for, session inherited, terminal of others\na session, and the terminal it opens: group of its own, session of its own, terminal of its own\na session without the terminal: group of its own, session of its own, terminal of others\nids reset: group inherited, session inherited, terminal of others\na group that is gone: EPERM\na negative group: EINVAL\nboth: EPERM\nchildren left: none\n",
  ],
  // The copy was never run before, so the call waits while it is compiled.
  ["cp /usr/bin/execs copy; execs changing ./copy; rm copy", "3 [name] [show] [as it was] |\n"],
]

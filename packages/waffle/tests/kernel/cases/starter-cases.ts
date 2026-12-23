/** Programs other than `dash` that start programs. The output is what the same commands print on Linux. */
import type { Script } from "./file-cases.ts"

const BYTE = String.raw`"$(printf '\377')"`
export const STARTER_CASES: readonly Script[] = [
  ["env -i B=1 A=2 B=3 env", "B=3\nA=2\n"],
  [
    `env -i A=1 /usr/bin/execs show ${BYTE} ''`,
    String.raw`4 [/usr/bin/execs] [show] [\xff] [] | A=1` + "\n",
  ],
  [
    "env nothing 2>/dev/null; echo $?; env /tmp 2>/dev/null; echo $?; env dash -c 'exit 7'; echo $?; env dash -c 'kill -9 $$'; echo $?",
    "127\n126\n7\n137\n",
  ],
  // It becomes its program, so the number stays.
  [`dash -c 'echo $$; exec env dash -c "echo \\$\\$"' | sort -u | wc -l`, "1\n"],
  [
    "env -C /tmp dash -c pwd; env -u HOME dash -c 'echo ${HOME-none}'; env -S 'dash -c \"echo split\"'; env - A=1 dash -c 'echo $A ${HOME-none}'",
    "/tmp\nnone\nsplit\n1 none\n",
  ],
  [
    "cp /usr/bin/clear s; printf '#!/usr/bin/env dash\\necho \"$0 $1\"\\n' >s; ./s one; env ./s two; rm s",
    "./s one\n./s two\n",
  ],
  [
    "bash -c 'echo one | cat; echo $(echo two | cat | wc -c); (exit 3); echo $?; nothing 2>/dev/null; echo $?; /tmp 2>/dev/null; echo $?'",
    "one\n4\n3\n127\n126\n",
  ],
  ["bash -c 'for i in 1 2 3; do echo $i | cat & done; wait; echo end' | sort", "1\n2\n3\nend\n"],
  [
    `bash -c 'env -i A=1 /usr/bin/execs show "$1"' x ${BYTE}; echo in | bash -c 'exec cat'; bash -c 'kill -9 $$'; echo $?`,
    String.raw`3 [/usr/bin/execs] [show] [\xff] | A=1` + "\nin\n137\n",
  ],
  [
    "cp /usr/bin/clear s; printf '#!/usr/bin/bash\\na=($(seq 3))\\necho \"${a[2]} $1\"\\n' >s; ./s one; rm s",
    "3 one\n",
  ],
]
/** These need python's modules, and a python that was built with the new C library. Ours has `os.pipe2`, but no `os.pipe`. */
export const PYTHON_CASES: readonly Script[] = [
  [
    `python -c '
import os
def ran(pid): return os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1])
print(ran(os.posix_spawn("/usr/bin/execs", ["name", "show", b"\\xff", "caf\\u00e9"], {"B": "1", "A": b"\\xfe"})), flush=True)
print(ran(os.posix_spawnp("dash", ["dash", "-c", "exit 7"], os.environ)))
try: os.posix_spawnp("nothing", ["nothing"], os.environ)
except FileNotFoundError: print("not found", flush=True)
read, write = os.pipe2(os.O_CLOEXEC)
child = os.posix_spawn("/usr/bin/echo", ["echo", "through a pipe"], {}, file_actions=[(os.POSIX_SPAWN_DUP2, write, 1), (os.POSIX_SPAWN_CLOSE, read)])
os.close(write)
print(ran(child), os.read(read, 100), flush=True)
os.execve("/usr/bin/execs", ["last", "show"], {"C": "1"})
'`,
    String.raw`4 [name] [show] [\xff] [caf\xc3\xa9] | B=1 A=\xfe` +
      "\n0\n7\nnot found\n0 b'through a pipe\\n'\n2 [last] [show] | C=1\n",
  ],
]

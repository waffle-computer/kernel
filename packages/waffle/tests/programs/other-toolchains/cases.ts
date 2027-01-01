/** Programs that were not built with our C library find their files however they are started. */
import { type Case, lines, Shell } from "../case.ts"

const NOTES = "/work/notes"
const FILES = { notes: "from the notes\n", given: "given at 3\n", more: "given at 4\n" } as const
const FOUND = `${NOTES}: from the notes`
const [AT_3, AT_4] = ["3: given at 3", "4: given at 4"] as const
const BOTH = [Shell.Dash, Shell.Bash] as const

/** The released Python refuses `subprocess`, so these make the starts themselves. */
const PARENT = [
  "import os, sys",
  "reads = '/tests/other-toolchains/reads'",
  "def give(name, number):",
  "    file = os.open(name, os.O_RDONLY)",
  "    if file == number:",
  "        return os.set_inheritable(file, True)",
  "    os.dup2(file, number)",
  "    os.close(file)",
  "def spawn(program, *arguments, actions):",
  "    child = os.posix_spawnp(program, (program,) + arguments, os.environ, file_actions=actions)",
  "    print('status', os.waitstatus_to_exitcode(os.waitpid(child, 0)[1]), flush=True)",
]
const python = (name: string, source: readonly string[], ...out: readonly string[]): Case => ({
  name,
  python: true,
  files: { ...FILES, "start.py": lines(...PARENT, ...source) },
  script: "python3 start.py",
  out: lines(...out),
})
const shell = (name: string, script: string, ...out: readonly string[]): Case => ({
  name,
  files: { ...FILES, tool: "#!/tests/other-toolchains/reads\n" },
  script,
  out: lines(...out),
  shells: BOTH,
})

const cases: readonly Case[] = [
  python(
    "a parent closes all descriptors for its child",
    [`spawn(reads, '${NOTES}', actions=[(os.POSIX_SPAWN_CLOSEFROM, 3)])`],
    FOUND,
    "status 0",
  ),
  python(
    "a parent passes descriptor 3, as subprocess does with pass_fds",
    ["give('given', 3)", `spawn(reads, '${NOTES}', '3', actions=[(os.POSIX_SPAWN_CLOSEFROM, 4)])`],
    FOUND,
    AT_3,
    "status 0",
  ),
  python(
    "a parent passes descriptors 3 and 4",
    [
      "give('given', 3)",
      "give('more', 4)",
      `spawn(reads, '${NOTES}', '3', '4', actions=[(os.POSIX_SPAWN_CLOSEFROM, 5)])`,
    ],
    FOUND,
    AT_3,
    AT_4,
    "status 0",
  ),
  python(
    "a process closes all descriptors before exec",
    ["os.closerange(3, 64)", `os.execv(reads, (reads, '${NOTES}'))`],
    FOUND,
  ),
  python(
    "a process passes descriptor 3 through exec",
    ["give('given', 3)", "os.closerange(4, 64)", `os.execv(reads, (reads, '${NOTES}', '3'))`],
    FOUND,
    AT_3,
  ),
  python(
    "a program of our library gets no descriptor that its parent has closed",
    ["spawn('ls', '/proc/self/fd', actions=[(os.POSIX_SPAWN_CLOSEFROM, 3)])"],
    "0",
    "1",
    "2",
    "3",
    "status 0",
  ),
  shell("a shell closes descriptor 3 for a command", `reads ${NOTES} 3<&-`, FOUND),
  shell("a shell gives a command a file at 3", `reads ${NOTES} 3 3<given`, FOUND, AT_3),
  shell("a shell becomes the program", `exec 3<&-; exec reads ${NOTES}`, FOUND),
  shell(
    "a script names the program behind #!",
    "/work/tool 3<&-",
    "/work/tool: #!/tests/other-toolchains/reads",
  ),
]
export default cases

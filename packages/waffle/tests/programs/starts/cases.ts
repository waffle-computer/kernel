/** Programs that start others with `posix_spawn` and wait for them. */
import { type Case, lines, PROMPT } from "../case.ts"

const FILES = { "one.txt": "a\nb\nc\n", "two.txt": "a\nB\nc\n" }

const cases: readonly Case[] = [
  {
    name: "env keeps its process ID when it runs a command",
    script: `exec env EXPECTED=$$ sh -c 'test "$$" = "$EXPECTED" && echo same'`,
    out: lines("same"),
  },
  {
    name: "env replaces the child of xargs and passes its status back",
    script: `echo arg | xargs env A='two words' sh -c 'echo "$A" "$1"; exit 3' sh; echo $?`,
    out: lines("two words arg", 123),
  },
  {
    name: "which skips directories and non-executable files in PATH",
    files: { "dir/tool/file": "", "plain/tool": "text", "bin/tool": "#!/bin/sh\nexit 1\n" },
    script: "PATH=$PWD/dir:$PWD/plain:$PWD/bin:$PATH which tool",
    out: lines("/work/bin/tool"),
  },
  {
    name: "xargs gives each command so many arguments",
    script: "seq 1 5 | xargs -n 2 echo and",
    out: lines("and 1 2", "and 3 4", "and 5"),
  },
  {
    name: "xargs finds a command by PATH, by a relative path and by a whole one",
    files: { "bin/own": '#!/bin/sh\necho own "$@"\n' },
    script:
      "for c in own bin/own $PWD/bin/own; do echo x | PATH=$PWD/bin:$PATH xargs $c; done; cd bin; echo y | xargs ./own",
    out: lines("own x", "own x", "own x", "own y"),
  },
  {
    name: "arguments and variables arrive as they are",
    script: `echo "'two  spaces' ''" | A='x  "y' xargs sh -c 'echo $# "$1" "$A"' sh`,
    out: lines('2 two  spaces x  "y'),
  },
  {
    // One that did would find the rest of a long input.
    name: "a command of xargs reads nothing of its input",
    script: "seq 20000 | xargs -n 500 sh -c 'cat | wc -c' | sort -u",
    out: lines(0),
  },
  {
    name: "what xargs says about the end of its commands",
    script: `for c in 'exit 0' 'exit 3' 'exit 255' 'kill -TERM $$'; do echo x | xargs sh -c "$c" 2>/dev/null; echo $?; done; echo x | xargs missing 2>/dev/null; echo $?; echo x | xargs $PWD 2>/dev/null; echo $?`,
    out: lines(0, 123, 124, 125, 127, 126),
  },
  {
    name: "Ctrl-C ends xargs and its command",
    async talk(terminal) {
      await terminal.see(PROMPT)
      await terminal.type("echo 100 | xargs sh -c 'echo began; exec sleep $1' sh\n")
      await terminal.see("began\r\n")
      await terminal.type("\x03")
      await terminal.see(PROMPT)
    },
  },
  {
    name: "diff compares files and folders",
    files: { ...FILES, "p/x": "1\n", "q/x": "2\n", "q/y": "\n" },
    script:
      "diff one.txt one.txt; echo $?; diff one.txt two.txt; echo $?; diff one.txt missing 2>/dev/null; echo $?; cat two.txt | diff one.txt - | wc -l; diff -rq p q; echo $?",
    out: lines(
      0,
      "2c2",
      "< b",
      "---",
      "> B",
      1,
      2,
      4,
      "Files p/x and q/x differ",
      "Only in q: y",
      1,
    ),
  },
]
export default cases

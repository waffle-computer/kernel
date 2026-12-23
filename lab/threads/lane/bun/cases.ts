/** What the released Bun does behind a lane, with the engine of its Worker. No script here may have a single quote. */
import type { Cases } from "../../../combined/check.ts"

const bun = (script: string): string => `bun -e '${script}'`
const FILES = [
  `mkdir -p /work/bun; cd /work/bun; echo hi > a.txt`,
  `echo 'console.log(require("fs").readFileSync("a.txt", "utf8").trim())' > read.js; bun read.js`,
  `echo 'export const n: number = 41' > m.ts; echo 'import { n } from "./m.ts"; console.log(n + 1)' > add.ts; bun add.ts`,
].join("; ")
const TEST = `mkdir -p /work/test; cd /work/test; echo 'import { test, expect } from "bun:test"; test("adds", () => expect(1 + 1).toBe(2))' > a.test.ts; bun test 2>&1 | grep -c "(pass) adds"`
/** Bun sleeps in its event loop when the signal comes. */
const SIGNAL = `rm -f /work/up; ${bun(`process.on("SIGTERM", () => { console.log("told"); process.exit(4) }); console.log("up"); setInterval(() => {}, 1000)`)} > /work/up & while ! [ -s /work/up ]; do :; done; kill $!; wait $!; echo $?; cat /work/up`

export const BUN_CASES: Cases = [
  ["bun --version", "1.4.5\n"],
  [bun(`console.log(1 + 1)`), "2\n"],
  [FILES, "hi\n42\n"],
  [`${bun(`await Bun.write("/work/out", "x".repeat(300000)); console.log(Bun.file("/work/out").size)`)}; wc -c < /work/out`, "300000\n300000\n"],
  [bun(`setTimeout(() => console.log("later"), 50); console.log("now")`), "now\nlater\n"],
  [`echo from stdin | ${bun(`console.log((await Bun.stdin.text()).trim().toUpperCase())`)}`, "FROM STDIN\n"],
  [bun(`const { exitCode, stdout } = Bun.spawnSync(["echo", "child"]); console.log(exitCode, stdout.toString().trim())`), "0 child\n"],
  [bun(`const child = Bun.spawn(["sh", "-c", "echo a; exit 3"], { stdout: "pipe" }); console.log((await new Response(child.stdout).text()).trim(), await child.exited)`), "a 3\n"],
  [bun(`for (let i = 0; i < 20; i++) await Bun.spawn(["echo", "x"], { stdout: "ignore" }).exited; console.log("20 children")`), "20 children\n"],
  [bun("console.log((await Bun.$`echo shell | cat`.text()).trim())"), "shell\n"],
  [TEST, "1\n"],
  [`${bun(`throw new Error("broken")`)} 2> /work/error; echo $?; grep -c "error: broken" /work/error`, "1\n1\n"],
  [SIGNAL, "4\nup\ntold\n"],
]

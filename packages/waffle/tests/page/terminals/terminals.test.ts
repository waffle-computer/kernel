/** Terminals that a page opens for its commands: `runtime.openTerminal()` and the option `terminal`. */
import { afterEach, expect, test } from "bun:test";
import { EBUSY } from "../../../core/control/errno.ts";
import { createRuntime, type Runtime } from "../../../index.js";
import { bytesOf, FLOOD_BYTES, type ProgramName } from "./programs.ts";

const [SIGHUP, SIGINT, SIGKILL] = [1, 2, 9];
const CTRL_C = "\x03";
const SIZE = { cols: 80, rows: 24 };
/** So much can be typed before the terminal is open. */
const TYPED_AHEAD = 65_536;
const PATIENCE_MS = 60_000;
const encoder = new TextEncoder();

const runtimes: Runtime[] = [];
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.dispose();
});
/** A runtime that has these programs in `/bin`. */
async function start(...programs: readonly ProgramName[]): Promise<Runtime> {
  const runtime = createRuntime({
    workers: {
      fs: new URL("../../../browser/fs-worker.ts", import.meta.url),
      processOwner: new URL("../../../browser/process-owner-worker.ts", import.meta.url),
    },
    filesystem: { storage: "memory" },
  });
  runtimes.push(runtime);
  runtime.registerAdapter("plain", (context, service) =>
    service.launchWorker(context, {
      worker: new URL("../../../browser/preview1-worker.ts", import.meta.url).href,
      request: {
        module: context.module,
        args: context.request.argv,
        env: context.request.env,
        interruptible: context.interruptible,
      },
    }),
  );
  for (const name of programs) {
    const source = await bytesOf(name);
    runtime.registerProgram(`/bin/${name}`, { adapter: "plain", source });
    await runtime.filesystem.writeFile(`/bin/${name}`, source, { mode: 0o755 });
  }
  return runtime;
}
type Terminal = ReturnType<Runtime["openTerminal"]>;
type Screen = ReturnType<typeof look>;

/** Reads the output, and remembers all of it. */
function look(terminal: Terminal) {
  const reader = terminal.output.getReader();
  const decoder = new TextDecoder();
  let seen = "";
  let from = 0;
  return {
    reader,
    /** Until this comes after what was seen before. */
    async until(wanted: string): Promise<void> {
      while (!seen.includes(wanted, from)) {
        const { done, value } = await reader.read();
        if (done) throw new Error(`the output ends with ${JSON.stringify(seen)}`);
        seen += decoder.decode(value, { stream: true });
      }
      from = seen.indexOf(wanted, from) + wanted.length;
    },
  };
}
/** The program says that it runs. */
const runs = (screen: Screen): Promise<void> => screen.until("loops\r\n");
const type = (terminal: Terminal, text: string): number => terminal.write(encoder.encode(text));
const END = { value: undefined, done: true };

test("openTerminal and resize take only sizes from 1 to 65535", async () => {
  const runtime = await start();
  expect(() => runtime.openTerminal(null as never)).toThrow(TypeError);
  const terminal = runtime.openTerminal();
  for (const wrong of [0, -1, 65_536, 80.5, Number.NaN]) {
    expect(() => runtime.openTerminal({ cols: wrong, rows: 24 })).toThrow(RangeError);
    expect(() => runtime.openTerminal({ cols: 80, rows: wrong })).toThrow(RangeError);
    expect(() => terminal.resize(wrong, 24)).toThrow(RangeError);
    expect(() => terminal.resize(80, wrong)).toThrow(RangeError);
  }
});

test("write takes bytes, and as many as there is room for", async () => {
  const runtime = await start();
  const terminal = runtime.openTerminal(SIZE);
  expect(() => terminal.write("text" as never)).toThrow(TypeError);
  expect(terminal.write(new Uint8Array(0))).toBe(0);
  expect(terminal.write(new Uint8Array(TYPED_AHEAD + 1024).fill(65))).toBe(TYPED_AHEAD);
  expect(terminal.write(new Uint8Array(1))).toBe(0);
});

test("a command has a terminal or its own output, not both", async () => {
  const runtime = await start("noop");
  const terminal = runtime.openTerminal(SIZE);
  const own = { limitBytes: 1024 };
  expect(() => runtime.spawn("/bin/noop", [], { terminal, stdout: own })).toThrow(TypeError);
  expect(() => runtime.spawn("/bin/noop", [], { terminal, stderr: own })).toThrow(TypeError);
});

test("a closed terminal ends its output and refuses everything else", async () => {
  const runtime = await start("noop");
  const terminal = runtime.openTerminal(SIZE);
  terminal.close();
  terminal.close();
  terminal.resize(100, 30);
  expect(() => type(terminal, "x")).toThrow("Terminal is closed");
  await expect(terminal.writable()).rejects.toThrow("Terminal is closed");
  expect(() => runtime.spawn("/bin/noop", [], { terminal })).toThrow("Terminal is closed");
  expect(await terminal.output.getReader().read()).toEqual(END);
});

test("a terminal belongs to its own runtime", async () => {
  // A page has one runtime at a time.
  const one = await start();
  const terminal = one.openTerminal(SIZE);
  await one.dispose();
  const other = await start("noop");
  expect(() => other.spawn("/bin/noop", [], { terminal })).toThrow(
    "Terminal belongs to another runtime",
  );
});

test(
  "what is typed before the terminal is open reaches the first command",
  async () => {
    const runtime = await start("echo-line");
    const terminal = runtime.openTerminal(SIZE);
    expect(type(terminal, "early\n")).toBe(6);
    const screen = look(terminal);
    const command = runtime.spawn("/bin/echo-line", [], { terminal });
    // Once as echo, and once by the program.
    await screen.until("early\r\n");
    await screen.until("early\r\n");
    expect((await command.result).exit).toEqual({ kind: "exited", code: 0, status: 0 });
  },
  PATIENCE_MS,
);

test(
  "a killed command leaves its terminal to the next one",
  async () => {
    const runtime = await start("loops", "echo-line");
    const terminal = runtime.openTerminal(SIZE);
    const screen = look(terminal);
    const first = runtime.spawn("/bin/loops", [], { terminal });
    await runs(screen);
    const killed = await first.kill();
    expect(killed.exit).toMatchObject({ kind: "signaled", code: SIGKILL });
    expect(killed.stopRequested).toBe("kill");
    const next = runtime.spawn("/bin/echo-line", [], { terminal });
    type(terminal, "alive\n");
    await screen.until("alive\r\n");
    await screen.until("alive\r\n");
    expect((await next.result).exit).toMatchObject({ kind: "exited", code: 0 });
  },
  PATIENCE_MS,
);

test(
  "closing a terminal hangs up its command and ends the output",
  async () => {
    const runtime = await start("loops");
    const terminal = runtime.openTerminal(SIZE);
    const screen = look(terminal);
    const command = runtime.spawn("/bin/loops", [], { terminal });
    await runs(screen);
    terminal.close();
    expect((await command.result).exit).toMatchObject({ kind: "signaled", code: SIGHUP });
    expect(await screen.reader.read()).toEqual(END);
  },
  PATIENCE_MS,
);

test(
  "a command without any stdio has the terminal as /dev/tty, and hears of its size and Ctrl-C",
  async () => {
    const runtime = await start("resized", "noop");
    const terminal = runtime.openTerminal(SIZE);
    const screen = look(terminal);
    const command = runtime.spawn("/bin/resized", [], {
      terminal,
      stdin: "closed",
      stdout: "closed",
      stderr: "closed",
    });
    await screen.until("24 by 80\r\n");
    terminal.resize(111, 37);
    await screen.until("resized\r\n");
    type(terminal, CTRL_C);
    expect((await command.result).exit).toEqual({ kind: "signaled", code: SIGINT, status: 130 });
  },
  PATIENCE_MS,
);

test(
  "a terminal has one command at a time",
  async () => {
    const runtime = await start("loops", "noop");
    const terminal = runtime.openTerminal(SIZE);
    const screen = look(terminal);
    const command = runtime.spawn("/bin/loops", [], { terminal });
    await runs(screen);
    await expect(runtime.spawn("/bin/noop", [], { terminal }).result).rejects.toMatchObject({
      errno: EBUSY,
    });
    type(terminal, CTRL_C);
    expect((await command.result).exit).toMatchObject({ kind: "signaled", code: SIGINT });
    const next = await runtime.run("/bin/noop", [], { terminal });
    expect(next.exit).toEqual({ kind: "exited", code: 0, status: 0 });
  },
  PATIENCE_MS,
);

test("whoever waits for a terminal hears that it closes or that the runtime ends", async () => {
  const runtime = await start();
  const [closed, disposed] = [runtime.openTerminal(SIZE), runtime.openTerminal(SIZE)];
  /** Room that nobody makes: no command reads. */
  for (const terminal of [closed, disposed]) terminal.write(new Uint8Array(TYPED_AHEAD).fill(65));
  const waits = [closed, disposed].map((terminal) => ({
    read: terminal.output.getReader().read(),
    room: terminal.writable().then(
      () => "room",
      (error: Error) => error.message,
    ),
  }));
  closed.close();
  expect(await waits[0]!.read).toEqual(END);
  expect(await waits[0]!.room).toBe("Terminal is closed");
  await runtime.dispose();
  expect(await waits[1]!.read).toEqual(END);
  expect(await waits[1]!.room).toBe("Runtime is disposed");
  expect(() => type(disposed, "x")).toThrow("Runtime is disposed");
  await expect(disposed.writable()).rejects.toThrow("Runtime is disposed");
});

test(
  "a terminal can be given up before it is open",
  async () => {
    const runtime = await start("loops");
    const cancelled = runtime.openTerminal(SIZE);
    const reader = cancelled.output.getReader();
    const read = reader.read();
    await reader.cancel();
    expect(await read).toEqual(END);
    cancelled.close();

    const killed = runtime.openTerminal(SIZE);
    killed.resize(100, 30);
    const command = runtime.spawn("/bin/loops", [], { terminal: killed });
    expect((await command.kill()).exit).toBeNull();
  },
  PATIENCE_MS,
);

test(
  "a slow reader gets every byte of a long output",
  async () => {
    const runtime = await start("floods");
    const terminal = runtime.openTerminal(SIZE);
    const command = runtime.spawn("/bin/floods", [], { terminal });
    const reader = terminal.output.getReader();
    let count = 0;
    let isExact = true;
    while (count < FLOOD_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      for (const [at, byte] of value.entries()) isExact &&= byte === 97 + ((count + at) % 26);
      count += value.byteLength;
      await Bun.sleep(1);
    }
    expect({ count, isExact }).toEqual({ count: FLOOD_BYTES, isExact: true });
    expect((await command.result).exit).toMatchObject({ kind: "exited", code: 0 });
  },
  PATIENCE_MS,
);

test(
  "the end of the runtime ends a command that waits for room",
  async () => {
    const runtime = await start("floods");
    const terminal = runtime.openTerminal(SIZE);
    const command = runtime.spawn("/bin/floods", [], { terminal });
    const reader = terminal.output.getReader();
    // It has begun, and nobody reads the rest.
    expect((await reader.read()).done).toBe(false);
    const end = command.result.then(
      () => "over",
      () => "over",
    );
    await runtime.dispose();
    expect(await end).toBe("over");
  },
  PATIENCE_MS,
);

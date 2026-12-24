/** Terminals for tests. What programs print is handed over as it comes, so nobody has to ask for it. */
import type { Terminals } from "../../packages/waffle/kernel/core-ts/terminals/kernel/tty.ts"
import { Notices } from "../../packages/waffle/kernel/page/own/notices.ts"
import { type Screen, Screens as Pulled } from "../../packages/waffle/kernel/terminals/screen.ts"
import { Typed } from "../../packages/waffle/kernel/terminals/typed.ts"
import type { Glass } from "./talk.ts"

export class Screens {
  private readonly pulled: Pulled
  constructor(terminals: Terminals) {
    this.pulled = new Pulled(terminals, new Notices(terminals.kernel.words))
  }
  attach(terminal: number, onOutput: (bytes: Uint8Array) => void): Glass {
    const typed = new Typed()
    const screen = this.pulled.attach(terminal, typed)
    void draw(screen, onOutput)
    return {
      type(bytes) {
        if (typed.add(bytes) < bytes.length) throw new RangeError("a test types too much at once")
        screen.typed()
      },
      resize: (rows, columns) => screen.resize(rows, columns),
      close: () => screen.close(),
    }
  }
}
async function draw(screen: Screen, onOutput: (bytes: Uint8Array) => void): Promise<void> {
  for (let bytes = await screen.read(); bytes; bytes = await screen.read()) onOutput(bytes)
}

/** The same mistakes as in parts/families/faults.ts. */
import { fault } from "../lock/changes.ts"
import { Fault } from "../parts/families/mistakes.ts"
import { Crate } from "./crates.ts"

const { ENDS, CALLS } = Crate
const clearNews = "return me.set(child.row().news(), ChildNews::None);"
const sendChildSignal = "    send(me, parent, Signal::CHLD);\n"
/** Also for a reader at a terminal. */
export const neverWokenAgain = fault(
  ...Fault.RESUME,
  Crate.SIGNALS,
  "    wake_threads(me, home);\n    tell_parent(me, row, ChildNews::Continued, Signal::CONT);\n",
  "    tell_parent(me, row, ChildNews::Continued, Signal::CONT);\n",
)
export const familyFaults = [
  fault(...Fault.REPEAT, ENDS, clearNews, "return;"),
  fault(...Fault.NEWS, Crate.SIGNALS, sendChildSignal, ""),
  fault(
    ...Fault.REPEAT_CONTINUE,
    ENDS,
    clearNews,
    "if !child.row().news().is(ChildNews::Continued) { me.set(child.row().news(), ChildNews::None); } return;",
  ),
  fault(
    ...Fault.CONTINUE_NEWS,
    Crate.SIGNALS,
    sendChildSignal,
    "    if news != ChildNews::Continued { send(me, parent, Signal::CHLD); }\n",
  ),
  fault(...Fault.ADOPT, ENDS, "            tell_parent_of_end(me, other);\n", ""),
  neverWokenAgain,
  fault(...Fault.WAKE, ENDS, "    wake_threads(me, parent);\n", ""),
  fault(...Fault.STATUS, ENDS, "child.status.number()", "0"),
  fault(...Fault.COLLECT, ENDS, "!wait.keeps", "false"),
  fault(...Fault.PID, ENDS, "row.pid().is(pid)", "true"),
  fault(...Fault.IGNORE, ENDS, "above.ignored().get().has(Signal::CHLD)", "false"),
  fault(...Fault.BLOCKED, Crate.SIGNALS, "dropped && !blocked", "dropped || blocked"),
  fault(...Fault.EXIT, ENDS, sendChildSignal, ""),
  fault(
    ...Fault.FIRST,
    CALLS,
    "!waiting.without(mask).is_empty()",
    "!me.has_threads() && !waiting.without(mask).is_empty()",
  ),
  fault(
    ...Fault.LEAVE,
    Crate.SIGNALS,
    "!home.row().shared().get().within(signals).is_empty()",
    "false",
  ),
  fault(
    ...Fault.CONTINUE,
    ENDS,
    "Some(status_of(news, signal))",
    "Some(if event == wait_event::CONTINUED { Status::NONE } else { status_of(news, signal) })",
  ),
  fault(
    ...Fault.SLEEP,
    ENDS,
    "    reply.at(1).put(value as i32);\n",
    `    let is_over = answer.number() != abi::layout::answer::NOT_YET;
    let seen = if is_over { value as i32 } else { me.slot.row().wake().load() as i32 };
    reply.at(1).put(seen);
`,
  ),
  // When the Worker ends right after that, its process is over, and nobody tells the parent.
  fault(
    ...Fault.NOTE,
    ENDS,
    "        me.set(row.state(), ProcessState::Zombie);\n",
    "        me.set(row.state(), ProcessState::Zombie);\n        me.savepoint();\n",
  ),
  fault(...Fault.MEMORY, ENDS, "    free_memory(me, slot);\n", ""),
]

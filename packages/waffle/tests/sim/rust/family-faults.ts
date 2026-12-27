/** The same mistakes as in parts/families/faults.ts. */
import { ThreadProperty } from "../engine.ts"
import { fault } from "../lock/changes.ts"
import { FamilyProperty as Rule } from "../parts/families/properties.ts"
import { Crate } from "./crates.ts"

const { ENDS, CALLS } = Crate
export const familyFaults = [
  fault("parent-never-woken", ThreadProperty.PROGRESS, ENDS, "    wake_threads(me, parent);\n", ""),
  fault("wrong-child-status", Rule.STATUS, ENDS, "child.status.number()", "0"),
  fault("wait-keeps-a-collected-child", Rule.WAIT, ENDS, "!wait.keeps", "false"),
  fault("wait-ignores-the-pid", Rule.WAIT, ENDS, "row.pid().is(pid)", "true"),
  fault(
    "ignored-child-still-waitable",
    Rule.WAIT,
    ENDS,
    "above.ignored().get().has(Signal::CHLD)",
    "false",
  ),
  fault(
    "blocked-process-signal-dropped",
    Rule.SIGNAL,
    Crate.SIGNALS,
    "dropped && !blocked",
    "dropped || blocked",
  ),
  fault("exit-without-sigchld", Rule.NEWS, ENDS, "    send(me, parent, Signal::CHLD);\n", ""),
  fault(
    "last-thread-blocks-an-earlier-signal",
    Rule.FIRST,
    CALLS,
    "!waiting.without(mask).is_empty()",
    "!me.has_threads() && !waiting.without(mask).is_empty()",
  ),
  fault(
    "signal-stays-with-a-thread-that-leaves",
    ThreadProperty.PROGRESS,
    Crate.SIGNALS,
    "!home.row().shared().get().within(signals).is_empty()",
    "false",
  ),
  fault(
    "continued-child-reported-as-exited",
    Rule.RESUME,
    ENDS,
    "Some(status_of(news, signal))",
    "Some(if event == wait_event::CONTINUED { Status::NONE } else { status_of(news, signal) })",
  ),
  fault(
    "looks-at-its-wake-word-after-the-answer",
    ThreadProperty.PROGRESS,
    ENDS,
    "    reply.at(1).put(value as i32);\n",
    `    let is_over = answer.number() != abi::layout::answer::NOT_YET;
    let seen = if is_over { value as i32 } else { me.slot.row().wake().load() as i32 };
    reply.at(1).put(seen);
`,
  ),
  fault(
    "over-without-a-note",
    Rule.NEWS,
    ENDS,
    "        me.set(row.state(), ProcessState::Zombie);\n",
    "        row.state().without_lock().put(ProcessState::Zombie);\n",
  ),
  fault("exit-keeps-its-memory", Rule.LEFT, ENDS, "    free_memory(me, slot);\n", ""),
]

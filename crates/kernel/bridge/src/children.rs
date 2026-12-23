//! `pipe2`, and `waitid`, which may have to wait for a child.
use crate::program::{holds, write};
use crate::*;
use abi::layout::{child_code, child_status, signal, wait_event, wait_option};

global_asm!(
    ".functype wait (i32, i32, i32, i32) -> (i32, i32, i32)",
    ".import_module wait, kernel",
    ".import_name wait, wait",
);
mod kernel {
    use abi::Answer;
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub fn pipe(caller: u32, flags: i32) -> Answer;
    }
}
/// The imports as they were. Each has the name of the export that stands in for it.
mod slow {
    #[link(wasm_import_module = "slow")]
    unsafe extern "C" {
        #[link_name = "runtime_proc.pipe2"]
        pub fn pipe2(out: u32, flags: i32) -> i32;
        #[link_name = "runtime_proc.waitid"]
        pub fn waitid(kind: i32, id: i32, options: i32, out: u32) -> i32;
    }
}

#[unsafe(export_name = "runtime_proc.pipe2")]
pub unsafe extern "C" fn pipe2(out: u32, flags: i32) -> i32 {
    let ends = if has_turns(0) && holds(out, 8) {
        once_free!(kernel::pipe(caller(), flags))
    } else {
        Answer::NOT_HERE
    };
    if ends == Answer::NOT_HERE {
        missed(Call::Pipe, 0, 0);
        return slow::pipe2(out, flags);
    }
    if ends.is_negative() {
        return answer(Call::Pipe, ends.0, 0);
    }
    write(out, ends.0 & 0xffff);
    write(out + 4, ends.0 >> 16);
    answer(Call::Pipe, 0, 0)
}

/// What the kernel takes besides the kind of events: two options, and the events above them.
const NO_WAIT: i32 = 1;
const KEEP: i32 = 2;
const EVENTS: u32 = 8;
/// `siginfo` up to the status, and with the usage behind it.
const INFO_BYTES: u32 = 20;
const LONG_INFO_BYTES: u32 = 32;

struct Child {
    answer: Answer,
    pid: i32,
    status: i32,
}
#[inline(always)]
unsafe fn ask(kind: i32, id: i32, how: i32) -> Child {
    let (answer, pid, status): (i32, i32, i32);
    asm!(
        "local.get {caller}", "local.get {kind}", "local.get {id}", "local.get {how}", "call wait", "local.set {status}", "local.set {pid}", "local.set {answer}",
        caller = in(local) caller(), kind = in(local) kind, id = in(local) id, how = in(local) how,
        status = out(local) status, pid = out(local) pid, answer = out(local) answer, options(nostack),
    );
    Child {
        answer: Answer(answer),
        pid,
        status,
    }
}
/// The code and the value of `siginfo` for a status.
#[inline(always)]
fn told(status: i32) -> (i32, i32) {
    let signal = status & child_status::STOPPED;
    if status == child_status::CONTINUED {
        return (child_code::CONTINUED, signal::CONT);
    }
    if status == child_status::SENT {
        return (child_code::SENT, 0);
    }
    if signal == child_status::STOPPED {
        return (child_code::STOPPED, status >> 8 & 0xff);
    }
    if signal != 0 {
        (child_code::KILLED, signal)
    } else {
        (child_code::EXITED, status >> 8 & 0xff)
    }
}
#[unsafe(export_name = "runtime_proc.waitid")]
pub unsafe extern "C" fn waitid(kind: i32, id: i32, options: i32, out: u32) -> i32 {
    let has_events =
        options & (wait_option::EXITED | wait_option::STOPPED | wait_option::CONTINUED) != 0;
    let bytes = if options & wait_option::WUSAGE != 0 {
        LONG_INFO_BYTES
    } else {
        INFO_BYTES
    };
    if !has_turns(0) || !has_events || !holds(out, bytes) {
        missed(Call::Wait, 0, 0);
        return slow::waitid(kind, id, options, out);
    }
    let event = |option: i32, event: i32| if options & option != 0 { event } else { 0 };
    let events = event(wait_option::EXITED, wait_event::ENDED)
        | event(wait_option::STOPPED, wait_event::STOPPED)
        | event(wait_option::CONTINUED, wait_event::CONTINUED);
    let how =
        event(wait_option::NOHANG, NO_WAIT) | event(wait_option::NOWAIT, KEEP) | events << EVENTS;
    loop {
        let child = ask(kind, id, how);
        if child.answer == Answer::BUSY {
            host::wait_for_lock();
            continue;
        }
        if child.answer == Answer::NOT_HERE {
            missed(Call::Wait, 0, 0);
            return slow::waitid(kind, id, options, out);
        }
        if child.answer == Answer::NOT_YET {
            let errno = host::wait_for_child(child.pid as u32);
            if errno != 0 {
                return answer(Call::Wait, -errno, 0);
            }
            continue;
        }
        if child.answer.is_negative() {
            return answer(Call::Wait, child.answer.0, 0);
        }
        let (code, value) = if child.pid == 0 {
            (0, 0)
        } else {
            told(child.status)
        };
        write(out, child.pid);
        write(out + 4, code);
        write(out + 8, value);
        write(out + 12, 0);
        write(out + 16, if child.pid == 0 { 0 } else { signal::CHLD });
        if bytes > INFO_BYTES {
            write(out + 24, 0u64);
        }
        return answer(Call::Wait, 0, 0);
    }
}

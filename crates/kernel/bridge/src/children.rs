//! `pipe2`, and `waitid`, which may have to wait for a child.
use crate::program::Span;
use crate::turns::{Call, Done, caller, elsewhere, finish, turns};
use crate::waits::{Handled, Tries};
use crate::{Here, once_free, or_negative, registers};
use abi::layout::{
    ChildCode, Errno, WaitFor, WaitId, child_status, pipe_ends, signal, wait_event, wait_how,
    wait_option,
};

mod kernel {
    use abi::Answer;
    // SAFETY: the kernel's module offers a function with this type. It takes numbers.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn pipe(caller: u32, flags: i32) -> Answer;
    }
}
/// The imports as they were. Each has the name of the export that stands in for it.
mod slow {
    // SAFETY: the program was made for these types. The host looks at every address.
    #[link(wasm_import_module = "slow")]
    unsafe extern "C" {
        #[link_name = "runtime_proc.pipe2"]
        pub safe fn pipe2(out: u32, flags: i32) -> i32;
        #[link_name = "runtime_proc.waitid"]
        pub safe fn waitid(kind: i32, id: i32, options: i32, out: u32) -> i32;
    }
}

#[unsafe(export_name = "runtime_proc.pipe2")]
pub extern "C" fn pipe2(out: u32, flags: i32) -> Done {
    match make_pipe(out, flags) {
        Some(made) => finish(Call::Pipe, 0, or_negative(made)),
        None => elsewhere(Call::Pipe, 0, 0, || slow::pipe2(out, flags)),
    }
}
#[inline(always)]
fn make_pipe(out: u32, flags: i32) -> Here<u32> {
    const BYTES: u32 = 8;
    const CLOSES_WITH_EXEC: i32 = 1;
    turns(0);
    if flags & !CLOSES_WITH_EXEC != 0 {
        return Some(Err(Errno::EINVAL.into()));
    }
    let out = Span::of(out, BYTES)?;
    let made = once_free(|| kernel::pipe(caller(), flags))?;
    Some(made.map(|ends| {
        out.put_word::<0>(ends & pipe_ends::READS);
        out.put_word::<4>(ends >> pipe_ends::WRITES_SHIFT);
        0
    }))
}

// Which children it is about has the same numbers in the kernel.
const _: () = assert!(
    WaitId::All as i32 == WaitFor::Any as i32
        && WaitId::Pid as i32 == WaitFor::Pid as i32
        && WaitId::Pgid as i32 == WaitFor::Group as i32
);
#[unsafe(export_name = "runtime_proc.waitid")]
pub extern "C" fn waitid(kind: i32, id: i32, options: i32, out: u32) -> Done {
    match wait(kind, id, options, out) {
        Some(waited) => finish(Call::Wait, 0, or_negative(waited)),
        None => elsewhere(Call::Wait, 0, 0, || slow::waitid(kind, id, options, out)),
    }
}
#[inline(always)]
fn wait(kind: i32, id: i32, options: i32, out: u32) -> Here<u32> {
    /// `siginfo` up to the status, and with the usage behind it.
    const INFO_BYTES: u32 = 20;
    const LONG_INFO_BYTES: u32 = 32;
    /// The kernel counts in hundredths of a millisecond.
    const NS_PER_UNIT: u64 = 10_000;
    turns(0);
    let how = asked(options)?;
    let has_usage = options & wait_option::WUSAGE != 0;
    let out = Span::of(
        out,
        if has_usage {
            LONG_INFO_BYTES
        } else {
            INFO_BYTES
        },
    )?;
    let tries = Tries::new(Handled::Restarts).for_child();
    let (mut status, mut time) = (0, 0);
    let waited = tries.until_over(|_| {
        let (reply, said, ran) = registers::wait(kind, id, how);
        (status, time) = (said, ran);
        reply
    })?;
    if let Ok(pid) = waited {
        tell(out, pid, status);
        if has_usage {
            out.put_long::<24>(u64::from(time) * NS_PER_UNIT);
        }
    }
    Some(waited.map(|_| 0))
}
/// What the kernel takes besides the kind of children, see `layout::wait_how`. Nothing when no event is asked.
#[inline(always)]
fn asked(options: i32) -> Option<i32> {
    let if_asked = |option: i32, bit: i32| if options & option != 0 { bit } else { 0 };
    let events = if_asked(wait_option::EXITED, wait_event::ENDED)
        | if_asked(wait_option::STOPPED, wait_event::STOPPED)
        | if_asked(wait_option::CONTINUED, wait_event::CONTINUED);
    if events == 0 {
        return None;
    }
    let ways = if_asked(wait_option::NOHANG, wait_how::RETURNS)
        | if_asked(wait_option::NOWAIT, wait_how::KEEPS);
    Some(ways | events << wait_how::EVENTS_SHIFT)
}
/// The fields of `siginfo`. All are 0 when there is no child to tell of yet.
#[inline(always)]
fn tell(out: Span, pid: u32, status: i32) {
    let has_child = pid != 0;
    let (code, value) = if has_child {
        became(status)
    } else {
        (ChildCode::Sent, 0)
    };
    out.put_word::<0>(pid);
    out.put_word::<4>(code as u32);
    out.put_word::<8>(value as u32);
    out.put_word::<12>(0);
    out.put_word::<16>(if has_child { signal::CHLD as u32 } else { 0 });
}
/// What a status says about a child, and the signal or the number that goes with it.
#[inline(always)]
pub fn became(status: i32) -> (ChildCode, i32) {
    const SIGNAL: i32 = 127;
    let value = status >> 8 & 0xff;
    match (status, status & SIGNAL) {
        (child_status::CONTINUED, _) => (ChildCode::Continued, signal::CONT),
        (child_status::SENT, _) => (ChildCode::Sent, 0),
        (_, child_status::STOPPED) => (ChildCode::Stopped, value),
        (_, 0) => (ChildCode::Exited, value),
        (_, signal) => (ChildCode::Killed, signal),
    }
}

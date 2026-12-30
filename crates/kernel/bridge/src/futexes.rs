//! `memory.atomic.wait32`, `wait64` and `notify` of a program with threads. A prepared program calls these instead of the
//! instructions, because a signal handler may have to run while it waits, and because a Worker may have other programs to run.
use crate::program::{Span, take_long};
use crate::turns::{Call, Done, caller, elsewhere, finish, returns_quietly, taken, turns};
use crate::waits::{Handled, Tried, Tries, deadline};
use crate::{host, once_free, or_negative};
use abi::layout::{Errno, WaitResult};

mod kernel {
    use abi::{Answer, Reply};
    // SAFETY: the kernel's module offers functions with these types. They take numbers.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn mapping_find(caller: u32, address: u32, size: u32) -> Answer;
        pub safe fn enter_wait(caller: u32, address: u32) -> Answer;
        pub safe fn waited(caller: u32, how: u32) -> Reply;
        pub safe fn leave_wait(caller: u32) -> Answer;
        pub safe fn wake_at(caller: u32, address: u32, count: u32) -> Answer;
    }
}
// SAFETY: the host reads one naturally aligned word in the part named by
// the kernel, synchronously, before this Worker can give up its buffer.
#[link(wasm_import_module = "host")]
unsafe extern "C" {
    safe fn mapping_futex(caller: u32, part: u32, offset: u32, bytes: u32) -> u64;
}
/// The imports as they were. Each has the name of the export that stands in for it.
mod slow {
    // SAFETY: the program was made for these types. The host looks at every address.
    #[link(wasm_import_module = "slow")]
    unsafe extern "C" {
        #[link_name = "runtime_proc.__waffle_wait32"]
        pub safe fn wait32(address: u32, expected: u32, timeout: i64, offset: u32) -> i32;
        #[link_name = "runtime_proc.__waffle_wait64"]
        pub safe fn wait64(address: u32, expected: u64, timeout: i64, offset: u32) -> i32;
    }
}

#[unsafe(export_name = "runtime_proc.__waffle_wait32")]
pub extern "C" fn wait32(address: u32, expected: u32, timeout: i64, offset: u32) -> Done {
    wait(Width::Word, address, expected.into(), timeout, offset)
}
#[unsafe(export_name = "runtime_proc.__waffle_wait64")]
pub extern "C" fn wait64(address: u32, expected: u64, timeout: i64, offset: u32) -> Done {
    wait(Width::Long, address, expected, timeout, offset)
}
/// How much of the memory the program waits for.
#[derive(Clone, Copy)]
enum Width {
    Word,
    Long,
}
impl Width {
    #[inline(always)]
    fn call(self) -> Call {
        match self {
            Width::Word => Call::WaitForWord,
            Width::Long => Call::WaitForLong,
        }
    }
    #[inline(always)]
    fn bytes(self) -> u32 {
        match self {
            Width::Word => size_of::<u32>() as u32,
            Width::Long => size_of::<u64>() as u32,
        }
    }
    #[inline(always)]
    fn load(self, at: Span) -> u64 {
        match self {
            Width::Word => at.shared_word().into(),
            Width::Long => at.shared_long(),
        }
    }
}
/// The answer for which a prepared program traps, as the instruction would have done.
const TRAP: i32 = -1;

/// Not inlined, because two exports have it.
#[inline(never)]
fn wait(width: Width, address: u32, expected: u64, timeout: i64, offset: u32) -> Done {
    turns(0);
    let Some((at, span)) = place(width, address, offset) else {
        return finish(width.call(), 0, TRAP);
    };
    match wait_while(width, at, span, expected, timeout) {
        Some(result) => finish(width.call(), 0, result),
        None => elsewhere(width.call(), 0, 0, || match width {
            Width::Word => slow::wait32(address, expected as u32, timeout, offset),
            Width::Long => slow::wait64(address, expected, timeout, offset),
        }),
    }
}
/// Nothing for a place where the instruction would trap.
#[inline(always)]
fn place(width: Width, address: u32, offset: u32) -> Option<(u32, Span)> {
    let at = address.checked_add(offset)?;
    let span = Span::of(at, width.bytes())?;
    (at % width.bytes() == 0).then_some((at, span))
}

/// Waits until another thread wakes `at`, or answers at once when the program expects something else there.
#[inline(always)]
fn wait_while(width: Width, at: u32, span: Span, expected: u64, timeout: i64) -> Option<i32> {
    let mut tries = Tries::new(Handled::Ends).until(end_of(timeout));
    loop {
        // Only a private word can reject a wait without registering.
        // No resident memory also means there are no mapped words.
        let private = match once_free(|| kernel::mapping_find(caller(), at, width.bytes()))? {
            Ok(id) => id == 0,
            // Otherwise enter_wait rechecks the mapping and Torn under the lock.
            Err(error) => error.is(Errno::ENOTSUP),
        };
        if private && width.load(span) != expected {
            return Some(WaitResult::Changed as i32);
        }
        let Ok(part) = once_free(|| kernel::enter_wait(caller(), at))? else {
            return Some(TRAP);
        };
        // Whoever changed the word before registration may have found
        // nobody to wake. Only this load can decide whether to sleep.
        let actual = if part == 0 {
            width.load(span)
        } else {
            mapping_futex(caller(), part, take_long(0) as u32, width.bytes())
        };
        if actual != expected {
            return leave();
        }
        let result = sleep(&mut tries)?;
        if result != WaitResult::Changed as i32 {
            return Some(result);
        }
    }
}
/// On the clock of `host::now`. A time below 0 is none.
#[inline(always)]
fn end_of(timeout: i64) -> f64 {
    const NS_PER_MS: f64 = 1e6;
    if timeout < 0 {
        return f64::INFINITY;
    }
    let time = timeout as f64 / NS_PER_MS;
    deadline(host::now() + time, time)
}
#[inline(always)]
fn sleep(tries: &mut Tries) -> Option<i32> {
    loop {
        match tries.after(kernel::waited(caller(), tries.how())) {
            Tried::Done(result) => return Some(result as i32),
            Tried::Again => {}
            // A handler ends the wait as another thread would.
            Tried::Failed(_) => {
                leave()?;
                return Some(WaitResult::Woken as i32);
            }
            Tried::NotHere => return None,
        }
    }
}
#[inline(always)]
fn leave() -> Option<i32> {
    once_free(|| kernel::leave_wait(caller())).map(or_negative)
}

/// `memory.atomic.notify`. For the program it is an instruction and no call, so no handler runs here. It answers how many it has
/// woken.
#[unsafe(export_name = "wake")]
pub extern "C" fn wake(address: u32, count: u32, offset: u32) -> Done {
    let Some((at, _)) = place(Width::Word, address, offset) else {
        return returns_quietly(TRAP);
    };
    let woken = once_free(|| kernel::wake_at(caller(), at, count));
    taken(Call::Wake);
    returns_quietly(woken.map_or(0, or_negative))
}

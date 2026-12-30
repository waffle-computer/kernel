//! What a thread and its process do with signals: `sigprocmask`, `sigsuspend`, `sigtimedwait`, `sigpending`, `sigaction` and
//! `raise`.
use crate::program::{Span, bad_address};
use crate::sleeps::{TIMESPEC_BYTES, milliseconds};
use crate::turns::{
    Call, Done, caller, elsewhere, finish, mask_turns, missed, returns, returns_quietly, taken,
    turns,
};
use crate::waits::{Handled, Tries, deadline};
use crate::{Here, again, host, once_free, or_negative, registers};
use abi::Numbered;
use abi::child::became;
use abi::layout::{
    Disposition, Errno, MaskChange, claimed, kernel::MAX_SIGNAL, signal, signal_mode, step, wire,
};
use abi::{RefusalOf, Reply, StopOf};

mod kernel {
    use abi::{Answer, Reply};
    // SAFETY: the kernel's module offers functions with these types. They take numbers.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn mask(caller: u32, change: i32, bits: u32) -> Reply;
        pub safe fn set_mask(caller: u32, change: i32, bits: u32) -> Answer;
        pub safe fn held_signals(caller: u32) -> u32;
        pub safe fn holds_back(caller: u32, bits: u32) -> bool;
        pub safe fn suspend(caller: u32, has_mask: i32, bits: u32) -> Answer;
        pub safe fn end_suspend(caller: u32) -> Answer;
        pub safe fn pause(caller: u32, how: u32) -> Reply;
        pub safe fn dispose(caller: u32, signal: i32, mode: i32) -> Answer;
        pub safe fn disposition(caller: u32, signal: i32) -> Answer;
        pub safe fn thread_kill(caller: u32, thread: i32, signal: i32) -> Answer;
    }
}
/// The imports as they were. Each has the name of the export that stands in for it.
mod slow {
    // SAFETY: the program was made for these types. The host looks at every address.
    #[link(wasm_import_module = "slow")]
    unsafe extern "C" {
        #[link_name = "runtime_proc.signal_mask"]
        pub safe fn signal_mask(how: i32, set: u32, old: u32) -> i32;
        #[link_name = "runtime_proc.sigsuspend"]
        pub safe fn sigsuspend(mask: u32, bytes: u32) -> i32;
        #[link_name = "runtime_proc.sigtimedwait"]
        pub safe fn sigtimedwait(set: u32, signal: u32, info: u32, time: u32) -> i32;
        #[link_name = "runtime_proc.signal"]
        pub safe fn signal(signal: i32, mode: i32) -> i32;
    }
}

/// The kernel has signals 1 to 31, each at the bit of its number, and at bit 0 the one that `pthread_cancel` sends. A program's
/// mask starts at bit 0 with signal 1.
const CANCEL_BIT: u32 = wire::LIBC_CANCEL as u32 - 1;
const MASK_BYTES: u32 = wire::MASK_BYTES as u32;
/// What a program learns of a signal besides its number, see [`tell`].
const INFO_BYTES: u32 = 24;
/// The number that the tables have for a signal of the program. Nothing for one that they don't have.
#[inline(always)]
pub fn in_tables(number: i32) -> Option<i32> {
    match number {
        1..=MAX_SIGNAL => Some(number),
        wire::LIBC_CANCEL => Some(signal::CANCEL),
        _ => None,
    }
}
/// And the number that the program has for one of the tables.
#[inline(always)]
fn from_tables(number: u32) -> i32 {
    if number == signal::CANCEL as u32 {
        return wire::LIBC_CANCEL;
    }
    number as i32
}
#[inline(always)]
fn from_program(set: u64) -> u32 {
    (set as u32) << 1 | (set >> CANCEL_BIT) as u32 & 1
}
#[inline(always)]
fn for_program(blocked: u32) -> u64 {
    (blocked >> 1) as u64 | ((blocked & 1) as u64) << CANCEL_BIT
}
/// The mask at this address of the program.
#[inline(always)]
pub fn mask_at(address: u32) -> Option<u32> {
    Some(from_program(Span::of(address, MASK_BYTES)?.long::<0>()))
}

#[unsafe(export_name = "runtime_proc.signal_mask")]
pub extern "C" fn signal_mask(how: i32, set: u32, old: u32) -> Done {
    let result = match change(how, set, old) {
        Some(changed) => {
            taken(Call::Mask);
            or_negative(changed)
        }
        None => {
            missed(Call::Mask, 0, 0);
            slow::signal_mask(how, set, old)
        }
    };
    if how & wire::NO_DISPATCH == 0 {
        returns(result)
    } else {
        returns_quietly(result)
    }
}
/// No change: the kernel only tells the mask.
const READ_ONLY: i32 = -1;
/// How often the handlers that are due run before a call that would hold their signals back. It ends, because a program can leave
/// a signal where it is, as the C library does while it has a lock of its own.
const LOOKS: u32 = 3;

enum MaskUse {
    Change,
    Wait,
}

/// A plain lane call starts again on a stack that can wait for the handler. Cancellation
/// prevents a new wait, but the program's own mask change must still take effect.
#[inline(always)]
fn before_mask(purpose: MaskUse) -> Result<(), Errno> {
    if again::hands_on(0) {
        return Err(Errno::EINTR);
    }
    #[cfg(feature = "lane")]
    let result = host::before_mask();
    #[cfg(not(feature = "lane"))]
    let result = host::run_handlers();
    if matches!(purpose, MaskUse::Wait) && result != wire::SUCCESS {
        return Err(Errno::EINTR);
    }
    Ok(())
}

/// `set` and `old` are 0 when the program has none.
#[inline(always)]
fn change(how: i32, set: u32, old: u32) -> Here<u32> {
    mask_turns();
    let (Some(bits), Some(out)) = (mask_at(set), Span::of(old, MASK_BYTES)) else {
        return bad_address();
    };
    let change = if set == 0 {
        READ_ONLY
    } else {
        match MaskChange::from_number(how & !wire::NO_DISPATCH) {
            Some(change) => change.number(),
            None => return Some(Err(Errno::EINVAL.into())),
        }
    };
    let mut changed = kernel::mask(caller(), change, bits).result();
    if matches!(changed, Err(StopOf::Refused(RefusalOf::Busy))) {
        changed = change_locked(how & wire::NO_DISPATCH == 0, change, set).result();
    }
    let before = match changed {
        Ok(before) => before,
        Err(StopOf::Refused(RefusalOf::Errno(failure))) => return Some(Err(failure)),
        Err(_) => return None,
    };
    if old != 0 {
        out.put_long::<0>(for_program(before));
    }
    Some(Ok(0))
}
/// The same with the lock, because something waits. A signal that this thread let through before is not held back now, so its handler
/// runs first, unless the C library asks for none. It may change the mask, or what is at `set`. What the new mask lets in is handled
/// when the call is over. Answers the mask before that, as `kernel::mask` does: only this thread changes it.
#[inline(never)]
fn change_locked(may_handle: bool, change: i32, set: u32) -> Reply {
    let mut left = if may_handle { LOOKS } else { 0 };
    while left > 0 && has_come() {
        if let Err(errno) = before_mask(MaskUse::Change) {
            return Err::<u32, Errno>(errno).into();
        }
        left -= 1;
    }
    let Some(bits) = mask_at(set) else {
        return not_here();
    };
    let before = kernel::mask(caller(), READ_ONLY, 0);
    let changed = once_free(|| kernel::set_mask(caller(), change, bits));
    crate::replied(changed.map(|result| result.map(|_| before)))
}
#[inline(always)]
fn not_here() -> Reply {
    Reply::with(RefusalOf::NotHere.into(), 0)
}

/// A thread has another mask until this goes. A call keeps one of these and needs no closure, which would lie on a stack in memory.
pub struct Masked {
    has_mask: bool,
}
impl Masked {
    /// Without a mask the thread waits with its own one.
    #[inline(always)]
    fn with(mask: Option<u32>) -> Masked {
        // Neither of the two has an errno.
        let _ =
            once_free(|| kernel::suspend(caller(), i32::from(mask.is_some()), mask.unwrap_or(0)));
        Masked { has_mask: true }
    }
    /// With the mask at this address of the program. When it would hold back a signal that has come already, the handler of that runs
    /// before the call, and may change the mask. This looks again after a stop too.
    #[inline(always)]
    fn read_from(address: u32) -> Here<Masked> {
        let mut left = LOOKS;
        loop {
            let Some(mask) = mask_at(address) else {
                return bad_address();
            };
            if left == 0 || !kernel::holds_back(caller(), mask) {
                return Some(Ok(Masked::with(Some(mask))));
            }
            if let Err(errno) = before_mask(MaskUse::Wait) {
                return Some(Err(errno.into()));
            }
            left -= 1;
        }
    }
    /// The same, but at 0 there is no mask, and this does nothing.
    #[inline(always)]
    pub fn at(address: u32) -> Here<Masked> {
        if address == 0 {
            return Some(Ok(Masked { has_mask: false }));
        }
        Masked::read_from(address)
    }
}
impl Drop for Masked {
    #[inline(always)]
    fn drop(&mut self) {
        if self.has_mask {
            let _ = once_free(|| kernel::end_suspend(caller()));
        }
    }
}
/// Whether a handler is due.
#[inline(always)]
pub fn has_come() -> bool {
    kernel::holds_back(caller(), u32::MAX)
}
/// Without `bytes` the program has no mask, and waits with its own one.
#[unsafe(export_name = "runtime_proc.sigsuspend")]
pub extern "C" fn sigsuspend(mask: u32, bytes: u32) -> Done {
    match suspend(mask, bytes) {
        Some(ended) => finish(Call::Suspend, 0, or_negative(ended)),
        None => elsewhere(Call::Suspend, 0, 0, || slow::sigsuspend(mask, bytes)),
    }
}
/// Only a handler ends this.
#[inline(always)]
fn suspend(mask: u32, bytes: u32) -> Here<u32> {
    turns(0);
    if !matches!(bytes, 0 | MASK_BYTES) {
        return Some(Err(Errno::EINVAL.into()));
    }
    let _masked = if bytes == 0 {
        Masked::with(None)
    } else {
        match Masked::read_from(mask)? {
            Ok(masked) => masked,
            Err(failure) => return Some(Err(failure)),
        }
    };
    Tries::new(Handled::Ends).until_over(|how| kernel::pause(caller(), how))
}

/// Without `info` the program doesn't ask who sent the signal, and without `time` it waits as long as it takes.
#[unsafe(export_name = "runtime_proc.sigtimedwait")]
pub extern "C" fn sigtimedwait(set: u32, signal: u32, info: u32, time: u32) -> Done {
    match take(set, signal, info, time) {
        Some(taken) => finish(Call::TakeSignal, 0, or_negative(taken)),
        None => elsewhere(Call::TakeSignal, 0, 0, || {
            slow::sigtimedwait(set, signal, info, time)
        }),
    }
}
/// A signal of the set ends this, and so does a handler for any other.
#[inline(always)]
fn take(set: u32, signal: u32, info: u32, time: u32) -> Here<u32> {
    const NUMBER_BYTES: u32 = 4;
    turns(0);
    let (Some(signals), Some(signal)) = (
        mask_at(set).filter(|_| set != 0),
        Span::of(signal, NUMBER_BYTES).and_then(Span::unless_at_zero),
    ) else {
        return bad_address();
    };
    let (Some(info), Some(time)) = (Span::of(info, INFO_BYTES), Span::of(time, TIMESPEC_BYTES))
    else {
        return bad_address();
    };
    let mut tries = Tries::new(Handled::Ends);
    if let Some(time) = time.unless_at_zero() {
        let Some(time) = milliseconds(time) else {
            return Some(Err(Errno::EINVAL.into()));
        };
        tries = tries.until(deadline(host::now() + time, time));
    }
    let mut sender = (0, 0);
    let taken = tries.until_over(|how| {
        let (reply, pid, status) = registers::take_signal(signals, how);
        sender = (pid, status);
        reply
    })?;
    // A closure would keep both places on a stack in memory.
    let taken = match taken {
        Ok(taken) => taken - 1,
        Err(failure) => return Some(Err(failure)),
    };
    signal.put_word::<0>(taken & claimed::SIGNAL);
    if let Some(info) = info.unless_at_zero() {
        tell(info, taken, sender);
    }
    Some(Ok(0))
}
/// The next signal whose handler is due, or 0, and who sent it. The program asks this to call the handler itself, so none runs
/// before it returns.
#[unsafe(export_name = "runtime_proc.claim_signal")]
pub extern "C" fn claim_signal(info: u32) -> Done {
    mask_turns();
    taken(Call::ClaimSignal);
    let Some(info) = Span::of(info, INFO_BYTES) else {
        return returns_quietly(-(Errno::EFAULT as i32));
    };
    loop {
        let (reply, pid, status) = registers::take_signal(0, step::HANDLES);
        match reply.result() {
            // None is due.
            Ok(0) => return returns_quietly(0),
            Ok(taken) => {
                let taken = taken - 1;
                tell(info, taken, (pid, status));
                let signal = taken & claimed::SIGNAL;
                host::handles(signal as i32);
                return returns_quietly(from_tables(signal));
            }
            Err(StopOf::Refused(RefusalOf::Busy)) => host::wait_for_lock(),
            Err(StopOf::Refused(RefusalOf::Errno(failure))) => {
                return returns_quietly(-failure.number());
            }
            // HANDLES never parks or asks the host for data, even when no signal is due.
            Err(_) => core::arch::wasm32::unreachable(),
        }
    }
}
/// The code, who sent it and what became of that child. All are 0 when nobody knows.
#[inline(always)]
fn tell(info: Span, taken: u32, (pid, status): (u32, i32)) {
    let (code, value) = if taken & claimed::FROM_THREAD != 0 {
        (wire::FROM_THREAD, 0)
    } else if taken == signal::CHLD as u32 {
        let (code, value) = became(status);
        (code as i32, value)
    } else {
        (0, 0)
    };
    info.put_word::<0>(code as u32);
    info.put_word::<4>(pid);
    info.put_word::<8>(value as u32);
    info.put_word::<12>(0);
    info.put_long::<16>(0);
}

/// The signals that wait until the program lets them through.
#[unsafe(export_name = "runtime_proc.signal_pending")]
pub extern "C" fn signal_pending(out: u32) -> Done {
    turns(0);
    let Some(out) = Span::of(out, MASK_BYTES) else {
        return finish(Call::Pending, 0, -(Errno::EFAULT as i32));
    };
    out.put_long::<0>(for_program(kernel::held_signals(caller())));
    finish(Call::Pending, 0, wire::SUCCESS)
}

/// One call for all that a program does with signals besides its mask. What is about no signal in particular is for the import that
/// was there before: when a program may not be disturbed, and `abort`.
#[unsafe(export_name = "runtime_proc.signal")]
pub extern "C" fn signal(signal: i32, mode: i32) -> Done {
    match handle(signal, mode) {
        Some(done) => finish(Call::Signal, 0, or_negative(done)),
        None => elsewhere(Call::Signal, 0, 0, || slow::signal(signal, mode)),
    }
}
#[inline(always)]
fn handle(signal: i32, mode: i32) -> Here<u32> {
    const CALLER: i32 = 0;
    const NO_SIGNAL: i32 = 0;
    turns(0);
    let asked = mode & signal_mode::MASK;
    if signal == NO_SIGNAL || asked == signal_mode::ABORT && is_number(signal) {
        return None;
    }
    let Some(signal) = in_tables(signal) else {
        return Some(of_real_time(signal, asked).map_err(Into::into));
    };
    match asked {
        signal_mode::DEFAULT | signal_mode::IGNORE | signal_mode::HANDLE => {
            once_free(|| kernel::dispose(caller(), signal, mode))
        }
        signal_mode::RAISE => once_free(|| kernel::thread_kill(caller(), CALLER, signal)),
        signal_mode::QUERY => once_free(|| kernel::disposition(caller(), signal)),
        _ => Some(Err(Errno::EINVAL.into())),
    }
}
/// A program can say what it does with a signal of real time, but the tables have no room for these, and nobody sends one.
#[inline(always)]
fn of_real_time(signal: i32, asked: i32) -> Result<u32, Errno> {
    if !is_number(signal) {
        return Err(Errno::EINVAL);
    }
    match asked {
        signal_mode::DEFAULT | signal_mode::IGNORE | signal_mode::HANDLE => Ok(0),
        signal_mode::RAISE => Err(Errno::ENOSYS),
        signal_mode::QUERY => Ok(Disposition::Default as u32),
        _ => Err(Errno::EINVAL),
    }
}
/// Each signal has a bit in the mask of a program.
#[inline(always)]
fn is_number(signal: i32) -> bool {
    const BITS_PER_BYTE: i32 = 8;
    (1..=wire::MASK_BYTES * BITS_PER_BYTE).contains(&signal)
}

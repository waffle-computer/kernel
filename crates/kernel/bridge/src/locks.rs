//! Locks on files: `fd_flock` and `fd_lock`, which has all that `fcntl` can ask about them.
use crate::onward::Led;
use crate::program::Span;
use crate::turns::{Call, Done, caller, elsewhere, finish, missed, returns, turns};
use crate::waits::{Handled, Tries};
use crate::{Here, errno_of};
use abi::layout::{Errno, LockKind, LockMode, Whence, step};
use abi::locks::{ASKS, KEPT_FOR_RANGE, LockAsk, RECORD_BYTES};
use abi::{StopOf, start};

mod kernel {
    use abi::Reply;
    // SAFETY: the kernel's module offers functions with these types. They take numbers.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn lock(
            caller: u32,
            fd: i32,
            kind: i32,
            ask: i32,
            mode: i32,
            whence: i32,
            start: i64,
            length: i64,
            how: u32,
        ) -> Reply;
        pub safe fn take_long(caller: u32, offset: u32) -> u64;
    }
}
/// The imports as they were. Each has the name of the export that stands in for it.
mod slow {
    // SAFETY: the program was made for these types. The host looks at every address.
    #[link(wasm_import_module = "slow")]
    unsafe extern "C" {
        #[link_name = "runtime_fs.fd_flock"]
        pub safe fn fd_flock(fd: i32, operation: i32) -> i32;
        #[link_name = "runtime_fs.fd_lock"]
        pub safe fn fd_lock(
            fd: i32,
            command: i32,
            mode: i32,
            whence: i32,
            start: i64,
            length: i64,
            out: u32,
        ) -> i32;
    }
}
/// What the kernel refuses, for a number that a program may not use.
const UNKNOWN: i32 = -1;

/// Which lock, and where.
#[derive(Clone, Copy)]
struct Asked {
    fd: i32,
    kind: i32,
    ask: i32,
    mode: i32,
    whence: i32,
    start: i64,
    length: i64,
}
impl Asked {
    /// Whether a lock is in the way, which only `Get` asks.
    #[inline(always)]
    fn ask(mut self, tries: Tries) -> Here<u32> {
        turns(0);
        tries.until_over(|how| {
            let reply = kernel::lock(
                caller(),
                self.fd,
                self.kind,
                self.ask,
                self.mode,
                self.whence,
                self.start,
                self.length,
                how,
            );
            let is_from_start = self.whence == Whence::Set as i32;
            if !is_from_start && let Err(StopOf::NotYet(_)) = reply.result() {
                self.stay();
            }
            reply
        })
    }
    /// It waits for the bytes that it means now, which the kernel has left on the stage.
    #[inline(always)]
    fn stay(&mut self) {
        self.whence = Whence::Set as i32;
        self.start = kernel::take_long(caller(), 8) as i64;
        self.length = kernel::take_long(caller(), 16) as i64;
    }
}

#[unsafe(export_name = "runtime_fs.fd_flock")]
pub extern "C" fn fd_flock(fd: i32, operation: i32) -> Done {
    let ask = if operation & flock::NO_WAIT != 0 {
        LockAsk::Set
    } else {
        LockAsk::SetWait
    };
    let mode = match operation & !flock::NO_WAIT {
        flock::SHARED => LockMode::Read as i32,
        flock::EXCLUSIVE => LockMode::Write as i32,
        flock::UNLOCK => LockMode::None as i32,
        _ => UNKNOWN,
    };
    let asked = Asked {
        fd,
        kind: LockKind::Flock as i32,
        ask: ask as i32,
        mode,
        whence: Whence::Set as i32,
        start: 0,
        length: 0,
    };
    match asked.ask(Tries::new(Handled::Restarts)) {
        Some(done) => finish(Call::Flock, 0, errno_of(done)),
        None => elsewhere(Call::Flock, 0, 0, || slow::fd_flock(fd, operation)),
    }
}
/// `LOCK_SH` and the others of the C library.
mod flock {
    pub const SHARED: i32 = 1;
    pub const EXCLUSIVE: i32 = 2;
    pub const NO_WAIT: i32 = 4;
    pub const UNLOCK: i32 = 8;
}

#[unsafe(export_name = "runtime_fs.fd_lock")]
pub extern "C" fn fd_lock(
    fd: i32,
    command: i32,
    mode: i32,
    whence: i32,
    start: i64,
    length: i64,
    out: u32,
) -> Done {
    let kind = match command.div_euclid(ASKS) {
        0 => LockKind::Process as i32,
        1 => LockKind::File as i32,
        _ => UNKNOWN,
    };
    let ask = command.rem_euclid(ASKS);
    let mut asked = Asked {
        fd,
        kind,
        ask,
        mode,
        whence,
        start,
        length,
    };
    let mut tries = Tries::new(Handled::Restarts);
    loop {
        let lookup = match asked.ask(tries) {
            Some(Ok(KEPT_FOR_RANGE)) => start::KEPT,
            Some(Ok(found)) if ask == LockAsk::Get as i32 => {
                return finish(Call::Lock, 0, tell(out, found != 0));
            }
            Some(done) => return finish(Call::Lock, 0, errno_of(done)),
            None => fd,
        };
        tries = Tries::new(Handled::Restarts);
        if lookup == start::KEPT {
            // The host and each later try use the same open file, even across a close.
            tries = tries.saying(step::MORE | step::LATER);
        }
        if !crate::onward::found(lookup) {
            tries.let_go();
            continue;
        }
        missed(Call::Lock, 0, 0);
        let result = slow::fd_lock(fd, command, mode, whence, start, length, out);
        if Led::by(result).is_none() {
            tries.let_go();
            return returns(result);
        }
        asked.stay();
    }
}
/// The lock that is in the way, which the kernel has left on the stage. Without one only the mode says so.
#[inline(always)]
fn tell(out: u32, is_there: bool) -> i32 {
    let Some(out) = Span::of(out, RECORD_BYTES) else {
        return Errno::EFAULT as i32;
    };
    if is_there {
        out.put_long::<0>(kernel::take_long(caller(), 0));
        out.put_long::<8>(kernel::take_long(caller(), 8));
        out.put_long::<16>(kernel::take_long(caller(), 16));
    } else {
        out.put_word::<0>(LockMode::None as u32);
    }
    abi::layout::wire::SUCCESS
}

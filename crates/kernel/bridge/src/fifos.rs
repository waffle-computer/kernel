//! The second half of an `open` that is on a FIFO: it waits until somebody has opened the other end.
use crate::turns::caller;
use crate::waits::{self, Handled, Tries};
use crate::{Here, once_free};
use abi::layout::{Errno, wire};
use abi::{Failure, HALF_OPEN};

mod kernel {
    use abi::{Answer, Reply};
    // SAFETY: the kernel's module offers functions with these types. They take numbers.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn finish_open(caller: u32, fd: i32) -> Reply;
        pub safe fn give_up_open(caller: u32, fd: i32) -> Answer;
    }
}

/// The descriptor that the program gets, from what `open` has answered.
#[inline(always)]
pub fn whole(opened: Result<u32, Failure>) -> Result<u32, Failure> {
    let fd = opened?;
    if fd & HALF_OPEN == 0 {
        return Ok(fd);
    }
    let fd = fd & !HALF_OPEN;
    Failure::from_wait(finish(fd as i32)).map(|()| fd)
}
/// The errno, or 0. A signal handler can end it. Nobody has heard of the descriptor then, so it closes.
#[inline(never)]
fn finish(fd: i32) -> i32 {
    let tries = Tries::new(Handled::Restarts);
    let met: Here<u32> = tries.until_over(|_| kernel::finish_open(caller(), fd));
    let Some(Err(failure)) = met else {
        return wire::SUCCESS;
    };
    if failure.is(Errno::EINTR) {
        // The thread keeps nothing now, so there is room for this one.
        once_free(|| kernel::give_up_open(caller(), fd));
        waits::let_go();
    }
    failure.number()
}

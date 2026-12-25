//! Names that only the page can bring. The kernel says that a call has missed one. Then the call asks the page, waits, and is made
//! again, see [`Starts`](crate::starts::Starts).
use crate::turns::caller;
use crate::waits::Handled;
use crate::{again, host};
use abi::layout::Errno;
use abi::{Failure, StopOf};

mod kernel {
    use abi::Reply;
    // SAFETY: the kernel's module offers functions with these types. They take numbers.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn ask(caller: u32) -> Reply;
        pub safe fn asked_over(caller: u32);
    }
}

/// Asks the page and waits until something has woken the program. 0 to make the call again, or the errno that ends it. `is_again`
/// says that this call has waited for the page before.
#[inline(always)]
pub fn errno_of_asking(is_again: bool) -> i32 {
    // The next try would ask once more, and the page would begin anew with what it was asked for.
    if again::hands_on(0) {
        return Errno::EINTR as i32;
    }
    let Err(StopOf::NotYet(seen)) = kernel::ask(caller()).result() else {
        return 0;
    };
    let waited = host::wait(seen, f64::INFINITY, false, is_again, Handled::GoesOn);
    waited.map_or_else(Failure::number, |()| 0)
}
/// The call that has asked is over, and what the page has told it is for no other one.
#[inline(always)]
pub fn over() {
    kernel::asked_over(caller());
}

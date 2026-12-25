//! Where the paths of a call start. While a call waits for the disk, another thread may go to another directory, or put another file
//! at a descriptor. The call goes on from where it began, as on Linux, also when the import that was there before ends it.
use crate::turns::caller;
use crate::waits::let_go_of_files;
use crate::{Here, disk, host, once_free};
use abi::layout::kernel::NONE;
use abi::{Failure, RefusalOf, start};

mod kernel {
    use abi::Answer;
    // SAFETY: the kernel's module offers a function with this type. It takes numbers.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn keep_starts(caller: u32, from: i32, to: i32) -> Answer;
    }
}

/// Those of one call, from its first try to its last. When this goes, the thread lets go of what it has kept.
pub struct Starts {
    /// Descriptors or `start::AT_CWD`, as the program gives them.
    from: i32,
    to: i32,
    /// The thread may keep something for them.
    may_keep: bool,
    /// The kernel finds them at its own numbers, see `start::KEPT`.
    is_kept: bool,
}
impl Drop for Starts {
    #[inline(always)]
    fn drop(&mut self) {
        if self.may_keep {
            let_go_of_files();
        }
    }
}
impl Starts {
    /// Of a call with one path.
    #[inline(always)]
    pub fn at(from: i32) -> Starts {
        Starts::of_two(from, NONE)
    }
    #[inline(always)]
    pub fn of_two(from: i32, to: i32) -> Starts {
        Starts {
            from,
            to,
            may_keep: false,
            is_kept: false,
        }
    }
    /// Makes a call of the kernel, and again for as long as it cannot get the lock, or until the disk has brought what it needs. The
    /// call gets the numbers of the starts.
    #[inline(always)]
    pub fn find<T>(
        &mut self,
        mut call: impl FnMut(i32, i32) -> Result<T, RefusalOf<Failure>>,
    ) -> Here<T> {
        if self.is_kept {
            // A handler that ran since then has let go of them. What begins anew after that looks them up anew, as on Linux.
            self.is_kept = keep(self.from, self.to) != NOTHING;
        }
        let mut asked = 0;
        loop {
            let (from, to) = if self.is_kept {
                (start::KEPT, start::KEPT_TOO)
            } else {
                (self.from, self.to)
            };
            match call(from, to) {
                Ok(value) => return Some(Ok(value)),
                Err(RefusalOf::Errno(failure)) => return Some(Err(failure)),
                Err(RefusalOf::NotHere) => {
                    self.hand_over();
                    return None;
                }
                Err(RefusalOf::Busy) => host::wait_for_lock(),
                Err(RefusalOf::Needs) => {
                    self.may_keep = true;
                    let brought = bring(asked, self.from, self.to);
                    if brought > NOTHING {
                        return Failure::from_wait(brought).err().map(Err);
                    }
                    self.is_kept = brought != NOTHING;
                    asked += 1;
                }
            }
        }
    }
    /// The import that was there before makes the call. It starts at the same places.
    #[inline(always)]
    fn hand_over(&mut self) {
        if self.may_keep {
            self.may_keep = false;
            host::go_on_from(self.from, self.to);
        }
    }
}

// Not inlined, because every call with a path has all of the above in it.

/// Whether anything is kept, beside the errnos, which are above 0.
const NOTHING: i32 = 0;
const SOMETHING: i32 = -1;
/// Has the disk bring what the last try needed. `asked` is how often this one has done so before. The errno, or whether the starts are
/// kept.
#[inline(never)]
fn bring(asked: u32, from: i32, to: i32) -> i32 {
    keep(from, to);
    let errno = disk::errno_of_bringing(asked);
    if errno != 0 {
        return errno;
    }
    // Here too a handler may have run.
    keep(from, to)
}
#[inline(never)]
fn keep(from: i32, to: i32) -> i32 {
    let kept = once_free(|| kernel::keep_starts(caller(), from, to));
    if matches!(kept, Some(Ok(1..))) {
        SOMETHING
    } else {
        NOTHING
    }
}

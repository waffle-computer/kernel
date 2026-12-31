//! Where the paths of a call start. While a call waits for the disk or the page, another thread may go to another directory, or put
//! another file at a descriptor. The call goes on from where it began, as on Linux, also when the import that was there before ends it.
use crate::turns::caller;
use crate::waits::let_go_of_files;
use crate::{Here, asks, disk, homes, host, once_free};
use abi::layout::kernel::NONE;
use abi::{Failure, RefusalOf, start};

mod kernel {
    use abi::Answer;
    // SAFETY: the kernel's module offers a function with this type. It takes numbers.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn keep_starts(caller: u32, from: i32, to: i32) -> Answer;
        pub safe fn outside_over(caller: u32);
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
    /// Makes a call of the kernel, and again for as long as it cannot get the lock, or until the disk or the page has brought what it
    /// needs. The call gets the numbers of the starts.
    #[inline(always)]
    pub fn find<T>(
        &mut self,
        call: impl FnMut(i32, i32) -> Result<T, RefusalOf<Failure>>,
    ) -> Here<T> {
        self.search::<false, T>(call)
    }
    /// The same for a call that can empty a file, so it may have to wait for a part of that which is mapped. See `homes`.
    #[inline(always)]
    pub fn find_to_change<T>(
        &mut self,
        call: impl FnMut(i32, i32) -> Result<T, RefusalOf<Failure>>,
    ) -> Here<T> {
        self.search::<true, T>(call)
    }
    #[inline(always)]
    fn search<const CHANGES: bool, T>(
        &mut self,
        mut call: impl FnMut(i32, i32) -> Result<T, RefusalOf<Failure>>,
    ) -> Here<T> {
        if self.is_kept {
            // A handler that ran since then has let go of them. What begins anew after that looks them up anew, as on Linux.
            self.is_kept = keep(self.from, self.to) != NOTHING;
        }
        let (mut asked_disk, mut asked_page) = (0, 0);
        let found = loop {
            let (from, to) = if self.is_kept {
                (start::KEPT, start::KEPT_TOO)
            } else {
                (self.from, self.to)
            };
            match call(from, to) {
                Ok(value) => break Some(Ok(value)),
                Err(RefusalOf::Errno(failure)) => break Some(Err(failure)),
                Err(RefusalOf::NotHere) => {
                    // An earlier try may have found that the path leads into a folder of the computer.
                    kernel::outside_over(caller());
                    self.hand_over();
                    break None;
                }
                // The kernel has said in which open file the path is, so nobody has to look for its start again.
                Err(RefusalOf::Outside) => break None,
                Err(RefusalOf::Busy) => host::wait_for_lock(),
                Err(needs @ (RefusalOf::Needs | RefusalOf::FromPage)) => {
                    let is_from_page = needs == RefusalOf::FromPage;
                    let part = if CHANGES && !is_from_page {
                        homes::needed()
                    } else {
                        homes::NO_PART
                    };
                    self.may_keep = true;
                    let brought = if part != homes::NO_PART {
                        wait_for_part(part, self.from, self.to)
                    } else {
                        let asked = if is_from_page { asked_page } else { asked_disk };
                        asked_page += is_from_page as u32;
                        asked_disk += !is_from_page as u32;
                        bring(is_from_page, asked, self.from, self.to)
                    };
                    if brought > NOTHING {
                        break Failure::from_wait(brought).err().map(Err);
                    }
                    self.is_kept = brought != NOTHING;
                }
            }
        };
        if asked_page != 0 {
            asks::over();
        }
        found
    }
    /// This try of a call is over, and the next one goes on with what the thread has kept, see `Tries::hands_on`.
    #[inline(always)]
    pub fn hand_on(&mut self) {
        self.may_keep = false;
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
/// Has the page or the disk bring what the last try needed. `asked` is how often this call has asked the same one before. The errno, or
/// whether the starts are kept.
#[inline(never)]
fn bring(is_from_page: bool, asked: u32, from: i32, to: i32) -> i32 {
    keep(from, to);
    let errno = if is_from_page {
        asks::errno_of_asking(asked != 0)
    } else {
        disk::errno_of_bringing(asked)
    };
    if errno != 0 {
        return errno;
    }
    // Here too a handler may have run.
    keep(from, to)
}
/// The same for a part of a file that somebody else uses. That is no question to the disk, so the call may wait as often as it takes.
#[cold]
#[inline(never)]
fn wait_for_part(part: u32, from: i32, to: i32) -> i32 {
    keep(from, to);
    let errno = homes::errno_of_waiting(part);
    if errno != 0 {
        return errno;
    }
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

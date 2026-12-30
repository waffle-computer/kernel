//! Memory files and allocation. The raw name never passes through a string decoder.
use crate::program::{Span, take_long};
use crate::turns::{Call, Done, caller, finish, turns};
use crate::waits::{Handled, Tried, Tries};
use crate::{errno_of, homes, once_free, resizes};
use abi::allocation::{ADDED, AVAILABLE, CONTENTS, LOSSES, NEEDED, NEW_MAPS};
use abi::layout::region;
use abi::layout::{Errno, step};
use abi::{Failure, Reply};

mod kernel {
    use abi::{Answer, Reply};
    // SAFETY: the kernel exports these signatures. The arguments are numbers, never pointers.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn memfd_create(caller: u32, bytes: u32, flags: u32) -> Answer;
        pub safe fn get_seals(caller: u32, fd: i32) -> Answer;
        pub safe fn add_seals(caller: u32, fd: i32, bits: u32) -> Answer;
        pub safe fn allocate(
            caller: u32,
            fd: i32,
            offset: i64,
            length: i64,
            before: u32,
            how: u32,
            needed: u64,
            contents: i64,
            losses: u32,
            available: u64,
        ) -> Reply;
        pub safe fn undo_allocation(
            caller: u32,
            fd: i32,
            from: u32,
            contents: i64,
            added: u64,
            maps: u32,
        ) -> Answer;
    }
}

#[inline(always)]
fn tell(out: u32, call: impl FnMut() -> abi::Answer) -> Result<(), Failure> {
    let out = Span::of(out, size_of::<u32>() as u32).ok_or(Errno::EFAULT)?;
    let value = once_free(call).ok_or(Errno::ENOSYS)??;
    out.put_word::<0>(value);
    Ok(())
}

#[unsafe(export_name = "runtime_fs.memfd_create")]
pub extern "C" fn memfd_create(name: u32, bytes: u32, flags: u32, out: u32) -> Done {
    turns(bytes);
    let result = if bytes > region::MEMFD_NAME_MAX as u32 {
        Err(Errno::EINVAL.into())
    } else if let Some(name) = Span::of(name, bytes) {
        tell(out, || {
            name.to_stage();
            kernel::memfd_create(caller(), bytes, flags)
        })
    } else {
        Err(Errno::EFAULT.into())
    };
    finish(Call::MemfdCreate, bytes, errno_of(result))
}

#[unsafe(export_name = "runtime_fs.fd_get_seals")]
pub extern "C" fn fd_get_seals(fd: i32, out: u32) -> Done {
    turns(0);
    let result = tell(out, || kernel::get_seals(caller(), fd));
    finish(Call::GetSeals, 0, errno_of(result))
}

#[unsafe(export_name = "runtime_fs.fd_add_seals")]
pub extern "C" fn fd_add_seals(fd: i32, bits: u32) -> Done {
    turns(0);
    let result =
        once_free(|| kernel::add_seals(caller(), fd, bits)).unwrap_or(Err(Errno::ENOSYS.into()));
    finish(Call::AddSeals, 0, errno_of(result))
}

#[unsafe(export_name = "wasi_snapshot_preview1.fd_allocate")]
pub extern "C" fn fd_allocate(fd: i32, offset: i64, length: i64) -> Done {
    turns(0);
    let result = allocate(fd, offset, length);
    finish(Call::Allocate, 0, errno_of(result))
}

/// One step of an allocation, with what the kernel has said for it.
#[derive(Clone, Copy)]
struct Allocation {
    fd: i32,
    offset: i64,
    length: i64,
    before: u32,
    needed: u64,
    contents: i64,
    losses: u32,
    available: u64,
}
impl Allocation {
    #[inline(always)]
    fn make(self, how: u32) -> Reply {
        kernel::allocate(
            caller(),
            self.fd,
            self.offset,
            self.length,
            self.before,
            how,
            self.needed,
            self.contents,
            self.losses,
            self.available,
        )
    }
}
#[inline(always)]
fn allocate(fd: i32, offset: i64, length: i64) -> Result<(), Failure> {
    let mut tries = Tries::new(Handled::GoesOn).saying(step::MORE);
    let mut next = Allocation {
        fd,
        offset,
        length,
        before: 0,
        needed: 0,
        contents: 0,
        losses: 0,
        available: 0,
    };
    let mut added = 0;
    let mut maps = 0;
    let failure = loop {
        let how = tries.how();
        let mut reply = homes::changing(how, || next.make(how));
        if homes::has_gap(reply) {
            reply = resizes::allocate(fd, || next.make(how));
        }
        match tries.after(reply) {
            Tried::Done(0) => return Ok(()),
            Tried::Done(before) => {
                next.before = before;
                next.needed = take_long(NEEDED);
                next.contents = take_long(CONTENTS) as i64;
                next.losses = take_long(LOSSES) as u32;
                next.available = take_long(AVAILABLE);
                added = take_long(ADDED);
                maps = take_long(NEW_MAPS) as u32;
                tries.goes_on(0);
            }
            Tried::Again => {}
            Tried::Failed(failure) => break failure,
            Tried::NotHere => break Errno::ENOSYS.into(),
        }
    };
    if added != 0 {
        // Keep the file until cleanup ends, even if another thread closed fd.
        let _ = once_free(|| {
            kernel::undo_allocation(caller(), fd, next.before, next.contents, added, maps)
        });
    }
    Err(failure)
}

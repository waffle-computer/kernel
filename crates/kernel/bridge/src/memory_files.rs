//! Memory files and allocation. The raw name never passes through a string decoder.
use crate::program::{Span, take_long};
use crate::turns::{Call, Done, caller, finish, turns};
use crate::waits::{Handled, Tried, Tries};
use crate::{errno_of, once_free};
use abi::Failure;
use abi::allocation::{ADDED, AVAILABLE, CONTENTS, LOSSES, NEEDED, NEW_MAPS};
use abi::layout::region;
use abi::layout::{Errno, step};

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

#[inline(always)]
fn allocate(fd: i32, offset: i64, length: i64) -> Result<(), Failure> {
    let mut tries = Tries::new(Handled::GoesOn).saying(step::MORE);
    let mut before = 0;
    let mut needed = 0;
    let mut contents = 0;
    let mut losses = 0;
    let mut available = 0;
    let mut added = 0;
    let mut maps = 0;
    let failure = loop {
        let reply = kernel::allocate(
            caller(),
            fd,
            offset,
            length,
            before,
            tries.how(),
            needed,
            contents,
            losses,
            available,
        );
        match tries.after(reply) {
            Tried::Done(0) => return Ok(()),
            Tried::Done(next) => {
                before = next;
                needed = take_long(NEEDED);
                contents = take_long(CONTENTS) as i64;
                losses = take_long(LOSSES) as u32;
                available = take_long(AVAILABLE);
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
        let _ = once_free(|| kernel::undo_allocation(caller(), fd, before, contents, added, maps));
    }
    Err(failure)
}

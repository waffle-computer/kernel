//! `getcwd`.
use crate::program::Span;
use crate::turns::{Call, Done, caller, elsewhere, finish, turns};
use crate::{Here, errno_of, once_free};
use abi::layout::Errno;

mod kernel {
    use abi::Answer;
    // SAFETY: the kernel's module offers a function with this type. It takes a number.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn getcwd(caller: u32) -> Answer;
    }
}
/// The import as it was, with the name of the export that stands in for it.
mod slow {
    // SAFETY: the program was made for this type. The host looks at every address.
    #[link(wasm_import_module = "slow")]
    unsafe extern "C" {
        #[link_name = "runtime_fs.getcwd"]
        pub safe fn getcwd(to: u32, room: u32, out: u32) -> i32;
    }
}
const COUNT_BYTES: u32 = size_of::<u32>() as u32;

#[unsafe(export_name = "runtime_fs.getcwd")]
pub extern "C" fn getcwd(to: u32, room: u32, out: u32) -> Done {
    const CALL: Call = Call::WorkingDirectory;
    match path(to, room, out) {
        Some(told) => finish(CALL, 0, errno_of(told)),
        None => elsewhere(CALL, 0, 0, || slow::getcwd(to, room, out)),
    }
}
/// The path has no zero behind it. The program learns its length also when there is no room, so it knows how much it needs.
#[inline(always)]
fn path(to: u32, room: u32, out: u32) -> Here<()> {
    turns(0)?;
    let bytes = match once_free(|| kernel::getcwd(caller()))? {
        Ok(bytes) => bytes,
        Err(failure) => return Some(Err(failure)),
    };
    let (Some(mut to), Some(out)) = (Span::of(to, room), Span::of(out, COUNT_BYTES)) else {
        return Some(Err(Errno::EFAULT.into()));
    };
    out.put_word::<0>(bytes);
    if bytes > room {
        return Some(Err(Errno::ERANGE.into()));
    }
    to.fill_next(bytes);
    Some(Ok(()))
}

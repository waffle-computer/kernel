//! Who a program is: the numbers of its process, its parent, its group and its session, and how it changes the last two.
use crate::turns::{Call, Done, caller, elsewhere, finish, turns};
use crate::{once_free, or_negative};
use abi::Answer;

mod kernel {
    use abi::Answer;
    // SAFETY: the kernel's module offers functions with these types. They take numbers.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn getpid(caller: u32) -> Answer;
        pub safe fn getppid(caller: u32) -> Answer;
        pub safe fn getpgid(caller: u32, pid: i32) -> Answer;
        pub safe fn getsid(caller: u32, pid: i32) -> Answer;
        pub safe fn setpgid(caller: u32, pid: i32, group: i32) -> Answer;
        pub safe fn setsid(caller: u32) -> Answer;
    }
}
/// The imports as they were. Each has the name of the export that stands in for it.
mod slow {
    // SAFETY: the program was made for these types. They take numbers.
    #[link(wasm_import_module = "slow")]
    unsafe extern "C" {
        #[link_name = "runtime_proc.process_id"]
        pub safe fn process_id() -> i32;
        #[link_name = "runtime_proc.getpid"]
        pub safe fn getpid() -> i32;
        #[link_name = "runtime_proc.parent_process_id"]
        pub safe fn parent_process_id() -> i32;
        #[link_name = "runtime_proc.getpgid"]
        pub safe fn getpgid(pid: i32) -> i32;
        #[link_name = "runtime_proc.getsid"]
        pub safe fn getsid(pid: i32) -> i32;
        #[link_name = "runtime_proc.setpgid"]
        pub safe fn setpgid(pid: i32, group: i32) -> i32;
        #[link_name = "runtime_proc.setsid"]
        pub safe fn setsid() -> i32;
    }
}

/// A call that takes and gives only numbers.
#[inline(always)]
fn plain(call: Call, here: impl FnMut() -> Answer, slow: impl FnOnce() -> i32) -> Done {
    match turns(0).and_then(|()| once_free(here)) {
        Some(answer) => finish(call, 0, or_negative(answer)),
        None => elsewhere(call, 0, 0, slow),
    }
}
#[unsafe(export_name = "runtime_proc.process_id")]
pub extern "C" fn process_id() -> Done {
    plain(
        Call::Pid,
        || kernel::getpid(caller()),
        || slow::process_id(),
    )
}
#[unsafe(export_name = "runtime_proc.getpid")]
pub extern "C" fn getpid() -> Done {
    plain(Call::Pid, || kernel::getpid(caller()), || slow::getpid())
}
#[unsafe(export_name = "runtime_proc.parent_process_id")]
pub extern "C" fn parent_process_id() -> Done {
    plain(
        Call::Parent,
        || kernel::getppid(caller()),
        || slow::parent_process_id(),
    )
}
#[unsafe(export_name = "runtime_proc.getpgid")]
pub extern "C" fn getpgid(pid: i32) -> Done {
    plain(
        Call::Group,
        || kernel::getpgid(caller(), pid),
        || slow::getpgid(pid),
    )
}
#[unsafe(export_name = "runtime_proc.getsid")]
pub extern "C" fn getsid(pid: i32) -> Done {
    plain(
        Call::Session,
        || kernel::getsid(caller(), pid),
        || slow::getsid(pid),
    )
}
#[unsafe(export_name = "runtime_proc.setpgid")]
pub extern "C" fn setpgid(pid: i32, group: i32) -> Done {
    plain(
        Call::SetGroup,
        || kernel::setpgid(caller(), pid, group),
        || slow::setpgid(pid, group),
    )
}
#[unsafe(export_name = "runtime_proc.setsid")]
pub extern "C" fn setsid() -> Done {
    plain(
        Call::NewSession,
        || kernel::setsid(caller()),
        || slow::setsid(),
    )
}

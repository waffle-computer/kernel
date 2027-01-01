//! Who a program is: the numbers of its process, its parent, its group and its session, and how it changes the last two.
use crate::turns::{Call, Done, caller, finish, turns};
use crate::{once_free, or_negative};
use abi::{Answer, Failure};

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

/// A call that takes and gives only numbers.
#[inline(always)]
fn plain(call: Call, make: impl FnMut() -> Answer) -> Done {
    turns(0);
    finish(call, 0, or_negative(once_free(make)))
}
#[unsafe(export_name = "runtime_proc.process_id")]
pub extern "C" fn process_id() -> Done {
    plain(Call::Pid, || kernel::getpid(caller()))
}
#[unsafe(export_name = "runtime_proc.getpid")]
pub extern "C" fn getpid() -> Done {
    plain(Call::Pid, || kernel::getpid(caller()))
}
#[unsafe(export_name = "runtime_proc.parent_process_id")]
pub extern "C" fn parent_process_id() -> Done {
    plain(Call::Parent, || kernel::getppid(caller()))
}
#[unsafe(export_name = "runtime_proc.getpgid")]
pub extern "C" fn getpgid(pid: i32) -> Done {
    plain(Call::Group, || kernel::getpgid(caller(), pid))
}
/// The group of the caller as it is now.
pub fn own_group() -> Result<i32, Failure> {
    const OWN: i32 = 0;
    once_free(|| kernel::getpgid(caller(), OWN)).map(|group| group as i32)
}
#[unsafe(export_name = "runtime_proc.getsid")]
pub extern "C" fn getsid(pid: i32) -> Done {
    plain(Call::Session, || kernel::getsid(caller(), pid))
}
#[unsafe(export_name = "runtime_proc.setpgid")]
pub extern "C" fn setpgid(pid: i32, group: i32) -> Done {
    plain(Call::SetGroup, || kernel::setpgid(caller(), pid, group))
}
#[unsafe(export_name = "runtime_proc.setsid")]
pub extern "C" fn setsid() -> Done {
    plain(Call::NewSession, || kernel::setsid(caller()))
}

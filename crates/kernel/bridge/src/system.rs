//! `sysinfo` and `reboot`: what the machine is doing, and its end.
use crate::program::Span;
use crate::turns::{Call, Done, caller, elsewhere, finish, turns};
use crate::{Here, errno_of, once_free, or_negative};
use abi::layout::Errno;

mod kernel {
    use abi::Answer;
    // SAFETY: the kernel's module offers functions with these types. They take numbers.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn sysinfo(caller: u32) -> Answer;
        pub safe fn reboot(caller: u32, command: u32) -> Answer;
    }
}
/// The imports as they were. Each has the name of the export that stands in for it.
mod slow {
    // SAFETY: the program was made for these types. The host looks at every address.
    #[link(wasm_import_module = "slow")]
    unsafe extern "C" {
        #[link_name = "runtime_fs.sysinfo"]
        pub safe fn sysinfo(out: u32, size: u32) -> i32;
        #[link_name = "runtime_proc.reboot"]
        pub safe fn reboot(command: u32) -> i32;
    }
}

#[unsafe(export_name = "runtime_fs.sysinfo")]
pub extern "C" fn sysinfo(out: u32, size: u32) -> Done {
    match tell_system(out, size) {
        Some(told) => finish(Call::System, 0, errno_of(told)),
        None => elsewhere(Call::System, 0, 0, || slow::sysinfo(out, size)),
    }
}
#[inline(always)]
fn tell_system(out: u32, size: u32) -> Here<()> {
    /// `struct sysinfo`, which the kernel puts onto the stage.
    const BYTES: u32 = 64;
    turns(0);
    if size != BYTES {
        return Some(Err(Errno::EINVAL.into()));
    }
    let Some(out) = Span::of(out, BYTES) else {
        return Some(Err(Errno::EFAULT.into()));
    };
    let told = once_free(|| kernel::sysinfo(caller()))?;
    Some(told.map(|_| out.fill_from_stage()))
}
/// Ends all programs, also this one, so it returns only when it can't.
#[unsafe(export_name = "runtime_proc.reboot")]
pub extern "C" fn reboot(command: u32) -> Done {
    turns(0);
    match once_free(|| kernel::reboot(caller(), command)) {
        Some(done) => finish(Call::Reboot, 0, or_negative(done)),
        None => elsewhere(Call::Reboot, 0, 0, || slow::reboot(command)),
    }
}

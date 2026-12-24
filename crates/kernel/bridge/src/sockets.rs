//! The calls of `runtime_net`, see docs/host-abi.md. Each answers an errno, or 0.
use crate::program::Span;
use crate::turns::{Call, Done, caller, elsewhere, finish, turns};
use crate::{Here, errno_of, once_free};
use abi::layout::{Domain, Errno, SocketType, socket_flag};

mod kernel {
    use abi::Answer;
    // SAFETY: the kernel's module offers functions with these types. They take numbers.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn socket_pair(caller: u32, ways: i32) -> Answer;
    }
}
/// The imports as they were. Each has the name of the export that stands in for it.
mod slow {
    // SAFETY: the program was made for these types. The host looks at every address.
    #[link(wasm_import_module = "slow")]
    unsafe extern "C" {
        #[link_name = "runtime_net.socketpair"]
        pub safe fn socketpair(domain: i32, kind: i32, protocol: i32, out: u32) -> i32;
    }
}

#[unsafe(export_name = "runtime_net.socketpair")]
pub extern "C" fn socketpair(domain: i32, kind: i32, protocol: i32, out: u32) -> Done {
    match make_pair(domain, kind, out) {
        Some(made) => finish(Call::SocketPair, 0, errno_of(made)),
        None => elsewhere(Call::SocketPair, 0, 0, || {
            slow::socketpair(domain, kind, protocol, out)
        }),
    }
}
#[inline(always)]
fn make_pair(domain: i32, kind: i32, out: u32) -> Here<()> {
    const BYTES: u32 = 8;
    turns(0)?;
    let Some(out) = Span::of(out, BYTES) else {
        return Some(Err(Errno::EFAULT.into()));
    };
    let is_known =
        domain == Domain::Unix as i32 && kind & socket_flag::BASE == SocketType::Stream as i32;
    if !is_known {
        return Some(Err(Errno::ENOTSUP.into()));
    }
    let made = once_free(|| kernel::socket_pair(caller(), kind))?;
    Some(made.map(|ends| {
        out.put_word::<0>(ends & 0xffff);
        out.put_word::<4>(ends >> 16);
    }))
}

//! Print a host's canonical name, then each address with its port and the name it leads back to.
use libc::{
    AI_CANONNAME, EAI_NONAME, NI_MAXHOST, NI_MAXSERV, NI_NAMEREQD, NI_NUMERICHOST, NI_NUMERICSERV,
    SOCK_STREAM, addrinfo, c_char, c_int, freeaddrinfo, getaddrinfo, getnameinfo, res_init,
    socklen_t,
};
use std::env;
use std::ffi::{CStr, CString};
use std::ptr;

const UNKNOWN: &str = "unknown";

fn text(bytes: &[c_char]) -> String {
    let text = unsafe { CStr::from_ptr(bytes.as_ptr()) };
    text.to_str().unwrap().to_owned()
}

fn name(entry: &addrinfo, flags: c_int) -> Result<[String; 2], c_int> {
    let mut host = [0; NI_MAXHOST as usize];
    let mut service = [0; NI_MAXSERV as usize];
    let status = unsafe {
        getnameinfo(
            entry.ai_addr,
            entry.ai_addrlen,
            host.as_mut_ptr(),
            host.len() as socklen_t,
            service.as_mut_ptr(),
            service.len() as socklen_t,
            flags,
        )
    };
    match status {
        0 => Ok([text(&host), text(&service)]),
        error => Err(error),
    }
}

fn describe(entry: &addrinfo) {
    let [address, port] = name(entry, NI_NUMERICHOST | NI_NUMERICSERV).unwrap();
    let reverse = match name(entry, NI_NAMEREQD) {
        Ok(names) => names.join(" "),
        Err(EAI_NONAME) => UNKNOWN.to_owned(),
        Err(error) => panic!("getnameinfo returned {error}"),
    };
    println!("{address} {port} {reverse}");
}

fn main() {
    let args: Vec<_> = env::args().skip(1).collect();
    let [host, service] = args.as_slice() else {
        panic!("expected a host and a service")
    };
    let host = CString::new(host.as_str()).unwrap();
    let service = CString::new(service.as_str()).unwrap();
    let mut hints: addrinfo = unsafe { std::mem::zeroed() };
    hints.ai_flags = AI_CANONNAME;
    hints.ai_socktype = SOCK_STREAM;
    let mut result = ptr::null_mut();
    let status = unsafe { getaddrinfo(host.as_ptr(), service.as_ptr(), &hints, &mut result) };
    if status != 0 {
        assert_eq!(status, EAI_NONAME);
        assert_eq!(unsafe { res_init() }, 0);
        println!("{UNKNOWN}");
        return;
    }
    let canonical = unsafe { CStr::from_ptr((*result).ai_canonname) };
    println!("{}", canonical.to_str().unwrap());
    let mut next = result;
    while let Some(entry) = unsafe { next.as_ref() } {
        describe(entry);
        next = entry.ai_next;
    }
    unsafe { freeaddrinfo(result) };
}

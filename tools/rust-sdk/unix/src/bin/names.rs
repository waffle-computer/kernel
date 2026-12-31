//! Print a host's canonical name, then each address with its port and the name it leads back to.
//! Without a host, print each network interface with its address and mask.
use libc::{
    AF_INET, AF_INET6, AI_CANONNAME, EAI_NONAME, IFF_LOOPBACK, IFF_RUNNING, IFF_UP, NI_MAXHOST,
    NI_MAXSERV, NI_NAMEREQD, NI_NUMERICHOST, NI_NUMERICSERV, SOCK_STREAM, addrinfo, c_char, c_int,
    c_uint, freeaddrinfo, freeifaddrs, getaddrinfo, getifaddrs, getnameinfo, res_init, sockaddr,
    sockaddr_in, sockaddr_in6, socklen_t,
};
use std::env;
use std::ffi::{CStr, CString};
use std::net::IpAddr;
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

fn address(entry: *const sockaddr) -> IpAddr {
    // SAFETY: getifaddrs gives each entry a complete address of the family it names.
    unsafe {
        match c_int::from((*entry).sa_family) {
            AF_INET => {
                let bits = (*entry.cast::<sockaddr_in>()).sin_addr.s_addr;
                IpAddr::from(bits.to_ne_bytes())
            }
            AF_INET6 => IpAddr::from((*entry.cast::<sockaddr_in6>()).sin6_addr.s6_addr),
            family => panic!("unexpected address family {family}"),
        }
    }
}

fn interfaces() {
    let mut list = ptr::null_mut();
    assert_eq!(unsafe { getifaddrs(&mut list) }, 0);
    let mut next = list;
    while let Some(entry) = unsafe { next.as_ref() } {
        let name = unsafe { CStr::from_ptr(entry.ifa_name) };
        let flags = (IFF_UP | IFF_LOOPBACK | IFF_RUNNING) as c_uint;
        assert_eq!(entry.ifa_flags, flags);
        assert!(entry.ifa_ifu.is_null() && entry.ifa_data.is_null());
        println!(
            "{} {} {}",
            name.to_str().unwrap(),
            address(entry.ifa_addr),
            address(entry.ifa_netmask)
        );
        next = entry.ifa_next;
    }
    unsafe { freeifaddrs(list) };
}

fn main() {
    let args: Vec<_> = env::args().skip(1).collect();
    if args.is_empty() {
        return interfaces();
    }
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

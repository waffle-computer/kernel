use core::ffi::CStr;
use core::ptr;
use libc::*;

const HOST: &CStr = c"127.0.0.1";
const LOCALHOST: &CStr = c"localhost";
const PORT: &CStr = c"8080";
const NUMERIC: c_int = NI_NUMERICHOST | NI_NUMERICSERV;

pub fn round_trip() {
    canonical();
    let address = passive();
    numeric(&address);
    reverse(address);
    scope();
    refusals(&address);
    #[cfg(not(feature = "weak-resolver"))]
    assert_eq!(unsafe { res_init() }, 0);
}

fn hints(flags: c_int) -> addrinfo {
    let mut hints: addrinfo = unsafe { core::mem::zeroed() };
    hints.ai_family = AF_INET;
    hints.ai_socktype = SOCK_STREAM;
    hints.ai_flags = flags;
    hints
}

fn resolve(host: *const c_char, service: &CStr, hints: &addrinfo) -> Result<*mut addrinfo, c_int> {
    let mut result = ptr::null_mut();
    match unsafe { getaddrinfo(host, service.as_ptr(), hints, &mut result) } {
        0 => Ok(result),
        error => Err(error),
    }
}

fn canonical() {
    for host in [HOST, LOCALHOST] {
        let hints = hints(AI_CANONNAME | AI_NUMERICSERV);
        let result = resolve(host.as_ptr(), PORT, &hints).unwrap();
        unsafe {
            assert_eq!(CStr::from_ptr((*result).ai_canonname), host);
            freeaddrinfo(result);
        }
    }
}

fn passive() -> sockaddr_in {
    let result = resolve(ptr::null(), PORT, &hints(AI_PASSIVE)).unwrap();
    unsafe {
        assert_eq!((*result).ai_addrlen as usize, size_of::<sockaddr_in>());
        let address = *(*result).ai_addr.cast::<sockaddr_in>();
        freeaddrinfo(result);
        assert_eq!(address.sin_addr.s_addr, 0);
        address
    }
}

struct Names {
    host: [c_char; NI_MAXHOST as usize],
    service: [c_char; NI_MAXSERV as usize],
}

fn name<T>(address: &T, len: usize, flags: c_int) -> Result<Names, c_int> {
    let mut names = Names {
        host: [-1; NI_MAXHOST as usize],
        service: [-1; NI_MAXSERV as usize],
    };
    let result = unsafe {
        getnameinfo(
            ptr::from_ref(address).cast(),
            size_of::<T>() as socklen_t,
            names.host.as_mut_ptr(),
            len as socklen_t,
            names.service.as_mut_ptr(),
            names.service.len() as socklen_t,
            flags,
        )
    };
    match result {
        0 => Ok(names),
        error => Err(error),
    }
}

fn expect<T>(address: &T, flags: c_int, host: &CStr) {
    let names = name(address, NI_MAXHOST as usize, flags).unwrap();
    unsafe {
        assert_eq!(CStr::from_ptr(names.host.as_ptr()), host);
        assert_eq!(CStr::from_ptr(names.service.as_ptr()), PORT);
    }
}

fn numeric(address: &sockaddr_in) {
    expect(address, NUMERIC, c"0.0.0.0");
}

fn reverse(mut address: sockaddr_in) {
    address.sin_addr.s_addr = u32::from_ne_bytes([127, 0, 0, 1]);
    expect(&address, NI_NAMEREQD | NI_NUMERICSERV, LOCALHOST);
}

fn scope() {
    let mut address: sockaddr_in6 = unsafe { core::mem::zeroed() };
    address.sin6_family = AF_INET6 as sa_family_t;
    address.sin6_port = 8080_u16.to_be();
    address.sin6_scope_id = 3;
    address.sin6_addr.s6_addr[..2].copy_from_slice(&[0xfe, 0x80]);
    address.sin6_addr.s6_addr[15] = 1;
    // Waffle has no interface names, so the scope stays a number.
    expect(&address, NUMERIC, c"fe80::1%3");
}

fn refusals(address: &sockaddr_in) {
    let localhost = LOCALHOST.as_ptr();
    let refused = |service, flags| resolve(localhost, service, &hints(flags)).unwrap_err();
    assert_eq!(refused(PORT, AI_NUMERICHOST), EAI_NONAME);
    assert_eq!(refused(c"no-such-service", 0), EAI_SERVICE);
    assert_eq!(refused(c"no-such-service", AI_NUMERICSERV), EAI_NONAME);
    assert_eq!(name(address, 4, NUMERIC).err(), Some(EAI_OVERFLOW));
    let mut unix = *address;
    unix.sin_family = AF_UNIX as sa_family_t;
    assert_eq!(name(&unix, 16, NUMERIC).err(), Some(EAI_FAMILY));
}

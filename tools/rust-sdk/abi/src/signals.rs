use core::hash::{Hash, Hasher};
use core::mem::MaybeUninit;
use core::ptr;
use core::sync::atomic::{AtomicI32, Ordering};
use libc::*;

unsafe extern "C" {
    fn check_disposition(handler: sighandler_t) -> c_int;
    fn check_action(sig: c_int, expected: sighandler_t) -> bool;
    fn check_invalid() -> bool;
    fn check_info(sig: c_int, handler: InfoHandler) -> bool;
    fn fill_siginfo_chld(info: *mut siginfo_t, pid: pid_t, uid: uid_t, status: c_int);
    fn ignore(sig: c_int) -> sighandler_t;
}

static OBSERVED: AtomicI32 = AtomicI32::new(0);

pub extern "C" fn handler(sig: c_int) {
    OBSERVED.store(sig, Ordering::Relaxed);
}

pub unsafe extern "C" fn with_info(sig: c_int, info: *mut siginfo_t, context: *mut c_void) {
    if !info.is_null() && unsafe { (*info).si_signo } == sig && context.is_null() {
        OBSERVED.store(sig, Ordering::Relaxed);
    }
    unsafe { *__errno_location() = EIO }
}

fn disposition(handler: sighandler_t) -> c_int {
    match handler {
        SIG_DFL => 0,
        SIG_IGN => 1,
        SIG_ERR => -1,
        _ => 2,
    }
}

pub type InfoHandler = unsafe extern "C" fn(c_int, *mut siginfo_t, *mut c_void);

pub fn round_trip(first: sighandler_t, info: InfoHandler) {
    const FIRST_CALLABLE: sighandler_t = 1;
    assert_eq!(disposition(FIRST_CALLABLE), 2);
    for value in [SIG_DFL, SIG_IGN, SIG_ERR, FIRST_CALLABLE, first] {
        assert_eq!(disposition(value), unsafe { check_disposition(value) });
    }
    unsafe {
        let old = signal(SIGUSR1, first);
        assert_ne!(old, SIG_ERR);
        assert!(check_action(SIGUSR1, first));
        assert_eq!(raise(SIGUSR1), 0);
        assert_eq!(OBSERVED.load(Ordering::Relaxed), SIGUSR1);
        assert_eq!(ignore(SIGUSR1), first);
        assert!(check_action(SIGUSR1, SIG_IGN));
        assert_eq!(signal(SIGUSR1, old), SIG_IGN);
        assert!(check_action(SIGUSR1, old));
        *__errno_location() = EBUSY;
        assert_eq!(signal(0, SIG_DFL), SIG_ERR);
        assert_eq!(*__errno_location(), EINVAL);
        assert!(check_invalid());
    }
    info_action(info);
    masks();
    equality(first);
    check_siginfo_accessors();
}

struct Sum(u64);

impl Hasher for Sum {
    fn finish(&self) -> u64 {
        self.0
    }

    fn write(&mut self, bytes: &[u8]) {
        for byte in bytes {
            self.0 = self.0.wrapping_mul(31).wrapping_add(u64::from(*byte));
        }
    }
}

pub fn hash(value: &impl Hash) -> u64 {
    let mut sum = Sum(0);
    value.hash(&mut sum);
    sum.finish()
}

/// Let libc set a mask in memory that held other bytes. It writes only the signal bits.
fn mask_over(byte: u8, set: unsafe extern "C" fn(*mut sigset_t) -> c_int) -> sigset_t {
    let mut mask = MaybeUninit::<sigset_t>::uninit();
    unsafe {
        mask.as_mut_ptr().write_bytes(byte, 1);
        assert_eq!(set(mask.as_mut_ptr()), 0);
        mask.assume_init()
    }
}

fn masks() {
    for set in [sigemptyset, sigfillset] {
        let [clean, used] = [0, 0xff].map(|byte| mask_over(byte, set));
        assert_eq!(clean, used);
        assert_eq!(hash(&clean), hash(&used));
    }
    assert_ne!(mask_over(0, sigemptyset), mask_over(0, sigfillset));
}

unsafe extern "C" fn restorer() {}

fn equality(handler: sighandler_t) {
    let mut base: sigaction = unsafe { core::mem::zeroed() };
    base.sa_sigaction = handler;
    // Programs leave the restorer unset, so it takes no part.
    let mut same = base;
    same.sa_restorer = Some(restorer);
    assert_eq!(base, same);
    assert_eq!(hash(&base), hash(&same));

    let mut others = [base; 3];
    others[0].sa_sigaction = SIG_IGN;
    others[1].sa_flags = SA_RESTART;
    assert_eq!(unsafe { sigaddset(&mut others[2].sa_mask, SIGUSR1) }, 0);
    for other in others {
        assert_ne!(base, other);
        assert_ne!(hash(&base), hash(&other));
    }
}

fn check_siginfo_accessors() {
    unsafe {
        let mut info: siginfo_t = core::mem::zeroed();
        fill_siginfo_chld(&mut info, 0x1234_5678, 0x2345_6789, 0x3456_789a);
        assert_eq!(info.si_signo, SIGCHLD);
        assert_eq!(info.si_code, CLD_EXITED);
        assert_eq!(info.si_pid(), 0x1234_5678);
        assert_eq!(info.si_uid(), 0x2345_6789);
        assert_eq!(info.si_status(), 0x3456_789a);
        // The value and the status share one slot.
        assert_eq!(info.si_value().sival_ptr as usize, 0x3456_789a);
    }
}

fn info_action(with_info: InfoHandler) {
    unsafe {
        let mut action: sigaction = core::mem::zeroed();
        let mut old = core::mem::zeroed();
        action.sa_sigaction = with_info as *const () as sighandler_t;
        action.sa_flags = SA_SIGINFO | SA_RESTART;
        assert_eq!(sigemptyset(&mut action.sa_mask), 0);
        assert_eq!(sigaddset(&mut action.sa_mask, SIGUSR1), 0);
        assert_eq!(sigaction(SIGUSR2, &action, &mut old), 0);
        assert!(check_info(SIGUSR2, with_info));
        assert_eq!(OBSERVED.load(Ordering::Relaxed), SIGUSR2);
        assert_eq!(sigaction(SIGUSR2, &old, ptr::null_mut()), 0);
    }
}

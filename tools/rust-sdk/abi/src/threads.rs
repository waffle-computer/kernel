use core::mem::MaybeUninit;
use core::ptr;
use libc::*;

unsafe extern "C" {
    fn check_attributes(attr: *const pthread_attr_t, expected: size_t) -> bool;
}

pub extern "C" fn entry(arg: *mut c_void) -> *mut c_void {
    arg
}

pub fn creation(entry: extern "C" fn(*mut c_void) -> *mut c_void) {
    const STACK: size_t = 1024 * 1024;
    unsafe {
        let mut attr = MaybeUninit::uninit();
        let attr = attr.as_mut_ptr();
        assert_eq!(pthread_attr_init(attr), 0);
        assert_eq!(pthread_attr_setstacksize(attr, STACK), 0);
        assert!(check_attributes(attr, STACK));
        let mut thread = MaybeUninit::uninit();
        let mut value = 0u8;
        let argument = (&raw mut value).cast();
        *__errno_location() = EBUSY;
        let result = pthread_create(thread.as_mut_ptr(), attr, entry, argument);
        assert_eq!(pthread_attr_destroy(attr), 0);
        if cfg!(target_feature = "atomics") {
            assert_eq!(result, 0);
            let mut returned = ptr::null_mut();
            assert_eq!(pthread_join(thread.assume_init(), &mut returned), 0);
            assert_eq!(returned, argument);
            return;
        }
        assert_eq!(result, ENOTSUP);
        assert_eq!(*__errno_location(), EBUSY);
    }
}

pub fn semaphore() {
    let mut storage = MaybeUninit::uninit();
    let sem = storage.as_mut_ptr();
    let mut value = -1;
    let epoch = timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    unsafe {
        assert_eq!(sem_init(sem, 0, 0), 0);
        assert_eq!(sem_trywait(sem), -1);
        assert_eq!(*__errno_location(), EAGAIN);
        assert_eq!(sem_post(sem), 0);
        assert_eq!(sem_getvalue(sem, &mut value), 0);
        assert_eq!(value, 1);
        assert_eq!(sem_wait(sem), 0);
        assert_eq!(sem_post(sem), 0);
        // A token is already available, even with an expired absolute deadline.
        assert_eq!(sem_timedwait(sem, &epoch), 0);
        assert_eq!(sem_getvalue(sem, &mut value), 0);
        assert_eq!(value, 0);
        assert_eq!(sem_destroy(sem), 0);
    }
}

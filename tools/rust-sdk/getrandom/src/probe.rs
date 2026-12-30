use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering::Relaxed};

static CALLS: AtomicUsize = AtomicUsize::new(0);
static OVERSIZE: AtomicBool = AtomicBool::new(false);

unsafe extern "C" {
    fn __real_getentropy(buf: *mut u8, len: usize) -> i32;
}

#[unsafe(no_mangle)]
unsafe extern "C" fn __wrap_getentropy(buf: *mut u8, len: usize) -> i32 {
    if OVERSIZE.swap(false, Relaxed) {
        // Ask libc for more than GETENTROPY_MAX to exercise its real errno path.
        let mut large = [0; 257];
        return unsafe { __real_getentropy(large.as_mut_ptr(), large.len()) };
    }
    CALLS.fetch_add(1, Relaxed);
    unsafe { __real_getentropy(buf, len) }
}

pub fn calls() -> usize {
    CALLS.load(Relaxed)
}

pub fn verify(fill: crate::Fill, before: usize) {
    assert_eq!(calls() - before, 2);
    OVERSIZE.store(true, Relaxed);
    assert_eq!(fill(&mut [0]), Err(Some(libc::EIO)));
}

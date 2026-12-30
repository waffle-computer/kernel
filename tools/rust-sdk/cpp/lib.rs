use std::ffi::{CStr, c_char, c_void};

unsafe extern "C" {
    fn make_text(count: usize) -> *mut c_void;
    fn read_text(text: *const c_void) -> *const c_char;
    fn free_text(text: *mut c_void);
    #[cfg(target_os = "waffle")]
    fn check_clocks() -> i32;
}

pub fn check(count: usize) -> usize {
    unsafe {
        #[cfg(target_os = "waffle")]
        assert_eq!(check_clocks(), 1);
        let text = make_text(count);
        let bytes = CStr::from_ptr(read_text(text)).to_bytes();
        assert_eq!(bytes, vec![b'x'; count]);
        free_text(text);
    }
    count
}

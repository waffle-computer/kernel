use core::ffi::CStr;
use core::ptr;
use libc::*;

// These names must be usable for type checking without a relocation on waffle-v0.4.17.
const _: unsafe extern "C" fn(c_int, *mut gid_t) -> c_int = getgroups;
const _: unsafe extern "C" fn() -> *mut c_char = getlogin;
const _: unsafe extern "C" fn(*mut c_char, size_t) -> c_int = getlogin_r;

const USER: &CStr = c"user";

pub fn round_trip() {
    unsafe {
        let uid = getuid();
        let gid = getgid();
        assert_eq!(
            CStr::from_ptr(getpwuid(uid).as_ref().unwrap().pw_name),
            USER
        );
        assert_eq!(getpwnam(USER.as_ptr()).as_ref().unwrap().pw_uid, uid);
        assert_eq!(
            CStr::from_ptr(getgrgid(gid).as_ref().unwrap().gr_name),
            USER
        );
        assert_eq!(getgrnam(USER.as_ptr()).as_ref().unwrap().gr_gid, gid);
        passwd_lookup(uid, gid);
        group_lookup(gid);
        membership(gid);
    }
}

fn passwd_lookup(uid: uid_t, gid: gid_t) {
    let mut buf = [0; 256];
    let mut result = ptr::null_mut();
    unsafe {
        let mut pw = core::mem::zeroed();
        let entry = &raw mut pw;
        let name = USER.as_ptr();
        assert_eq!(
            getpwnam_r(name, entry, buf.as_mut_ptr(), 1, &mut result),
            ERANGE
        );
        assert!(result.is_null());
        assert_eq!(
            getpwnam_r(name, entry, buf.as_mut_ptr(), buf.len(), &mut result),
            0
        );
        assert_eq!(result, entry);
        assert_eq!(pw.pw_uid, uid);
        assert_eq!(pw.pw_gid, gid);
        assert_eq!(CStr::from_ptr(pw.pw_name), USER);
    }
}

fn group_lookup(gid: gid_t) {
    let mut buf = [0; 256];
    let mut result = ptr::null_mut();
    unsafe {
        let mut group = core::mem::zeroed();
        let entry = &raw mut group;
        assert_eq!(
            getgrgid_r(gid, entry, buf.as_mut_ptr(), buf.len(), &mut result),
            0
        );
        assert_eq!(result, entry);
        assert_eq!(CStr::from_ptr(group.gr_name), USER);
        assert!((*group.gr_mem).is_null());
        let name = USER.as_ptr();
        assert_eq!(
            getgrnam_r(name, entry, buf.as_mut_ptr(), 1, &mut result),
            ERANGE
        );
        assert!(result.is_null());
        assert_eq!(
            getgrnam_r(name, entry, buf.as_mut_ptr(), buf.len(), &mut result),
            0
        );
        assert_eq!(result, entry);
        assert_eq!(group.gr_gid, gid);
    }
}

fn membership(gid: gid_t) {
    let name = USER.as_ptr();
    let mut count = 0;
    let mut group = 0;
    unsafe {
        assert_eq!(getgrouplist(name, gid, ptr::null_mut(), &mut count), -1);
        assert_eq!(count, 1);
        assert_eq!(getgrouplist(name, gid, &mut group, &mut count), 1);
        assert_eq!(group, gid);
        assert_eq!(setgroups(1, &group), -1);
        assert_eq!(*__errno_location(), EPERM);
        assert_eq!(initgroups(name, gid), -1);
        assert_eq!(*__errno_location(), EPERM);
    }
}

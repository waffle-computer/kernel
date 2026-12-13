use core::ffi::CStr;
use core::ptr;
use libc::*;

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
        supplementary_groups();
        login();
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
        *__errno_location() = EBUSY;
        assert_eq!(setgroups(1, &group), -1);
        assert_eq!(*__errno_location(), EPERM);
        *__errno_location() = EBUSY;
        assert_eq!(initgroups(name, gid), -1);
        assert_eq!(*__errno_location(), EPERM);
    }
}

fn supplementary_groups() {
    unsafe {
        assert_eq!(getgroups(0, ptr::null_mut()), 1);
        let mut group = 0;
        *__errno_location() = EBUSY;
        assert_eq!(getgroups(-1, &mut group), -1);
        assert_eq!(*__errno_location(), EINVAL);
        for size in [1, 4] {
            let mut groups = [0; 4];
            assert_eq!(getgroups(size, groups.as_mut_ptr()), 1);
            assert_eq!(groups[0], 1000);
        }
    }
}

fn login() {
    unsafe {
        let name = getlogin();
        assert!(!name.is_null());
        assert_eq!(CStr::from_ptr(name), USER);
        assert_eq!(getlogin_r(ptr::null_mut(), 0), ERANGE);
        let mut buf = [0xff_u8; 5];
        assert_eq!(getlogin_r(buf.as_mut_ptr().cast(), 4), ERANGE);
        buf.fill(0xff);
        assert_eq!(getlogin_r(buf.as_mut_ptr().cast(), buf.len()), 0);
        assert_eq!(&buf, USER.to_bytes_with_nul());
    }
}

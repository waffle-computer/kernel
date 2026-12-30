use libsqlite3_sys as sql;
use std::ffi::CStr;
use std::path::Path;
use std::ptr::null_mut;

fn open() -> *mut sql::sqlite3 {
    let mut db = null_mut();
    let flags = sql::SQLITE_OPEN_READWRITE | sql::SQLITE_OPEN_CREATE;
    let rc = unsafe { sql::sqlite3_open_v2(c"test.db".as_ptr(), &mut db, flags, c"unix".as_ptr()) };
    assert_eq!(rc, sql::SQLITE_OK);
    db
}

unsafe fn exec(db: *mut sql::sqlite3, statement: &CStr) {
    let rc = unsafe { sql::sqlite3_exec(db, statement.as_ptr(), None, null_mut(), null_mut()) };
    assert_eq!(rc, sql::SQLITE_OK, "{statement:?}: {:?}", unsafe {
        CStr::from_ptr(sql::sqlite3_errmsg(db))
    });
}

pub fn rollback() {
    let journal = Path::new("test.db-journal");
    // All connection and statement pointers stay live until the matching close or finalize.
    unsafe {
        let db = open();
        exec(
            db,
            c"PRAGMA journal_mode=DELETE; CREATE TABLE t(n); INSERT INTO t VALUES(7)",
        );
        exec(db, c"BEGIN IMMEDIATE; UPDATE t SET n=9");
        assert!(journal.exists());
        exec(db, c"ROLLBACK");
        assert!(!journal.exists());
        assert_eq!(sql::sqlite3_close(db), sql::SQLITE_OK);

        let db = open();
        let mut query = null_mut();
        let rc =
            sql::sqlite3_prepare_v2(db, c"SELECT n FROM t".as_ptr(), -1, &mut query, null_mut());
        assert_eq!(rc, sql::SQLITE_OK);
        assert_eq!(sql::sqlite3_step(query), sql::SQLITE_ROW);
        assert_eq!(sql::sqlite3_column_int(query, 0), 7);
        assert_eq!(sql::sqlite3_step(query), sql::SQLITE_DONE);
        assert_eq!(sql::sqlite3_finalize(query), sql::SQLITE_OK);
        assert_eq!(sql::sqlite3_close(db), sql::SQLITE_OK);
    }
}

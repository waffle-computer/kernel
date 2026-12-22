// Make the device fail for one file. Preloaded into a browser: gcc -shared -fPIC -O2 -o fault.so fault.c
// All its processes map the file $FAULT_FILE before their sandbox starts, and `faults.ts` writes there what should fail.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdlib.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/uio.h>
#include <unistd.h>

enum { WRITE, READ, TRUNCATE, FLUSH, OPS };
struct faults {
  int64_t inode;      // the file, or 0
  int64_t which;      // one bit for each of the operations above
  int64_t error;      // the errno
  int64_t left;       // how many calls still fail
  int64_t seen[OPS];  // calls on this file since the script last set this to 0
  int64_t failed[OPS];
};
static struct faults *faults;

__attribute__((constructor)) static void map(void) {
  const char *path = getenv("FAULT_FILE");
  int fd = path ? (int)syscall(SYS_openat, AT_FDCWD, path, O_RDWR | O_CLOEXEC, 0) : -1;
  if (fd < 0) return;
  void *at = mmap(NULL, sizeof *faults, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
  if (at != MAP_FAILED) faults = at;
  syscall(SYS_close, fd);
}
static int fails(int fd, int op) {
  if (!faults || !faults->inode) return 0;
  int before = errno;
  struct stat st;
  int is_other = syscall(SYS_fstat, fd, &st) || (int64_t)st.st_ino != faults->inode;
  errno = before;
  if (is_other) return 0;
  __atomic_add_fetch(&faults->seen[op], 1, __ATOMIC_SEQ_CST);
  if (!(faults->which >> op & 1) || __atomic_sub_fetch(&faults->left, 1, __ATOMIC_SEQ_CST) < 0) return 0;
  __atomic_add_fetch(&faults->failed[op], 1, __ATOMIC_SEQ_CST);
  errno = (int)faults->error;
  return 1;
}

ssize_t write(int fd, const void *from, size_t n) { return fails(fd, WRITE) ? -1 : syscall(SYS_write, fd, from, n); }
ssize_t writev(int fd, const struct iovec *v, int n) { return fails(fd, WRITE) ? -1 : syscall(SYS_writev, fd, v, n); }
ssize_t pwrite(int fd, const void *from, size_t n, off_t at) { return fails(fd, WRITE) ? -1 : syscall(SYS_pwrite64, fd, from, n, at); }
ssize_t pwrite64(int fd, const void *from, size_t n, off64_t at) { return pwrite(fd, from, n, at); }
ssize_t read(int fd, void *to, size_t n) { return fails(fd, READ) ? -1 : syscall(SYS_read, fd, to, n); }
ssize_t readv(int fd, const struct iovec *v, int n) { return fails(fd, READ) ? -1 : syscall(SYS_readv, fd, v, n); }
ssize_t pread(int fd, void *to, size_t n, off_t at) { return fails(fd, READ) ? -1 : syscall(SYS_pread64, fd, to, n, at); }
ssize_t pread64(int fd, void *to, size_t n, off64_t at) { return pread(fd, to, n, at); }
int ftruncate(int fd, off_t size) { return fails(fd, TRUNCATE) ? -1 : syscall(SYS_ftruncate, fd, size); }
int ftruncate64(int fd, off64_t size) { return ftruncate(fd, size); }
int fsync(int fd) { return fails(fd, FLUSH) ? -1 : syscall(SYS_fsync, fd); }
int fdatasync(int fd) { return fails(fd, FLUSH) ? -1 : syscall(SYS_fdatasync, fd); }

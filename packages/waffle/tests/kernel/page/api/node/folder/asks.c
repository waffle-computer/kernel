/* Makes the calls that its arguments name, one after the other, and prints what each of them answers. Paths begin at the working
 * directory, or after `at` at the open file with that number. Calls on an open file use the last one, or the one that `use` names.
 * `mode` and `size` say what later calls give a file. */
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/epoll.h>
#include <sys/file.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <sys/wait.h>
#include <unistd.h>
#include <wasi/api.h>

#define SHOWN 4096
static int at = AT_FDCWD;
static int fd = -1;
static DIR *listed;
/* -1 for what each call usually gives. */
static int mode = -1;
static off_t size;
static long told;
/* What a call says beside its number. */
static char text[SHOWN];

static int flags_of(const char *letters) {
  static const struct {
    char letter;
    int flag;
  } flags[] = {{'w', O_WRONLY},   {'b', O_RDWR},   {'d', O_DIRECTORY}, {'p', O_PATH},     {'n', O_NOFOLLOW},
               {'c', O_CREAT},    {'x', O_EXCL},   {'t', O_TRUNC},     {'a', O_APPEND},   {'q', O_NONBLOCK},
               {'e', O_CLOEXEC}};
  /* In this C library a file that is only read has a flag too. */
  int all = strpbrk(letters, "wbp") ? 0 : O_RDONLY;
  for (; *letters; letters++)
    for (size_t i = 0; i < sizeof flags / sizeof *flags; i++)
      if (flags[i].letter == *letters) all |= flags[i].flag;
  return all;
}
static long shown(ssize_t length) {
  if (length >= 0) text[length] = 0;
  return length < 0 ? -1 : 0;
}
static char type_of(mode_t mode) {
  if (S_ISREG(mode)) return 'f';
  if (S_ISDIR(mode)) return 'd';
  if (S_ISLNK(mode)) return 'l';
  if (S_ISFIFO(mode)) return 'p';
  if (S_ISSOCK(mode)) return 's';
  return S_ISCHR(mode) ? 'c' : '?';
}
static long described(int answer, const struct stat *seen) {
  if (answer < 0) return -1;
  snprintf(text, sizeof text, "%c %o %u:%u links %lu size %lld changed %lld.%09ld", type_of(seen->st_mode),
           (unsigned)(seen->st_mode & 07777), seen->st_uid, seen->st_gid, (unsigned long)seen->st_nlink, (long long)seen->st_size,
           (long long)seen->st_mtim.tv_sec, seen->st_mtim.tv_nsec);
  return 0;
}

static mode_t mode_or(mode_t usual) { return mode < 0 ? usual : (mode_t)mode; }
static long do_mode(char **a) { return mode = (int)strtol(a[0], NULL, 8); }
static long do_umask(char **a) { return (long)umask((mode_t)strtol(a[0], NULL, 8)); }
static long do_size(char **a) { return (long)(size = atoll(a[0])); }

static long do_open(char **a) {
  int opened = openat(at, a[0], flags_of(a[1]), mode_or(0644));
  if (opened >= 0) fd = opened;
  return opened;
}
static long do_use(char **a) { return fd = atoi(a[0]); }
static long do_at(char **a) { return at = atoi(a[0]); }
static long do_close(char **a) { return close(atoi(a[0])); }
/* How it is open, with the letters of `open`, and `r` for reading. */
static long do_flags(char **a) {
  (void)a;
  int flags = fcntl(fd, F_GETFL);
  if (flags < 0) return -1;
  int access = flags & O_ACCMODE;
  snprintf(text, sizeof text, "%c%s%s", access == O_RDWR ? 'b' : access == O_WRONLY ? 'w' : 'r', flags & O_NONBLOCK ? "q" : "",
           flags & O_APPEND ? "a" : "");
  return 0;
}
/* Whether later writes go to the end, `a`, or not. */
static long do_append(char **a) { return fcntl(fd, F_SETFL, (fcntl(fd, F_GETFL) & ~O_APPEND) | (*a[0] == 'a' ? O_APPEND : 0)); }
static long do_dup(char **a) { return dup(atoi(a[0])); }
static long do_read(char **a) { return shown(read(fd, text, (size_t)atoi(a[0]))); }
static long do_pread(char **a) { return shown(pread(fd, text, (size_t)atoi(a[0]), atoll(a[1]))); }
static long do_write(char **a) { return write(fd, a[0], strlen(a[0])); }
static long do_pwrite(char **a) { return pwrite(fd, a[0], strlen(a[0]), atoll(a[1])); }
static long do_seek(char **a) { return (long)lseek(fd, atoll(a[0]), *a[1] == 's' ? SEEK_SET : *a[1] == 'c' ? SEEK_CUR : SEEK_END); }
static long do_map(char **a) {
  size_t length = (size_t)atoi(a[0]);
  void *map = mmap(NULL, length, PROT_READ, MAP_PRIVATE, fd, 0);
  if (map == MAP_FAILED) return -1;
  memcpy(text, map, length);
  munmap(map, length);
  return shown((ssize_t)length);
}
/* 1 when it can be read, plus 2 when it can be written. */
static long do_poll(char **a) {
  (void)a;
  struct pollfd asked = {.fd = fd, .events = POLLIN | POLLOUT};
  if (poll(&asked, 1, 0) < 0) return -1;
  return ((asked.revents & POLLIN) != 0) + 2 * ((asked.revents & POLLOUT) != 0);
}
/* Whether `epoll` can tell of it. */
static long do_epoll(char **a) {
  (void)a;
  int epoll = epoll_create1(0);
  struct epoll_event asked = {.events = EPOLLIN};
  int answer = epoll_ctl(epoll, EPOLL_CTL_ADD, fd, &asked), error = errno;
  close(epoll);
  return errno = error, answer;
}
static long do_stat(char **a) {
  struct stat seen;
  return described(fstatat(at, a[0], &seen, 0), &seen);
}
static long do_lstat(char **a) {
  struct stat seen;
  return described(fstatat(at, a[0], &seen, AT_SYMLINK_NOFOLLOW), &seen);
}
static long do_fstat(char **a) {
  (void)a;
  struct stat seen;
  return described(fstat(fd, &seen), &seen);
}
/* Whether two paths are one file, and whether they are on one disk. */
static long do_same(char **a) {
  struct stat one, other;
  if (fstatat(at, a[0], &one, 0) || fstatat(at, a[1], &other, 0)) return -1;
  snprintf(text, sizeof text, "%s, %s disk", one.st_ino == other.st_ino ? "same" : "another", one.st_dev == other.st_dev ? "same" : "another");
  return 0;
}
static long do_room(char **a) {
  struct statvfs room;
  if (statvfs(a[0], &room)) return -1;
  int is_right = room.f_blocks > 0 && room.f_bavail <= room.f_bfree && room.f_bfree <= room.f_blocks;
  snprintf(text, sizeof text, "%s, forbids %lu", is_right ? "right" : "wrong", room.f_flag & (ST_RDONLY | ST_NOEXEC));
  return 0;
}
static long do_access(char **a) {
  int mode = (strchr(a[1], 'r') ? R_OK : 0) | (strchr(a[1], 'w') ? W_OK : 0) | (strchr(a[1], 'x') ? X_OK : 0);
  return faccessat(at, a[0], mode, 0);
}
static long do_readlink(char **a) { return shown(readlinkat(at, a[0], text, sizeof text - 1)); }
static long do_chdir(char **a) { return chdir(a[0]); }
static long do_fchdir(char **a) {
  (void)a;
  return fchdir(fd);
}
static long do_cwd(char **a) {
  (void)a;
  return getcwd(text, sizeof text) ? 0 : -1;
}
static long do_mkdir(char **a) { return mkdirat(at, a[0], mode_or(0755)); }
static long do_mkfifo(char **a) { return mkfifoat(at, a[0], mode_or(0644)); }
static long do_rmdir(char **a) { return unlinkat(at, a[0], AT_REMOVEDIR); }
static long do_unlink(char **a) { return unlinkat(at, a[0], 0); }
static long do_symlink(char **a) { return symlinkat(a[0], at, a[1]); }
static long do_link(char **a) { return linkat(at, a[0], at, a[1], 0); }
static long do_rename(char **a) { return renameat(at, a[0], at, a[1]); }
static long do_chmod(char **a) { return fchmodat(at, a[0], mode_or(0600), 0); }
/* Of a link itself. */
static long do_lchmod(char **a) { return fchmodat(at, a[0], mode_or(0600), AT_SYMLINK_NOFOLLOW); }
static long do_fchmod(char **a) {
  (void)a;
  return fchmod(fd, mode_or(0600));
}
static long do_truncate(char **a) { return truncate(a[0], size); }
static long do_ftruncate(char **a) {
  (void)a;
  return ftruncate(fd, size);
}
/* The same without the checks of the C library, as any program can make it. */
static long do_rawsize(char **a) {
  (void)a;
  errno = __wasi_fd_filestat_set_size(fd, (__wasi_filesize_t)size);
  return errno ? -1 : 0;
}
static long do_times(char **a) { return utimensat(at, a[0], NULL, 0); }
/* The date of the contents, in seconds and nanoseconds. The other date stays. A link is not followed. */
static long do_date(char **a) {
  struct timespec times[2] = {{.tv_nsec = UTIME_OMIT}, {.tv_sec = atoll(a[1]), .tv_nsec = atol(a[2])}};
  return utimensat(at, a[0], times, AT_SYMLINK_NOFOLLOW);
}
/* `s`, `x` or `u`. Nobody waits. */
static long do_flock(char **a) { return flock(fd, (*a[0] == 's' ? LOCK_SH : *a[0] == 'x' ? LOCK_EX : LOCK_UN) | LOCK_NB); }
static struct flock range_of(char **a) {
  struct flock range = {.l_type = *a[0] == 'r' ? F_RDLCK : *a[0] == 'w' ? F_WRLCK : F_UNLCK, .l_start = atoll(a[2]), .l_len = atoll(a[3])};
  range.l_whence = *a[1] == 's' ? SEEK_SET : *a[1] == 'c' ? SEEK_CUR : SEEK_END;
  return range;
}
/* `r`, `w` or `u`, from where the place is counted, the place and a length. */
static long do_lock(char **a) {
  struct flock range = range_of(a);
  return fcntl(fd, F_SETLK, &range);
}
/* The lock that is in the way of such a one. */
static long do_locked(char **a) {
  struct flock range = range_of(a);
  if (fcntl(fd, F_GETLK, &range)) return -1;
  if (range.l_type == F_UNLCK) return snprintf(text, sizeof text, "free"), 0;
  snprintf(text, sizeof text, "%s %lld %lld", range.l_type == F_RDLCK ? "read" : "write", (long long)range.l_start, (long long)range.l_len);
  return 0;
}
static long do_futimes(char **a) {
  (void)a;
  return futimens(fd, NULL);
}
static long do_fsync(char **a) {
  (void)a;
  return fsync(fd);
}
/* Begins to list a directory that is open, from the start. */
static long do_dir(char **a) {
  (void)a;
  listed = fdopendir(dup(fd));
  if (!listed) return -1;
  rewinddir(listed);
  return 0;
}
/* So many of the next names. Bytes that are no letters are shown as numbers. */
static long do_names(char **a) {
  size_t used = 0;
  if (!listed) return errno = EBADF, -1;
  for (int left = atoi(a[0]); left > 0; left--) {
    errno = 0;
    struct dirent *next = readdir(listed);
    if (!next && errno) return -1;
    if (!next) break;
    for (const unsigned char *c = (const unsigned char *)next->d_name; *c; c++)
      used += (size_t)snprintf(text + used, sizeof text - used, *c < 128 ? "%c" : "<%x>", *c);
    used += (size_t)snprintf(text + used, sizeof text - used, "%s", next->d_type == DT_DIR ? "/ " : " ");
  }
  return 0;
}
/* Reads so many names and says nothing of them. */
static long do_skip(char **a) {
  int left = atoi(a[0]);
  while (left > 0 && readdir(listed)) left--;
  return left;
}
/* Notes the place in the listing, and goes on there later. */
static long do_tell(char **a) {
  (void)a;
  told = telldir(listed);
  return told < 0;
}
static long do_back(char **a) {
  (void)a;
  seekdir(listed, told);
  return 0;
}
/* How many names are left, and a sum of them that says whether each has come once. */
static long do_count(char **a) {
  (void)a;
  long count = 0, sum = 0;
  for (struct dirent *next = readdir(listed); next; next = readdir(listed)) {
    count++;
    if (*next->d_name == 'n') sum += atol(next->d_name + 1);
  }
  snprintf(text, sizeof text, "%ld names, %ld", count, sum);
  return 0;
}
/* The rest is done by a child, and then by this process too. */
static long do_fork(char **a) {
  (void)a;
  fflush(stdout);
  pid_t child = fork();
  if (child > 0) waitpid(child, NULL, 0);
  snprintf(text, sizeof text, child == 0 ? "child" : "parent");
  return child < 0 ? -1 : 0;
}
/* The rest is done by this program anew. */
static long do_exec(char **a) {
  fflush(stdout);
  return execv("/usr/bin/asks", a - 1);
}
/* Tells whoever has started this program that it is so far, and waits for a line. */
static long do_wait(char **a) {
  (void)a;
  char line[8];
  puts("ready");
  fflush(stdout);
  return read(STDIN_FILENO, line, sizeof line);
}

static const struct {
  const char *name;
  int given;
  long (*make)(char **given);
} calls[] = {
    {"open", 2, do_open},         {"use", 1, do_use},         {"at", 1, do_at},           {"close", 1, do_close},
    {"dup", 1, do_dup},           {"read", 1, do_read},       {"pread", 2, do_pread},     {"write", 1, do_write},
    {"pwrite", 2, do_pwrite},     {"seek", 2, do_seek},       {"map", 1, do_map},         {"poll", 0, do_poll},
    {"stat", 1, do_stat},         {"lstat", 1, do_lstat},     {"fstat", 0, do_fstat},     {"same", 2, do_same},
    {"room", 1, do_room},         {"access", 2, do_access},   {"readlink", 1, do_readlink}, {"chdir", 1, do_chdir},
    {"fchdir", 0, do_fchdir},     {"cwd", 0, do_cwd},         {"mkdir", 1, do_mkdir},     {"mkfifo", 1, do_mkfifo},
    {"rmdir", 1, do_rmdir},       {"unlink", 1, do_unlink},   {"symlink", 2, do_symlink}, {"link", 2, do_link},
    {"rename", 2, do_rename},     {"chmod", 1, do_chmod},     {"truncate", 1, do_truncate}, {"ftruncate", 0, do_ftruncate},
    {"times", 1, do_times},       {"futimes", 0, do_futimes}, {"fsync", 0, do_fsync},     {"dir", 0, do_dir},
    {"names", 1, do_names},       {"count", 0, do_count},     {"fork", 0, do_fork},       {"wait", 0, do_wait},
    {"exec", 0, do_exec},         {"flags", 0, do_flags},     {"mode", 1, do_mode},       {"umask", 1, do_umask},
    {"size", 1, do_size},         {"rawsize", 0, do_rawsize}, {"append", 1, do_append},   {"lchmod", 1, do_lchmod},   {"fchmod", 0, do_fchmod},
    {"date", 3, do_date},         {"flock", 1, do_flock},     {"lock", 4, do_lock},       {"locked", 4, do_locked},
    {"epoll", 0, do_epoll},     {"skip", 1, do_skip},         {"tell", 0, do_tell},         {"back", 0, do_back},
};

int main(int count, char **given) {
  for (int next = 1; next < count;) {
    const char *name = given[next++];
    size_t call = 0;
    while (call < sizeof calls / sizeof *calls && strcmp(calls[call].name, name)) call++;
    if (call == sizeof calls / sizeof *calls || next + calls[call].given > count) return printf("no call %s\n", name), 2;
    text[0] = 0;
    errno = 0;
    long answer = calls[call].make(given + next);
    if (answer < 0 && errno) printf("%s: %s\n", name, strerror(errno));
    else if (text[0]) printf("%s: %s\n", name, text);
    else printf("%s: %ld\n", name, answer);
    next += calls[call].given;
  }
  return 0;
}

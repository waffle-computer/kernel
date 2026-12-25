/* `access` and `open`: the answers for each mode, kind and place. */
#define _GNU_SOURCE 1
#include "files.h"
#include <sys/eventfd.h>
#include <sys/socket.h>

static void arguments(void) {
  MUST(mkdir("dir", 0755) == 0);
  put("dir/file", "x");
  int file = open("dir/file", O_RDONLY), closed = dup(file);
  MUST(file >= 0 && close(closed) == 0);
  TRY(faccessat(closed, "file", F_OK, 0));
  TRY(faccessat(file, "file", F_OK, 0));
  TRY(faccessat(closed, "/work/dir/file", F_OK, 0));
  TRY(access("dir/file", 8));
  TRY(access("dir/file", -1));
  TRY(faccessat(AT_FDCWD, "dir/file", F_OK, 2));
  TRY(access("missing", F_OK));
  TRY(access("missing/file", F_OK));
  TRY(access("", F_OK));
  TRY(access("dir/file/", F_OK));
  TRY(access("dir/file/more", F_OK));
}
static void modes(void) {
  static const struct {
    const char *name;
    mode_t mode;
  } files[] = {{"zero", 0}, {"rw", 0644}, {"exec", 0755}, {"group", 0070}, {"write", 0200}};
  for (int at = 0; at < 5; at++) {
    const char *name = files[at].name;
    put(name, "x");
    MUST(chmod(name, files[at].mode) == 0);
    printf("%s:%s%s%s%s\n", name, access(name, F_OK) ? "" : " there", access(name, R_OK) ? "" : " read",
           access(name, W_OK) ? "" : " write", access(name, X_OK) ? "" : " run");
  }
  TRY(access("rw", R_OK | W_OK));
  TRY(access("rw", R_OK | X_OK));
  MUST(mkdir("dir", 0755) == 0);
  TRY(access("dir", R_OK | W_OK | X_OK));
  MUST(chmod("dir", 0600) == 0);
  TRY(access("dir", X_OK));
  TRY(access("dir", R_OK | W_OK));
}
/* Nothing below a folder that can't be searched, not even by way of `..`. */
static void search(void) {
  MUST(mkdir("dir", 0755) == 0 && mkdir("other", 0755) == 0 && symlink("dir/file", "link") == 0);
  put("dir/file", "x");
  MUST(chmod("dir", 0600) == 0);
  TRY(access("dir/file", F_OK));
  TRY(access("dir/missing", F_OK));
  TRY(access("dir/../other", F_OK));
  TRY(access("link", F_OK));
  TRY(access("dir", R_OK | W_OK));
  stats("dir/file");
  stats("dir");
  stats("dir/..");
  OPEN("dir/file", O_RDONLY);
  TRY(rename("dir/file", "moved"));
  TRY(unlink("dir/file"));
  TRY(chdir("dir"));
  TRY(chmod("dir", 0100));
  TRY(access("dir/file", R_OK));
  show("dir/file");
  OPEN("dir", O_RDONLY);
  TRY(chmod("dir", 0300));
  OPEN("dir/new", O_WRONLY | O_CREAT);
  TRY(unlink("dir/new"));
  TRY(chmod("dir", 0700));
}
static void links(void) {
  put("target", "x");
  MUST(chmod("target", 0400) == 0);
  MUST(symlink("target", "link") == 0 && symlink("absent", "dangling") == 0);
  TRY(access("link", R_OK));
  TRY(access("dangling", F_OK));
  printf("the link itself: %04o\n", (unsigned)link_of("link").st_mode & 07777);
  lstats("dangling");
  stats("dangling");
}

static void links_themselves(void) {
  put("target", "x");
  MUST(chmod("target", 0400) == 0 && symlink("target", "link") == 0 && symlink("absent", "dangling") == 0);
  TRY(access("link", W_OK));
  TRY(faccessat(AT_FDCWD, "link", W_OK, AT_SYMLINK_NOFOLLOW));
  TRY(faccessat(AT_FDCWD, "dangling", F_OK, AT_SYMLINK_NOFOLLOW));
}

static void rights_of(const char *what, const char *path) {
  char found[] = "---";
  if (access(path, R_OK) == 0) found[0] = 'r';
  if (access(path, W_OK) == 0) found[1] = 'w';
  if (access(path, X_OK) == 0) found[2] = 'x';
  printf("%s: %s\n", what, found);
}
static void rights_of_open(const char *what, int fd) {
  char path[32];
  MUST(fd >= 0);
  snprintf(path, sizeof path, "/proc/self/fd/%d", fd);
  rights_of(what, path);
}
/* What is made when somebody asks for it has a mode too. */
static void computed(void) {
  static const char *const paths[] = {"/proc", "/proc/uptime", "/proc/self", "/proc/self/stat", "/proc/self/comm",
                                      "/dev/null", "/dev/zero", "/dev/full"};
  for (int at = 0; at < 8; at++) rights_of(paths[at], paths[at]);
}
/* A file by the name of its descriptor has the rights of the file, and not those with which it is open. */
static void open_files(void) {
  int pipes[2], sockets[2];
  put("locked", "x");
  MUST(chmod("locked", 0400) == 0 && pipe(pipes) == 0);
  MUST(socketpair(AF_UNIX, SOCK_STREAM, 0, sockets) == 0);
  rights_of_open("a file only to read", open("locked", O_RDONLY));
  put("plain", "x");
  rights_of_open("a file that is open only to read", open("plain", O_RDONLY));
  rights_of_open("the end of a pipe to read", pipes[0]);
  rights_of_open("the end of a pipe to write", pipes[1]);
  rights_of_open("a socket", sockets[0]);
  rights_of_open("an event", eventfd(0, 0));
}

/* Opening for writing, and emptying, with a mode that says no. */
static void opening(void) {
  put("locked", "content");
  MUST(chmod("locked", 0444) == 0);
  OPEN("locked", O_WRONLY);
  OPEN("locked", O_RDWR);
  OPEN("locked", O_RDONLY | O_TRUNC);
  OPEN("locked", O_WRONLY | O_CREAT | O_TRUNC);
  TRY(truncate("locked", 0));
  int fd = open("locked", O_RDONLY);
  char path[32];
  snprintf(path, sizeof path, "/dev/fd/%d", fd);
  printf("once more, for writing: %s\n", open(path, O_WRONLY) < 0 ? error_name(errno) : "ok");
  printf("once more, emptied: %s\n", open(path, O_RDONLY | O_TRUNC) < 0 ? error_name(errno) : "ok");
  printf("once more: %s\n", open(path, O_RDONLY) < 0 ? error_name(errno) : "ok");
  COUNT(size_of("locked"));
  put("drop", "content");
  MUST(chmod("drop", 0200) == 0);
  OPEN("drop", O_RDONLY);
  int drop = open("drop", O_WRONLY);
  COUNT(write(drop, "new", 3));
  COUNT(size_of("drop"));
  OPEN("drop", O_WRONLY | O_TRUNC);
  COUNT(size_of("drop"));
  MUST(chmod("drop", 0600) == 0);
  put("plain", "content");
  OPEN("plain", O_RDONLY | O_TRUNC);
  COUNT(size_of("plain"));
  put("plain", "content");
  OPEN("plain", O_WRONLY | O_CREAT);
  COUNT(size_of("plain"));
  OPEN("plain", O_WRONLY | O_CREAT | O_TRUNC);
  COUNT(size_of("plain"));
}
/* A folder never opens for writing, and that is said before its mode is looked at. */
static void folders(void) {
  MUST(mkdir("dir", 0755) == 0 && mkdir("locked", 0) == 0 && symlink("dir", "link") == 0);
  OPEN("dir", O_RDONLY);
  OPEN("dir", O_WRONLY);
  OPEN("dir", O_RDWR | O_DIRECTORY);
  OPEN("dir", O_RDONLY | O_TRUNC);
  OPEN("dir", O_RDONLY | O_DIRECTORY | O_TRUNC);
  OPEN("dir", O_RDONLY | O_CREAT);
  OPEN("dir", O_RDONLY | O_CREAT | O_EXCL);
  OPEN("link", O_WRONLY);
  OPEN("link/", O_WRONLY);
  OPEN("locked", O_RDONLY);
  OPEN("locked", O_RDONLY | O_TRUNC);
  OPEN("locked", O_RDONLY | O_DIRECTORY | O_TRUNC);
  int fd = open("dir", O_RDONLY | O_DIRECTORY);
  char path[32];
  snprintf(path, sizeof path, "/dev/fd/%d", fd);
  printf("once more, for writing: %s\n", open(path, O_WRONLY) < 0 ? error_name(errno) : "ok");
  printf("once more, emptied: %s\n", open(path, O_RDONLY | O_TRUNC) < 0 ? error_name(errno) : "ok");
  printf("once more: %s\n", open(path, O_RDONLY | O_DIRECTORY) < 0 ? error_name(errno) : "ok");
  MUST(chmod("locked", 0700) == 0);
}
/* Linux from 6.4 on refuses to make a file that has to be a folder, before it looks at the name. */
static void made_as_folder(void) {
  MUST(mkdir("dir", 0755) == 0);
  put("file", "x");
  OPEN("dir", O_RDONLY | O_CREAT | O_DIRECTORY);
  OPEN("dir/", O_RDONLY | O_CREAT | O_DIRECTORY | O_EXCL);
  OPEN("file", O_RDONLY | O_CREAT | O_DIRECTORY);
  OPEN("missing", O_RDONLY | O_CREAT | O_DIRECTORY);
  stats("missing");
}

SCENES({"arguments", arguments}, {"modes", modes}, {"search", search}, {"links", links}, {"links-themselves", links_themselves}, {"computed", computed}, {"open-files", open_files}, {"opening", opening},
       {"folders", folders}, {"made-as-folder", made_as_folder})

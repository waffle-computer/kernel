/* A slash at the end of a name asks for a folder. */
#define _GNU_SOURCE 1
#include "files.h"
#include <sys/socket.h>
#include <sys/un.h>

static void tree(void) {
  MUST(mkdir("dir", 0755) == 0 && mkdir("dir/sub", 0755) == 0 && mkdir("empty", 0755) == 0);
  put("file", "text");
  put("dir/note", "ordinary text");
  MUST(symlink("dir", "link") == 0 && symlink("file", "file-link") == 0 && symlink("gone", "dangling") == 0);
  MUST(symlink("loop", "loop") == 0 && mkfifo("fifo", 0644) == 0);
}

static void looking(void) {
  char target[16];
  tree();
  lstats("link");
  lstats("link/");
  lstats("link///");
  stats("link/");
  lstats("link/.");
  lstats("file/");
  lstats("file-link/");
  stats("file-link/");
  lstats("dangling/");
  lstats("loop/");
  lstats("missing/");
  lstats("fifo/");
  stats("/dev/null/");
  COUNT(readlink("link", target, sizeof target));
  COUNT(readlink("link/", target, sizeof target));
  COUNT(readlink("file-link/", target, sizeof target));
  printf("link/ is dir: %d, link/.. is here: %d\n", is_same(link_of("link/"), stat_of("dir")),
         is_same(link_of("link/.."), stat_of(".")));
}
static void opening(void) {
  tree();
  OPEN("link/", O_RDONLY);
  OPEN("link/", O_RDONLY | O_NOFOLLOW);
  OPEN("link///", O_RDONLY | O_NOFOLLOW | O_DIRECTORY);
  OPEN("link/", O_RDONLY | O_TRUNC);
  OPEN("link", O_RDONLY | O_NOFOLLOW);
  OPEN("link", O_RDONLY | O_NOFOLLOW | O_TRUNC);
  OPEN("link", O_RDONLY | O_CREAT | O_EXCL);
  OPEN("link/.", O_RDONLY | O_NOFOLLOW);
  OPEN("link/..", O_RDONLY | O_NOFOLLOW);
  OPEN("dir///", O_RDONLY | O_NOFOLLOW);
  OPEN("file/", O_RDONLY);
  OPEN("file-link/", O_RDONLY | O_NOFOLLOW);
  OPEN("file-link", O_RDONLY | O_NOFOLLOW);
  OPEN("file-link", O_WRONLY | O_CREAT | O_EXCL);
  OPEN("file-link/", O_RDONLY | O_TRUNC);
  OPEN("/dev/null/", O_RDONLY);
  show("file");
}
/* Nothing is ever made there, whatever the name leads to. */
static void creating(void) {
  tree();
  OPEN("new/", O_WRONLY | O_CREAT);
  OPEN("new/", O_WRONLY | O_CREAT | O_EXCL);
  OPEN("file/", O_WRONLY | O_CREAT);
  OPEN("file/", O_WRONLY | O_CREAT | O_EXCL);
  OPEN("dir/", O_WRONLY | O_CREAT);
  OPEN("dir/", O_WRONLY | O_CREAT | O_EXCL);
  OPEN("link/", O_WRONLY | O_CREAT);
  OPEN("link///", O_WRONLY | O_CREAT | O_NOFOLLOW);
  OPEN("fifo/", O_WRONLY | O_CREAT);
  OPEN("dangling/", O_WRONLY | O_CREAT);
  OPEN("loop/", O_WRONLY | O_CREAT);
  OPEN("dir/.", O_WRONLY | O_CREAT);
  OPEN("dir/./", O_WRONLY | O_CREAT);
  OPEN("/dev/null/", O_WRONLY | O_CREAT);
  OPEN("file/x/", O_WRONLY | O_CREAT);
  OPEN("missing/x/", O_WRONLY | O_CREAT);
  OPEN("/", O_WRONLY | O_CREAT);
  stats("new");
  stats("gone");
  TRY(mkfifo("new/", 0644));
  TRY(symlink("x", "file/"));
  TRY(symlink("x", "dir/"));
  TRY(mkdir("made/", 0755));
  stats("made");
  TRY(mkdir("dangling/", 0755));
  TRY(mkdir("file/", 0755));
  TRY(mkdir("link/", 0755));
  TRY(mkdir("link/missing/child", 0755));
  TRY(mkdir("link/child", 0755));
  stats("dir/child");
}
/* These names are always there. */
static void creating_dots(void) {
  tree();
  OPEN("dir/.", O_WRONLY | O_CREAT | O_EXCL);
  OPEN("dir/../", O_WRONLY | O_CREAT | O_EXCL);
}
static void removing(void) {
  tree();
  TRY(unlink("dir/"));
  TRY(unlink("dir"));
  TRY(unlink("missing/"));
  TRY(rmdir("link"));
  TRY(rmdir("dir/."));
  TRY(rmdir("link/.."));
  TRY(rmdir("dir/sub/.."));
  TRY(rmdir("dir/"));
  TRY(rmdir("empty///"));
  stats("empty");
  TRY(unlink("link"));
  show("dir/note");
}
/* None of these is a folder, so nothing goes. */
static void removing_others(void) {
  tree();
  TRY(unlink("link/"));
  TRY(unlink("file/"));
  TRY(unlink("file-link/"));
  TRY(rmdir("link/"));
  TRY(rmdir("link///"));
  TRY(rmdir("file/"));
  lstats("link");
  lstats("file");
  lstats("file-link");
}
static void renaming(void) {
  tree();
  TRY(rename("empty", "file"));
  TRY(rename("empty", "dir"));
  TRY(rename("missing/", "moved"));
  TRY(rename("dir/.", "moved"));
  TRY(rename("dir/..", "moved"));
  TRY(rename("empty", "dir/."));
  TRY(rename("empty/", "moved/"));
  stats("moved");
  struct stat before = stat_of("dir");
  TRY(rename("file", "link"));
  lstats("link");
  show("link");
  printf("dir is what it was: %d\n", is_same(before, stat_of("dir")) && before.st_nlink == stat_of("dir").st_nlink);
  show("dir/note");
}
static void renaming_others(void) {
  tree();
  TRY(rename("link/", "moved"));
  TRY(rename("file/", "moved"));
  TRY(rename("file", "moved/"));
  TRY(rename("file", "dir/"));
  TRY(rename("empty", "link/"));
  TRY(rename("empty", "file/"));
  lstats("link");
  lstats("moved");
}
static void linking(void) {
  tree();
  TRY(link("file/", "new"));
  TRY(link("file/x", "new"));
  TRY(link("missing", "file/"));
  TRY(link("missing", "dir"));
  TRY(link("file", "dir"));
  TRY(link("file", "dir/"));
  TRY(link("file", "link/"));
  TRY(link("dir", "new"));
  stats("new");
}
static void linking_others(void) {
  tree();
  TRY(symlink("x", "new/"));
  lstats("new");
  TRY(link("file", "new/"));
  TRY(link("dir/", "new/"));
  lstats("new");
}
/* The root is always there, always in use, and is nobody's to change. */
static void root(void) {
  put("file", "x");
  TRY(truncate("/", 0));
  TRY(unlink("/"));
  TRY(rmdir("/"));
  TRY(rmdir("///"));
  TRY(mkdir("/", 0755));
  TRY(symlink("x", "/"));
  TRY(rename("/", "/new"));
  TRY(rename("/new", "/"));
  TRY(link("file", "/"));
  OPEN("/", O_WRONLY);
}
static void sockets(void) {
  struct sockaddr_un address = {.sun_family = AF_UNIX, .sun_path = "sock/"};
  int fd = socket(AF_UNIX, SOCK_STREAM, 0);
  MUST(fd >= 0);
  TRY(bind(fd, (struct sockaddr *)&address, sizeof address));
  lstats("sock");
}

SCENES({"looking", looking}, {"opening", opening}, {"creating", creating}, {"creating-dots", creating_dots},
       {"removing", removing}, {"removing-others", removing_others}, {"renaming", renaming},
       {"renaming-others", renaming_others}, {"linking", linking}, {"linking-others", linking_others}, {"root", root},
       {"sockets", sockets})

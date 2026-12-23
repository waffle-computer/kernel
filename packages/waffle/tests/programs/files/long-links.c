/* The texts of several links together may be longer than any one path. */
#define _GNU_SOURCE 1
#include "files.h"

enum { LONGEST = 4095, NAME = 255, HALF = 10 };
static char text[2 * LONGEST];

/* Leads from here to `end` by way of `./` as often as it fits. */
static void long_link(const char *path, const char *end) {
  size_t room = LONGEST - strlen(end);
  for (size_t at = 0; at < room / 2; at++) memcpy(text + 2 * at, "./", 2);
  strcpy(text + room / 2 * 2, end);
  must(symlink(text, path) == 0, path);
}
/* `a` leads to `end` over a second one. */
static void two(const char *end) {
  long_link("a", "b");
  long_link("b", end);
}

static void to_files(void) {
  MUST(mkdir("sub", 0755) == 0);
  put("sub/file", "text");
  two("sub/file");
  stats("a");
  show("a");
  MUST(symlink("sub", "through") == 0);
  long_link("c", "through/../a");
  show("c");
  TRY(chmod("c", 0600));
  printf("%04o\n", mode_of("sub/file"));
}
static void to_folders(void) {
  MUST(mkdir("sub", 0755) == 0);
  put("sub/file", "text");
  two("sub/");
  stats("a");
  show("a/file");
  int fd = open("a", O_RDONLY | O_DIRECTORY);
  show_at(fd, "file");
  long_link("file-slash", "sub/file/");
  stats("file-slash");
}
static void to_nothing(void) {
  MUST(mkdir("sub", 0755) == 0);
  two("sub/new");
  stats("a");
  OPEN("a", O_RDONLY);
  OPEN("a", O_WRONLY | O_CREAT);
  stats("sub/new");
  long_link("gone", "missing/new");
  OPEN("gone", O_WRONLY | O_CREAT);
}
/* Ten folders with the longest names, inside ten others: 5120 bytes from here to the last. */
static void too_deep(void) {
  static char name[NAME + 1], half[HALF * (NAME + 1) + 1], target[LONGEST + 1];
  memset(name, 'd', NAME);
  for (int at = 0; at < 2 * HALF; at++) {
    must(mkdir(name, 0755) == 0 && chdir(name) == 0, "a deep folder");
    if (at < HALF) strcat(strcat(half, at ? "/" : ""), name);
  }
  MUST(chdir("/work") == 0 && mkdir("sub", 0755) == 0 && symlink(half, "half") == 0);
  snprintf(target, sizeof target, "../half/%s", half);
  MUST(symlink(target, "sub/deep") == 0);
  strcat(target, "/name");
  MUST(symlink(target, "sub/name") == 0);
  stats("sub/deep");
  stats("sub/name");
  put("sub/name", "text");
  show("sub/name");
  TRY(chmod("sub/name", 0600));
  printf("%04o\n", mode_of("sub/name"));
  TRY(chdir("sub/deep"));
  show("name");
  static char where[2 * LONGEST];
  printf("getcwd with little room: %s\n", getcwd(where, LONGEST) ? "ok" : error_name(errno));
  TRY(chdir("/work"));
}
/* What is above an open folder doesn't matter to what is opened from it. */
static void from_inside(void) {
  MUST(mkdir("shut", 0755) == 0 && mkdir("shut/open", 0755) == 0 && mkdir("shut/open/in", 0755) == 0);
  put("shut/open/file", "text");
  MUST(symlink("../in/../file", "shut/open/in/up") == 0 && symlink("../made", "shut/open/in/new") == 0);
  int fd = open("shut/open/in", O_RDONLY | O_DIRECTORY);
  MUST(fd >= 0 && chmod("shut", 0) == 0);
  show("shut/open/file");
  show_at(fd, "up");
  OPEN_AT(fd, "new", O_WRONLY | O_CREAT);
  MUST(chmod("shut", 0755) == 0);
  stats("shut/open/made");
}
/* Together more than any path. Linux has room for forty of them. */
static void many(void) {
  char from[16], to[16];
  put("file", "text");
  for (int at = 0; at < 20; at++) {
    snprintf(from, sizeof from, "hop%d", at);
    snprintf(to, sizeof to, "hop%d", at + 1);
    long_link(from, at == 19 ? "file" : to);
  }
  show("hop0");
}
static void limits(void) {
  memset(text, 'n', NAME + 1);
  text[NAME + 1] = 0;
  printf("a name of 256 bytes: %s\n", access(text, F_OK) ? error_name(errno) : "ok");
  MUST(symlink(text, "name") == 0);
  OPEN("name", O_RDONLY);
  text[NAME] = 0;
  printf("a name of 255: %s\n", access(text, F_OK) ? error_name(errno) : "ok");
  for (int at = 0; at < 2045; at++) memcpy(text + 2 * at, "./", 2);
  strcpy(text + 2 * 2045, ".file");
  printf("a path of %zu bytes: %s\n", strlen(text), access(text, F_OK) ? error_name(errno) : "ok");
  strcpy(text + 2 * 2045, "/file");
  printf("a path of %zu bytes: %s\n", strlen(text), access(text, F_OK) ? error_name(errno) : "ok");
  strcpy(text + 2 * 2045, "./file");
  printf("a path of %zu bytes: %s\n", strlen(text), access(text, F_OK) ? error_name(errno) : "ok");
}

SCENES({"to-files", to_files}, {"to-folders", to_folders}, {"to-nothing", to_nothing}, {"too-deep", too_deep},
       {"from-inside", from_inside}, {"many", many}, {"limits", limits})

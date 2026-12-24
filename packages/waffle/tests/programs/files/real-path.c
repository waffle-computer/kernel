/* `realpath`: the one path of a file without links and dots. */
#define _GNU_SOURCE 1
#include "files.h"

static void real(const char *path) {
  char *found = realpath(path, NULL);
  printf("%s: %s\n", path, found ? found : error_name(errno));
  free(found);
}
static void tree(void) {
  MUST(mkdir("real", 0755) == 0 && mkdir("real/dir", 0755) == 0 && mkdir("real/dir/sub", 0755) == 0);
  MUST(mkdir("user", 0755) == 0 && mkdir("user/modules", 0755) == 0);
  put("real/dir/file", "x");
  MUST(symlink("../../real/dir", "user/modules/pkg") == 0 && symlink("/work/real/dir", "user/abs") == 0);
  MUST(symlink("modules/pkg/file", "user/chain") == 0 && symlink("gone", "user/dangling") == 0);
  MUST(symlink("loop", "user/loop") == 0);
}
static void found(void) {
  tree();
  real("user/modules/pkg/file");
  real("user/modules/pkg");
  real("user/abs/sub/");
  real("user/chain");
  real("user/modules/pkg/../dir/./file");
  real("user/abs/..");
  real(".");
  real("/");
  real("/..");
  real("real//dir/");
  MUST(chdir("user") == 0);
  real("modules/pkg/file");
  real("../user/modules/../abs");
  real("../../work/real/dir/file");
  real("../..");
}
static void refused(void) {
  tree();
  real("user/missing");
  real("user/missing/file");
  real("user/dangling");
  real("real/dir/file/more");
  real("real/dir/file/");
  real("user/loop");
  real("");
  MUST(chmod("real/dir", 0600) == 0);
  real("real/dir/file");
  real("real/dir");
  MUST(chmod("real/dir", 0700) == 0);
}

SCENES({"found", found}, {"refused", refused})

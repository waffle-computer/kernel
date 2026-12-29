/* Reading a folder: every name once, whatever happens to the folder meanwhile. */
#define _GNU_SOURCE 1
#include "files.h"
#include <dirent.h>

enum { MANY = 3000, SOME = 40, MOST = MANY + 8 };
static char seen[MOST];

static void fill(const char *dir, int count) {
  char path[64];
  must(mkdir(dir, 0755) == 0, dir);
  for (int at = 0; at < count; at++) {
    snprintf(path, sizeof path, "%s/entry-%04d", dir, at);
    int fd = open(path, O_WRONLY | O_CREAT, 0644);
    must(fd >= 0, path);
    close(fd);
  }
}
/* Reads up to `most` names and counts each. Answers how many it read. */
static int reads(DIR *folder, int most) {
  int count = 0, number;
  for (struct dirent *entry; count < most && (entry = readdir(folder)); count++)
    if (sscanf(entry->d_name, "entry-%d", &number) == 1 && number < MOST) seen[number]++;
  return count;
}
static void report(const char *what, int count) {
  int once = 0, more = 0;
  for (int at = 0; at < MOST; at++) {
    once += seen[at] == 1;
    more += seen[at] > 1;
  }
  printf("%s: %d read, %d names once, %d more often\n", what, count, once, more);
  memset(seen, 0, sizeof seen);
}

static void every_name(void) {
  fill("some", SOME);
  fill("many", MANY);
  DIR *some = opendir("some"), *many = opendir("many");
  MUST(some && many);
  report("some", reads(some, MOST));
  report("many", reads(many, MOST));
  report("at the end", reads(many, MOST));
  rewinddir(many);
  report("once more", reads(many, MOST));
}
/* A place in the folder stays where it is. */
static void places(void) {
  fill("many", MANY);
  DIR *many = opendir("many");
  MUST(many);
  int first = reads(many, 9);
  memset(seen, 0, sizeof seen);
  long place = telldir(many);
  int rest = reads(many, MOST);
  static char before[MOST];
  memcpy(before, seen, sizeof seen);
  memset(seen, 0, sizeof seen);
  seekdir(many, place);
  int again = reads(many, MOST);
  printf("%d and %d make all: %d\n", first, rest, first + rest == MANY + 2);
  printf("the same from that place: %d\n", again == rest && memcmp(before, seen, sizeof seen) == 0);
}
/* What was there all along comes once, though others come and go. */
static void changing(void) {
  char path[64];
  fill("dir", 1000);
  DIR *dir = opendir("dir");
  MUST(dir);
  reads(dir, 300);
  /* Half of those that it has read, and half of the others. */
  for (int at = 0; at < 1000; at += 2) {
    snprintf(path, sizeof path, "dir/entry-%04d", at);
    must(unlink(path) == 0, path);
    snprintf(path, sizeof path, "dir/added-%04d", at);
    put(path, "");
  }
  reads(dir, MOST);
  int once = 0, more = 0;
  for (int at = 0; at < 1000; at++) {
    once += at % 2 == 1 && seen[at] == 1;
    more += seen[at] > 1;
  }
  printf("%d of 500 that stayed came once, %d came more often\n", once, more);
}
/* Copying a documentation tree keeps the source file open while creating its counterpart. */
static void large(void) {
  enum { ITEMS = 256 };
  MUST(chdir("/tmp") == 0);
  fill("src", MANY);
  fill("src/items", ITEMS);
  fill("dst", MANY);
  int source = open("src/items/entry-0000", O_RDONLY);
  MUST(source >= 0);
  fill("dst/items", ITEMS);
  DIR *folder = opendir("dst/items");
  MUST(folder);
  printf("destination with source open: %d names\n", reads(folder, MOST) - 2);
  MUST(closedir(folder) == 0);
  MUST(close(source) == 0);
}
/* The C library for our kernel has other numbers for the kinds. */
static int type_of(mode_t mode) {
  if (S_ISDIR(mode)) return DT_DIR;
  if (S_ISLNK(mode)) return DT_LNK;
  if (S_ISREG(mode)) return DT_REG;
  if (S_ISCHR(mode)) return DT_CHR;
  return S_ISFIFO(mode) ? DT_FIFO : DT_UNKNOWN;
}
static void inodes(void) {
  MUST(mkdir("dir", 0755) == 0 && mkdir("dir/sub", 0755) == 0 && symlink("file", "dir/link") == 0);
  MUST(mkfifo("dir/fifo", 0644) == 0);
  put("dir/file", "x");
  DIR *dir = opendir("dir");
  MUST(dir);
  int right = 0, kinds = 0;
  for (struct dirent *entry; (entry = readdir(dir));) {
    struct stat found;
    MUST(fstatat(dirfd(dir), entry->d_name, &found, AT_SYMLINK_NOFOLLOW) == 0);
    right += found.st_ino == entry->d_ino;
    kinds += entry->d_type == DT_UNKNOWN || entry->d_type == type_of(found.st_mode);
  }
  printf("%d of 6 have the number that stat has, %d the kind\n", right, kinds);
  printf("dir/.. is here: %d, dir/sub/.. is dir: %d, /.. is /: %d\n", is_same(stat_of("dir/.."), stat_of(".")),
         is_same(stat_of("dir/sub/.."), stat_of("dir")), is_same(stat_of("/.."), stat_of("/")));
}
static int has(int dir, const char *name) { return faccessat(dir, name, F_OK, 0) == 0; }
/* A number that is used again knows nothing of the folder that had it before. */
static void number_again(void) {
  char target[8] = "";
  MUST(mkdir("a", 0755) == 0 && mkdir("b", 0755) == 0);
  put("a/only-a", "A");
  put("b/only-b", "B");
  MUST(symlink("only-a", "a/link") == 0 && symlink("only-b", "b/link") == 0);
  int first = open("a", O_RDONLY | O_DIRECTORY);
  printf("a: %d %d\n", has(first, "only-a"), has(first, "only-b"));
  show_at(first, "link");
  MUST(close(first) == 0);
  int second = open("b", O_RDONLY | O_DIRECTORY);
  printf("the same number: %d\n", first == second);
  printf("b: %d %d\n", has(second, "only-a"), has(second, "only-b"));
  show_at(second, "link");
  COUNT(readlinkat(second, "link", target, 7));
  puts(target);
  DIR *dir = fdopendir(second);
  MUST(dir);
  int count = 0, wrong = 0;
  for (struct dirent *entry; (entry = readdir(dir)); count++) wrong += strcmp(entry->d_name, "only-a") == 0;
  printf("%d names, %d of the other folder\n", count, wrong);
}
/* The folder is read, and not its name. */
static void moved(void) {
  fill("dir", SOME);
  DIR *dir = opendir("dir");
  MUST(dir);
  int count = reads(dir, 5);
  TRY(rename("dir", "other"));
  report("while it got another name", count + reads(dir, MOST));
  MUST(chdir("other") == 0);
  for (int at = 0; at < SOME; at++) {
    char name[16];
    snprintf(name, sizeof name, "entry-%04d", at);
    must(unlink(name) == 0, name);
  }
  TRY(rmdir("/work/other"));
  OPEN("new", O_WRONLY | O_CREAT);
  stats(".");
}
static void gone(void) {
  MUST(mkdir("dir", 0755) == 0);
  DIR *dir = opendir("dir");
  MUST(dir && rmdir("dir") == 0);
  rewinddir(dir);
  int count = 0;
  while (readdir(dir)) count++;
  printf("%d names in a folder that is gone\n", count);
}

/* Some names lead into another file system, and there the folder has another number for them. */
static void each_leads_there(const char *folder) {
  char path[300];
  struct stat here = stat_of(folder);
  int count = 0, right = 0;
  DIR *dir = opendir(folder);
  MUST(dir);
  for (struct dirent *entry; (entry = readdir(dir));) {
    if (entry->d_name[0] == '.') continue;
    snprintf(path, sizeof path, "%s/%s", folder, entry->d_name);
    struct stat found = link_of(path);
    count++;
    if (found.st_dev != here.st_dev) right++;
    else right += type_of(found.st_mode) == entry->d_type && found.st_ino == entry->d_ino;
  }
  closedir(dir);
  printf("%s: names %d, each leads to what is listed: %d\n", folder, count > 0, right == count);
}
static void devices(void) {
  each_leads_there("/dev");
  each_leads_there("/dev/pts");
  printf("/dev/pts/.. is /dev: %d\n", is_same(stat_of("/dev/pts/.."), stat_of("/dev")));
  lstats("/dev/pts/ptmx");
}

SCENES({"every-name", every_name}, {"places", places}, {"changing", changing}, {"large", large},
       {"inodes", inodes}, {"number-again", number_again}, {"moved", moved}, {"gone", gone}, {"devices", devices})

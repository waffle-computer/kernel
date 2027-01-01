/* A program that changes its working directory and uses its files from there. */
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#define TRY(call) printf("%s: %s\n", #call, (call) == 0 ? "ok" : strerror(errno))
int main(void) {
  char name[64], target[64] = "";
  struct stat found;
  printf("%s\n", getcwd(name, sizeof name));
  TRY(mkdir("dir", 0755));
  TRY(close(open("dir/file", O_WRONLY | O_CREAT, 0644)));
  TRY(symlink("dir/file", "link"));
  printf("%zd %s\n", readlink("link", target, sizeof target - 1), target);
  TRY(stat("/work/link", &found));
  TRY(access("dir/file", R_OK));
  TRY(rename("dir/file", "/work/dir/moved"));
  TRY(chdir("dir"));
  printf("%s\n", getcwd(name, sizeof name));
  TRY(link("moved", "again"));
  TRY(unlink("moved"));
  TRY(chdir("again"));
  TRY(chdir("missing"));
  TRY(unlink("../link"));
  int entries = 0;
  DIR *dir = opendir(".");
  for (struct dirent *entry; dir && (entry = readdir(dir));) entries += entry->d_name[0] != '.';
  printf("entries: %d\n", entries);
  TRY(rmdir("../dir"));
  TRY(open("/elsewhere", O_RDONLY) < 0);
  return 0;
}

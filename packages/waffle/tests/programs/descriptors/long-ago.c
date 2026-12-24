/* Times before 1970 and far in the future come back as they were. */
#include "common.h"

int main(void) {
  begin();
  make("f", "");
  struct {
    long long seconds;
    long ns;
  } all[] = {{-1, 999999999}, {-1, 999999998}, {-86400, 0}, {0, 0}, {4294967296, 5}, {15032385535, 0}};
  for (size_t each = 0; each < sizeof all / sizeof *all; each++) {
    struct timespec times[2] = {{all[each].seconds, all[each].ns}, {all[each].seconds, all[each].ns}};
    struct stat about;
    int result = utimensat(AT_FDCWD, "f", times, 0);
    printf("%lld.%09ld: %s, ", all[each].seconds, all[each].ns, said(result));
    stat("f", &about);
    printf("read %lld.%09ld, changed %lld.%09ld\n", (long long)about.st_atim.tv_sec, about.st_atim.tv_nsec,
           (long long)about.st_mtim.tv_sec, about.st_mtim.tv_nsec);
  }
}

/* The files of `/proc` that speak of the whole machine. */
#include "common.h"
#include <signal.h>

static void modes(void) {
  static const char *const paths[] = {"uptime", "loadavg", "stat", "meminfo", "cpuinfo", "sys", "sys/kernel",
                                      "sys/kernel/osrelease", "sys/kernel/pid_max"};
  static char text[TEXT];
  for (size_t at = 0; at < sizeof paths / sizeof *paths; at++) {
    char path[64];
    struct stat about;
    snprintf(path, sizeof path, "/proc/%s", paths[at]);
    must(stat(path, &about), path);
    printf("%s: mode %o, size %d, links %d, ", paths[at], about.st_mode & 07777, (int)about.st_size, (int)about.st_nlink);
    if (S_ISDIR(about.st_mode)) {
      puts("a folder");
      continue;
    }
    int fd = (int)must(open(path, O_RDONLY), path);
    printf("the end: %s, ", answer(lseek(fd, 0, SEEK_END)));
    close(fd);
    printf("has text: %d", read_path(path, text, sizeof text) > 0);
    /* Who may write the others depends on whose this Linux is. */
    if (!(about.st_mode & 0222)) printf(", writing it: %s", answer(open(path, O_WRONLY)));
    puts("");
  }
}
/* Whatever ours says is said as Linux says it: these names in this order, and each number ends in the same column. */
static void memory(void) {
  static const char *const order[] = {"MemTotal", "MemFree", "MemAvailable", "Buffers", "Cached", "SwapCached", "Active",
                                      "Inactive", "SwapTotal", "SwapFree", "Shmem", "Slab"};
  static char text[TEXT];
  read_path("/proc/meminfo", text, sizeof text);
  size_t next = 0;
  for (size_t at = 0; at < sizeof order / sizeof *order; at++) {
    char label[24];
    snprintf(label, sizeof label, "%s:", order[at]);
    char *line = text;
    while (line && strncmp(line, label, strlen(label)) != 0) line = strchr(line, '\n') ? strchr(line, '\n') + 1 : NULL;
    if (!line) continue;
    if ((size_t)(line - text) < next) printf("%s is out of order\n", order[at]);
    next = (size_t)(line - text);
    if (strcspn(line, "\n") != 27 || strncmp(line + 24, " kB", 3) != 0) printf("%s has another form\n", order[at]);
  }
  long total = atol(field_of(text, "MemTotal:")), free_now = atol(field_of(text, "MemFree:"));
  long available = atol(field_of(text, "MemAvailable:"));
  printf("begins with MemTotal: %d, free within the total: %d, available too: %d\n", strncmp(text, "MemTotal:", 9) == 0,
         free_now > 0 && free_now <= total, available > 0 && available <= total);
}

int main(void) {
  begin();
  modes();
  memory();
  return 0;
}

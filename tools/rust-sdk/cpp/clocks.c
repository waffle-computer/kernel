#include <sys/resource.h>
#include <sys/times.h>
#include <time.h>

int check_clocks(void) {
    struct rusage usage;
    struct tms sample;
    return clock() != (clock_t)-1 && times(&sample) != (clock_t)-1 &&
           getrusage(RUSAGE_SELF, &usage) == 0;
}

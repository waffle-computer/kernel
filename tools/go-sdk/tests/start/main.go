// Start shows what a program finds when it starts. "without 2 write FILE" starts
// it again with descriptor 2 closed, and then writes to the file, to the standard
// output and to the standard error. "time" prints what it knows about time zones.
// "memory 300" keeps and uses that many MiB.
// The same comes out on Linux and on Waffle.
package main

import (
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const (
	winter = 1767323045
	summer = 1782961445
)

func main() {
	switch os.Args[1] {
	case "without":
		must(startWithout(os.Args[2], os.Args[3:]))
	case "write":
		write(os.Args[2])
	case "time":
		zones()
	case "memory":
		fill(os.Args[2])
	}
}

func must(err error) {
	if err != nil {
		panic(err)
	}
}

// startWithout closes each of the descriptors, which are digits, and becomes this
// program with other arguments.
func startWithout(descriptors string, args []string) error {
	for _, digit := range strings.Split(descriptors, "") {
		fd, err := strconv.Atoi(digit)
		must(err)
		must(syscall.Close(fd))
	}
	return exec(os.Args[0], append([]string{os.Args[0]}, args...), os.Environ())
}

// write opens the file first. Its descriptor is the lowest that is free.
func write(name string) {
	file, err := os.Create(name)
	must(err)
	_, outputError := fmt.Fprintln(os.Stdout, "this is for the output")
	_, warningError := fmt.Fprintln(os.Stderr, "this is for the errors")
	input, inputError := io.ReadAll(os.Stdin)
	_, err = fmt.Fprintf(file, "content\noutput: %v\nerrors: %v\ninput: %d bytes, %v\n",
		outputError, warningError, len(input), inputError)
	must(err)
	must(file.Close())
	os.Exit(7)
}

func fill(text string) {
	mib, err := strconv.Atoi(text)
	must(err)
	kept := make([]byte, mib<<20)
	sum := 0
	for at := 0; at < len(kept); at += 1 << 12 {
		kept[at] = 1
	}
	for _, value := range kept {
		sum += int(value)
	}
	fmt.Println("used", sum<<12>>20, "MiB")
}

func zones() {
	for _, second := range []int64{winter, summer} {
		fmt.Println("local:", time.Unix(second, 0))
	}
	fmt.Println("its name:", time.Local)
	parsed, err := time.ParseInLocation(time.DateTime, "2026-07-02 12:00:00", time.Local)
	fmt.Println("noon there:", parsed.UTC(), err)
	for _, name := range []string{"Asia/Tokyo", "Europe/Paris", "Here/Only", "No/Where", "UTC"} {
		zone, err := time.LoadLocation(name)
		switch {
		case err == nil:
			fmt.Println(name+":", time.Unix(winter, 0).In(zone))
		case errors.Is(err, fs.ErrNotExist) || strings.HasPrefix(err.Error(), "unknown time zone"):
			fmt.Println(name+":", "unknown")
		default:
			fmt.Println(name+":", err)
		}
	}
}

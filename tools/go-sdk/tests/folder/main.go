// Folder starts in the folder "here" of its first argument and prints where it
// is, and what a change of rights and a new file do there. With "moves" as its
// second argument it then changes folders, moves the one it is in and removes
// it. The same lines come out on Linux and on Waffle.
package main

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"strings"
)

var top string

func main() {
	top = os.Args[1]
	for _, name := range []string{"here", "before"} {
		say("write "+name+"/file", os.WriteFile(top+"/"+name+"/file", nil, 0o644))
	}
	act("at the start")
	show("here/file", "here/new", "before/file", "before/new")
	if len(os.Args) > 2 && os.Args[2] == "moves" {
		moves()
	}
}

// act does everything with relative paths.
func act(when string) {
	dir, err := os.Getwd()
	say(when+": folder "+strings.TrimPrefix(dir, top), err)
	say(when+": chmod file", os.Chmod("file", 0o600))
	say(when+": write new", os.WriteFile("new", nil, 0o640))
}

func say(what string, err error) {
	switch {
	case errors.Is(err, fs.ErrNotExist):
		fmt.Println(what+":", "not there")
	default:
		fmt.Println(what+":", err)
	}
}

func show(names ...string) {
	for _, name := range names {
		info, err := os.Lstat(top + "/" + name)
		if err != nil {
			say(name, err)
			continue
		}
		fmt.Println(name, info.Mode())
	}
}

func moves() {
	say("chdir ../before", os.Chdir("../before"))
	act("after chdir")
	show("before/file", "before/new")

	say("mkdir", os.MkdirAll(top+"/far/deep", 0o755))
	say("symlink", os.Symlink("../far/deep", top+"/before/link"))
	say("write far/file", os.WriteFile(top+"/far/file", nil, 0o644))
	say("chdir link/..", os.Chdir("link/.."))
	act("after link/..")
	show("far/file", "far/new")

	dir, err := os.Open(top + "/here")
	say("open here", err)
	say("chdir to an open folder", dir.Chdir())
	act("in the open folder")
	say("chdir to a file", errorOf(os.Chdir("file")))
	say("chdir to nothing", os.Chdir("missing"))
	act("still there")

	// The folder keeps its files under another name, and a new one has the old name.
	say("rename", os.Rename(top+"/here", top+"/moved"))
	say("mkdir here", os.Mkdir(top+"/here", 0o755))
	say("write here/file", os.WriteFile(top+"/here/file", nil, 0o644))
	say("chmod moved/file", os.Chmod(top+"/moved/file", 0o644))
	act("after the rename")
	show("moved/file", "here/file", "here/new")

	say("remove", os.RemoveAll(top+"/moved"))
	say("mkdir moved", os.Mkdir(top+"/moved", 0o755))
	say("write moved/file", os.WriteFile(top+"/moved/file", nil, 0o644))
	act("after the removal")
	show("moved/file", "moved/new")
	say("chmod by its whole path", os.Chmod(top+"/moved/file", 0o600))
	show("moved/file")
	say("chdir back", os.Chdir(top+"/before"))
	act("back")
}

// errorOf leaves out the path, and the system's own words.
func errorOf(err error) error {
	if err != nil {
		return errors.New("refused")
	}
	return nil
}

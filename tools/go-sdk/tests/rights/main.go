// Rights makes files and folders in the folder that it gets, changes their
// rights and prints what the system says. The same lines come out on Linux and
// on Waffle.
package main

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"syscall"
)

const (
	groupReads   = 0o027
	othersRead   = 0o022
	nothingTaken = 0
)

var folder string

func main() {
	folder = os.Args[1]
	newFiles()
	changes()
	links()
	upwards()
	refusals()
	roots()
	temporary()
	owner()
}

func in(name string) string { return filepath.Join(folder, name) }

// say prints an error by its kind, since each system has its own words.
func say(what string, err error) {
	for kind, target := range map[string]error{
		"no permission": fs.ErrPermission,
		"not there":     fs.ErrNotExist,
		"there already": fs.ErrExist,
		"not a folder":  syscall.ENOTDIR,
		"no such call":  errors.ErrUnsupported,
	} {
		if errors.Is(err, target) {
			fmt.Println(what+":", kind)
			return
		}
	}
	fmt.Println(what+":", err)
}

func show(name string) {
	info, err := os.Lstat(in(name))
	if err != nil {
		say("lstat "+name, err)
		return
	}
	fmt.Println(name, info.Mode())
}

func newFiles() {
	fmt.Printf("umask at the start %03o\n", syscall.Umask(groupReads))
	say("write 666", os.WriteFile(in("new"), nil, 0o666))
	show("new")
	say("write 755", os.WriteFile(in("tool"), nil, 0o755))
	show("tool")
	fmt.Printf("umask before %03o\n", syscall.Umask(nothingTaken))
	say("write 666", os.WriteFile(in("open"), nil, 0o666))
	show("open")
	say("mkdir 1777", os.Mkdir(in("shared"), 0o777|fs.ModeSticky))
	show("shared")
	syscall.Umask(othersRead)
	say("mkdir 777", os.Mkdir(in("dir"), 0o777))
	show("dir")
	say("mkdirall 700", os.MkdirAll(in("dir/a/b"), 0o700))
	show("dir/a")
	show("dir/a/b")
	say("write again 600", os.WriteFile(in("open"), []byte("x"), 0o600))
	show("open")
}

func changes() {
	for _, mode := range []fs.FileMode{0, 0o444, 0o600, 0o640, 0o644, 0o755, 0o777} {
		say(fmt.Sprintf("chmod %03o", mode), os.Chmod(in("new"), mode))
		show("new")
	}
	say("chmod set-id", os.Chmod(in("tool"), 0o755|fs.ModeSetuid|fs.ModeSetgid|fs.ModeSticky))
	show("tool")
	file, err := os.Open(in("tool"))
	say("open", err)
	defer file.Close()
	say("file chmod 500", file.Chmod(0o500))
	info, err := file.Stat()
	say("file stat", err)
	fmt.Println("tool", info.Mode())
	say("chmod absent", os.Chmod(in("absent"), 0o600))
}

func links() {
	say("symlink", os.Symlink("new", in("link")))
	say("chmod link", os.Chmod(in("link"), 0o604))
	show("new")
	show("link")
	info, err := os.Stat(in("link"))
	say("stat link", err)
	fmt.Println("behind the link", info.Mode())
}

// upwards goes through ".." after a link to a folder, after nothing and after a
// file. Only the first leads anywhere, and that is beside the link's target.
func upwards() {
	for _, side := range []string{"near", "far"} {
		say("mkdir "+side, os.Mkdir(in(side), 0o755))
		say("write "+side, os.WriteFile(in(side+"/file"), nil, 0o644))
	}
	say("mkdir far/deep", os.Mkdir(in("far/deep"), 0o755))
	say("symlink near/link", os.Symlink("../far/deep", in("near/link")))
	for _, first := range []string{"link", "missing", "file"} {
		path := "near/" + first + "/../"
		// Not through filepath.Join, which would take the ".." out.
		say("chmod "+path+"file", os.Chmod(folder+"/"+path+"file", 0o600))
		show("near/file")
		show("far/file")
		info, err := os.Stat(folder + "/" + path + "file")
		say("stat "+path+"file", err)
		if err == nil {
			fmt.Println(path+"file", info.Mode())
		}
		say("write "+path+"new", os.WriteFile(folder+"/"+path+"new", nil, 0o640))
		show("near/new")
		show("far/new")
		say("mkdir "+path+"made", os.Mkdir(folder+"/"+path+"made", 0o750))
		show("near/made")
		show("far/made")
	}
}

func refusals() {
	say("chmod 444", os.Chmod(in("new"), 0o444))
	_, err := os.OpenFile(in("new"), os.O_WRONLY, 0)
	say("open 444 to write", err)
	say("chmod 222", os.Chmod(in("new"), 0o222))
	_, err = os.ReadFile(in("new"))
	say("read 222", err)
	say("chmod dir 555", os.Chmod(in("dir"), 0o555))
	say("write into 555", os.WriteFile(in("dir/file"), nil, 0o666))
	say("remove from 555", os.RemoveAll(in("dir/a")))
	say("chmod dir 000", os.Chmod(in("dir"), 0))
	_, err = os.ReadDir(in("dir"))
	say("list 000", err)
	show("dir/a")
	say("chmod dir 755", os.Chmod(in("dir"), 0o755))
	show("dir/a")
}

func roots() {
	root, err := os.OpenRoot(folder)
	say("root", err)
	defer root.Close()
	say("root chmod 640", root.Chmod("tool", 0o640))
	info, err := root.Stat("tool")
	say("root stat", err)
	fmt.Println("tool", info.Mode())
	say("root mkdir 750", root.Mkdir("rootdir", 0o750))
	show("rootdir")
	say("root write 666", root.WriteFile("rootfile", nil, 0o666))
	show("rootfile")
	info, err = root.Lstat("link")
	say("root lstat", err)
	fmt.Println("link", info.Mode())
	say("root chmod absent", root.Chmod("absent", 0o600))
}

func temporary() {
	file, err := os.CreateTemp(folder, "temporary")
	say("temporary file", err)
	defer file.Close()
	info, err := file.Stat()
	say("stat", err)
	fmt.Println("temporary file", info.Mode())
	name, err := os.MkdirTemp(folder, "temporary")
	say("temporary folder", err)
	info, err = os.Stat(name)
	say("stat", err)
	fmt.Println("temporary folder", info.Mode())
}

func owner() {
	info, err := os.Stat(in("new"))
	say("stat", err)
	fmt.Println("mine", int(info.Sys().(*syscall.Stat_t).Uid) == os.Getuid())
	groups, err := os.Getgroups()
	say("groups", err)
	fmt.Println("in a group", len(groups) > 0)
}

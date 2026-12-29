#!/usr/bin/env python3
"""mail-backup.py (#2235 #2473): upload one encrypted mail-store copy to Drive B10_Backup/E1_Mail, check the md5 Drive
reports, then keep the newest KEEP copies. Older ones are removed only after the new one is verified."""
import importlib.util, os, re, sys

KEEP = 7
NAME = re.compile(r"^stalwart-\d{8}\.tar\.gz\.enc$")


def upload(path, drive):
    name = os.path.basename(path)
    parent = drive.folder(drive.folder(None, drive.ROOT), "E1_Mail")
    same = {k["name"]: k["id"] for k in drive.children(parent)}
    drive.put(path, parent, same.get(name), name)
    kids = drive.children(parent)
    new = [k for k in kids if k["name"] == name]
    if not new or new[0].get("md5Checksum") != drive.md5(path):
        raise SystemExit("FAIL: Drive does not report the md5 of the uploaded file")
    copies = sorted((k for k in kids if NAME.match(k["name"])), key=lambda k: k["name"], reverse=True)
    for old in copies[KEEP:]:
        drive.rm(old["id"])
    print("uploaded and verified %s; %d copies kept" % (name, min(len(copies), KEEP)))


if __name__ == "__main__":
    spec = importlib.util.spec_from_file_location(
        "gdb", os.path.join(os.path.dirname(os.path.abspath(__file__)), "git-drive-backup.py"))
    gdb = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(gdb)
    upload(sys.argv[1], gdb)

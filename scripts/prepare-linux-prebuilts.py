#!/usr/bin/env python3
import hashlib
import json
import os
import pathlib
import posixpath
import shutil
import sys
import tarfile
import urllib.request


def sha256(path):
    digest = hashlib.sha256()
    with path.open("rb") as file:
        while chunk := file.read(1024 * 1024):
            digest.update(chunk)
    return digest.hexdigest()


def extract_locked_archive(archive_path, destination):
    with tarfile.open(archive_path, "r:gz") as tar:
        for member in tar.getmembers():
            member_path = pathlib.PurePosixPath(member.name)
            if member_path.is_absolute() or ".." in member_path.parts:
                raise RuntimeError("Unsafe archive member: " + member.name)
            if member.issym() or member.islnk():
                if member.issym():
                    link_target = posixpath.normpath(posixpath.join(posixpath.dirname(member.name), member.linkname))
                else:
                    link_target = posixpath.normpath(member.linkname)
                if member.linkname.startswith("/") or link_target == ".." or link_target.startswith("../"):
                    raise RuntimeError("Unsafe archive link: " + member.linkname)
        tar.extractall(destination)


workspace = pathlib.Path(__file__).resolve().parent.parent
baseline_root = workspace / "artifacts" / "toolchains" / "openharmony-7.0-release-p0" / "linux-x86_64"
source_root = baseline_root / "src"
download_root = baseline_root / "downloads"
lock_path = workspace / "toolchains" / "prebuilts.linux-x86_64.lock.json"

with lock_path.open("r", encoding="utf-8") as file:
    lock = json.load(file)

if os.uname().sysname != "Linux" or os.uname().machine not in ("x86_64", "amd64"):
    raise RuntimeError("This preparation recipe requires Linux x86_64")
if not (source_root / "ark.py").exists():
    raise RuntimeError("Run prepare-linux-source.mjs before preparing prebuilts")
download_root.mkdir(parents=True, exist_ok=True)

for archive in lock["archives"]:
    expected = archive["sha256"]
    if len(expected) != 64 or any(char not in "0123456789abcdef" for char in expected):
        raise RuntimeError("Invalid SHA-256 for " + archive["name"])
    filename = pathlib.Path(archive["path"]).name
    destination = download_root / filename
    extract_root = source_root / archive["extractTo"]
    marker = extract_root / ("." + archive["name"] + "." + expected + ".mark")
    if marker.exists():
        print("ready", archive["name"], expected, flush=True)
        continue
    if not destination.exists() or sha256(destination) != expected:
        partial = destination.with_suffix(destination.suffix + ".partial")
        partial.unlink(missing_ok=True)
        url = lock["repository"] + archive["path"]
        print("downloading", archive["name"], "from", url, flush=True)
        with urllib.request.urlopen(url) as response, partial.open("wb") as output:
            shutil.copyfileobj(response, output, length=1024 * 1024)
        if sha256(partial) != expected:
            raise RuntimeError("SHA-256 mismatch for " + filename)
        partial.replace(destination)
    extract_root.mkdir(parents=True, exist_ok=True)
    print("extracting", archive["name"], flush=True)
    extract_locked_archive(destination, extract_root)
    if "extractedDirectory" in archive:
        extracted = extract_root / archive["extractedDirectory"]
        final = extract_root / archive["finalDirectory"]
        if not final.exists():
            extracted.replace(final)
    marker.write_text("verified\n", encoding="utf-8")
    print("prepared", archive["name"], expected, flush=True)

print("Prepared", len(lock["archives"]), "locked Linux prebuilts", flush=True)

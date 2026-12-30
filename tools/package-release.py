"""Verify an existing host package, then prepare local macOS and Windows release files.

Usage: python3 tools/package-release.py PATH_TO_PLUGIN.cindy [NEW_OUTPUT_DIR]
Only copies files. Does not install, sign, publish, or change client settings.
"""
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PLUGIN = ROOT / "plugin"
VERSION = json.loads((PLUGIN / "ghost.json").read_text(encoding="utf-8"))["version"]
INPUTS = ["ghost.json", "main.js", "THIRD-PARTY-NOTICES.md", "manual", "node",
          "ui", "assets", "locales", "listing"]


def verify_package(source):
    expected = {}
    for item in INPUTS:
        entry = PLUGIN / item
        for p in entry.rglob("*") if entry.is_dir() else [entry]:
            if p.is_symlink():
                raise ValueError(f"Unexpected symbolic link: {p}")
            if p.is_file():
                expected[p.relative_to(PLUGIN).as_posix()] = p
    with zipfile.ZipFile(source) as z:
        names = z.namelist()
        if len(set(names)) != len(names) or set(names) != set(expected):
            raise ValueError(f"Unexpected or duplicate entries: {set(names) ^ set(expected)}")
        for name, p in expected.items():
            info = z.getinfo(name)
            if (info.external_attr >> 16) & 0o170000 == 0o120000:
                raise ValueError("Package contains a symlink")
            if info.file_size != p.stat().st_size or z.read(name) != p.read_bytes():
                raise ValueError(f"Package differs from source: {name}")
    print(f"Verified {len(expected)} plugin files")


LAUNCHERS = {"macos": "Install.command", "windows": "Install.cmd"}


def pack(directory, bundle, release, system):
    """Zip the bundle with only this system's double-click installer."""
    launcher = f"task-whiteboard/{LAUNCHERS[system]}"
    other = {f"task-whiteboard/{name}" for name in LAUNCHERS.values()} - {launcher}
    archive = release / f"task-whiteboard-{system}-{VERSION}.zip"
    with zipfile.ZipFile(archive, "x") as z:
        for p in sorted(bundle.rglob("*")):
            if p.is_symlink():
                raise ValueError(f"Unexpected symlink: {p}")
            name = p.relative_to(directory).as_posix()
            if not p.is_file() or name in other:
                continue
            info = zipfile.ZipInfo(name)
            info.create_system = 3
            info.external_attr = (0o100755 if p.stat().st_mode & 0o111 else 0o100644) << 16
            z.writestr(info, p.read_bytes(), compress_type=zipfile.ZIP_DEFLATED)
    with zipfile.ZipFile(archive) as z:
        if z.testzip() is not None:
            raise ValueError("Corrupt archive")
        if system == "macos" and not (z.getinfo(launcher).external_attr >> 16) & 0o111:
            raise ValueError("Missing executable bit")
        if system == "windows" and b"\r\n" not in z.read(launcher):
            raise ValueError("Install.cmd needs Windows line endings")
    return archive


def build(source, dest):
    if dest.exists():
        raise FileExistsError(f"Use a new output directory: {dest}")
    verify_package(source)
    subprocess.run(["node", "tools/check-release.cjs"], cwd=ROOT, check=True)
    dest.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=dest.parent) as tmp:
        directory = Path(tmp)
        bundle = directory / "task-whiteboard"
        release = directory / "release"
        release.mkdir()
        host = release / f"task-whiteboard-{VERSION}.cindy"
        shutil.copyfile(source, host)
        subprocess.run(["node", "bridge/daily/package/build.cjs", str(host), str(bundle)],
                       cwd=ROOT, check=True)
        if host.read_bytes() != (bundle / "assets" / host.name).read_bytes():
            raise ValueError("Embedded plugin differs from the standalone package")
        archives = [pack(directory, bundle, release, system) for system in LAUNCHERS]
        sums = "".join(f"{hashlib.sha256(p.read_bytes()).hexdigest()}  {p.name}\n" for p in [host, *archives])
        (release / "SHA256SUMS.txt").write_text(sums, encoding="ascii")
        print(sums, end="")
        os.rename(release, dest)


if __name__ == "__main__":
    if len(sys.argv) not in [2, 3]:
        sys.exit(__doc__)
    output = Path(sys.argv[2]) if len(sys.argv) == 3 else ROOT / "dist" / VERSION
    build(Path(sys.argv[1]).resolve(strict=True), output.resolve())

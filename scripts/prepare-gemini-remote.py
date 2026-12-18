#!/usr/bin/env python3
"""Prepare the pristine gemini-desktop-linux protocol library snapshot and build the slim zproxy worker."""

import argparse
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tarfile
import tempfile

from bundle_support import (PLUGIN, ROOT, download, read_source_commit, read_upstream_config,
                            resolve_go_latest, run, sha256, source_snapshot)


TEST_PACKAGES = ("./cmd/zproxy-gemini-remote",)
DEFAULT_REPOSITORY = "https://github.com/KyongSik-Yoon/gemini-desktop-linux.git"
# Allow Go toolchain experiment suffixes such as go1.27.4-X:nodwarf5 linux/amd64.
GO_VERSION = re.compile(r"^go version go(\d+\.\d+(?:\.\d+)?)(?:-[^\s]+)? linux/amd64$")
TARGETS = {
    "linux-x64": {"GOARCH": "amd64", "GOAMD64": "v1", "manifest": "linux-amd64", "native_machine": "x86_64"},
    "linux-arm64": {"GOARCH": "arm64", "manifest": "linux-arm64", "native_machine": "aarch64"},
}


def output(arguments, **options):
    return subprocess.check_output([str(value) for value in arguments], text=True, **options)


def find_go_license_root(binary):
    for candidate in (binary.parent.parent, Path("/usr/share/licenses/go"), Path("/usr/lib/go")):
        if (candidate / "LICENSE").is_file():
            return candidate
    raise RuntimeError(f"The Go toolchain license is missing near {binary}.")


def go_version(binary, environment):
    report = output([binary, "version"], env=environment).strip()
    matched = GO_VERSION.match(report)
    if not matched:
        raise RuntimeError(f"This worker needs a Go toolchain for Linux amd64, not: {report}")
    find_go_license_root(binary)
    return matched.group(1)


def prepare_go(spec, cache, supplied):
    if supplied:
        binary = Path(supplied).resolve()
    else:
        archive = download(spec, cache / Path(spec["url"]).name)
        target = cache / f"go-{spec['version']}"
        if not (target / "bin/go").is_file():
            with tempfile.TemporaryDirectory(prefix="go-source-", dir=cache) as temporary:
                with tarfile.open(archive, "r:gz") as source:
                    source.extractall(temporary, filter="data")
                if target.exists():
                    shutil.rmtree(target)
                (Path(temporary) / "go").rename(target)
        binary = target / "bin/go"
    environment = dict(os.environ, GOTOOLCHAIN="local", GOENV="off")
    if (binary.parent.parent / "src").is_dir():
        environment["GOROOT"] = str(binary.parent.parent)
    version = go_version(binary, environment)
    if not supplied and version != spec["version"]:
        raise RuntimeError(f"The downloaded Go toolchain reported {version}, not {spec['version']}.")
    return binary, version


def go_environment(binary, cache, target_name="linux-x64"):
    target_spec = TARGETS[target_name]
    temporary = cache / "go-tmp"
    temporary.mkdir(parents=True, exist_ok=True)
    environment = dict(os.environ)
    goroot_candidate = binary.parent.parent
    if (goroot_candidate / "src").is_dir():
        environment["GOROOT"] = str(goroot_candidate)
    # Reuse host module cache when available so offline builds with --go/--source work cleanly.
    modcache = os.environ.get("GOMODCACHE")
    if not modcache:
        default_host_modcache = Path.home() / "go/pkg/mod"
        modcache = str(default_host_modcache) if default_host_modcache.is_dir() else str(cache / "go-mod")
    environment.update({
        "GOPATH": str(cache / "go-work"),
        "GOCACHE": str(cache / "go-build"),
        "GOMODCACHE": modcache,
        "GOTMPDIR": str(temporary), "TMPDIR": str(temporary),
        "GOTOOLCHAIN": "local", "GOENV": "off", "GOWORK": "off", "GOFLAGS": "",
        "GOEXPERIMENT": "", "GOTELEMETRY": "off", "CGO_ENABLED": "0",
        "GOOS": "linux", "GOARCH": target_spec["GOARCH"],
        "GOPROXY": "https://proxy.golang.org", "GOSUMDB": "sum.golang.org",
        "GOPRIVATE": "", "GONOPROXY": "", "GONOSUMDB": "", "GOINSECURE": "",
    })
    # The Go suite asserts the Go chunk header matches the JS planner default;
    # point it at the real file so the gate cannot silently SKIP in staged runs.
    pug_replay = PLUGIN / "lib" / "pug-replay.mjs"
    if pug_replay.is_file():
        environment["ZPROXY_PUG_REPLAY_PATH"] = str(pug_replay)
    if "GOAMD64" in target_spec:
        environment["GOAMD64"] = target_spec["GOAMD64"]
    else:
        environment.pop("GOAMD64", None)
    return environment


def stage_workspace(source, working):
    """Assemble a temporary build workspace combining the pristine upstream tree
    with zproxy's own wrapper files.

    The upstream snapshot under vendor/gemini-desktop-linux stays untouched (zero
    copied files, zero patches), and every wrapper path is asserted absent in
    upstream so no fork edit can sneak in.
    """
    overlay_dir = (PLUGIN / "gemini-remote").resolve()
    if not overlay_dir.is_dir():
        raise RuntimeError("The zproxy Gemini Remote Go wrapper directory is missing: plugins/omp/gemini-remote")
    source_root = source.resolve()
    staged = working / "src"
    staged.mkdir()
    for entry in sorted(source_root.iterdir()):
        if entry.name == "cmd":
            continue
        (staged / entry.name).symlink_to(entry)
    staged_cmd = staged / "cmd"
    staged_cmd.mkdir()
    upstream_cmd = source_root / "cmd"
    if upstream_cmd.is_dir():
        for entry in sorted(upstream_cmd.iterdir()):
            (staged_cmd / entry.name).symlink_to(entry)
    hashes = {}
    for path in sorted(overlay_dir.rglob("*")):
        if path.is_symlink():
            raise RuntimeError(f"A wrapper file must not be a symlink: {path}")
        if path.is_dir():
            continue
        relative = path.relative_to(overlay_dir)
        if path.suffix != ".go" or relative.parts[0] != "cmd":
            raise RuntimeError(f"Unexpected Gemini Remote wrapper file (must live under cmd/): {relative}")
        if (source_root / relative).exists():
            raise RuntimeError(f"The wrapper cannot replace an upstream file: {relative}")
        destination = staged / relative
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(path, destination)
        hashes[relative.as_posix()] = sha256(path)
    if "cmd/zproxy-gemini-remote/main.go" not in hashes:
        raise RuntimeError("The Gemini Remote wrapper entry point is missing: cmd/zproxy-gemini-remote/main.go")
    return staged, hashes


def copy_licenses(source, destination):
    copied = {}
    for path in sorted(source.rglob("*")):
        name = path.name.upper()
        notice = name in ("LICENSE", "UNLICENSE", "COPYING", "COPYRIGHT", "NOTICE", "PATENTS") or name.startswith(
            ("LICENSE.", "LICENSE-", "UNLICENSE.", "COPYING.", "COPYING-", "COPYRIGHT.", "NOTICE.", "NOTICE-", "PATENTS."))
        if not path.is_file() or not notice or path.suffix.lower() in (".go", ".c", ".h", ".cc", ".py", ".js", ".ts"):
            continue
        if not path.resolve().is_relative_to(source.resolve()):
            raise RuntimeError(f"A license file points outside its source: {path}")
        relative = path.relative_to(source)
        target = destination / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(path, target)
        copied[relative.as_posix()] = sha256(path)
    if not copied:
        for fallback in ("README.md", "README.txt", "README"):
            candidate = source / fallback
            if candidate.is_file():
                target = destination / fallback
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(candidate, target)
                copied[fallback] = sha256(candidate)
                break
    return copied


def dependency_notices(go, staged, source, environment, destination):
    modules = output([go, "list", "-mod=readonly", "-deps", "-f",
                      "{{if .Module}}{{.Module.Path}}\t{{.Module.Version}}\t{{.Module.Dir}}{{end}}",
                      "./cmd/zproxy-gemini-remote"], cwd=staged, env=environment)
    records = []
    for line in sorted(set(modules.splitlines())):
        if not line:
            continue
        name, version, directory = line.split("\t")
        if not version:
            continue
        licenses = copy_licenses(Path(directory), destination / "modules" / name)
        records.append({"module": name, "version": version, "licenses": licenses})
    copy_licenses(find_go_license_root(go), destination / "go")
    shutil.copy2(source / "LICENSE", destination / "GEMINI-DESKTOP-LINUX-LICENSE")
    return records


def check_static(binary):
    program = output(["readelf", "--program-headers", "--wide", binary])
    dynamic = output(["readelf", "--dynamic", "--wide", binary])
    if " INTERP " in program or "(NEEDED)" in dynamic:
        raise RuntimeError("The Gemini Remote worker must be a static Linux executable.")


def check_trimmed_deps(go, staged, environment):
    """Ensure the slim worker never links upstream daemon, local tools, CUA, MCP,
    Punctual, or disk-coupled auth/config packages.
    """
    deps = set(output([go, "list", "-mod=readonly", "-deps",
                       "./cmd/zproxy-gemini-remote"], cwd=staged, env=environment).splitlines())
    forbidden = (
        "github.com/sam/gemini-remote-linux/internal/robin",
        "github.com/sam/gemini-remote-linux/internal/auth",
        "github.com/sam/gemini-remote-linux/internal/config",
        "github.com/sam/gemini-remote-linux/internal/tools",
        "github.com/sam/gemini-remote-linux/internal/cua",
        "github.com/sam/gemini-remote-linux/internal/mcp",
        "github.com/sam/gemini-remote-linux/internal/daemon",
        "github.com/sam/gemini-remote-linux/internal/localapi",
        "github.com/sam/gemini-remote-linux/internal/punctual",
    )
    leaked = [pkg for pkg in forbidden if any(dep == pkg or dep.startswith(pkg + "/") for dep in deps)]
    if leaked:
        raise RuntimeError(f"The slim Gemini Remote worker unexpectedly linked bloated/disk-coupled packages: {', '.join(leaked)}")


def build(go, source, config, commit, cache, target_name="linux-x64", destination=None):
    target_spec = TARGETS[target_name]
    host_env = go_environment(go, cache, "linux-x64")
    environment = go_environment(go, cache, target_name)
    destination = (destination or (PLUGIN / "bin")).resolve()
    destination.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="gemini-remote-build-", dir=destination) as temporary:
        working = Path(temporary)
        staged, overlay_hashes = stage_workspace(source, working)
        check_trimmed_deps(go, staged, environment)
        run([go, "test", "-mod=readonly", "-p=2", "-count=1", "-timeout=120s",
             *TEST_PACKAGES], cwd=staged, env=host_env)
        binary = working / "zproxy-gemini-remote"
        run([go, "build", "-mod=readonly", "-p=2", "-trimpath", "-buildvcs=false",
             "-ldflags=-s -w -buildid= -X main.upstreamVersion=" + commit,
             "-o", binary, "./cmd/zproxy-gemini-remote"], cwd=staged, env=environment)
        check_static(binary)
        run([go, "mod", "verify"], cwd=staged, env=environment)
        if os.uname().machine == target_spec["native_machine"]:
            version = output([binary, "--version"], timeout=10).strip()
            if commit not in version:
                raise RuntimeError("The worker version does not include the fetched gemini-desktop-linux commit.")
        notices = working / "zproxy-gemini-remote-licenses"
        notices.mkdir()
        modules = dependency_notices(go, staged, source, environment, notices)
        manifest = {
            "schema": 1, "target": target_spec["manifest"], "static": True,
            "source": {"repository": config["repository"], "commit": commit},
            "sourcePatches": [],
            "toolchain": {"version": go_version(go, host_env)},
            "workerSha256": sha256(binary), "workerBytes": binary.stat().st_size,
            "overlaySha256": overlay_hashes,
            "licenseSha256": {path.relative_to(notices).as_posix(): sha256(path)
                              for path in sorted(notices.rglob("*")) if path.is_file()},
            "testPackages": list(TEST_PACKAGES), "modules": modules,
        }
        (working / "zproxy-gemini-remote.bundle.json").write_text(json.dumps(manifest, indent=2) + "\n")
        previous = destination / notices.name
        if previous.exists():
            shutil.rmtree(previous)
        notices.rename(previous)
        binary.replace(destination / binary.name)
        (working / "zproxy-gemini-remote.bundle.json").replace(destination / "zproxy-gemini-remote.bundle.json")
    size_mb = (destination / "zproxy-gemini-remote").stat().st_size / (1024 * 1024)
    print(f"Gemini Remote worker ({target_name}): {destination / 'zproxy-gemini-remote'} ({size_mb:.2f} MiB)")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", help="Use a local gemini-desktop-linux checkout instead of the newest upstream one.")
    parser.add_argument("--go", help="Use an installed Go toolchain instead of the newest stable one.")
    parser.add_argument("--cache", type=Path, default=ROOT / "artifacts/cache")
    parser.add_argument("--target", choices=sorted(TARGETS), default="linux-x64",
                        help="Target Linux architecture (default: linux-x64).")
    parser.add_argument("--output-dir", type=Path, default=PLUGIN / "bin",
                        help="Destination directory for zproxy-gemini-remote and its license bundle.")
    parser.add_argument("--prepare-only", action="store_true", help="Prepare upstream sources and Go without building.")
    arguments = parser.parse_args()
    if os.uname().sysname != "Linux" or os.uname().machine != "x86_64":
        parser.error("The Gemini Remote build host must be Linux x86_64.")
    config = read_upstream_config()
    repo_spec = config.get("geminiDesktopLinux") or {"repository": DEFAULT_REPOSITORY}
    cache = arguments.cache.resolve()
    cache.mkdir(parents=True, exist_ok=True)
    spec = None if arguments.go else resolve_go_latest(config["go"]["downloadIndex"])
    go, toolchain = prepare_go(spec, cache, arguments.go)
    source = source_snapshot(repo_spec, cache, arguments.source, "gemini-desktop-linux")
    commit = read_source_commit(source)
    if not (source / "LICENSE").is_file():
        raise RuntimeError("The gemini-desktop-linux license is missing.")
    print(f"gemini-desktop-linux source {repo_spec['repository']} at {commit}: {source}", flush=True)
    print(f"Go {toolchain}: {go}", flush=True)
    if not arguments.prepare_only:
        build(go, source, repo_spec, commit, cache, arguments.target, arguments.output_dir)


if __name__ == "__main__":
    main()

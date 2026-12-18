#!/usr/bin/env python3
"""Prepare the newest OMP sources and production dependencies."""

import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import zipfile

from bundle_support import (PLUGIN, ROOT, download_file, read_source_commit, read_upstream_config, resolve, run,
                            source_snapshot)


def version_tuple(text):
    return tuple(int(part) for part in text.split(".") if part.isdigit())


def prepare_bun(config, cache, supplied):
    spec = config["bun"]
    if supplied:
        binary = Path(supplied).resolve()
    else:
        resolved = resolve(spec)
        asset = Path(spec["asset"])
        archive = download_file(resolved["url"], cache / "bun" / asset.name, resolved["sha256"])
        binary = cache / "bun" / Path(resolved["tag"]).name / "bun"
        binary.parent.mkdir(parents=True, exist_ok=True)
        with zipfile.ZipFile(archive) as source:
            binary.write_bytes(source.read(f"{asset.stem}/bun"))
        binary.chmod(0o755)
    version = subprocess.check_output([str(binary), "--version"], text=True).strip()
    if version_tuple(version) < version_tuple(spec["minimumVersion"]):
        raise RuntimeError(f"Bun {version} is older than the supported {spec['minimumVersion']}.")
    return binary, version


def native_version(root):
    return json.loads((root / "vendor/omp/packages/natives/package.json").read_text())


def link_native():
    # The platform addon is published per OMP release, so the newest published
    # copy must still match the vendored source before its binary is linked in.
    expected = native_version(PLUGIN)["version"]
    addon = PLUGIN / "node_modules/@oh-my-pi/pi-natives-linux-x64/package.json"
    installed = json.loads(addon.read_text())["version"]
    if installed != expected:
        print(f"Warning: the published native addon is {installed} but the OMP source is "
              f"{expected}; linking the published binaries anyway.")
    # OMP treats its source tree as a workspace and checks the native directory first.
    addon_dir = PLUGIN / "node_modules/@oh-my-pi/pi-natives-linux-x64"
    # OMP 19.4.8+ publishes a single unified `pi_natives.linux-x64.node`; earlier
    # leaves shipped baseline and modern variants. Link whichever shape exists.
    unified = addon_dir / "pi_natives.linux-x64.node"
    baseline = addon_dir / "pi_natives.linux-x64-baseline.node"
    modern = addon_dir / "pi_natives.linux-x64-modern.node"
    links = []
    if unified.is_file():
        links.append(("pi_natives.linux-x64.node", unified))
    if baseline.is_file():
        links.append((baseline.name, baseline))
    if modern.is_file():
        links.append((modern.name, modern))
    if not links:
        raise RuntimeError("The Linux native addons were not installed.")
    # Older loaders probe the variant names first; when only the unified addon
    # exists, satisfy those probes with it too so a mixed-version lookup cannot miss.
    if unified.is_file() and not baseline.is_file():
        links.append((baseline.name, unified))
    if unified.is_file() and not modern.is_file():
        links.append((modern.name, unified))
    for name, source in links:
        destination = PLUGIN / "vendor/omp/packages/natives/native" / name
        destination.unlink(missing_ok=True)
        destination.symlink_to(os.path.relpath(source, destination.parent))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", help="Use an existing OMP checkout; its HEAD is the newest source.")
    parser.add_argument("--bun", help="Use an existing Bun executable instead of the newest release.")
    parser.add_argument("--cache", type=Path, default=ROOT / "artifacts/cache")
    arguments = parser.parse_args()
    if os.uname().sysname != "Linux" or os.uname().machine != "x86_64":
        raise RuntimeError("This bundle target is Linux x86_64.")
    config = read_upstream_config()
    cache = arguments.cache.resolve()
    cache.mkdir(parents=True, exist_ok=True)
    bun, bun_version = prepare_bun(config, cache, arguments.bun)
    source = source_snapshot(config["upstream"], cache, arguments.source, "omp",
                             tuple(["LICENSE", "package.json", *["packages/" + name for name in config["upstream"]["packages"]]]))
    # The lockfile is a build artifact: it follows the newest catalog and is never committed.
    # Merge any new catalog entries introduced by the upstream OMP workspace root.
    upstream_pkg = json.loads((source / "package.json").read_text())
    upstream_catalog = (upstream_pkg.get("workspaces") or {}).get("catalog") or {}
    plugin_pkg_path = PLUGIN / "package.json"
    plugin_pkg = json.loads(plugin_pkg_path.read_text())
    plugin_catalog = plugin_pkg["workspaces"]["catalog"]
    changed_catalog = False
    for k, v in upstream_catalog.items():
        if not k.startswith("@oh-my-pi/") and plugin_catalog.get(k) != v:
            plugin_catalog[k] = v
            changed_catalog = True
    natives_pkg_path = source / "packages/natives/package.json"
    if natives_pkg_path.is_file():
        natives_ver = json.loads(natives_pkg_path.read_text()).get("version")
        if natives_ver:
            for dep_bucket in ("dependencies", "optionalDependencies"):
                deps = plugin_pkg.get(dep_bucket)
                if isinstance(deps, dict) and "@oh-my-pi/pi-natives-linux-x64" in deps:
                    if deps["@oh-my-pi/pi-natives-linux-x64"] != natives_ver:
                        deps["@oh-my-pi/pi-natives-linux-x64"] = natives_ver
                        changed_catalog = True
    if changed_catalog:
        plugin_pkg_path.write_text(json.dumps(plugin_pkg, indent=2) + "\n")
    (PLUGIN / "bun.lock").unlink(missing_ok=True)
    # New Bun production mode is frozen and does not write the lockfile.
    # Omit dev dependencies while saving the actual dependency resolution.
    run([bun, "install", "--omit=dev", "--ignore-scripts", "--save-text-lockfile"], cwd=PLUGIN)
    if not (PLUGIN / "bun.lock").is_file():
        raise RuntimeError("The OMP install did not write its dependency lockfile.")
    link_native()
    # `src/export/html/index.ts` statically imports `viewer.generated.json`, a build
    # artifact gitignored upstream and produced by the collab-web viewer build, which
    # this bundle does not compile. zproxy never exports session HTML, but the import
    # chain still parses the module when tests load coding-agent. Write the minimal
    # manifest shape (`file`/`integrity`) so the static import resolves; the HTML
    # export path stays unreachable in this deployment.
    viewer_manifest = PLUGIN / "vendor/omp/packages/coding-agent/src/export/html/viewer.generated.json"
    if not viewer_manifest.is_file():
        viewer_manifest.write_text(json.dumps({"file": "viewer.js", "integrity": ""}) + "\n")
    # Legacy static bin/agy-shim has been replaced by the in-process agy-fix
    # runtime patch (plugins/omp/agy-fix/src/main.mjs); remove any stale artifact.
    (PLUGIN / "bin/agy-shim").unlink(missing_ok=True)
    # Provider plugins are pinned by exact version in plugins/package.json and install
    # beside the OMP runtime, so the remote plugin bridge finds them without a user directory.
    run([bun, "install", "--production", "--ignore-scripts", "--omit=peer"], cwd=PLUGIN / "plugins")
    run([bun, PLUGIN / "patch-upstream.mjs", source])
    (PLUGIN / "bin").mkdir(exist_ok=True)
    if bun != (PLUGIN / "bin/bun").resolve():
        shutil.copy2(bun, PLUGIN / "bin/bun")
    run([bun, "-e", 'import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry"; '
         'import activateAgyFix from "./agy-fix/src/main.mjs"; '
         'if (typeof ModelRegistry !== "function" || typeof activateAgyFix !== "function") '
         'throw new Error("OMP import failed"); process.exit(0);'], cwd=PLUGIN)
    commit = read_source_commit(source)
    print(f"OMP {commit} prepared at {source}")
    print(f"Bun {bun_version}: {bun}")


if __name__ == "__main__":
    main()

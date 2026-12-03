#!/usr/bin/env python3
"""Prepare the pinned Forge library and its private Python environment."""
import importlib.metadata
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile

from bundle_support import PLUGIN, ROOT, read_upstream_config, run, sha256

COMMIT = "8d5c8d936b70d3d01e6ec3ab8c9197dd68f258c7"
# All transitive runtime dependencies are version locked; no architecture-specific wheels.
DEPENDENCIES = (
    "pydantic==2.12.5", "pydantic-core==2.41.5", "annotated-types==0.7.0",
    "typing-extensions==4.14.1", "typing-inspection==0.4.1", "httpx==0.28.1",
    "httpcore==1.0.9", "anyio==4.9.0", "certifi==2025.7.14", "idna==3.10",
    "h11==0.16.0", "tomli-w==1.2.0",
)


def main():
    if sys.version_info < (3, 12):
        raise RuntimeError("Forge requires Python 3.12 or newer")
    spec = read_upstream_config()["forge"]
    if spec["commit"] != COMMIT:
        raise RuntimeError("Forge commit configuration does not match the pinned commit")
    destination = PLUGIN / "forge"
    destination.mkdir(parents=True, exist_ok=True)
    source = ROOT / "artifacts/cache/forge-source"
    source.parent.mkdir(parents=True, exist_ok=True)
    if not (source / ".git").is_dir():
        run(["git", "init", "--quiet", source])
    run(["git", "-C", source, "fetch", "--depth", "1", spec["repository"], COMMIT])
    actual = subprocess.check_output(["git", "-C", str(source), "rev-parse", "FETCH_HEAD"], text=True).strip()
    if actual != COMMIT:
        raise RuntimeError("Fetched Forge commit did not match pin")
    venv = destination / "venv"
    if venv.exists():
        shutil.rmtree(venv)
    run([sys.executable, "-m", "venv", venv])
    python = venv / "bin/python"
    run([python, "-m", "pip", "install", "--disable-pip-version-check", "--no-deps", *DEPENDENCIES])
    site = subprocess.check_output([python, "-c", "import sysconfig; print(sysconfig.get_path('purelib'))"], text=True).strip()
    package = Path(site) / "forge"
    if package.exists():
        shutil.rmtree(package)
    with tempfile.TemporaryDirectory(prefix="forge-source-") as temporary:
        with tempfile.TemporaryFile() as archive:
            run(["git", "-C", source, "archive", COMMIT, "src/forge", "LICENSE"], stdout=archive)
            archive.seek(0)
            with tarfile.open(fileobj=archive) as data:
                data.extractall(temporary, filter="data")
        snapshot = Path(temporary)
        shutil.copytree(snapshot / "src/forge", package)
        shutil.copy2(snapshot / "LICENSE", destination / "FORGE-LICENSE")
    run([python, "-m", "unittest", "discover", "-s", PLUGIN / "forge-bridge", "-p", "test_*.py"])
    code = '''import hashlib, importlib.metadata as m, json, pathlib
out = []
for d in m.distributions():
    if d.metadata['Name'].lower() in {'pip'}: continue
    files = [p for p in (d.files or []) if pathlib.Path(d.locate_file(p)).is_file()]
    licenses = [p for p in files if 'license' in str(p).lower()]
    out.append({'name': d.metadata['Name'], 'version': d.version, 'license': d.metadata.get('License-Expression') or d.metadata.get('License'), 'licenseFiles': [str(d.locate_file(p)) for p in licenses], 'files': {str(p): hashlib.sha256(pathlib.Path(d.locate_file(p)).read_bytes()).hexdigest() for p in files if not str(p).endswith('.pyc')}})
print(json.dumps(out))'''
    dependencies = json.loads(subprocess.check_output([python, "-c", code], text=True))
    for dep in dependencies:
        dep["licenseFiles"] = {str(Path(p).relative_to(destination)): sha256(p) for p in dep["licenseFiles"]}
    manifest = {"schema": 1, "source": {**spec, "license": "MIT", "licenseSha256": sha256(destination / "FORGE-LICENSE")},
                "sourceSha256": {str(p.relative_to(package)): sha256(p) for p in sorted(package.rglob('*.py'))},
                "bridgeSha256": {p.name: sha256(p) for p in sorted((PLUGIN / 'forge-bridge').glob('*.py'))},
                "dependencies": dependencies}
    (destination / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
    print(f"Prepared Forge {COMMIT} in {destination}")


if __name__ == "__main__":
    main()

#!/usr/bin/env python3
"""Run the bundled pure-Python Forge bridge with the host's Python."""
import runpy
import sys
from pathlib import Path

if sys.version_info < (3, 12):
    raise SystemExit("Bundled Forge requires Python 3.12 or newer.")

bridge = Path(__file__).resolve().with_name("worker.py")
site = bridge.parent.parent / "forge" / "site-packages"
if not (site / "forge").is_dir():
    raise SystemExit("Bundled Forge dependencies are missing; reinstall the complete OMP bundle.")
sys.path.insert(0, str(site))
sys.argv[0] = str(bridge)
runpy.run_path(str(bridge), run_name="__main__")

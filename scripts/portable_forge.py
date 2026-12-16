"""Build the architecture- and Python-minor-independent Forge payload."""
from email.parser import Parser
from pathlib import Path
import shutil


def copy_portable_site(source: Path, destination: Path) -> None:
    if not (source / "forge").is_dir():
        raise RuntimeError(f"Forge source is missing from {source}.")
    selected = [p for p in source.iterdir() if p.name not in {"__pycache__", "pip"}
                and not (p.name.startswith("pip-") and p.name.endswith(".dist-info"))]
    for entry in selected:
        nodes = [entry, *entry.rglob("*")] if entry.is_dir() else [entry]
        for path in nodes:
            if path.is_symlink() or path.suffix in {".so", ".pyd", ".dylib", ".pth"}:
                raise RuntimeError(f"Forge portable bundle cannot include {path.name}.")
        if entry.name.endswith(".dist-info"):
            wheel = Parser().parsestr((entry / "WHEEL").read_text())
            tags = wheel.get_all("Tag", [])
            if wheel.get("Root-Is-Purelib", "").lower() != "true" or not tags or any(
                not tag.endswith("-none-any") for tag in tags
            ):
                raise RuntimeError(f"Forge dependency is not a pure portable wheel: {entry.name}.")
    destination.mkdir(parents=True, exist_ok=False)
    for entry in selected:
        target = destination / entry.name
        if entry.is_dir():
            shutil.copytree(entry, target, ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
        elif entry.suffix != ".pyc":
            shutil.copy2(entry, target)

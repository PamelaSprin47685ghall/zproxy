#!/usr/bin/python3
"""Root-owned control helper for a single ephemeral cloud-browser session on HND0.

zlite invokes this via sudo with JSON on stdin. It starts/stops a transient
systemd service running as the unprivileged zlite-browser user. Secrets stay
in stdin/session.json and never appear in process arguments or stdout.
"""
import json
import os
import re
import secrets
import shutil
import subprocess
import sys
import time
import urllib.request
from pathlib import Path
import pwd

BROWSER_USER = "zlite-browser"
BROWSER_HOME = Path("/var/lib/zlite-hnd-browser")
SESSIONS_DIR = BROWSER_HOME / "sessions"
RUNNER = "/usr/local/lib/zlite-hnd/browser-run.py"
UNIT_PREFIX = "zlite-hnd-browser-"
SESSION_ID_RE = re.compile(r"^[a-f0-9]{16,64}$")
TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]{32,128}$")
URL_PREFIX = "https://accounts.google.com/"


def fail(message, code=1):
    print(json.dumps({"ok": False, "error": str(message)}))
    sys.exit(code)


def read_payload():
    raw = sys.stdin.read(64 * 1024)
    try:
        payload = json.loads(raw)
    except Exception:
        fail("invalid JSON control payload")
    if not isinstance(payload, dict):
        fail("control payload must be an object")
    session_id = str(payload.get("sessionId") or "")
    if not SESSION_ID_RE.match(session_id):
        fail("invalid sessionId")
    return payload, session_id


def browser_ids():
    try:
        pw = pwd.getpwnam(BROWSER_USER)
    except KeyError:
        fail(f"required user {BROWSER_USER} is missing")
    return pw.pw_uid, pw.pw_gid


def run(cmd, input_text=None, timeout=30):
    proc = subprocess.run(cmd, input=input_text, text=True, capture_output=True, timeout=timeout)
    return proc


def list_browser_units():
    proc = run(["systemctl", "list-units", "--all", "--plain", "--no-legend", UNIT_PREFIX + "*.service"], timeout=15)
    units = []
    if proc.returncode == 0:
        for line in proc.stdout.splitlines():
            parts = line.split()
            if parts and parts[0].startswith(UNIT_PREFIX) and parts[0].endswith(".service"):
                units.append(parts[0])
    return units


def stop_all_browser_units():
    for unit in list_browser_units():
        run(["systemctl", "stop", unit], timeout=20)
        run(["systemctl", "reset-failed", unit], timeout=10)
    if SESSIONS_DIR.exists():
        for child in SESSIONS_DIR.iterdir():
            shutil.rmtree(child, ignore_errors=True)
    clean_display_locks()


def clean_display_locks():
    # Only remove the Xvfb display lock when no browser-session Xvfb is alive.
    proc = run(["pgrep", "-u", BROWSER_USER, "-x", "Xvfb"], timeout=5)
    if proc.returncode != 0:
        for path in ("/tmp/.X99-lock", "/tmp/.X11-unix/X99"):
            try:
                Path(path).unlink()
            except FileNotFoundError:
                pass
            except Exception:
                pass


def wait_health(port, timeout=25):
    deadline = time.time() + timeout
    url = f"http://127.0.0.1:{int(port)}/api/health"
    last_error = ""
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(url, timeout=1.5) as resp:
                if 200 <= resp.status < 300:
                    return True, ""
                last_error = f"HTTP {resp.status}"
        except Exception as exc:
            last_error = str(exc)
        time.sleep(0.4)
    return False, last_error


def handle_start():
    payload, session_id = read_payload()
    try:
        port = int(payload.get("port"))
    except Exception:
        fail("invalid port")
    if port < 1024 or port > 65535:
        fail("port out of range")
    url = str(payload.get("url") or "")
    if not url.startswith(URL_PREFIX) or len(url) > 8192 or any(ord(ch) < 0x20 for ch in url):
        fail("only https://accounts.google.com/ authorization URLs are allowed")
    token = str(payload.get("token") or "")
    if not TOKEN_RE.match(token):
        fail("invalid session token")
    uid, gid = browser_ids()

    stop_all_browser_units()
    SESSIONS_DIR.mkdir(parents=True, exist_ok=True)
    try:
        os.chown(BROWSER_HOME, uid, gid)
        os.chmod(BROWSER_HOME, 0o700)
        os.chown(SESSIONS_DIR, uid, gid)
        os.chmod(SESSIONS_DIR, 0o700)
    except Exception as exc:
        fail(f"cannot prepare browser directory: {exc}")

    session_dir = SESSIONS_DIR / session_id
    try:
        session_dir.mkdir(mode=0o700, parents=False, exist_ok=False)
        os.chown(session_dir, uid, gid)
        os.chmod(session_dir, 0o700)
        session_file = session_dir / "session.json"
        session_file.write_text(json.dumps({
            "sessionId": session_id,
            "port": port,
            "url": url,
            "token": token,
            "masterToken": secrets.token_urlsafe(32),
        }), encoding="utf-8")
        os.chown(session_file, uid, gid)
        os.chmod(session_file, 0o600)
    except Exception as exc:
        shutil.rmtree(session_dir, ignore_errors=True)
        fail(f"cannot create browser session: {exc}")

    unit = UNIT_PREFIX + session_id + ".service"
    cmd = [
        "systemd-run",
        "--unit=" + UNIT_PREFIX + session_id,
        "--collect",
        "--property=KillMode=control-group",
        "--property=MemoryHigh=480M",
        "--property=MemoryMax=650M",
        "--property=CPUQuota=150%",
        "--property=TasksMax=256",
        f"--uid={uid}",
        f"--gid={gid}",
        f"--working-directory={BROWSER_HOME}",
        f"--setenv=HOME={BROWSER_HOME}",
        f"--setenv=DISPLAY=:99",
        "--setenv=LANG=C.UTF-8",
        "--setenv=LC_ALL=C.UTF-8",
        "/usr/bin/python3",
        RUNNER,
        session_id,
    ]
    try:
        proc = run(cmd, timeout=30)
    except Exception as exc:
        shutil.rmtree(session_dir, ignore_errors=True)
        fail(f"systemd-run failed: {exc}")
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or "").strip().replace("\n", " ")[:240]
        shutil.rmtree(session_dir, ignore_errors=True)
        fail(f"cannot launch browser unit: {detail or 'systemd-run exited nonzero'}")

    healthy, detail = wait_health(port, timeout=25)
    if not healthy:
        run(["systemctl", "stop", unit], timeout=20)
        run(["systemctl", "reset-failed", unit], timeout=10)
        shutil.rmtree(session_dir, ignore_errors=True)
        clean_display_locks()
        fail(f"browser session did not become ready ({detail or 'timeout'})")
    print(json.dumps({"ok": True, "sessionId": session_id, "port": port}))


def handle_stop():
    _, session_id = read_payload()
    unit = UNIT_PREFIX + session_id + ".service"
    run(["systemctl", "stop", unit], timeout=25)
    run(["systemctl", "reset-failed", unit], timeout=10)
    session_dir = SESSIONS_DIR / session_id
    shutil.rmtree(session_dir, ignore_errors=True)
    clean_display_locks()
    print(json.dumps({"ok": True, "sessionId": session_id}))


def main():
    if os.geteuid() != 0:
        fail("must run as root")
    if len(sys.argv) != 2 or sys.argv[1] not in ("start", "stop"):
        fail("usage: zlite-browser-ctl start|stop")
    if sys.argv[1] == "start":
        handle_start()
    else:
        handle_stop()


if __name__ == "__main__":
    main()

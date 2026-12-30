#!/usr/bin/python3
"""Launch one ephemeral Xvfb + Openbox + Firefox ESR + Selkies session.

Runs as the unprivileged zlite-browser user. Selkies streams the display over
plain WebSocket over TLS 443 (via Caddy) — no UDP/WebRTC media ports — so the
transport is equivalent to ordinary HTTPS/SSL and campus-firewall friendly.
"""
import json
import os
import secrets
import shutil
import subprocess
import sys
import time
from pathlib import Path

BROWSER_HOME = Path("/var/lib/zlite-hnd-browser")
SESSIONS_DIR = BROWSER_HOME / "sessions"
DISPLAY = ":99"
SELKIES_BIN = "/usr/bin/selkies"
FIREFOX_BIN = "/opt/firefox-esr/firefox"
XVFB_BIN = "/usr/bin/Xvfb"
OPENBOX_BIN = "/usr/bin/openbox"
XAUTH_BIN = "/usr/bin/xauth"
FRAME_ANCESTORS = "https://ai.kw92.edu.kg"


def ensure_dir(path, mode=0o700):
    path.mkdir(parents=True, exist_ok=True, mode=mode)
    try:
        os.chmod(path, mode)
    except Exception:
        pass


def run_bg(cmd, log_path, env, cwd=None):
    log = open(log_path, "ab", buffering=0)
    return subprocess.Popen(cmd, stdout=log, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, env=env, cwd=cwd)


def main():
    if len(sys.argv) != 2:
        raise SystemExit(2)
    session_id = sys.argv[1]
    session_dir = SESSIONS_DIR / session_id
    config = json.loads((session_dir / "session.json").read_text(encoding="utf-8"))
    port = int(config["port"])
    url = str(config["url"])
    session_token = str(config["token"])
    master_token = str(config["masterToken"])

    home_dir = session_dir / "home"
    config_dir = session_dir / "config"
    cache_dir = session_dir / "cache"
    data_dir = session_dir / "data"
    state_dir = session_dir / "state"
    runtime_dir = session_dir / "run"
    profile_dir = session_dir / "profile"
    for path in (home_dir, config_dir, cache_dir, data_dir, state_dir, runtime_dir, profile_dir):
        ensure_dir(path)

    xauth_path = session_dir / "xauth"
    base_env = {
        "PATH": "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
        "HOME": str(home_dir),
        "XDG_CONFIG_HOME": str(config_dir),
        "XDG_CACHE_HOME": str(cache_dir),
        "XDG_DATA_HOME": str(data_dir),
        "XDG_STATE_HOME": str(state_dir),
        "XDG_RUNTIME_DIR": str(runtime_dir),
        "DISPLAY": DISPLAY,
        "XAUTHORITY": str(xauth_path),
        "LANG": "C.UTF-8",
        "LC_ALL": "C.UTF-8",
        "MOZ_ENABLE_WAYLAND": "0",
        "MOZ_CRASHREPORTER_DISABLE": "1",
        "MOZ_CRASHREPORTER": "0",
        "GTK_USE_PORTAL": "0",
    }

    # X11 authority cookie restricted to this session user.
    cookie = secrets.token_hex(16)
    if os.path.exists(XAUTH_BIN):
        xauth_env = dict(base_env)
        xauth_env.pop("DISPLAY", None)
        p = subprocess.run([XAUTH_BIN, "-f", str(xauth_path), "add", DISPLAY, ".", cookie], env=xauth_env, capture_output=True, text=True)
        if p.returncode != 0:
            # Fallback to Xvfb without auth only if xauth is unavailable/broken.
            xauth_path = None
    else:
        xauth_path = None

    xvfb_args = [XVFB_BIN, DISPLAY, "-screen", "0", "1280x800x24", "-nolisten", "tcp"]
    if xauth_path is not None:
        xvfb_args += ["-auth", str(xauth_path)]
    else:
        base_env.pop("XAUTHORITY", None)
        xvfb_args += ["-ac"]
    xvfb = run_bg(xvfb_args, session_dir / "xvfb.log", base_env)

    # Wait for the X11 socket/display to be ready.
    deadline = time.time() + 8
    while time.time() < deadline:
        if Path("/tmp/.X11-unix/X99").exists() and xvfb.poll() is None:
            break
        time.sleep(0.1)
    if xvfb.poll() is not None:
        raise SystemExit("Xvfb exited before display was ready")

    openbox = run_bg([OPENBOX_BIN, "--sm-disable"], session_dir / "openbox.log", base_env)

    # Minimal profile prefs: no telemetry/default-browser prompt/update checks; real full browser UI.
    user_js = "\n".join([
        'user_pref("browser.shell.checkDefaultBrowser", false);',
        'user_pref("browser.startup.homepage_override.mstone", "ignore");',
        'user_pref("datareporting.healthreport.uploadEnabled", false);',
        'user_pref("datareporting.policy.dataSubmissionEnabled", false);',
        'user_pref("toolkit.telemetry.enabled", false);',
        'user_pref("browser.tabs.warnOnClose", false);',
        'user_pref("browser.warnOnQuit", false);',
        'user_pref("browser.sessionstore.resume_from_crash", false);',
        'user_pref("app.update.enabled", false);',
        'user_pref("extensions.update.enabled", false);',
        'user_pref("gfx.webrender.software", true);',
        'user_pref("layers.acceleration.disabled", true);',
    ]) + "\n"
    (profile_dir / "user.js").write_text(user_js, encoding="utf-8")
    os.chmod(profile_dir / "user.js", 0o600)

    firefox = run_bg(
        [FIREFOX_BIN, "--no-remote", "--profile", str(profile_dir), "--width", "1280", "--height", "800", url],
        session_dir / "firefox.log",
        base_env,
        cwd=str(home_dir),
    )

    # Selkies secure-mode session tokens: only the one controller token, never master.
    tokens_file = session_dir / "tokens.json"
    tokens_file.write_text(json.dumps({session_token: {"role": "controller", "slot": None}}), encoding="utf-8")
    os.chmod(tokens_file, 0o600)

    selkies_env = dict(base_env)
    selkies_env.update({
        "SELKIES_MASTER_TOKEN": master_token,
        "SELKIES_ENABLE_BASIC_AUTH": "false",
        "SELKIES_MODE": "websockets",
        "SELKIES_ENABLE_DUAL_MODE": "false",
        "SELKIES_AUDIO_ENABLED": "false",
        "SELKIES_MICROPHONE_ENABLED": "false",
        "SELKIES_WEBCAM_ENABLED": "false",
        "SELKIES_GAMEPAD_ENABLED": "false",
        "SELKIES_ENABLE_CLIPBOARD": "false",
        "SELKIES_ENABLE_BINARY_CLIPBOARD": "false",
        "SELKIES_CLIPBOARD_SEAMLESS": "false",
        "SELKIES_ENABLE_SHARING": "false",
        "SELKIES_ENABLE_COLLAB": "false",
        "SELKIES_PRINTING_ENABLED": "false",
        "SELKIES_ENABLE_RESIZE": "false",
        "SELKIES_ENCODER": "h264enc",
        "SELKIES_USE_CPU": "true",
        "SELKIES_FRAMERATE": "12-12",
        "SELKIES_VIDEO_BITRATE": "1200-1200",
        "SELKIES_RATE_CONTROL_MODE": "cbr",
        "SELKIES_VIDEO_LOSSLESS_STILL": "true",
        "SELKIES_FRAME_ANCESTORS": FRAME_ANCESTORS,
        "SELKIES_ALLOWED_ORIGINS": "",
    })

    cmd = [
        SELKIES_BIN,
        "--addr=127.0.0.1",
        f"--port={port}",
        "--mode=websockets",
        "--enable-dual-mode=false",
        "--enable-basic-auth=false",
        "--enable-sharing=false",
        "--enable-collab=false",
        "--printing-enabled=false",
        "--audio-enabled=false",
        "--microphone-enabled=false",
        "--webcam-enabled=false",
        "--gamepad-enabled=false",
        "--enable-clipboard=false",
        "--enable-binary-clipboard=false",
        "--clipboard-seamless=false",
        "--enable-resize=false",
        "--encoder=h264enc",
        "--use-cpu=true",
        "--framerate=12-12",
        "--video-bitrate=1200-1200",
        "--rate-control-mode=cbr",
        "--video-lossless-still",
        f"--frame-ancestors={FRAME_ANCESTORS}",
        f"--tokens-file={tokens_file}",
    ]
    os.execve(cmd[0], cmd, selkies_env)


if __name__ == "__main__":
    main()

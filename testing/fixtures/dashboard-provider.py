"""Native CLI stand-in for a private dashboard PTY. Never contacts a provider."""

import json
import os
import select
import signal
import sys
import time
from pathlib import Path

home = Path(os.environ["HOME"])
tool = Path(sys.argv[0]).name
args = sys.argv[1:]
assert (home / ".dojo/config.toml").is_file()

if tool == "xdg-open":
    assert args == ["https://auth.openai.com/codex/device"]
    (home / "opened-trusted-device-site").touch()
elif tool == "claude" and args[:2] == ["auth", "status"]:
    scoped = os.environ.get("CLAUDE_CONFIG_DIR")
    result = {
        "loggedIn": bool(scoped),
        "authMethod": "claude.ai",
        "email": "work@example.invalid" if scoped else None,
        "configDirectory": scoped,
    }
    print(json.dumps(result))
elif tool == "claude" and args == ["auth", "login", "--help"]:
    if (home / "unsupported-help").exists():
        print("error: unknown command 'login'", file=sys.stderr)
        sys.exit(1)
    if (home / "older-claude").exists():
        print("Usage: claude auth login [options]")
    else:
        print("Usage: claude auth login [options]\n  --email <email>  Pre-fill email")
elif tool == "claude" and args[:2] == ["auth", "login"]:
    assert all(os.isatty(fd) for fd in (0, 1, 2))
    if (home / "older-claude").exists():
        assert "--email" not in args
    (home / "provider-started").touch()
    if (home / "test-untrusted-link").exists():
        print("https://untrusted.invalid/oauth/authorize", flush=True)
        print("Paste code here if prompted >", flush=True)
        (home / "unsafe-prompt-ready").touch()
        time.sleep(15)
        sys.exit(1)
    if (home / "older-claude").exists():
        print(
            "https://claude.com/cai/oauth/authorize?client_id=9d1c250a-e61b-44d9-88ed-5944d1962f5e&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback",
            flush=True,
        )
    else:
        # Claude Code 2.1 packs the link's parameters and prints it as a terminal hyperlink.
        link = "https://claude.ai/oauth/authorize?z-SyntheticPkceChallengeForDojoTestsOnly00000"
        print(f"\x1b]8;;{link}\x07{link}\x1b]8;;\x07", flush=True)
    print("Paste code here if prompted >", end="", flush=True)
    assert select.select([0], [], [], 15)[0], "No return code was pasted"
    assert sys.stdin.readline().strip() == "SYNTHETIC_DOJO_BROWSER_RETURN"
    print("Successfully logged in", flush=True)
elif tool == "codex" and args == ["version"]:
    print("codex-cli 0.144.3")
elif tool == "codex" and "stdio://" in args:
    for line in sys.stdin:
        req = json.loads(line)
        if "id" not in req:
            continue
        result = (
            {"userAgent": "codex_cli_rs/0.144.3"}
            if req["method"] == "initialize"
            else {
                "account": {"type": "chatgpt", "email": "studio@example.invalid"}
                if "studio" in os.environ.get("CODEX_HOME", "")
                else None
            }
        )
        print(json.dumps({"id": req["id"], "result": result}), flush=True)
elif tool == "codex" and args == ["login", "--device-auth"]:
    assert all(os.isatty(fd) for fd in (0, 1, 2))
    active = home / "device-login-active"
    active.touch()
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(1))
    try:
        print(
            "Welcome to Codex [v0.144.3]\n1. Open this link in your browser and sign in to your account\n   https://auth.openai.com/codex/device\n2. Enter this one-time code (expires in 15 minutes)\n   TEST-ONLY",
            flush=True,
        )
        print("UNTRUSTED_FIXTURE_OUTPUT https://untrusted.invalid/redirect", flush=True)
        deadline = time.monotonic() + 12
        while not (home / "approve-codex").exists() and time.monotonic() < deadline:
            time.sleep(0.02)
        if not (home / "approve-codex").exists():
            sys.exit(1)
        print("Successfully logged in", flush=True)
    finally:
        active.unlink(missing_ok=True)
else:
    sys.exit(1)

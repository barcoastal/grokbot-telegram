#!/usr/bin/env python3
"""Download one Telegram file onto the box by file_id.

Usage:
  scripts/fetch-telegram-file.py <file_id> [out_dir] [--name <file_name>]

- file_id comes from message.attachments[].file_id in the wake payload.
- out_dir defaults to /workspace/telegram-inbox/<YYYY-MM-DD> (box-local date).
- --name is the sender's file_name (untrusted); it is sanitized and only used for the extension
  and a readable suffix.
- Reads TELEGRAM_BOT_TOKEN from the environment or from this repo's .env.
- Prints ONLY the saved absolute path on stdout. Errors go to stderr as one short line
  and never include the token or a download URL. Exit codes: 0 ok, 2 usage, 3 too large,
  4 Telegram error, 5 network/IO error.
- The Bot API serves files up to 20 MB; larger files must be sent another way.
"""
import datetime
import json
import os
import re
import sys
import urllib.error
import urllib.request

LIMIT = 20 * 1024 * 1024
# Override only for tests against a local stub; never point this at another host in production.
API_BASE = os.environ.get("TELEGRAM_API_BASE", "").rstrip("/")
if not re.fullmatch(r"http://(127\.0\.0\.1|localhost)(:\d+)?", API_BASE):
    API_BASE = "https://api.telegram.org"
REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FILE_ID = re.compile(r"^[A-Za-z0-9_-]{1,256}$")


def fail(code, msg):
    sys.stderr.write(f"fetch-telegram-file: {msg}\n")
    sys.exit(code)


def token():
    value = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()
    if not value:
        try:
            with open(os.path.join(REPO, ".env"), encoding="utf-8") as fh:
                for line in fh:
                    line = line.strip()
                    if line.startswith("TELEGRAM_BOT_TOKEN="):
                        value = line.split("=", 1)[1].strip().strip('"').strip("'")
        except OSError:
            pass
    if not re.fullmatch(r"\d+:[A-Za-z0-9_-]{30,}", value or ""):
        fail(2, "TELEGRAM_BOT_TOKEN missing or malformed in environment/.env")
    return value


def safe_name(name):
    name = os.path.basename(name or "")
    name = re.sub(r"[^\w.\-]+", "_", name, flags=re.UNICODE).strip("._")
    return name[:100]


def main(argv):
    args = list(argv)
    name = None
    if "--name" in args:
        i = args.index("--name")
        if i + 1 >= len(args):
            fail(2, "--name needs a value")
        name = args[i + 1]
        del args[i:i + 2]
    if not args or len(args) > 2 or args[0] in ("-h", "--help"):
        sys.stderr.write(__doc__)
        sys.exit(2)
    file_id = args[0]
    if not FILE_ID.match(file_id):
        fail(2, "bad file_id")
    out_dir = args[1] if len(args) > 1 else os.path.join(
        "/workspace/telegram-inbox", datetime.date.today().isoformat())

    tok = token()
    api = f"{API_BASE}/bot{tok}/getFile"
    req = urllib.request.Request(api, data=json.dumps({"file_id": file_id}).encode(),
                                 headers={"content-type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            data = json.load(resp)
    except urllib.error.HTTPError as err:
        try:
            desc = json.load(err).get("description", "")
        except Exception:
            desc = ""
        if "too big" in desc.lower():
            fail(3, "file is over the Bot API 20 MB limit")
        fail(4, f"getFile failed ({err.code}) {desc[:120]}")
    except Exception as err:  # never echo the URL
        fail(5, f"getFile unreachable ({type(err).__name__})")
    if not data.get("ok"):
        fail(4, f"getFile failed {str(data.get('description', ''))[:120]}")
    result = data.get("result") or {}
    path = result.get("file_path") or ""
    size = result.get("file_size")
    if isinstance(size, int) and size > LIMIT:
        fail(3, "file is over the Bot API 20 MB limit")
    if not re.fullmatch(r"[A-Za-z0-9_./-]{1,512}", path) or ".." in path:
        fail(4, "getFile returned no usable file_path")

    base = safe_name(name) or safe_name(path) or "file"
    uniq = re.sub(r"[^A-Za-z0-9_-]", "", str(result.get("file_unique_id") or file_id))[-16:]
    stamp = datetime.datetime.now().strftime("%H%M%S")
    os.makedirs(out_dir, exist_ok=True)
    dest = os.path.abspath(os.path.join(out_dir, f"{stamp}-{uniq}-{base}"))
    tmp = dest + ".part"
    try:
        with urllib.request.urlopen(f"{API_BASE}/file/bot{tok}/{path}", timeout=120) as resp, \
                open(tmp, "wb") as out:
            total = 0
            while True:
                chunk = resp.read(1 << 16)
                if not chunk:
                    break
                total += len(chunk)
                if total > LIMIT:
                    raise ValueError("too large")
                out.write(chunk)
        os.replace(tmp, dest)
    except ValueError:
        os.path.exists(tmp) and os.remove(tmp)
        fail(3, "file is over the Bot API 20 MB limit")
    except urllib.error.HTTPError as err:
        os.path.exists(tmp) and os.remove(tmp)
        fail(4, f"download failed ({err.code})")
    except Exception as err:
        os.path.exists(tmp) and os.remove(tmp)
        fail(5, f"download failed ({type(err).__name__})")
    print(dest)


if __name__ == "__main__":
    main(sys.argv[1:])

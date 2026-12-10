"""Check that all six services answer on their assigned ports.

Usage: .venv\\Scripts\\python scripts\\check_services.py
Exit code 0 only if every service is up and every API reports its database as reachable.
"""
import json
import sys
import urllib.error
import urllib.request

SERVICES = [
    ("Messenger frontend", "http://localhost:3100/", "html"),
    ("Booking frontend", "http://localhost:3101/", "html"),
    ("Inventory frontend", "http://localhost:3102/", "html"),
    ("MySQL API", "http://localhost:8101/api/health", "api"),
    ("MongoDB API", "http://localhost:8102/api/health", "api"),
    ("SQLite API", "http://localhost:8103/api/health", "api"),
]


def check(url: str, kind: str) -> tuple[bool, str]:
    try:
        with urllib.request.urlopen(url, timeout=4) as res:
            body = res.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", "replace")
        return False, f"HTTP {exc.code} {body[:120]}"
    except OSError as exc:
        return False, f"not reachable ({exc.__class__.__name__})"
    if kind == "html":
        title = body.split("<title>")[1].split("</title>")[0] if "<title>" in body else "?"
        return True, f"page '{title}'"
    data = json.loads(body)
    extra = f", replica set {data['replica_set']}" if data.get("replica_set") else ""
    return data.get("status") == "ok", f"{data.get('database')} {data.get('server_version')}{extra}"


def main() -> int:
    ok_all = True
    for name, url, kind in SERVICES:
        ok, info = check(url, kind)
        ok_all &= ok
        port = url.split(":")[2].split("/")[0]
        print(f"  [{'UP ' if ok else 'DOWN'}] {port}  {name:<20} {info}")
    print("All six services are running." if ok_all else "Some services are not running.")
    return 0 if ok_all else 1


if __name__ == "__main__":
    sys.exit(main())

"""Inventory literal HTTP/WS endpoints in the standalone runtime and provider surfaces."""
import json
from pathlib import Path
import re
import sys
from urllib.parse import urlsplit

source, evidence = map(Path, sys.argv[1:])
standalone = source / "web/standalone"
runtime = standalone / "src"
suffixes = {".js", ".jsx", ".ts", ".tsx", ".css", ".html", ".json", ".svg"}
paths = sorted(path for path in runtime.rglob("*")
               if path.is_file() and path.suffix in suffixes and
               ".test." not in path.name and ".spec." not in path.name and
               "fixtures" not in path.relative_to(runtime).parts)
paths.extend([standalone / "index.html", standalone / ".env.example",
              source / ".github/workflows/release.yml",
              source / ".github/workflows/deploy-demo.yml",
              source / "web/backend/src/server.ts"])
pattern = re.compile(r"https?://[^\s\"'<>\\)]+|wss?://[^\s\"'<>\\)]+")
results = {}
for path in paths:
    if not path.is_file():
        continue
    for number, line in enumerate(path.read_text(encoding="utf-8", errors="replace").splitlines(), 1):
        for literal in pattern.findall(line):
            url = literal.rstrip(".,;]" + chr(96))
            try:
                host = urlsplit(url).hostname
            except ValueError:
                host = None
            if host in ("127.0.0.1", "localhost", "::1", "www.w3.org"):
                continue
            results.setdefault(url, set()).add(f"{path.relative_to(source).as_posix()}:{number}")
(out := evidence / "static-external-origins.json").write_text(json.dumps({
    "scope": "Standalone runtime src, index, config examples, public deploy recipes and reference backend",
    "note": "Lexical candidates include docs links, optional settings, templates and comments. Browser traces identify attempted runtime use.",
    "literals": {url: sorted(locations) for url, locations in sorted(results.items())},
}, indent=2) + "\n", encoding="utf-8")
print("E05_STATIC_URLS " + json.dumps({url: sorted(locations) for url, locations in sorted(results.items())}))
print(f"Static audit recorded {len(results)} distinct non-loopback HTTP or WebSocket literals to {out.name}.")

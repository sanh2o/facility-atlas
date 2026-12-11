"""Stateless HTTP API and static frontend. No database and no server-side writes."""

from __future__ import annotations

import argparse
import json
import mimetypes
import threading
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from .catalog import ledger, load_packs, load_robotatlas_tasks, load_shared, validate_pack, validate_shared
from .engine import simulate

FRONTEND = Path(__file__).resolve().parent.parent / "frontend"
MAX_BODY = 512 * 1024
SIM_SLOTS = threading.BoundedSemaphore(2)
PACKS = load_packs()
SHARED = load_shared()
ROBOTATLAS_TASKS = load_robotatlas_tasks()


class Handler(BaseHTTPRequestHandler):
    server_version = "FacilityAtlas"
    sys_version = ""

    def log_message(self, fmt: str, *args: object) -> None:
        print(f"{self.log_date_time_string()} {fmt % args}", flush=True)

    def _send(self, status: int, body: bytes, content_type: str, head_only: bool = False) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'")
        self.send_header("Referrer-Policy", "no-referrer")
        self.end_headers()
        if not head_only:
            self.wfile.write(body)

    def _json(self, payload: object, status: int = 200, head_only: bool = False) -> None:
        self._send(status, json.dumps(payload, ensure_ascii=False, allow_nan=False).encode(), "application/json; charset=utf-8", head_only=head_only)

    def do_HEAD(self) -> None:
        self._handle_get(head_only=True)

    def do_GET(self) -> None:
        self._handle_get(head_only=False)

    def _handle_get(self, head_only: bool = False) -> None:
        url = urlparse(self.path)
        if url.path == "/api/health":
            return self._json({"ok": True, "packs": sorted(PACKS)}, head_only=head_only)
        if url.path == "/api/packs":
            return self._json({
                "packs": [{
                    "id": p["id"], "name": p["name"], "description": p.get("description", ""),
                    "unit": p["unit"], "category": p.get("category", "Logistics & Warehouse"),
                    "environment_type": p.get("environment_type", ""),
                    "space_profile": p.get("space_profile", "warehouse"),
                    "source": p.get("source", ""), "limits": p.get("limits", []),
                    "defaults": p["defaults"], "products": p["products"], "steps": p["steps"],
                } for p in PACKS.values()],
                "regions": {k: v["name"] for k, v in SHARED["regions"].items()},
                "evidence_classes": SHARED["evidence_classes"],
                "rule_statuses": SHARED["rule_statuses"],
                "robotatlas_tasks": ROBOTATLAS_TASKS,
            }, head_only=head_only)
        if url.path == "/api/ledger":
            query = parse_qs(url.query)
            pack = PACKS.get(query.get("pack", [""])[0])
            if pack is None:
                return self._json({"error": "unknown pack"}, 404, head_only=head_only)
            return self._json({"rows": ledger(pack, SHARED, query.get("region", [None])[0])}, head_only=head_only)
        if url.path.startswith("/api/"):
            return self._json({"error": "not found"}, 404, head_only=head_only)
        name = "index.html" if url.path == "/" else url.path.lstrip("/")
        target = (FRONTEND / name).resolve()
        if not target.is_relative_to(FRONTEND) or not target.is_file():
            return self._send(404, b"Not found", "text/plain", head_only=head_only)
        kind = mimetypes.guess_type(target.name)[0] or "application/octet-stream"
        self._send(200, target.read_bytes(), f"{kind}; charset=utf-8" if kind.startswith("text/") or kind.endswith("javascript") else kind, head_only=head_only)

    def do_POST(self) -> None:
        if urlparse(self.path).path != "/api/simulate":
            return self._json({"error": "not found"}, 404)
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            return self._json({"error": "bad length"}, 400)
        if length <= 0 or length > MAX_BODY:
            return self._json({"error": "body must be 1 byte to 512 KB"}, 413)
        try:
            scenario = json.loads(self.rfile.read(length))
            if not isinstance(scenario, dict):
                raise ValueError("scenario must be a JSON object")
            pack = PACKS.get(scenario.get("pack"))
            if pack is None:
                return self._json({"error": "unknown pack"}, 400)
            if not SIM_SLOTS.acquire(timeout=20):
                return self._json({"error": "server busy, try again"}, int(HTTPStatus.SERVICE_UNAVAILABLE))
            try:
                result = simulate(pack, SHARED, scenario)
            finally:
                SIM_SLOTS.release()
            body = json.dumps(result, ensure_ascii=False, allow_nan=False).encode()
            return self._send(200, body, "application/json; charset=utf-8")
        except (ValueError, KeyError, TypeError, IndexError, AttributeError, ZeroDivisionError, OverflowError, RecursionError) as exc:
            return self._json({"error": f"invalid scenario: {exc}"}, 400)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8768)
    args = parser.parse_args()
    errors = validate_shared(SHARED) + [e for p in PACKS.values() for e in validate_pack(p, SHARED)]
    if errors:
        raise SystemExit("Pack validation failed:\n" + "\n".join(errors))
    ThreadingHTTPServer((args.host, args.port), Handler).serve_forever()


if __name__ == "__main__":
    main()

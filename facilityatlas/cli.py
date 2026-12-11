"""Command line for agents and scripts.

python3 -m facilityatlas.cli check
python3 -m facilityatlas.cli run fresh_produce [scenario.json]
python3 -m facilityatlas.cli ledger fresh_produce
python3 -m facilityatlas.cli readme    (regenerate the manifest block in README.md)
"""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

from .catalog import ledger, load_packs, load_shared, validate_pack, validate_shared
from .engine import simulate


README = Path(__file__).resolve().parent.parent / "README.md"
BLOCK = re.compile(r"(<!-- AUTO:MANIFEST:START -->\n).*?(<!-- AUTO:MANIFEST:END -->)", re.S)


def manifest(packs: dict, shared: dict) -> dict:
    """Facts about the current catalog. README.md embeds this so it cannot silently drift."""
    return {
        "schema_version": shared["schema_version"],
        "port": 8768,
        "packs": [
            {"id": p["id"], "name": p["name"], "unit": p["unit"], "products": [x["id"] for x in p["products"]],
             "steps": [x["id"] for x in p["steps"]], "uncertain_inputs_all_regions": len(ledger(p, shared))}
            for p in packs.values()
        ],
        "regions": sorted(shared["regions"]),
        "rules": sorted(r["id"] for r in shared["rules"]),
        "evidence_classes": sorted(shared["evidence_classes"]),
        "rule_statuses": sorted(shared["rule_statuses"]),
    }


def readme_block(packs: dict, shared: dict) -> str:
    return "```json\n" + json.dumps(manifest(packs, shared), indent=1) + "\n```\n"


def readme_current(packs: dict, shared: dict) -> bool:
    match = BLOCK.search(README.read_text(encoding="utf-8"))
    return bool(match) and match.group(0) == match.group(1) + readme_block(packs, shared) + match.group(2)


def main(argv: list[str]) -> int:
    packs, shared = load_packs(), load_shared()
    command = argv[0] if argv else "check"
    if command == "readme":
        text = README.read_text(encoding="utf-8")
        README.write_text(BLOCK.sub(lambda m: m.group(1) + readme_block(packs, shared) + m.group(2), text), encoding="utf-8")
        print("README manifest updated")
        return 0
    if command == "check":
        errors = validate_shared(shared) + [f"{p['id']}: {e}" for p in packs.values() for e in validate_pack(p, shared)]
        for pack in packs.values():
            try:
                simulate(pack, shared, {"pack": pack["id"], "settings": {"trials": 20}})
            except Exception as exc:  # A check must report every failure rather than stop at the first.
                errors.append(f"{pack['id']}: simulation failed: {exc}")
        if not readme_current(packs, shared):
            errors.append("README.md manifest is stale: run python3 -m facilityatlas.cli readme")
        print("\n".join(errors) if errors else f"OK: {len(packs)} packs valid and simulated")
        return 1 if errors else 0
    if command == "run" and len(argv) >= 2:
        scenario = json.load(open(argv[2], encoding="utf-8")) if len(argv) > 2 else {}
        scenario["pack"] = argv[1]
        print(json.dumps(simulate(packs[argv[1]], shared, scenario), indent=1))
        return 0
    if command == "ledger" and len(argv) >= 2:
        print(json.dumps(ledger(packs[argv[1]], shared), indent=1))
        return 0
    print(__doc__)
    return 2


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))

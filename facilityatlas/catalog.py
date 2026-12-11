"""Load, validate, patch and flatten domain packs. Packs are plain JSON in main/packs/."""

from __future__ import annotations

import copy
import json
from pathlib import Path
from typing import Any

PACK_DIR = Path(__file__).resolve().parent.parent / "packs"
MODES = ("human", "hybrid", "robot")
SPACE_PROFILE_NAMES = ("warehouse", "commercial", "service", "domestic")
RULE_WHEN = {"always", "robot", "manual", "food"}
RATE_FIELDS = ("rate", "capex", "damage_pct", "trl")
DAILY_FIELDS = ("hours", "capex", "trl")


def is_tri(value: Any) -> bool:
    return (
        isinstance(value, list)
        and len(value) == 3
        and all(isinstance(x, (int, float)) and not isinstance(x, bool) for x in value)
    )


def load_shared() -> dict[str, Any]:
    return json.loads((PACK_DIR / "_shared.json").read_text(encoding="utf-8"))


def load_robotatlas_tasks() -> list[dict[str, Any]]:
    path = PACK_DIR / "_robotatlas_tasks.json"
    if not path.is_file():
        return []
    return json.loads(path.read_text(encoding="utf-8")).get("tasks", [])


def load_packs() -> dict[str, dict[str, Any]]:
    packs: dict[str, dict[str, Any]] = {}
    for path in sorted(PACK_DIR.glob("*.json")):
        if path.name.startswith("_"):
            continue
        pack = json.loads(path.read_text(encoding="utf-8"))
        packs[pack["id"]] = pack
    return packs


def _check_tri(errors: list[str], where: str, value: Any) -> None:
    if not is_tri(value):
        errors.append(f"{where}: expected [low, mode, high]")
    elif not value[0] <= value[1] <= value[2]:
        errors.append(f"{where}: needs low <= mode <= high, got {value}")


def validate_pack(pack: dict[str, Any], shared: dict[str, Any] | None = None) -> list[str]:
    """Return a list of human-readable errors. An empty list means the pack is valid."""
    shared = shared or load_shared()
    errors: list[str] = []
    for key in ("id", "name", "unit", "products", "steps", "defaults", "lot_qty", "pallet_qty"):
        if key not in pack:
            errors.append(f"pack: missing '{key}'")
    if errors:
        return errors

    product_ids = [p.get("id") for p in pack["products"]]
    if len(set(product_ids)) != len(product_ids):
        errors.append("products: duplicate id")
    for product in pack["products"]:
        where = f"products.{product.get('id')}"
        _check_tri(errors, f"{where}.value_per_unit", product.get("value_per_unit"))
        temp = product.get("storage", {}).get("temp_c")
        if not (isinstance(temp, list) and len(temp) == 2 and temp[0] <= temp[1]):
            errors.append(f"{where}.storage.temp_c: expected [min, max]")

    step_ids = [s.get("id") for s in pack["steps"]]
    if len(set(step_ids)) != len(step_ids):
        errors.append("steps: duplicate id")
    for step in pack["steps"]:
        where = f"steps.{step.get('id')}"
        scope = step.get("products")
        if scope != "*" and not (isinstance(scope, list) and set(scope) <= set(product_ids)):
            errors.append(f"{where}.products: must be '*' or known product ids")
        options = step.get("options", {})
        if not options or not set(options) <= set(MODES):
            errors.append(f"{where}.options: use only {MODES}")
        fields = DAILY_FIELDS if step.get("kind") == "daily" else RATE_FIELDS
        for mode, option in options.items():
            for field in fields:
                _check_tri(errors, f"{where}.options.{mode}.{field}", option.get(field))
            if "rate" in fields and is_tri(option.get("rate")) and option["rate"][0] <= 0:
                errors.append(f"{where}.options.{mode}.rate: must be positive")
            if not isinstance(option.get("operators"), (int, float)):
                errors.append(f"{where}.options.{mode}.operators: expected a number")
        for pid, by_mode in step.get("overrides", {}).items():
            if pid not in product_ids:
                errors.append(f"{where}.overrides: unknown product '{pid}'")
            for mode, patch in by_mode.items():
                if mode not in options:
                    errors.append(f"{where}.overrides.{pid}: unknown mode '{mode}'")
                for field, value in patch.items():
                    if field in RATE_FIELDS:
                        _check_tri(errors, f"{where}.overrides.{pid}.{mode}.{field}", value)

    if "space_profile" in pack and pack["space_profile"] not in SPACE_PROFILE_NAMES:
        errors.append(f"pack.space_profile: use one of {SPACE_PROFILE_NAMES}")
    facility = pack["defaults"].get("facility", {})
    if facility.get("region") not in shared["regions"]:
        errors.append("defaults.facility.region: unknown region")
    for pid in pack["defaults"].get("demand", {}):
        if pid not in product_ids:
            errors.append(f"defaults.demand: unknown product '{pid}'")
    return errors


def validate_shared(shared: dict[str, Any]) -> list[str]:
    errors: list[str] = []
    for name, item in shared["globals"].items():
        _check_tri(errors, f"globals.{name}.v", item.get("v"))
    for region_id, region in shared["regions"].items():
        for name, item in region.items():
            if isinstance(item, dict):
                _check_tri(errors, f"regions.{region_id}.{name}.v", item.get("v"))
    for rule in shared["rules"]:
        if rule.get("when") not in RULE_WHEN:
            errors.append(f"rules.{rule.get('id')}.when: use one of {sorted(RULE_WHEN)}")
        if rule.get("status") not in shared["rule_statuses"]:
            errors.append(f"rules.{rule.get('id')}.status: unknown status")
    return errors


def _child(node: Any, part: str) -> Any:
    if isinstance(node, list):
        for item in node:
            if isinstance(item, dict) and item.get("id") == part:
                return item
        raise KeyError(part)
    return node[part]


def set_path(root: dict[str, Any], path: str, value: Any) -> None:
    """Set a dotted path. List items are addressed by their 'id', e.g. steps.wash.options.robot.rate."""
    parts = path.split(".")
    if any(part in ("__proto__", "__class__") for part in parts):
        raise KeyError(path)
    node: Any = root
    for part in parts[:-1]:
        node = _child(node, part)
    if not isinstance(node, dict):
        raise KeyError(path)
    node[parts[-1]] = value


def ledger(pack: dict[str, Any], shared: dict[str, Any], region: str | None = None) -> list[dict[str, Any]]:
    """Flatten every uncertain [low, mode, high] value into one row with its evidence class."""
    rows: list[dict[str, Any]] = []

    def walk(node: Any, path: str, ev: str, note: str, source: str, label: str) -> None:
        if isinstance(node, dict):
            ev = node.get("ev", ev)
            note = node.get("note", note)
            source = node.get("source", source)
            label = node.get("label", node.get("name", label))
            for key, value in node.items():
                if key in ("storage", "defaults", "rules"):
                    continue
                walk(value, f"{path}.{key}" if path else key, ev, note, source, label)
        elif isinstance(node, list):
            if is_tri(node):
                rows.append({"path": path, "label": label, "low": node[0], "mode": node[1], "high": node[2], "evidence": ev, "note": note, "source": source})
            else:
                for item in node:
                    if isinstance(item, dict) and "id" in item:
                        walk(item, f"{path}.{item['id']}", ev, note, source, label)

    walk(shared["globals"], "globals", "estimate", "", "", "")
    regions = {region: shared["regions"][region]} if region in shared["regions"] else shared["regions"]
    walk(regions, "regions", "estimate", "", "", "")
    walk({"products": pack["products"], "steps": pack["steps"]}, "", "estimate", "", "", "")
    return rows


def apply_scenario(pack: dict[str, Any], shared: dict[str, Any], scenario: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
    """Return patched copies of (pack, shared) with scenario additions and overrides applied."""
    pack = copy.deepcopy(pack)
    shared = copy.deepcopy(shared)
    meta = scenario.get("pack_meta")
    if isinstance(meta, dict):
        for field, limit in (("name", 80), ("unit", 24), ("description", 240)):
            val = meta.get(field)
            if isinstance(val, str) and val.strip():
                pack[field] = val.strip()[:limit]
        if "space_profile" in meta:
            if meta["space_profile"] not in SPACE_PROFILE_NAMES:
                raise ValueError(f"pack_meta.space_profile: use one of {SPACE_PROFILE_NAMES}")
            pack["space_profile"] = meta["space_profile"]
        if isinstance(meta.get("limits"), list):
            pack["limits"] = [str(x).strip()[:200] for x in meta["limits"][:12] if str(x).strip()]
    pack["products"].extend(copy.deepcopy(scenario.get("extra_products", [])))
    for step in copy.deepcopy(scenario.get("extra_steps", [])):
        after = step.pop("after", None)
        ids = [s["id"] for s in pack["steps"]]
        index = ids.index(after) + 1 if after in ids else len(ids)
        pack["steps"].insert(index, step)
    disabled = set(scenario.get("disabled_steps", []))
    pack["steps"] = [s for s in pack["steps"] if s["id"] not in disabled]

    for path, value in scenario.get("overrides", {}).items():
        target = shared if path.split(".")[0] in ("globals", "regions") else pack
        try:
            set_path(target, path, value)
        except (KeyError, TypeError) as exc:
            raise ValueError(f"override path not found: {path}") from exc

    errors = validate_pack(pack, shared) + validate_shared(shared)
    if errors:
        raise ValueError("; ".join(errors[:8]))
    return pack, shared

"""Read-only importer converting RobotAtlas workflows and tasks into FacilityAtlas packs.

Reads RobotAtlas's database ($ROBOTATLAS_DB, default ~/projects/RobotAtlas/main/data/robot_atlas.db) in strict read-only mode.
Never modifies RobotAtlas. Every generated number is tagged `ev: "estimate"` and carries
its RobotAtlas provenance in `note` so uncertainty and evidence standards stay intact.

Usage:
    python3 -m facilityatlas.import_robotatlas
"""

from __future__ import annotations

import json
import re
import os
import sqlite3
from pathlib import Path
from typing import Any

from .catalog import PACK_DIR, load_shared, validate_pack

ROBOTATLAS_DB = Path(os.environ.get("ROBOTATLAS_DB") or Path.home() / "projects" / "RobotAtlas" / "main" / "data" / "robot_atlas.db")


def _slug(text: str) -> str:
    return re.sub(r"[^a-z0-9]+", "_", text.lower()).strip("_")[:28] or "step"


def _round_sig(v: float) -> float:
    if v >= 1000:
        return round(v, -2)
    if v >= 100:
        return round(v, 0)
    if v >= 10:
        return round(v, 1)
    return round(v, 2)


def _tri(val: float, lo_mult: float = 0.72, hi_mult: float = 1.38, floor: float = 0.0, ceil: float | None = None) -> list[float]:
    lo = max(floor, val * lo_mult)
    mid = max(lo, val)
    hi = max(mid, val * hi_mult)
    if ceil is not None:
        lo, mid, hi = min(lo, ceil), min(mid, ceil), min(hi, ceil)
    lo, mid, hi = _round_sig(lo), _round_sig(mid), _round_sig(hi)
    mid = max(lo, mid)
    hi = max(mid, hi)
    return [lo, mid, hi]


def _trl_from_ra(tech: float, risk: float, liability: str, mode: str) -> list[int]:
    """Conservatively map RobotAtlas tech/risk/liability scores to TRL [low, likely, high]."""
    if mode == "human":
        return [9, 9, 9]
    if mode == "hybrid":
        # Assisted workflows pair a human in the loop with aids/dispensers/sensing
        if tech >= 68 and risk >= 55:
            return [8, 9, 9]
        if tech >= 50 and risk >= 35:
            return [7, 8, 9]
        if risk < 15 and liability == "Catastrophic Harm":
            return [5, 6, 7]
        return [6, 7, 8]

    # Robot-only mode: both physics (tech_score) and liability/safety constrain commercial readiness
    if tech >= 78:
        base = 8.5
    elif tech >= 68:
        base = 8.0
    elif tech >= 56:
        base = 6.5
    elif tech >= 44:
        base = 5.0
    elif tech >= 34:
        base = 4.0
    else:
        base = 3.0

    # Catastrophic harm or extreme liability caps autonomous readiness regardless of lab demos
    if liability == "Catastrophic Harm" or risk < 10:
        base = min(base, 3.0)
    elif liability == "Health / Safety" and risk < 35:
        base = min(base, 4.0)
    elif risk < 40:
        base = min(base, 5.0)
    elif risk < 65:
        base = min(base, 7.0)

    mid = int(round(max(2, min(9, base))))
    lo = max(1, mid - 1)
    hi = min(9, mid + 1)
    return [lo, mid, hi]


# Domain-specific spatial defaults, streams, and phase labels per RobotAtlas workflow
WORKFLOW_PROFILES: dict[str, dict[str, Any]] = {
    "warehouse_benchmark": {
        "unit": "order",
        "space_profile": "warehouse",
        "tags": [],
        "lot_qty": 40,
        "pallet_qty": 80,
        "facility": {"length_m": 80, "width_m": 50, "height_m": 10, "shifts": 2, "hours_per_shift": 10, "days_per_year": 330, "arrival_window_h": 14, "buffer_days": 1, "region": "us"},
        "products": [
            {"id": "standard_box", "name": "Standard carton order", "value_per_unit": [18, 35, 70], "demand": 2200, "temp_c": [5, 35]},
            {"id": "polybag_apparel", "name": "Polybag / apparel", "value_per_unit": [14, 28, 55], "demand": 1800, "temp_c": [5, 35]},
            {"id": "mixed_tote", "name": "Mixed multi-SKU order", "value_per_unit": [25, 50, 95], "demand": 800, "temp_c": [5, 35]},
        ],
        "phases": ["Inbound", "Prepare", "Process", "Process", "Pack", "Support"],
        "step_products": {4: ["polybag_apparel", "mixed_tote"]},
        "footprint_base": 18.0,
        "capex_scale": 1.0,
    },
    "restaurant_kitchen": {
        "unit": "meal",
        "space_profile": "commercial",
        "tags": ["food"],
        "lot_qty": 15,
        "pallet_qty": 120,
        "facility": {"length_m": 18, "width_m": 12, "height_m": 3.8, "shifts": 2, "hours_per_shift": 7, "days_per_year": 350, "arrival_window_h": 10, "buffer_days": 1, "region": "us"},
        "products": [
            {"id": "fried_grilled", "name": "Fried / grilled entree", "value_per_unit": [8, 14, 24], "demand": 500, "temp_c": [0, 4]},
            {"id": "saute_custom", "name": "Saute / custom pan dish", "value_per_unit": [12, 20, 34], "demand": 380, "temp_c": [0, 4]},
            {"id": "cold_bowl", "name": "Bowl / cold salad", "value_per_unit": [9, 15, 25], "demand": 310, "temp_c": [2, 6]},
        ],
        "phases": ["Inbound", "Prepare", "Cook", "Cook", "Assemble", "Wash", "Support", "Service"],
        "step_products": {3: ["fried_grilled"], 4: ["saute_custom"]},
        "daily_steps": {7: 1.5},
        "footprint_base": 6.5,
        "capex_scale": 0.75,
    },
    "coffeeshop": {
        "unit": "drink",
        "space_profile": "commercial",
        "tags": ["food"],
        "lot_qty": 10,
        "pallet_qty": 150,
        "facility": {"length_m": 12, "width_m": 8, "height_m": 3.5, "shifts": 2, "hours_per_shift": 6.5, "days_per_year": 355, "arrival_window_h": 10, "buffer_days": 1, "region": "us"},
        "products": [
            {"id": "espresso_milk", "name": "Hot espresso & latte", "value_per_unit": [3.5, 5.5, 8.0], "demand": 380, "temp_c": [1, 4]},
            {"id": "iced_blended", "name": "Iced / blended drink", "value_per_unit": [4.0, 6.2, 9.0], "demand": 220, "temp_c": [1, 4]},
            {"id": "pastry_combo", "name": "Coffee + warmed pastry", "value_per_unit": [5.5, 8.5, 13.0], "demand": 115, "temp_c": [15, 22]},
        ],
        "phases": ["Order", "Brew", "Brew", "Assemble", "Assemble", "Support", "Service"],
        "step_products": {3: ["espresso_milk", "pastry_combo"], 4: ["iced_blended"], 5: ["pastry_combo"]},
        "daily_steps": {6: 1.0},
        "footprint_base": 4.2,
        "capex_scale": 0.65,
    },
    "bartender": {
        "unit": "drink",
        "space_profile": "commercial",
        "tags": ["food"],
        "lot_qty": 10,
        "pallet_qty": 160,
        "facility": {"length_m": 16, "width_m": 10, "height_m": 3.8, "shifts": 1, "hours_per_shift": 9, "days_per_year": 300, "arrival_window_h": 7, "buffer_days": 1, "region": "us"},
        "products": [
            {"id": "draft_mixer", "name": "Draft beer / simple mixer", "value_per_unit": [5, 8, 13], "demand": 340, "temp_c": [2, 6]},
            {"id": "craft_cocktail", "name": "Craft shaken cocktail", "value_per_unit": [10, 16, 24], "demand": 175, "temp_c": [12, 20]},
            {"id": "neat_bottled", "name": "Neat pour / bottle", "value_per_unit": [7, 11, 18], "demand": 70, "temp_c": [12, 20]},
        ],
        "phases": ["Pour", "Mix", "Garnish", "Compliance", "Support", "Support", "Hospitality"],
        "step_products": {1: ["draft_mixer", "neat_bottled"], 2: ["craft_cocktail"], 3: ["craft_cocktail"]},
        "footprint_base": 5.0,
        "capex_scale": 0.72,
    },
    "laundry": {
        "unit": "garment",
        "space_profile": "domestic",
        "tags": [],
        "lot_qty": 5,
        "pallet_qty": 60,
        "facility": {"length_m": 6, "width_m": 4, "height_m": 2.8, "shifts": 1, "hours_per_shift": 3.5, "days_per_year": 300, "arrival_window_h": 2, "buffer_days": 0, "region": "us"},
        "products": [
            {"id": "everyday_wear", "name": "Everyday garments", "value_per_unit": [12, 25, 50], "demand": 65, "temp_c": [10, 35]},
            {"id": "flat_linens", "name": "Towels & flat linens", "value_per_unit": [8, 16, 30], "demand": 25, "temp_c": [10, 35]},
            {"id": "delicates", "name": "Collared / delicates", "value_per_unit": [30, 65, 140], "demand": 15, "temp_c": [10, 35]},
        ],
        "phases": ["Sort", "Wash", "Prep", "Fold", "Finish", "Prep", "Put-away"],
        "step_products": {5: ["delicates"], 6: ["everyday_wear", "delicates"]},
        "footprint_base": 2.0,
        "capex_scale": 0.35,
    },
    "home_kitchen": {
        "unit": "dish",
        "space_profile": "domestic",
        "tags": ["food"],
        "lot_qty": 2,
        "pallet_qty": 40,
        "facility": {"length_m": 5, "width_m": 4, "height_m": 2.8, "shifts": 1, "hours_per_shift": 2, "days_per_year": 350, "arrival_window_h": 1.2, "buffer_days": 0, "region": "us"},
        "products": [
            {"id": "everyday_meal", "name": "Everyday home meal", "value_per_unit": [4, 8, 15], "demand": 18, "temp_c": [2, 6]},
            {"id": "complex_cook", "name": "Multi-pan cooked dish", "value_per_unit": [8, 14, 24], "demand": 6, "temp_c": [2, 6]},
        ],
        "phases": ["Stock", "Prep", "Cook", "Clear", "Wash", "Wash", "Clean", "Store"],
        "step_products": {3: ["complex_cook"], 6: ["complex_cook"]},
        "footprint_base": 1.6,
        "capex_scale": 0.32,
    },
    "elder_care": {
        "unit": "care_task",
        "space_profile": "service",
        "tags": [],
        "lot_qty": 4,
        "pallet_qty": 50,
        "facility": {"length_m": 30, "width_m": 20, "height_m": 3.5, "shifts": 2, "hours_per_shift": 8, "days_per_year": 365, "arrival_window_h": 13, "buffer_days": 0, "region": "us"},
        "products": [
            {"id": "monitoring_meds", "name": "Meds & vitals check", "value_per_unit": [15, 30, 60], "demand": 42, "temp_c": [18, 25]},
            {"id": "mobility_hygiene", "name": "Transfer, bath & dressing", "value_per_unit": [35, 65, 120], "demand": 30, "temp_c": [18, 25]},
            {"id": "meals_errands", "name": "Meals, errands & cueing", "value_per_unit": [12, 24, 45], "demand": 24, "temp_c": [18, 25]},
        ],
        "phases": ["Clinical", "Clinical", "Physical", "Physical", "Physical", "Daily Living", "Daily Living", "Clinical"],
        "step_products": {1: ["monitoring_meds"], 2: ["monitoring_meds", "mobility_hygiene"], 3: ["mobility_hygiene"], 4: ["mobility_hygiene"], 5: ["mobility_hygiene"], 6: ["meals_errands"], 7: ["meals_errands"]},
        "footprint_base": 12.0,
        "capex_scale": 0.55,
    },
    "haircut": {
        "unit": "haircut",
        "space_profile": "service",
        "tags": [],
        "lot_qty": 1,
        "pallet_qty": 40,
        "facility": {"length_m": 10, "width_m": 6, "height_m": 3.2, "shifts": 1, "hours_per_shift": 9, "days_per_year": 310, "arrival_window_h": 7, "buffer_days": 0, "region": "us"},
        "products": [
            {"id": "basic_clipper", "name": "Standard clipper cut", "value_per_unit": [22, 35, 55], "demand": 10, "temp_c": [18, 25]},
            {"id": "scissor_detail", "name": "Precision scissor & razor", "value_per_unit": [40, 65, 110], "demand": 10, "temp_c": [18, 25]},
        ],
        "phases": ["Consult", "Wash", "Cut", "Cut", "Cut", "Detail", "Reset"],
        "step_products": {4: ["basic_clipper"], 5: ["scissor_detail"], 6: ["scissor_detail"]},
        "footprint_base": 4.5,
        "capex_scale": 0.5,
    },
}


def _build_step_options(task: dict[str, Any], wf: dict[str, Any], prof: dict[str, Any], daily_hours: float | None = None) -> dict[str, Any]:
    tech = float(task["tech_score"])
    risk = float(task["risk_safety_score"])
    rai = float(task["merged_rai"])
    liability = str(task["liability_tier"])
    int_mult = float(task["integration_multiplier"] or 1.4)
    err_1k = max(0.05, float(task["error_tolerance_per_1000"] or 5.0))
    share = max(5.0, float(task["time_share_pct"] or 12.0))
    thr = max(1.0, float(wf["typical_throughput_hr"] or 20.0))
    retrofit = float(wf["retrofit_cost_usd"] or 50000.0)

    # Human throughput in workflow units/hr consistent with RobotAtlas time_share_pct
    human_rate = thr / (share / 100.0)
    # Hybrid improves throughput smoothly with tech_score
    hyb_mult = 1.15 + max(0.0, (tech - 35.0) / 80.0) * 0.65
    # Robot speed: low-tech VLA/humanoids are slower than humans; proven workcells are faster
    if tech >= 70:
        rob_mult = 1.45 + (tech - 70.0) / 30.0 * 0.75
    elif tech >= 50:
        rob_mult = 0.85 + (tech - 50.0) / 20.0 * 0.6
    else:
        rob_mult = 0.35 + max(0.0, (tech - 20.0) / 30.0) * 0.45

    # Equipment capex estimates scaled to environment and RobotAtlas retrofit/integration
    c_scale = prof["capex_scale"]
    h_capex = max(1200.0, 4500.0 * c_scale)
    hyb_capex = max(6000.0, (18000.0 + retrofit * 0.14) * c_scale)
    rob_capex = max(24000.0, (45000.0 + retrofit * 0.42 * int_mult) * c_scale)

    # Damage / rework % anchored to RobotAtlas error_tolerance_per_1000
    base_dmg = min(4.0, max(0.05, err_1k / 10.0))
    rob_dmg = base_dmg * (0.85 if tech >= 72 else 1.45 if tech >= 50 else 2.6)
    rob_dmg = min(8.0, rob_dmg)

    fp = prof["footprint_base"]
    note_robot = (
        f"Imported from RobotAtlas ({wf['name']}, step {task['step_order']}: "
        f"tech {tech:.0f}/100, risk {risk:.0f}/100, RAI {rai:.0f}/100, {liability}). "
        f"{task['current_best_approach']}"
    )

    if daily_hours is not None:
        return {
            "human": {
                "hours": _tri(daily_hours, 0.75, 1.4, floor=0.3),
                "capex": _tri(h_capex, 0.6, 1.5, floor=500),
                "operators": 2 if prof["space_profile"] != "domestic" else 1,
                "kw": 1.5,
                "footprint_m2": round(fp * 0.7, 1),
                "consumable_per_day": 18 if prof["space_profile"] != "domestic" else 3,
                "trl": [9, 9, 9],
                "ev": "estimate",
            },
            "hybrid": {
                "hours": _tri(daily_hours * 0.75, 0.75, 1.4, floor=0.25),
                "capex": _tri(hyb_capex, 0.65, 1.5, floor=2000),
                "operators": 1,
                "kw": 3.5,
                "footprint_m2": round(fp * 0.85, 1),
                "consumable_per_day": 18 if prof["space_profile"] != "domestic" else 3,
                "trl": _trl_from_ra(tech, risk, liability, "hybrid"),
                "ev": "estimate",
            },
            "robot": {
                "hours": _tri(daily_hours * 1.05, 0.7, 1.5, floor=0.3),
                "capex": _tri(rob_capex, 0.65, 1.6, floor=12000),
                "operators": 0.25,
                "kw": 5.0,
                "footprint_m2": round(fp, 1),
                "consumable_per_day": 20 if prof["space_profile"] != "domestic" else 4,
                "trl": _trl_from_ra(tech, risk, liability, "robot"),
                "ev": "estimate",
                "note": note_robot,
            },
        }

    return {
        "human": {
            "rate": _tri(human_rate, 0.72, 1.35, floor=0.5),
            "capex": _tri(h_capex, 0.6, 1.5, floor=500),
            "operators": 1,
            "kw": 0.4,
            "footprint_m2": round(fp * 0.75, 1),
            "damage_pct": _tri(base_dmg, 0.5, 2.0, floor=0.01, ceil=15.0),
            "consumable": 0.01 if prof["space_profile"] == "commercial" else 0.0,
            "trl": [9, 9, 9],
            "ev": "estimate",
        },
        "hybrid": {
            "rate": _tri(human_rate * hyb_mult, 0.7, 1.38, floor=0.5),
            "capex": _tri(hyb_capex, 0.65, 1.5, floor=2000),
            "operators": 0.65 if tech >= 60 else 0.9,
            "kw": 1.6,
            "footprint_m2": round(fp * 0.95, 1),
            "damage_pct": _tri(base_dmg * 0.85, 0.5, 2.0, floor=0.01, ceil=15.0),
            "consumable": 0.01 if prof["space_profile"] == "commercial" else 0.0,
            "trl": _trl_from_ra(tech, risk, liability, "hybrid"),
            "ev": "estimate",
        },
        "robot": {
            "rate": _tri(human_rate * rob_mult, 0.62, 1.48, floor=0.3),
            "capex": _tri(rob_capex, 0.65, 1.6, floor=12000),
            "operators": 0.12 if tech >= 70 else 0.25,
            "kw": 3.5 if prof["space_profile"] == "warehouse" else 1.8,
            "footprint_m2": round(fp * 1.25, 1),
            "damage_pct": _tri(rob_dmg, 0.55, 2.2, floor=0.02, ceil=20.0),
            "consumable": 0.01 if prof["space_profile"] == "commercial" else 0.0,
            "trl": _trl_from_ra(tech, risk, liability, "robot"),
            "ev": "estimate",
            "note": note_robot,
        },
    }


def generate_all(db_path: Path = ROBOTATLAS_DB, out_dir: Path = PACK_DIR) -> tuple[list[Path], Path]:
    if not db_path.is_file():
        raise FileNotFoundError(f"RobotAtlas database not found at {db_path}")
    con = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    con.row_factory = sqlite3.Row
    workflows = [dict(r) for r in con.execute("SELECT * FROM workflows ORDER BY id").fetchall()]
    all_tasks = [dict(r) for r in con.execute("SELECT * FROM workflow_tasks ORDER BY workflow_id, step_order").fetchall()]
    con.close()

    tasks_by_wf: dict[str, list[dict[str, Any]]] = {}
    for t in all_tasks:
        tasks_by_wf.setdefault(t["workflow_id"], []).append(t)

    shared = load_shared()
    written: list[Path] = []
    library_tasks: list[dict[str, Any]] = []

    for wf in workflows:
        wf_id = wf["id"]
        prof = WORKFLOW_PROFILES.get(wf_id)
        if not prof:
            continue
        wf_tasks = tasks_by_wf.get(wf_id, [])
        products = []
        demand = {}
        for p in prof["products"]:
            products.append({
                "id": p["id"],
                "name": p["name"],
                "value_per_unit": p["value_per_unit"],
                "ev": "estimate",
                "storage": {
                    "temp_c": p["temp_c"],
                    "ethylene_producer": False,
                    "ethylene_sensitive": False,
                    "status": "varies",
                    "note": f"Provisional {prof['space_profile']} holding band for {p['name']}. Confirm for your site.",
                },
            })
            demand[p["id"]] = p["demand"]

        steps = []
        used_ids: set[str] = set()
        for idx, t in enumerate(wf_tasks):
            step_order = int(t["step_order"])
            base_id = _slug(t["name"])
            sid = base_id
            n = 2
            while sid in used_ids:
                sid = f"{base_id}_{n}"
                n += 1
            used_ids.add(sid)

            phase = prof["phases"][idx] if idx < len(prof["phases"]) else "Process"
            daily_h = prof.get("daily_steps", {}).get(step_order)
            options = _build_step_options(t, wf, prof, daily_hours=daily_h)
            step_obj: dict[str, Any] = {
                "id": sid,
                "name": t["name"],
                "phase": phase,
                "products": prof.get("step_products", {}).get(step_order, "*"),
                "options": options,
            }
            if daily_h is not None:
                step_obj["kind"] = "daily"
            else:
                step_obj["changeover_min"] = 2 if prof["space_profile"] in ("commercial", "service") else 5 if prof["space_profile"] == "warehouse" else 1
            steps.append(step_obj)

            # Also add a flow-ready template entry to the 58-task RobotAtlas library
            lib_opts = _build_step_options(t, wf, prof, daily_hours=None)
            library_tasks.append({
                "id": f"ra_{wf_id}_{sid}",
                "workflow_id": wf_id,
                "workflow_name": wf["name"],
                "category": wf["category"],
                "environment_type": wf["environment_type"],
                "name": t["name"],
                "phase": phase,
                "changeover_min": 3,
                "ra_scores": {
                    "tech": round(float(t["tech_score"]), 1),
                    "econ": round(float(t["econ_score"]), 1),
                    "risk": round(float(t["risk_safety_score"]), 1),
                    "rai": round(float(t["merged_rai"]), 1),
                    "liability": t["liability_tier"],
                    "best_approach": t["current_best_approach"],
                },
                "options": lib_opts,
            })

        pack = {
            "schema_version": 1,
            "id": f"ra_{wf_id}",
            "name": wf["name"],
            "description": wf["summary"],
            "category": f"RobotAtlas · {wf['category']}",
            "environment_type": wf["environment_type"],
            "space_profile": prof["space_profile"],
            "source": "RobotAtlas (read-only import; rates, capex and TRL remain uncalibrated estimates)",
            "limits": [
                f"Coupling limit: {wf['holistic_coupling_label']}.",
                f"Risk & liability limit: {wf['risk_headline']}",
                "Model limit: stations are pooled inside the schematic building; physical travel, human-robot interaction geometry, and legal licensing are not modelled.",
            ],
            "unit": prof["unit"],
            "tags": prof["tags"],
            "lot_qty": prof["lot_qty"],
            "pallet_qty": prof["pallet_qty"],
            "defaults": {
                "facility": prof["facility"],
                "demand": demand,
            },
            "products": products,
            "steps": steps,
        }

        errors = validate_pack(pack, shared)
        if errors:
            raise ValueError(f"Generated pack ra_{wf_id} invalid: {errors}")

        out_path = out_dir / f"ra_{wf_id}.json"
        out_path.write_text(json.dumps(pack, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        written.append(out_path)

    lib_path = out_dir / "_robotatlas_tasks.json"
    lib_payload = {
        "schema_version": 1,
        "source": "RobotAtlas (read-only export of 58 workflow tasks as drop-in step templates; all values are estimates)",
        "tasks": library_tasks,
    }
    lib_path.write_text(json.dumps(lib_payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    return written, lib_path


if __name__ == "__main__":
    packs, lib = generate_all()
    print(f"Generated {len(packs)} RobotAtlas packs and task library ({lib.name})")

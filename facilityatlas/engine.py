"""FacilityAtlas engine: plan selection, station sizing, lot simulation, Monte Carlo, space and verdicts.

Standard library only. Every modelling simplification is listed in README.md under "Model limits".
Uncertain inputs are [low, mode, high] triangular values. Draws use common random numbers, so plans
are compared under the same simulated world in each trial.
"""

from __future__ import annotations

import hashlib
import math
import random
from statistics import NormalDist
from typing import Any

from .catalog import MODES, apply_scenario, ledger

MASK = (1 << 64) - 1
_NORMAL = NormalDist()
_KEY_HASH: dict[str, int] = {}
PLAN_LABELS = {"human": "Humans only", "hybrid": "Robots + humans", "robot": "Robot only", "custom": "Your plan"}
DESIGN_UTILISATION = 0.75
MAX_BATCHES = 80
SCHEDULE_MARGIN = 0.85
PALLET_POSITION_M2 = 2.6
PALLET_HEIGHT_M = 2.0
MAX_RACK_LEVELS = 5
DOCK_STAGING_FRACTION = 0.12
FTE_HOURS = 2000
MIN_ROOM_M2 = 30
SPACE_PROFILES: dict[str, dict[str, Any]] = {
    "warehouse": {
        "min_room_m2": MIN_ROOM_M2,
        "dock_fraction": DOCK_STAGING_FRACTION,
        "position_m2": PALLET_POSITION_M2,
        "max_rack_levels": MAX_RACK_LEVELS,
        "entry_label": "Inbound docks",
        "exit_label": "Outbound docks",
        "storage_label": "Storage rooms",
        "has_trailers": True,
    },
    "commercial": {
        "min_room_m2": 4.0,
        "dock_fraction": 0.08,
        "position_m2": 1.2,
        "max_rack_levels": 1,
        "entry_label": "Receiving & entry",
        "exit_label": "Service & counter",
        "storage_label": "Prep & cold storage",
        "has_trailers": False,
    },
    "service": {
        "min_room_m2": 2.0,
        "dock_fraction": 0.10,
        "position_m2": 0.8,
        "max_rack_levels": 1,
        "entry_label": "Reception & entry",
        "exit_label": "Exit & handoff",
        "storage_label": "Supply & linen",
        "has_trailers": False,
    },
    "domestic": {
        "min_room_m2": 1.5,
        "dock_fraction": 0.05,
        "position_m2": 0.7,
        "max_rack_levels": 1,
        "entry_label": "Entry",
        "exit_label": "Put-away",
        "storage_label": "Pantry & cabinets",
        "has_trailers": False,
    },
}


def _hash(key: str) -> int:
    value = _KEY_HASH.get(key)
    if value is None:
        value = int.from_bytes(hashlib.blake2b(key.encode(), digest_size=8).digest(), "big")
        _KEY_HASH[key] = value
    return value


def _uniform(key: str, trial: int) -> float:
    x = (_hash(key) + trial * 0x9E3779B97F4A7C15) & MASK
    x = ((x ^ (x >> 30)) * 0xBF58476D1CE4E5B9) & MASK
    x = ((x ^ (x >> 27)) * 0x94D049BB133111EB) & MASK
    x ^= x >> 31
    return (x + 0.5) / (MASK + 2)


def tri_ppf(u: float, low: float, mode: float, high: float) -> float:
    if high <= low:
        return float(mode)
    cut = (mode - low) / (high - low)
    if u < cut:
        return low + math.sqrt(u * (high - low) * (mode - low))
    return high - math.sqrt((1 - u) * (high - low) * (high - mode))


class Draw:
    """Resolve a triangular input to a number for one world: mode, a tornado side, or a Monte Carlo trial."""

    def __init__(self, trial: int | None = None, seed: int = 0, rho: float = 0.5, fix: tuple[str, str] | None = None):
        self.trial = None if trial is None else seed * 1_000_003 + trial
        self.rho = rho
        self.fix = fix
        self.cache: dict[str, float] = {}

    def __call__(self, key: str, value: Any, group: str) -> float:
        if not isinstance(value, (list, tuple)):
            return float(value)
        if self.trial is None:
            if self.fix and self.fix[0] == group:
                return float(value[0 if self.fix[1] == "low" else 2])
            return float(value[1])
        cached = self.cache.get(key)
        if cached is not None:
            return cached
        shared = _NORMAL.inv_cdf(_uniform(f"shared|{group}", self.trial))
        own = _NORMAL.inv_cdf(_uniform(key, self.trial))
        z = math.sqrt(self.rho) * shared + math.sqrt(1 - self.rho) * own
        result = tri_ppf(_NORMAL.cdf(z), value[0], value[1], value[2])
        self.cache[key] = result
        return result


class Context:
    """A scenario resolved against its pack: products, routes, globals and facility."""

    def __init__(self, pack: dict[str, Any], shared: dict[str, Any], scenario: dict[str, Any]):
        if len(scenario.get("extra_products", [])) > 30 or len(scenario.get("extra_steps", [])) > 40:
            raise ValueError("limit: at most 30 added products and 40 added steps")
        self.pack, self.shared = apply_scenario(pack, shared, scenario)
        self.scenario = scenario
        self.design_util = max(0.4, min(0.98, float(scenario.get("settings", {}).get("design_utilisation", DESIGN_UTILISATION))))
        defaults = self.pack["defaults"]
        self.facility = {**defaults["facility"], **scenario.get("facility", {})}
        for field in ("length_m", "width_m", "height_m", "hours_per_shift", "days_per_year", "shifts"):
            if float(self.facility[field]) <= 0:
                raise ValueError(f"facility.{field} must be positive")
        if float(self.facility["hours_per_shift"]) * float(self.facility["shifts"]) > 24:
            raise ValueError("shifts x hours_per_shift cannot exceed 24")
        self.region_id = self.facility["region"]
        if self.region_id not in self.shared["regions"]:
            raise ValueError(f"unknown region: {self.region_id}")
        region = self.shared["regions"][self.region_id]
        self.glob = {k: v["v"] for k, v in self.shared["globals"].items()}
        self.glob.update({k: v["v"] for k, v in region.items() if isinstance(v, dict)})
        demand = {**defaults.get("demand", {}), **scenario.get("demand", {})}
        self.products = [p for p in self.pack["products"] if float(demand.get(p["id"], 0)) > 0]
        if not self.products:
            raise ValueError("demand: at least one product needs a quantity above zero")
        self.demand = {p["id"]: float(demand[p["id"]]) for p in self.products}
        self.steps = self.pack["steps"]
        self.flow_steps = [s for s in self.steps if s.get("kind") != "daily"]
        self.daily_steps = [s for s in self.steps if s.get("kind") == "daily"]
        self.routes = {p["id"]: [s for s in self.flow_steps if self._applies(s, p["id"])] for p in self.products}
        for pid, route in self.routes.items():
            if not route:
                raise ValueError(f"product '{pid}' has no process steps")
        self.pairs = [(s["id"], p["id"]) for s in self.flow_steps for p in self.products if self._applies(s, p["id"])]
        self.pairs += [(s["id"], "*") for s in self.daily_steps]
        self.step_by_id = {s["id"]: s for s in self.steps}
        self.base_hours = float(self.facility["shifts"]) * float(self.facility["hours_per_shift"])

    @staticmethod
    def _applies(step: dict[str, Any], pid: str) -> bool:
        return step["products"] == "*" or pid in step["products"]

    def option(self, step_id: str, pid: str, mode: str) -> dict[str, Any] | None:
        step = self.step_by_id[step_id]
        base = step["options"].get(mode)
        if base is None:
            return None
        patch = step.get("overrides", {}).get(pid, {}).get(mode)
        return {**base, **patch} if patch else base

    def resolve_mode(self, step_id: str, pid: str, wanted: str) -> str:
        if self.option(step_id, pid, wanted) is not None:
            return wanted
        for mode in MODES:
            if self.option(step_id, pid, mode) is not None:
                return mode
        raise ValueError(f"step '{step_id}' has no options")


def _crf(rate: float, years: float) -> float:
    if rate <= 0:
        return 1 / years
    return rate * (1 + rate) ** years / ((1 + rate) ** years - 1)


def tier(trl: float) -> str:
    return "proven" if trl >= 8 else "pilot" if trl >= 6 else "research"


def storage_zones(ctx: Context) -> dict[str, Any]:
    """Group products into the fewest rooms that respect temperature bands and ethylene separation."""
    products = ctx.products
    conflicts: list[dict[str, str]] = []
    blocked: set[frozenset[str]] = set()
    for i, a in enumerate(products):
        for b in products[i + 1:]:
            sa, sb = a["storage"], b["storage"]
            reason = None
            if max(sa["temp_c"][0], sb["temp_c"][0]) > min(sa["temp_c"][1], sb["temp_c"][1]):
                reason = f"No shared temperature: {a['name']} {sa['temp_c'][0]} to {sa['temp_c'][1]} C, {b['name']} {sb['temp_c'][0]} to {sb['temp_c'][1]} C"
            elif (sa.get("ethylene_producer") and sb.get("ethylene_sensitive")) or (sb.get("ethylene_producer") and sa.get("ethylene_sensitive")):
                reason = f"Ethylene cross-effect between {a['name']} and {b['name']}"
            if reason:
                blocked.add(frozenset((a["id"], b["id"])))
                conflicts.append({"a": a["name"], "b": b["name"], "reason": reason})
    zones: list[list[dict[str, Any]]] = []
    for product in sorted(products, key=lambda x: x["storage"]["temp_c"][0]):
        for zone in zones:
            if all(frozenset((product["id"], other["id"])) not in blocked for other in zone):
                zone.append(product)
                break
        else:
            zones.append([product])
    output = []
    for zone in zones:
        low = max(p["storage"]["temp_c"][0] for p in zone)
        high = min(p["storage"]["temp_c"][1] for p in zone)
        statuses = {p["storage"].get("status", "needs_check") for p in zone}
        output.append({"products": [p["id"] for p in zone], "names": [p["name"] for p in zone], "temp_c": [low, high], "status": next((s for s in ("needs_check", "varies", "excerpt") if s in statuses), "verified")})
    return {"zones": output, "conflicts": conflicts}


def space_check(ctx: Context, groups: dict[tuple[str, str], dict[str, Any]], draw: Draw) -> dict[str, Any]:
    f = ctx.facility
    profile_name = ctx.pack.get("space_profile", "warehouse")
    prof = SPACE_PROFILES.get(profile_name, SPACE_PROFILES["warehouse"])
    floor = float(f["length_m"]) * float(f["width_m"])
    circulation = draw("g|circulation_factor", ctx.glob["circulation_factor"], "space")
    process = sum(g["stations"] * g["footprint"] for g in groups.values())
    process_with_aisles = process * circulation
    levels = max(1, min(prof["max_rack_levels"], int(max(1.0, float(f["height_m"]) - 1.0) / PALLET_HEIGHT_M)))
    zones = storage_zones(ctx)
    zone_rows = []
    storage = 0.0
    buffer_days = float(f["buffer_days"])
    if profile_name == "warehouse" or buffer_days > 0:
        for zone in zones["zones"]:
            pallets = sum(ctx.demand[pid] * buffer_days / float(ctx.pack["pallet_qty"]) for pid in zone["products"])
            positions = math.ceil(pallets / levels)
            area = max(prof["min_room_m2"], positions * prof["position_m2"])
            storage += area
            zone_rows.append({**zone, "pallets": round(pallets, 1), "positions": positions, "area_m2": round(area, 1)})
    docks = floor * prof["dock_fraction"]
    required = process_with_aisles + storage + docks
    return {
        "profile": profile_name,
        "entry_label": ctx.pack.get("entry_label", prof["entry_label"]),
        "exit_label": ctx.pack.get("exit_label", prof["exit_label"]),
        "storage_label": ctx.pack.get("storage_label", prof["storage_label"]),
        "has_trailers": bool(prof["has_trailers"]),
        "floor_m2": round(floor, 1),
        "volume_m3": round(floor * float(f["height_m"]), 1),
        "process_m2": round(process_with_aisles, 1),
        "storage_m2": round(storage, 1),
        "dock_m2": round(docks, 1),
        "required_m2": round(required, 1),
        "use_pct": round(100 * required / floor, 1),
        "fits": required <= floor,
        "rack_levels": levels,
        "zones": zone_rows,
        "conflicts": zones["conflicts"] if zone_rows else [],
    }


def evaluate(ctx: Context, assign: dict[tuple[str, str], str], draw: Draw,
             stations: dict[tuple[str, str], int] | None = None, simulate: bool = False,
             record_trace: bool = False) -> dict[str, Any]:
    """Cost, size and optionally simulate one plan in one world."""
    g = ctx.glob
    f = ctx.facility
    days = float(f["days_per_year"])
    reduction = 0.0
    daily_rows = []
    for step in ctx.daily_steps:
        mode = ctx.resolve_mode(step["id"], "*", assign[(step["id"], "*")])
        option = ctx.option(step["id"], "*", mode)
        hours = draw(f"{step['id']}|*|{mode}|hours", option["hours"], f"rate_{mode}")
        reduction = max(reduction, hours)
        daily_rows.append((step, mode, option, hours))
    hours_available = max(1.0, ctx.base_hours - reduction)
    avail = {m: draw(f"g|availability_{m}", g[f"availability_{m}"], "availability") for m in MODES}

    groups: dict[tuple[str, str], dict[str, Any]] = {}
    product_rates: dict[tuple[str, str], float] = {}
    consumables = 0.0
    loss_value = 0.0
    saleable = 0.0
    total_in = 0.0
    for product in ctx.products:
        pid = product["id"]
        qty = ctx.demand[pid]
        total_in += qty
        value = draw(f"p|{pid}|value", product["value_per_unit"], "value")
        for step in ctx.routes[pid]:
            mode = ctx.resolve_mode(step["id"], pid, assign[(step["id"], pid)])
            option = ctx.option(step["id"], pid, mode)
            rate = draw(f"{step['id']}|{pid}|{mode}|rate", option["rate"], f"rate_{mode}") * avail[mode]
            product_rates[(step["id"], pid)] = rate
            key = (step["id"], mode)
            group = groups.setdefault(key, {"step": step["id"], "mode": mode, "work": 0.0, "products": [], "capex": 0.0, "operators": 0.0, "kw": 0.0, "footprint": 0.0, "change": float(step.get("changeover_min", 0)) / 60})
            group["work"] += qty / rate
            group["products"].append(pid)
            group["capex"] = max(group["capex"], draw(f"{step['id']}|{mode}|capex", option["capex"], "capex"))
            group["operators"] = max(group["operators"], float(option["operators"]))
            group["kw"] = max(group["kw"], float(option.get("kw", 0)))
            group["footprint"] = max(group["footprint"], float(option.get("footprint_m2", 0)))
            consumables += qty * float(option.get("consumable", 0))
            damage = draw(f"{step['id']}|{pid}|{mode}|damage", option["damage_pct"], "damage") / 100
            loss = qty * damage
            loss_value += loss * value
            qty -= loss
        saleable += qty

    for key, group in groups.items():
        group["work"] += max(0, len(group["products"]) - 1) * group["change"]
        if stations is not None and key in stations:
            group["stations"] = stations[key]
        else:
            group["stations"] = max(1, math.ceil(group["work"] / (hours_available * ctx.design_util)))

    wage = draw("g|wage", g["wage"], "wage")
    burden = draw("g|burden", g["burden"], "wage")
    tech_wage = draw("g|tech_wage", g["tech_wage"], "wage")
    capex_mult = draw("g|capex_mult", g["capex_mult"], "capex")
    energy_price = draw("g|energy_price", g["energy_price"], "energy")
    discount = draw("g|discount_rate", g["discount_rate"], "finance")
    flex = draw("g|labour_flex", g["labour_flex"], "labour_model")
    supervision = draw("g|supervision_ratio", g["supervision_ratio"], "labour_model")
    tech_ratio = draw("g|tech_per_robot_station", g["tech_per_robot_station"], "labour_model")

    direct_hours = capex = capex_annual = maintenance = energy = 0.0
    robot_stations = 0
    for group in groups.values():
        count = group["stations"]
        mode = group["mode"]
        per_station = min(hours_available, group["work"] / count)
        paid = per_station + (1 - flex) * max(0.0, hours_available - per_station)
        direct_hours += count * group["operators"] * paid
        energy += group["kw"] * group["work"] * days * energy_price
        integration = draw(f"g|integration_{mode}", g[f"integration_{mode}"], "integration")
        installed = group["capex"] * count * capex_mult * (1 + integration)
        capex += installed
        capex_annual += installed * _crf(discount, draw(f"g|life_years_{mode}", g[f"life_years_{mode}"], "finance"))
        maintenance += installed * draw(f"g|maintenance_{mode}", g[f"maintenance_{mode}"], "maintenance")
        if mode == "robot":
            robot_stations += count

    sanitation_hours = 0.0
    for step, mode, option, hours in daily_rows:
        key = (step["id"], mode)
        direct = float(option["operators"]) * hours
        sanitation_hours += direct
        energy += float(option.get("kw", 0)) * hours * days * energy_price
        consumables += float(option.get("consumable_per_day", 0))
        integration = draw(f"g|integration_{mode}", g[f"integration_{mode}"], "integration")
        installed = draw(f"{step['id']}|{mode}|capex", option["capex"], "capex") * capex_mult * (1 + integration)
        capex += installed
        capex_annual += installed * _crf(discount, draw(f"g|life_years_{mode}", g[f"life_years_{mode}"], "finance"))
        maintenance += installed * draw(f"g|maintenance_{mode}", g[f"maintenance_{mode}"], "maintenance")
        groups[key] = {"step": step["id"], "mode": mode, "work": hours, "products": ["*"], "capex": 0.0, "operators": float(option["operators"]), "kw": float(option.get("kw", 0)), "footprint": float(option.get("footprint_m2", 0)), "change": 0.0, "stations": 1}
        if mode == "robot":
            robot_stations += 1

    tech_hours = robot_stations * tech_ratio * ctx.base_hours
    direct_day = direct_hours + sanitation_hours
    indirect_day = direct_day * supervision
    labour = ((direct_day + indirect_day) * wage * burden + tech_hours * tech_wage * burden) * days
    labour_hours_day = direct_day + indirect_day + tech_hours
    space = space_check(ctx, groups, draw)
    rent = draw("g|rent", g["rent"], "facility")
    zone_cost = draw("g|cold_cost_per_m2", g["cold_cost_per_m2"], "facility")
    facility_cost = space["required_m2"] * rent + space["storage_m2"] * zone_cost
    annual_units = saleable * days
    breakdown = {
        "Labour": labour,
        "Equipment": capex_annual,
        "Maintenance": maintenance,
        "Energy": energy,
        "Consumables": consumables * days,
        "Product loss": loss_value * days,
        "Building": facility_cost,
    }
    total = sum(breakdown.values())
    result: dict[str, Any] = {
        "annual_cost": total,
        "cost_per_unit": total / annual_units,
        "capex": capex,
        "fte": labour_hours_day * days / FTE_HOURS,
        "loss_pct": 100 * (1 - saleable / total_in),
        "breakdown": breakdown,
        "groups": groups,
        "space": space,
        "hours_available": hours_available,
    }
    if simulate:
        result.update(_simulate_day(ctx, assign, groups, product_rates, hours_available, draw, record_trace=record_trace))
    return result


def _simulate_day(ctx: Context, assign: dict[tuple[str, str], str], groups: dict[tuple[str, str], dict[str, Any]],
                  rates: dict[tuple[str, str], float], hours: float, draw: Draw,
                  record_trace: bool = False) -> dict[str, Any]:
    """FIFO transfer-batch flow through pooled station capacity, with changeovers and batch-level noise."""
    total = sum(ctx.demand.values())
    batch_qty = max(float(ctx.pack["lot_qty"]), total / MAX_BATCHES)
    lots: list[tuple[str, float]] = []
    for product in ctx.products:
        pid = product["id"]
        count = max(1, math.ceil(ctx.demand[pid] / batch_qty))
        lots += [(pid, ctx.demand[pid] / count)] * count
    window = min(float(ctx.facility["arrival_window_h"]), hours)
    noise = ctx.glob["service_noise"]
    rng = random.Random(draw.trial if draw.trial is not None else 7)
    free_at: dict[tuple[str, str], float] = {}
    last: dict[tuple[str, str], str] = {}
    busy: dict[tuple[str, str], float] = {}
    for key, group in groups.items():
        if "*" not in group["products"]:
            free_at[key] = 0.0
            busy[key] = 0.0
    finish = 0.0
    lead = 0.0
    done_on_time = 0.0
    trace_lots: list[dict[str, Any]] = []
    blocks: list[dict[str, Any]] = []
    last_block: dict[tuple[str, str], dict[str, Any]] = {}
    for index, (pid, qty) in enumerate(lots):
        release = index / max(1, len(lots)) * window
        now = release
        lot_hops: list[list[Any]] = []
        for step in ctx.routes[pid]:
            mode = ctx.resolve_mode(step["id"], pid, assign[(step["id"], pid)])
            key = (step["id"], mode)
            # Parallel stations are pooled: a transfer batch is shared across the step's capacity.
            start = max(now, free_at[key])
            change = groups[key]["change"] if last.get(key, pid) != pid else 0.0
            service = qty / (rates[(step["id"], pid)] * groups[key]["stations"]) * rng.triangular(noise[0], noise[2], noise[1])
            end = start + change + service
            free_at[key] = end
            last[key] = pid
            busy[key] += change + service
            if record_trace:
                s_r, c_r, e_r = round(start, 4), round(start + change, 4), round(end, 4)
                lot_hops.append([step["id"], mode, s_r, c_r, e_r])
                prev = last_block.get(key)
                if prev is not None and prev["product"] == pid and change == 0.0 and start - prev["end"] <= 0.05:
                    prev["end"] = e_r
                    prev["lots"] += 1
                    prev["qty"] = round(prev["qty"] + qty, 1)
                else:
                    block = {
                        "step": step["id"], "mode": mode, "product": pid,
                        "start": s_r, "change_end": c_r, "end": e_r,
                        "lots": 1, "qty": round(qty, 1),
                    }
                    blocks.append(block)
                    last_block[key] = block
            now = end
        finish = max(finish, now)
        lead += now - release
        if now <= hours:
            done_on_time += qty
        if record_trace:
            trace_lots.append({"product": pid, "qty": round(qty, 1), "release": round(release, 4), "hops": lot_hops})
    utilisation = {f"{k[0]}|{k[1]}": v / hours for k, v in busy.items()}
    bottleneck = max(utilisation, key=utilisation.get)
    out: dict[str, Any] = {
        "makespan_h": finish,
        "lead_time_h": lead / len(lots),
        "on_time": finish <= hours,
        "on_time_share": 100 * done_on_time / total,
        "utilisation": utilisation,
        "bottleneck": bottleneck.split("|")[0],
    }
    if record_trace:
        out["timeline"] = {
            "base_hours": round(ctx.base_hours, 3),
            "hours_available": round(hours, 3),
            "makespan_h": round(finish, 3),
            "sanitation_h": round(max(0.0, ctx.base_hours - hours), 3),
            "blocks": blocks,
            "lots": trace_lots,
        }
    return out


def _uniform_plan(ctx: Context, mode: str) -> dict[tuple[str, str], str]:
    return {(s, p): ctx.resolve_mode(s, p, mode) for s, p in ctx.pairs}


def size_to_schedule(ctx: Context, assign: dict[tuple[str, str], str]) -> tuple[dict[str, Any], dict[tuple[str, str], int]]:
    """Add stations at the busiest step until the central-case day ends inside the schedule margin."""
    base = evaluate(ctx, assign, Draw(), simulate=True)
    sized = {k: v["stations"] for k, v in base["groups"].items() if "*" not in v["products"]}
    target = base["hours_available"] * SCHEDULE_MARGIN
    for _ in range(80):
        if base["makespan_h"] <= target:
            break
        busiest = max(base["utilisation"], key=base["utilisation"].get)
        step_id, mode = busiest.split("|")
        sized[(step_id, mode)] += 1
        base = evaluate(ctx, assign, Draw(), stations=sized, simulate=True)
    return base, sized


def optimise_mix(ctx: Context, min_trl: float) -> dict[tuple[str, str], str]:
    """Coordinate descent on annual cost, using only options at or above the readiness floor."""
    allowed = {}
    for pair in ctx.pairs:
        options = [m for m in MODES if (o := ctx.option(pair[0], pair[1], m)) is not None and o["trl"][1] >= min_trl]
        allowed[pair] = options or [ctx.resolve_mode(pair[0], pair[1], "human")]
    plan = {pair: modes[0] for pair, modes in allowed.items()}
    world = Draw()
    best = evaluate(ctx, plan, world)["annual_cost"]
    for _ in range(3):
        improved = False
        for step in ctx.steps:
            pairs = [p for p in ctx.pairs if p[0] == step["id"]]
            for mode in MODES:
                trial = dict(plan)
                changed = False
                for pair in pairs:
                    if mode in allowed[pair] and trial[pair] != mode:
                        trial[pair] = mode
                        changed = True
                if changed:
                    cost = evaluate(ctx, trial, world)["annual_cost"]
                    if cost < best - 1e-6:
                        plan, best, improved = trial, cost, True
        for pair in ctx.pairs:
            for mode in allowed[pair]:
                if mode != plan[pair]:
                    trial = {**plan, pair: mode}
                    cost = evaluate(ctx, trial, world)["annual_cost"]
                    if cost < best - 1e-6:
                        plan, best, improved = trial, cost, True
        if not improved:
            break
    # Polish on schedule-feasible cost, because sizing to the schedule can change which option is cheapest.
    best = size_to_schedule(ctx, plan)[0]["annual_cost"]
    for step in ctx.steps:
        pairs = [p for p in ctx.pairs if p[0] == step["id"]]
        for mode in MODES:
            trial = {**plan, **{pair: mode for pair in pairs if mode in allowed[pair]}}
            if trial != plan:
                cost = size_to_schedule(ctx, trial)[0]["annual_cost"]
                if cost < best - 1e-6:
                    plan, best = trial, cost
    fallback = {pair: ctx.resolve_mode(pair[0], pair[1], "human") for pair in ctx.pairs}
    if size_to_schedule(ctx, fallback)[0]["annual_cost"] < best:
        return fallback
    return plan


def _q(values: list[float], fraction: float) -> float:
    ordered = sorted(values)
    position = fraction * (len(ordered) - 1)
    low = math.floor(position)
    high = math.ceil(position)
    return ordered[low] + (ordered[high] - ordered[low]) * (position - low)


def _band(values: list[float]) -> dict[str, float]:
    return {"p10": _q(values, 0.1), "p50": _q(values, 0.5), "p90": _q(values, 0.9)}


def _verdict(on_time: float, fits: bool, rows: list[dict[str, Any]]) -> dict[str, Any]:
    def where(level: str) -> list[str]:
        found: dict[str, list[str]] = {}
        for row in rows:
            if row["tier"] == level:
                found.setdefault(row["step_name"], []).append(row["product_name"])
        return [f"{name} ({', '.join(items)})" if items != ["All products"] else name for name, items in found.items()]

    research = where("research")
    pilot = where("pilot")
    on_time_pct = math.floor(on_time * 100 + 0.5)
    reasons = []
    if not fits:
        reasons.append("Does not fit the building at central estimates.")
    if on_time < 0.5:
        reasons.append(f"Finishes the day's work in only {on_time_pct}% of simulated days.")
    elif on_time < 0.8:
        reasons.append(f"Schedule is tight: finishes on time in {on_time_pct}% of simulated days.")
    if research:
        reasons.append("Not commercially proven at: " + ", ".join(research) + ".")
    if pilot:
        reasons.append("Pilot-stage technology at: " + ", ".join(pilot) + ".")
    if not fits or on_time < 0.5:
        code, label = "blocked", "Does not work as configured"
    elif research:
        code, label = "unproven", "Not proven today"
    elif pilot or on_time < 0.8:
        code, label = "risky", "Possible, needs a pilot"
    else:
        code, label = "workable", "Workable today"
    if not reasons:
        reasons.append("All steps use proven options and the plan meets demand in the simulation.")
    return {"code": code, "label": label, "reasons": reasons}


def _run_plan(ctx: Context, plan_id: str, assign: dict[tuple[str, str], str], trials: int, seed: int, rho: float) -> tuple[dict[str, Any], list[float]]:
    base, sized = size_to_schedule(ctx, assign)
    traced = evaluate(ctx, assign, Draw(), stations=sized, simulate=True, record_trace=True)
    keys = ("cost_per_unit", "annual_cost", "capex", "fte", "loss_pct", "makespan_h", "lead_time_h")
    samples: dict[str, list[float]] = {k: [] for k in keys}
    on_time = 0
    bottlenecks: dict[str, int] = {}
    for trial in range(trials):
        world = evaluate(ctx, assign, Draw(trial=trial, seed=seed, rho=rho), stations=sized, simulate=True)
        for key in keys:
            samples[key].append(world[key])
        on_time += 1 if world["on_time"] else 0
        bottlenecks[world["bottleneck"]] = bottlenecks.get(world["bottleneck"], 0) + 1
    on_time_prob = on_time / trials

    rows = []
    names = {p["id"]: p["name"] for p in ctx.products}
    for step_id, pid in ctx.pairs:
        mode = ctx.resolve_mode(step_id, pid, assign[(step_id, pid)])
        option = ctx.option(step_id, pid, mode)
        step = ctx.step_by_id[step_id]
        group = base["groups"][(step_id, mode)]
        rows.append({
            "step": step_id,
            "step_name": step["name"],
            "phase": step.get("phase", ""),
            "product": pid,
            "product_name": names.get(pid, "All products"),
            "mode": mode,
            "trl": option["trl"],
            "tier": tier(option["trl"][1]),
            "stations": group["stations"],
            "operators": group["operators"],
            "footprint_m2": round(group["footprint"], 1),
            "kw": round(group["kw"], 2),
            "damage_pct": option["damage_pct"][1] if "damage_pct" in option else 0.0,
            "utilisation": round(base["utilisation"].get(f"{step_id}|{mode}", 0) * 100, 1),
            "note": option.get("note", ""),
            "evidence": option.get("ev", "estimate"),
        })
    name_of = lambda step_id: ctx.step_by_id[step_id]["name"]
    top_bottleneck = max(bottlenecks, key=bottlenecks.get)
    result = {
        "id": plan_id,
        "label": PLAN_LABELS[plan_id],
        "verdict": _verdict(on_time_prob, base["space"]["fits"], rows),
        "metrics": {key: _band(samples[key]) for key in keys},
        "on_time_prob": on_time_prob,
        "central": {k: base[k] for k in ("cost_per_unit", "annual_cost", "capex", "fte", "loss_pct", "makespan_h", "lead_time_h", "hours_available")},
        "breakdown": {k: round(v, 2) for k, v in base["breakdown"].items()},
        "bottleneck": {"step": top_bottleneck, "name": name_of(top_bottleneck), "share": bottlenecks[top_bottleneck] / trials},
        "space": base["space"],
        "rows": rows,
        "assignments": {f"{s}:{p}": m for (s, p), m in assign.items()},
        "timeline": traced["timeline"],
    }
    return result, samples["annual_cost"]


TORNADO_GROUPS = {
    "wage": "Wages and payroll burden", "rate_human": "Manual work rates", "rate_hybrid": "Assisted work rates",
    "rate_robot": "Robot work rates", "capex": "Equipment prices", "integration": "Integration cost",
    "damage": "Product damage rates", "availability": "Uptime and availability", "maintenance": "Maintenance",
    "labour_model": "Staffing flexibility and supervision", "value": "Product value", "energy": "Electricity price",
    "facility": "Building and cold-room cost", "finance": "Discount rate and equipment life",
}


def tornado(ctx: Context, assign: dict[tuple[str, str], str]) -> list[dict[str, Any]]:
    base, sized = size_to_schedule(ctx, assign)
    central = base["cost_per_unit"]
    rows = []
    for group, label in TORNADO_GROUPS.items():
        low = evaluate(ctx, assign, Draw(fix=(group, "low")), stations=sized)["cost_per_unit"]
        high = evaluate(ctx, assign, Draw(fix=(group, "high")), stations=sized)["cost_per_unit"]
        rows.append({"group": group, "label": label, "at_low": low, "at_high": high, "swing": abs(high - low), "central": central})
    return sorted(rows, key=lambda r: r["swing"], reverse=True)


def _rules(ctx: Context, plans: list[dict[str, Any]]) -> list[dict[str, Any]]:
    tags = set(ctx.pack.get("tags", []))
    output = []
    for rule in ctx.shared["rules"]:
        if "*" not in rule["regions"] and ctx.region_id not in rule["regions"]:
            continue
        when = rule["when"]
        if when == "food" and "food" not in tags:
            continue
        applies = []
        for plan in plans:
            modes = {r["mode"] for r in plan["rows"]}
            if when in ("always", "food") or (when == "robot" and "robot" in modes) or (when == "manual" and modes & {"human", "hybrid"}):
                applies.append(plan["id"])
        if applies:
            output.append({**rule, "applies_to": applies})
    return output


def simulate(pack: dict[str, Any], shared: dict[str, Any], scenario: dict[str, Any]) -> dict[str, Any]:
    """Run a full scenario. This is the single entry point used by the API, CLI and tests."""
    settings = scenario.get("settings", {})
    trials = max(20, min(1000, int(settings.get("trials", 200))))
    seed = int(settings.get("seed", 42))
    rho = max(0.0, min(0.95, float(settings.get("rho", 0.5))))
    min_trl = max(1.0, min(9.0, float(settings.get("min_trl", 7))))
    ctx = Context(pack, shared, scenario)

    plans_in = {
        "human": _uniform_plan(ctx, "human"),
        "hybrid": optimise_mix(ctx, min_trl),
        "robot": _uniform_plan(ctx, "robot"),
    }
    custom = scenario.get("assignments") or {}
    if custom:
        plan = dict(plans_in["hybrid"])
        for key, mode in custom.items():
            step_id, _, pid = key.partition(":")
            if mode not in MODES:
                raise ValueError(f"assignment {key}: unknown mode '{mode}'")
            matched = [p for p in ctx.pairs if p[0] == step_id and (not pid or pid == p[1])]
            for pair in matched:
                plan[pair] = mode
        plans_in["custom"] = plan

    plans = []
    costs: dict[str, list[float]] = {}
    for plan_id, assign in plans_in.items():
        result, annual = _run_plan(ctx, plan_id, assign, trials, seed, rho)
        plans.append(result)
        costs[plan_id] = annual

    human = next(p for p in plans if p["id"] == "human")
    for plan in plans:
        cheaper = sum(1 for a, b in zip(costs[plan["id"]], costs["human"]) if a < b)
        plan["prob_cheaper_than_humans"] = None if plan["id"] == "human" else cheaper / trials
        extra = plan["central"]["capex"] - human["central"]["capex"]
        saving = human["central"]["annual_cost"] - plan["central"]["annual_cost"]
        plan["annual_saving_vs_humans"] = None if plan["id"] == "human" else saving
        # Annual cost already includes capital recovery, so add it back to get the cash saving for payback.
        cash = saving + plan["breakdown"]["Equipment"] - human["breakdown"]["Equipment"]
        plan["payback_years"] = None if plan["id"] == "human" or extra <= 0 or cash <= 0 else extra / cash

    ranked = [p for p in plans if p["id"] != "custom" and p["verdict"]["code"] in ("workable", "risky")]
    best = min(ranked, key=lambda p: p["metrics"]["cost_per_unit"]["p50"]) if ranked else None
    focus = next((p for p in plans if p["id"] == "custom"), best or human)
    rows = ledger(ctx.pack, ctx.shared, ctx.region_id)
    counts: dict[str, int] = {}
    for row in rows:
        counts[row["evidence"]] = counts.get(row["evidence"], 0) + 1

    return {
        "pack": {
            "id": ctx.pack["id"],
            "name": ctx.pack["name"],
            "unit": ctx.pack["unit"],
            "description": ctx.pack.get("description", ""),
            "category": ctx.pack.get("category", "Logistics & Warehouse"),
            "environment_type": ctx.pack.get("environment_type", "Industrial Facility"),
            "space_profile": ctx.pack.get("space_profile", "warehouse"),
            "source": ctx.pack.get("source", ""),
            "limits": ctx.pack.get("limits", []),
        },
        "facility": ctx.facility,
        "demand": ctx.demand,
        "products": [{"id": p["id"], "name": p["name"], "storage": p["storage"]} for p in ctx.products],
        "steps": [{"id": s["id"], "name": s["name"], "phase": s.get("phase", ""), "kind": s.get("kind", "flow"), "products": s["products"]} for s in ctx.steps],
        "plans": plans,
        "recommended": best["id"] if best else None,
        "tornado": {"plan": focus["id"], "label": focus["label"], "rows": tornado(ctx, plans_in[focus["id"]])},
        "rules": _rules(ctx, plans),
        "evidence": {"counts": counts, "total": len(rows)},
        "ledger": rows,
        "settings": {"trials": trials, "seed": seed, "rho": rho, "min_trl": min_trl, "design_utilisation": ctx.design_util},
    }

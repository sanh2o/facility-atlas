import copy
import unittest

from facilityatlas.catalog import ledger, load_packs, load_robotatlas_tasks, load_shared, validate_pack, validate_shared
from facilityatlas.engine import Context, Draw, _uniform_plan, evaluate, simulate, storage_zones, tri_ppf


class EngineTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.packs = load_packs()
        cls.shared = load_shared()
        cls.pack = cls.packs["fresh_produce"]
        cls.base = simulate(cls.pack, cls.shared, {"pack": "fresh_produce", "settings": {"trials": 40}})

    def plan(self, result, plan_id):
        return next(p for p in result["plans"] if p["id"] == plan_id)

    def test_packs_valid(self):
        self.assertEqual(validate_shared(self.shared), [])
        for pack in self.packs.values():
            self.assertEqual(validate_pack(pack, self.shared), [])

    def test_every_pack_simulates(self):
        for pack_id, pack in self.packs.items():
            result = simulate(pack, self.shared, {"pack": pack_id, "settings": {"trials": 20}})
            self.assertEqual({p["id"] for p in result["plans"]}, {"human", "hybrid", "robot"})

    def test_triangular_bounds(self):
        for u in (0.0, 0.2, 0.5, 0.9, 0.999):
            self.assertTrue(1 <= tri_ppf(u, 1, 2, 5) <= 5)

    def test_reproducible(self):
        again = simulate(self.pack, self.shared, {"pack": "fresh_produce", "settings": {"trials": 40}})
        self.assertEqual(self.plan(again, "hybrid")["metrics"], self.plan(self.base, "hybrid")["metrics"])

    def test_bands_ordered(self):
        for plan in self.base["plans"]:
            for band in plan["metrics"].values():
                self.assertLessEqual(band["p10"], band["p50"])
                self.assertLessEqual(band["p50"], band["p90"])

    def test_breakdown_sums_to_total(self):
        for plan in self.base["plans"]:
            self.assertAlmostEqual(sum(plan["breakdown"].values()), plan["central"]["annual_cost"], delta=1)

    def test_mix_not_worse_than_humans_at_central_values(self):
        self.assertLessEqual(self.plan(self.base, "hybrid")["central"]["annual_cost"], self.plan(self.base, "human")["central"]["annual_cost"])

    def test_mix_respects_readiness_floor(self):
        for row in self.plan(self.base, "hybrid")["rows"]:
            self.assertGreaterEqual(row["trl"][1], 7)

    def test_three_products_need_three_rooms(self):
        ctx = Context(self.pack, self.shared, {"pack": "fresh_produce"})
        self.assertEqual(len(storage_zones(ctx)["zones"]), 3)

    def test_robot_only_is_not_called_proven(self):
        self.assertEqual(self.plan(self.base, "robot")["verdict"]["code"], "unproven")

    def test_default_human_and_mix_plans_meet_demand(self):
        for plan_id in ("human", "hybrid"):
            self.assertGreaterEqual(self.plan(self.base, plan_id)["on_time_prob"], 0.5)

    def test_payback_is_not_implausibly_fast(self):
        payback = self.plan(self.base, "hybrid")["payback_years"]
        self.assertTrue(payback is None or payback > 1)

    def test_small_building_is_blocked(self):
        result = simulate(self.pack, self.shared, {"pack": "fresh_produce", "facility": {"length_m": 12, "width_m": 8}, "settings": {"trials": 20}})
        self.assertEqual(self.plan(result, "human")["verdict"]["code"], "blocked")

    def test_override_changes_result(self):
        result = simulate(self.pack, self.shared, {"pack": "fresh_produce", "overrides": {"regions.us.wage.v": [40, 50, 60]}, "settings": {"trials": 20}})
        self.assertGreater(self.plan(result, "human")["central"]["annual_cost"], self.plan(self.base, "human")["central"]["annual_cost"])

    def test_bad_override_rejected(self):
        with self.assertRaises(ValueError):
            simulate(self.pack, self.shared, {"pack": "fresh_produce", "overrides": {"steps.nope.rate": [1, 2, 3]}})

    def test_inverted_range_rejected(self):
        with self.assertRaises(ValueError):
            simulate(self.pack, self.shared, {"pack": "fresh_produce", "overrides": {"steps.wash.options.robot.rate": [9, 5, 1]}})

    def test_custom_assignment(self):
        result = simulate(self.pack, self.shared, {"pack": "fresh_produce", "assignments": {"pack_primary:banana": "human"}, "settings": {"trials": 20}})
        row = next(r for r in self.plan(result, "custom")["rows"] if r["step"] == "pack_primary" and r["product"] == "banana")
        self.assertEqual(row["mode"], "human")

    def test_added_product_flows(self):
        mango = copy.deepcopy(self.pack["products"][0])
        mango.update({"id": "mango", "name": "Mango"})
        result = simulate(self.pack, self.shared, {"pack": "fresh_produce", "extra_products": [mango], "demand": {"mango": 1000}, "settings": {"trials": 20}})
        self.assertIn("mango", {r["product"] for r in self.plan(result, "human")["rows"]})

    def test_disabled_step_removed(self):
        result = simulate(self.pack, self.shared, {"pack": "fresh_produce", "disabled_steps": ["wash"], "settings": {"trials": 20}})
        self.assertNotIn("wash", {r["step"] for r in self.plan(result, "human")["rows"]})

    def test_more_demand_costs_more_in_total(self):
        ctx_a = Context(self.pack, self.shared, {"pack": "fresh_produce"})
        ctx_b = Context(self.pack, self.shared, {"pack": "fresh_produce", "demand": {"tomato": 20000}})
        cost_a = evaluate(ctx_a, _uniform_plan(ctx_a, "human"), Draw())["annual_cost"]
        cost_b = evaluate(ctx_b, _uniform_plan(ctx_b, "human"), Draw())["annual_cost"]
        self.assertGreater(cost_b, cost_a)

    def test_readme_manifest_is_current(self):
        from facilityatlas.cli import readme_current
        self.assertTrue(readme_current(self.packs, self.shared), "run: python3 -m facilityatlas.cli readme")

    def test_ledger_tags_every_row(self):
        rows = ledger(self.pack, self.shared, "us")
        self.assertGreater(len(rows), 100)
        self.assertTrue(all(r["evidence"] in self.shared["evidence_classes"] for r in rows))

    def test_timeline_and_station_metadata_present(self):
        for plan in self.base["plans"]:
            tl = plan["timeline"]
            self.assertAlmostEqual(tl["makespan_h"], plan["central"]["makespan_h"], delta=0.01)
            self.assertGreater(len(tl["blocks"]), 0)
            self.assertGreater(len(tl["lots"]), 0)
            for block in tl["blocks"]:
                self.assertLessEqual(block["start"], block["change_end"])
                self.assertLessEqual(block["change_end"], block["end"])
            for row in plan["rows"]:
                self.assertIn("footprint_m2", row)
                self.assertIn("kw", row)
                self.assertIn("damage_pct", row)
                self.assertGreaterEqual(row["footprint_m2"], 0)

    def test_robotatlas_packs_and_task_library(self):
        ra_packs = [pid for pid in self.packs if pid.startswith("ra_")]
        self.assertGreaterEqual(len(ra_packs), 8)
        self.assertIn("custom_process", self.packs)
        tasks = load_robotatlas_tasks()
        self.assertGreaterEqual(len(tasks), 50)
        # Non-warehouse space profiles adapt storage & trailer flags
        hair = simulate(self.packs["ra_haircut"], self.shared, {"pack": "ra_haircut", "settings": {"trials": 20}})
        human_hair = self.plan(hair, "human")
        self.assertEqual(human_hair["space"]["profile"], "service")
        self.assertFalse(human_hair["space"]["has_trailers"])
        self.assertEqual(human_hair["space"]["zones"], [])
        self.assertEqual(human_hair["verdict"]["code"], "workable")

    def test_custom_process_pack_meta_and_imported_ra_step(self):
        task = load_robotatlas_tasks()[0]
        step = {"id": "imported_ra", "name": task["name"], "phase": task["phase"], "products": "*", "after": "core_work", "options": task["options"]}
        result = simulate(
            self.packs["custom_process"],
            self.shared,
            {
                "pack": "custom_process",
                "pack_meta": {"name": "Specialty Bakery", "unit": "loaf", "space_profile": "commercial"},
                "extra_steps": [step],
                "settings": {"trials": 20},
            },
        )
        self.assertEqual(result["pack"]["name"], "Specialty Bakery")
        self.assertEqual(result["pack"]["unit"], "loaf")
        self.assertEqual(result["pack"]["space_profile"], "commercial")
        self.assertIn("imported_ra", {r["step"] for r in self.plan(result, "human")["rows"]})


if __name__ == "__main__":
    unittest.main()

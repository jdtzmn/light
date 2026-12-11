"""Checks for chart.py: python3 -m unittest discover -s benchmarks"""

import re
import unittest

import chart

G = chart.GB


def result(host, extensions, by_sessions):
    memory = [{"phase": "awake", "sessions": n, "footprint_bytes": int(v * G)} for n, v in by_sessions.items()]
    return {"host": host, "extensions": extensions, "memory": memory}


class ChartTest(unittest.TestCase):
    def test_later_results_override_earlier_cells(self):
        first = {"cells": [result("stock", 20, {5: 1.0, 10: 2.0}), result("shared", 10, {5: 9.0})]}
        rerun = {"cells": [result("stock", 20, {10: 3.0})]}
        series = chart.points([first, rerun], 20)
        self.assertEqual(series, {"stock": {5: 1 * G, 10: 3 * G}})

    def test_multiplier_is_stock_over_shared_at_the_largest_count(self):
        cells = [
            result("stock", 20, {5: 1.5, 15: 4.5}),
            result("dedicated", 20, {5: 1.4, 15: 4.4}),
            result("shared", 20, {5: 0.4, 15: 0.9}),
        ]
        svg = chart.render(chart.points([{"cells": cells}], 20), 20)
        self.assertIn(">5× less</text>", svg)
        self.assertIn(">at 15 sessions</text>", svg)
        self.assertIn(">Light <tspan", svg)
        self.assertNotIn("dedicated", svg)
        self.assertIn("prefers-color-scheme: dark", svg)

    def test_no_callout_when_the_lines_are_close(self):
        cells = [result("stock", 10, {1: 0.6, 2: 0.66}), result("shared", 10, {1: 0.57, 2: 0.62})]
        svg = chart.render(chart.points([{"cells": cells}], 10), 10)
        self.assertNotIn("less</text>", svg)

    def test_multiplier_format(self):
        self.assertEqual(chart.times(4.98), "5×")
        self.assertEqual(chart.times(3.46), "3.5×")
        self.assertEqual(chart.times(12.4), "12×")

    def test_end_labels_keep_their_order_and_spacing(self):
        ys = chart.spread([100, 104, 300])
        self.assertEqual(ys[0], 100)
        self.assertGreaterEqual(ys[1] - ys[0], 22)
        self.assertEqual(ys[2], 300)
        bottom = chart.spread([chart.BOTTOM, chart.BOTTOM])
        self.assertLessEqual(max(bottom), chart.BOTTOM)

    def test_subtitle_names_the_metric(self):
        series = {"stock": {1: G}}
        self.assertIn("macOS phys_footprint", chart.render(series, 10))
        self.assertIn("Linux PSS + swap", chart.render(series, 10, metric="pss"))

    def test_results_without_a_metric_chart_as_macos_phys_footprint(self):
        self.assertEqual(
            chart.metric_of([{"cells": []}, {"meta": {"metric": "phys_footprint"}, "cells": []}]), "phys_footprint"
        )
        self.assertEqual(chart.metric_of([{"meta": {"metric": "pss"}, "cells": []}]), "pss")

    def test_refuses_to_mix_metrics(self):
        cells = [result("stock", 10, {5: 1.0})]
        mac, linux = {"cells": cells}, {"meta": {"platform": "linux", "metric": "pss"}, "cells": cells}
        with self.assertRaisesRegex(ValueError, "different memory metrics"):
            chart.points([mac, linux], 10)
        with self.assertRaises(ValueError):
            chart.metric_of([linux, mac])
        self.assertEqual(chart.points([linux, linux], 10), {"stock": {5: 1 * G}})

    def test_svg_has_no_unescaped_text(self):
        svg = chart.render({"stock": {1: G}}, 0)
        self.assertIsNone(re.search(r">[^<]*&(?!amp;|lt;|gt;|quot;|#)", svg))
        self.assertIn(">No extensions ·", svg)


if __name__ == "__main__":
    unittest.main()

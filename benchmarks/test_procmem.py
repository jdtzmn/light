"""Checks for procmem.py parsing and tree building, which need no real OS: python3 -m unittest discover -s benchmarks"""

import unittest

import procmem

SMAPS = """\
55a4c8c00000-7ffd5a9f9000 ---p 00000000 00:00 0                          [rollup]
Rss:               81920 kB
Pss:               40960 kB
Pss_Anon:          30000 kB
Pss_File:          10000 kB
Pss_Shmem:           960 kB
Shared_Clean:       20000 kB
Swap:                2048 kB
SwapPss:             1024 kB
Locked:                 0 kB
"""

FOOTPRINT = """\
node [101]: 64-bit    Footprint: 52 MB (16384 bytes per page)

    Footprint: 54525952 B
    phys_footprint: 54525952 B
    phys_footprint_peak: 60000000 B

lightd [102]: 64-bit    Footprint: 9 MB (16384 bytes per page)

    phys_footprint: 9437184 B
"""


class ParseTest(unittest.TestCase):
    def test_smaps_rollup_sums_pss_and_swap_pss_in_bytes(self):
        # Pss_Anon and friends must not be matched; SwapPss is added, plain Swap is not.
        self.assertEqual(procmem.parse_smaps_rollup(SMAPS), (40960 + 1024) * 1024)

    def test_smaps_rollup_without_the_lines_is_unreadable(self):
        self.assertIsNone(procmem.parse_smaps_rollup("Rss: 4 kB\nPss: 2 kB\n"))
        self.assertIsNone(procmem.parse_smaps_rollup(""))

    def test_stat_handles_names_with_spaces_and_parentheses(self):
        tail = " ".join(["S", "7", "7", "7", "0", "-1"] + ["0"] * 15 + ["1234", "0"])  # rss is the 22nd field
        self.assertEqual(procmem.parse_stat(f"42 (tmux: server) {tail}\n"), (7, 1234, "tmux: server"))
        self.assertEqual(procmem.parse_stat(f"43 (a) b (c)) {tail}\n"), (7, 1234, "a) b (c)"))

    def test_stat_names_zombies(self):
        tail = " ".join(["Z", "9", "9", "9", "0", "-1"] + ["0"] * 15 + ["0", "0"])
        self.assertEqual(procmem.parse_stat(f"44 (node) {tail}\n"), (9, 0, procmem.ZOMBIE))

    def test_environ_needs_the_exact_home(self):
        blob = b"PATH=/usr/bin\0HOME=/tmp/lb-1/home\0LANG=C\0"
        self.assertTrue(procmem.environ_has_home(blob, "/tmp/lb-1/home"))
        self.assertFalse(procmem.environ_has_home(blob, "/tmp/lb-1/hom"))
        self.assertFalse(procmem.environ_has_home(blob, "/tmp/lb-1/home/x"))
        self.assertFalse(procmem.environ_has_home(b"XHOME=/tmp/lb-1/home\0", "/tmp/lb-1/home"))

    def test_footprint_output_by_pid(self):
        self.assertEqual(procmem.parse_footprints(FOOTPRINT), {101: 54525952, 102: 9437184})


# pid: (ppid, rss_kib, name)
ROWS = {
    1: (0, 100, "init"),
    10: (1, 5000, "tmux"),  # the tmux server: reparented to init, carries HOME, never counted
    11: (10, 10, "sleep"),  # tmux's control process: under tmux, not under the roots
    20: (1, 300, "lightd"),  # the broker, started by the harness
    21: (20, 900, "node"),  # a host
    22: (21, 70, "ext-child"),
    30: (1, 400, "ext-daemon"),  # an extension's daemon, reparented to init
    31: (30, 40, "ext-daemon-child"),
    40: (1, 111, "node"),  # unrelated process without the sandbox HOME
    50: (21, 0, procmem.ZOMBIE),
}


class TreeTest(unittest.TestCase):
    def test_counts_roots_descendants_and_reparented_daemons(self):
        tree = procmem.build_tree(ROWS, [20], {10, 20, 21, 22, 30, 31, 50})
        self.assertEqual([r["pid"] for r in tree], [20, 21, 22, 30, 31, 50])
        outside = {r["pid"] for r in tree if r["outside"]}
        self.assertEqual(outside, {30, 31})

    def test_the_tmux_server_is_excluded_but_not_its_children_with_the_sandbox_home(self):
        # As on macOS: only the server is skipped; the `sleep` it keeps open counts, as a ~1 MiB "daemon".
        tree = procmem.build_tree(ROWS, [20], {10, 11, 30})
        self.assertNotIn(10, {r["pid"] for r in tree})
        self.assertIn(11, {r["pid"] for r in tree if r["outside"]})

    def test_the_linux_tmux_server_title_is_excluded_too(self):
        rows = {**ROWS, 10: (1, 5000, "tmux: server")}
        self.assertNotIn(10, {r["pid"] for r in procmem.build_tree(rows, [20], {10, 30})})

    def test_unrelated_processes_are_excluded(self):
        pids = {r["pid"] for r in procmem.build_tree(ROWS, [20], {30})}
        self.assertNotIn(40, pids)
        self.assertNotIn(1, pids)

    def test_env_pids_that_exited_are_ignored_and_zombies_are_listed(self):
        tree = procmem.build_tree(ROWS, [20], {99})
        self.assertEqual([r["pid"] for r in tree], [20, 21, 22, 50])
        self.assertEqual(tree[-1]["name"], procmem.ZOMBIE)

    def test_a_vanished_root_is_an_error(self):
        with self.assertRaises(RuntimeError):
            procmem.build_tree(ROWS, [999], set())


META = {
    "macos": {
        "meta": {
            "host": {
                "macos": "15.8.2",
                "hw.model": "VirtualMac2,1",
                "machdep.cpu.brand_string": "Apple M1 (Virtual)",
                "hw.memsize": str(7 * 2**30),
                "logical_cpus": 3,
            }
        }
    },
    "linux": {
        "meta": {
            "platform": "linux",
            "metric": "pss",
            "host": {
                "os": "Ubuntu 24.04.3 LTS",
                "release": "6.11.0-1018-azure",
                "machine": "x86_64",
                "cpu": "AMD EPYC 7763 64-Core Processor",
                "logical_cpus": 4,
                "memtotal_bytes": 16 * 2**30 - 1024,
            },
        }
    },
}


class ResultTest(unittest.TestCase):
    def test_results_without_platform_or_metric_read_as_macos_phys_footprint(self):
        old = META["macos"]
        self.assertEqual(procmem.platform_of(old), "macos")
        self.assertEqual(procmem.metric_of(old), "phys_footprint")
        self.assertEqual(procmem.label_of(old), "macOS phys_footprint")

    def test_linux_result_is_labelled_pss(self):
        self.assertEqual(procmem.label_of(META["linux"]), "Linux PSS + swap")

    def test_host_description_keeps_cpu_cores_and_ram_on_both_platforms(self):
        self.assertEqual(
            procmem.describe_host(META["macos"]["meta"]),
            "macOS 15.8.2, VirtualMac2,1 (Apple M1 (Virtual), 3 cores, 7 GiB)",
        )
        self.assertEqual(
            procmem.describe_host(META["linux"]["meta"]),
            "Ubuntu 24.04.3 LTS, kernel 6.11.0-1018-azure, x86_64 (AMD EPYC 7763 64-Core Processor, 4 cores, 16 GiB)",
        )

    def test_model_name_for_the_chart_note(self):
        self.assertEqual(procmem.describe_model(META["macos"]["meta"]), "VirtualMac2,1")
        self.assertEqual(procmem.describe_model(META["linux"]["meta"]), "AMD EPYC 7763 64-Core Processor")


if __name__ == "__main__":
    unittest.main()

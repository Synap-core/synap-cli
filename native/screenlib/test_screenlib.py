"""screenlib tests: `python3 -m unittest discover -s native/screenlib -v` (synap-cli CI, tests.yml).

Each test gets its own library root under a temporary folder (never a real library) and drives bin/screenlib as a program, the way the recipes and the Mac call it.
"""
import json
import os
import shutil
import subprocess
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
ENGINE = Path(os.environ.get("SCREENLIB_BIN", HERE / "screenlib"))
TMP_BASE = Path(os.environ.get("SCREENLIB_TEST_TMP", tempfile.gettempdir())) / "screenlib-tests"
FAKE_MP4 = b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom" + b"\x00" * 64


def iso(dt):
    return dt.strftime("%Y-%m-%dT%H:%M:%S.000Z")


class ScreenlibTest(unittest.TestCase):
    def setUp(self):
        TMP_BASE.mkdir(parents=True, exist_ok=True)
        self.root = Path(tempfile.mkdtemp(dir=TMP_BASE))
        (self.root / "_incoming").mkdir()
        self.env = dict(os.environ, SCREENLIB_ROOT=str(self.root), SCREENLIB_HOST="example-server")

    def tearDown(self):
        shutil.rmtree(self.root, ignore_errors=True)

    def run_engine(self, *args, ok=True):
        r = subprocess.run([str(ENGINE), *args], env=self.env, capture_output=True, text=True, timeout=60)
        out = json.loads(r.stdout.strip().splitlines()[-1]) if r.stdout.strip() else {}
        if ok:
            self.assertEqual(r.returncode, 0, f"{args}: {r.stdout} {r.stderr}")
            self.assertNotIn("error", out, out)
        return r.returncode, out

    def drop(self, name, payload=FAKE_MP4, salt=b""):
        p = self.root / "_incoming" / name
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(payload + salt)
        return p

    def meta(self, **kw):
        m = {"app": "Claude", "bundleId": "com.anthropic.claudefordesktop", "windowTitle": "Screen recorder plan",
             "startedAt": "2026-12-03T17:40:00Z", "endedAt": "2026-12-03T17:45:00Z", "durationMs": 300000,
             "device": "Example-Mac", "width": 1512, "height": 982, "fps": 30, "codec": "h264"}
        m.update(kw)
        return json.dumps(m)

    # ---- add
    def test_add_moves_hashes_indexes_and_writes_sidecar(self):
        src = self.drop("rec-1.mp4")
        _, out = self.run_engine("add", "rec-1.mp4", self.meta(bytes=len(FAKE_MP4)))
        row = out["row"]
        self.assertTrue(out["added"])
        self.assertEqual(out["itemCount"], 1)
        self.assertEqual(len(row["key"]), 64)
        self.assertEqual(row["kind"], "content-asset")
        self.assertEqual(row["values"]["asset-kind"], "recording")
        self.assertEqual(row["values"]["app"], "Claude")
        path = row["location"]["path"]
        self.assertTrue(path.startswith(f"example-server:{self.root}/clips/2026/12/"), path)
        clip = Path(path.split(":", 1)[1])
        self.assertTrue(clip.is_file())
        self.assertFalse(src.exists(), "the clip left _incoming")
        side = json.loads(clip.with_suffix(".json").read_text())
        self.assertEqual(side["sha256"], row["key"])
        self.assertEqual(side["meta"]["windowTitle"], "Screen recorder plan")

    def test_add_is_idempotent_on_sha256(self):
        self.drop("a.mp4")
        _, first = self.run_engine("add", "a.mp4", self.meta())
        self.drop("again/b.mp4")  # the same bytes sent a second time, under another name
        _, second = self.run_engine("add", "again/b.mp4", self.meta(windowTitle="other"))
        self.assertFalse(second["added"])
        self.assertEqual(second["row"]["key"], first["row"]["key"])
        self.assertEqual(second["itemCount"], 1)
        self.assertEqual(second["row"]["location"], first["row"]["location"])
        self.assertFalse((self.root / "_incoming" / "again" / "b.mp4").exists(), "the duplicate copy is dropped")

    def test_traversal_and_absolute_paths_are_refused(self):
        outside = self.root / "outside.mp4"
        outside.write_bytes(FAKE_MP4)
        (self.root / "_incoming" / "link.mp4").symlink_to(outside)
        for bad in ("../outside.mp4", "sub/../../outside.mp4", str(outside), "/etc/passwd", "link.mp4", ""):
            code, out = self.run_engine("add", bad, self.meta(), ok=False)
            self.assertNotEqual(code, 0, bad)
            self.assertIn("error", out, bad)
        self.assertTrue(outside.is_file(), "nothing outside _incoming was moved")
        self.assertFalse((self.root / "clips").exists())

    def test_incomplete_copy_is_refused_and_kept(self):
        self.drop("half.mp4")
        code, out = self.run_engine("add", "half.mp4", self.meta(bytes=len(FAKE_MP4) + 10), ok=False)
        self.assertNotEqual(code, 0)
        self.assertIn("incomplete", out["error"])
        self.assertTrue((self.root / "_incoming" / "half.mp4").is_file())

    def test_recipe_add_form_and_wrong_location(self):
        self.drop("r.mp4")
        _, out = self.run_engine("recipe", "add", f"example-server:{self.root}", "r.mp4", self.meta())
        self.assertTrue(out["added"])
        self.drop("s.mp4", salt=b"s")
        code, out = self.run_engine("recipe", "add", "example-server:/srv/other-library", "s.mp4", self.meta(), ok=False)
        self.assertNotEqual(code, 0)
        self.assertIn("not this screen library", out["error"])

    def job_input(self, name="clip.mp4", payload=FAKE_MP4, job="job-download-1"):
        """A file as Synap's runner downloads a pod file for a hosted verb: <work>/job-<id>/in/<name>, OUTSIDE the
        library (another folder, as the runner's work folder is on another disk). Returns the file; the runner names
        its job folder to every step ($SYNAP_JOB_DIR): `self.as_job(path)` sets it."""
        work = Path(tempfile.mkdtemp(dir=TMP_BASE))
        self.addCleanup(shutil.rmtree, work, True)
        p = work / job / "in" / name
        p.parent.mkdir(parents=True)
        p.write_bytes(payload)
        return p

    def as_job(self, downloaded):
        self.env = dict(self.env, SYNAP_JOB_DIR=str(downloaded.parent.parent))

    def test_recipe_add_takes_the_file_the_runner_downloaded_and_copies_it(self):
        src = self.job_input()
        self.as_job(src)
        loc = f"example-server:{self.root}"
        _, out = self.run_engine("recipe", "add", "--", loc, str(src), self.meta(bytes=len(FAKE_MP4)))
        self.assertTrue(out["added"])
        clip = Path(out["row"]["location"]["path"].split(":", 1)[1])
        self.assertTrue(clip.is_file() and clip.read_bytes() == FAKE_MP4)
        self.assertTrue(str(clip).startswith(str(self.root / "clips")))
        self.assertTrue(src.is_file(), "the download is the runner's: copied, never moved")
        self.assertEqual([p.name for p in clip.parent.iterdir() if p.name.endswith(".part")], [], "no partial copy left")
        # The same bytes again (a retried add, another job): the row it holds, nothing copied twice, the download kept.
        again = self.job_input(job="job-download-2")
        self.as_job(again)
        _, dup = self.run_engine("recipe", "add", "--", loc, str(again), self.meta())
        self.assertFalse(dup["added"])
        self.assertEqual(dup["row"]["key"], out["row"]["key"])
        self.assertEqual(dup["itemCount"], 1)
        self.assertTrue(again.is_file())

    def test_an_absolute_path_is_only_this_jobs_download_and_only_in_the_recipe_form(self):
        loc = f"example-server:{self.root}"
        src = self.job_input()
        other = self.job_input(name="other.mp4", payload=FAKE_MP4 + b"o", job="job-download-9")
        outside = self.root / "outside.mp4"
        outside.write_bytes(FAKE_MP4)
        link = src.parent / "link.mp4"
        link.symlink_to(outside)
        # No job folder named: no absolute path at all.
        code, out = self.run_engine("recipe", "add", "--", loc, str(src), self.meta(), ok=False)
        self.assertNotEqual(code, 0)
        self.assertIn("SYNAP_JOB_DIR", out["error"])
        self.as_job(src)
        for bad in (str(outside), "/etc/passwd", str(link), str(other), str(src.parent / ".." / "in" / ".." / "in2" / src.name),
                    str(src.parent.parent / "out" / src.name)):
            code, out = self.run_engine("recipe", "add", "--", loc, bad, self.meta(), ok=False)
            self.assertNotEqual(code, 0, bad)
            self.assertIn("error", out, bad)
        # The direct form keeps _incoming only: a download path is refused there.
        code, out = self.run_engine("add", str(src), self.meta(), ok=False)
        self.assertNotEqual(code, 0)
        self.assertIn("relative to", out["error"])
        self.assertTrue(outside.is_file() and src.is_file() and other.is_file())
        self.assertFalse((self.root / "clips").exists(), "nothing was added")

    # ---- search
    def seed(self):
        self.drop("1.mp4", salt=b"1")
        self.run_engine("add", "1.mp4", self.meta(app="Claude", windowTitle="Screen recorder plan",
                                                  startedAt="2026-11-20T10:00:00Z"))
        self.drop("2.mp4", salt=b"2")
        self.run_engine("add", "2.mp4", self.meta(app="Google Chrome", bundleId="com.google.Chrome",
                                                  windowTitle="Gmail - Inbox (3)", startedAt="2026-12-02T09:00:00Z",
                                                  device="Example-Mac"))
        self.drop("3.mp4", salt=b"3")
        self.run_engine("add", "3.mp4", self.meta(app="Synap", bundleId="live.synap.browser",
                                                  windowTitle="Pull request review", device="studio-mac",
                                                  startedAt="2026-12-03T08:00:00Z"))

    def test_search_words_and_filters(self):
        self.seed()
        _, out = self.run_engine("search", "gmail")
        self.assertEqual([r["values"]["app"] for r in out["rows"]], ["Google Chrome"])
        _, out = self.run_engine("search", "--app", "synap")
        self.assertEqual(out["matched"], 1)
        _, out = self.run_engine("search", "--device", "studio-mac")
        self.assertEqual([r["values"]["app"] for r in out["rows"]], ["Synap"])
        _, out = self.run_engine("search", "--since", "2026-12-01", "--until", "2026-12-03")
        self.assertEqual([r["values"]["app"] for r in out["rows"]], ["Google Chrome"])
        _, out = self.run_engine("search")
        self.assertEqual([r["values"]["app"] for r in out["rows"]], ["Synap", "Google Chrome", "Claude"],
                         "no words: newest first")
        _, out = self.run_engine("search", "recorder", "inbox")
        self.assertIn("note", out, "no clip has both words: relaxed to any word")
        self.assertEqual(out["matched"], 2)

    def test_recipe_search_form_matches_the_pod_contract(self):
        self.seed()
        filters = json.dumps([{"field": "properties.app", "operator": "equals", "value": "Claude"},
                              {"field": "startedAt", "operator": "less_than", "value": "2026-12-01"}])
        _, out = self.run_engine("recipe", "search", f"example-server:{self.root}", "plan", filters, "10")
        self.assertEqual(out["matched"], 1)
        row = out["rows"][0]
        for k in ("key", "title", "kind", "values", "why", "score", "location"):
            self.assertIn(k, row)
        self.assertTrue(row["location"]["path"].startswith("example-server:"))
        self.assertNotIn("url", row["location"])
        code, out = self.run_engine("recipe", "search", f"example-server:{self.root}", "",
                                    json.dumps([{"field": "pack", "operator": "equals", "value": "x"}]), "5", ok=False)
        self.assertEqual(code, 0, "a read answers its refusal as JSON, exit 0")
        self.assertIn("windowTitle", out["validFields"])
        _, out = self.run_engine("recipe", "search", f"example-server:{self.root}", "", json.dumps(
            [{"field": "windowTitle", "operator": "contains", "value": "inbox"}]), "5")
        self.assertEqual([r["values"]["app"] for r in out["rows"]], ["Google Chrome"])

    # ---- prune
    def test_prune_dry_run_spares_promoted_and_keep(self):
        old = datetime.now(timezone.utc) - timedelta(days=90)
        keys = {}
        for i, name in enumerate(("promoted", "keep", "none-old")):
            self.drop(f"{name}.mp4", salt=name.encode())
            _, out = self.run_engine("add", f"{name}.mp4", self.meta(startedAt=iso(old + timedelta(minutes=i))))
            keys[name] = out["row"]["key"]
        self.drop("fresh.mp4", salt=b"fresh")
        self.run_engine("add", "fresh.mp4", self.meta(startedAt=iso(datetime.now(timezone.utc))))
        self.run_engine("mark", keys["promoted"][:12], "promoted", "--ref", "entity:test")
        self.run_engine("mark", keys["keep"], "keep")

        _, dry = self.run_engine("prune", "--days", "60", "--dry-run")
        self.assertTrue(dry["dryRun"])
        self.assertEqual([c["key"] for c in dry["clips"]], [keys["none-old"]])
        self.assertEqual(dry["spared"], {"promoted": 1, "keep": 1})
        self.assertEqual(dry["itemCount"], 4, "a dry run deletes nothing")
        for c in dry["clips"]:
            self.assertTrue(Path(c["path"].split(":", 1)[1]).is_file())

        _, real = self.run_engine("prune", "--days", "60")
        self.assertEqual(real["count"], 1)
        self.assertEqual(real["itemCount"], 3)
        gone = Path(real["clips"][0]["path"].split(":", 1)[1])
        self.assertFalse(gone.exists())
        self.assertFalse(gone.with_suffix(".json").exists())
        _, left = self.run_engine("search")
        self.assertEqual(len(left["rows"]), 3)
        self.assertNotIn(keys["none-old"], [r["key"] for r in left["rows"]])

    def test_stats_and_card(self):
        self.seed()
        _, st = self.run_engine("stats")
        self.assertEqual(st["clips"], 3)
        self.assertEqual(st["byDevice"]["studio-mac"], 1)
        _, card = self.run_engine("card")
        self.assertIn("screen.md", card["card"])


if __name__ == "__main__":
    unittest.main()


class RootFromTheCapabilityTest(unittest.TestCase):
    """The capability screen-recorder runs `screenlib --root {setting:storage} recipe ...` with no environment: the
    library is the folder the person chose, a location naming another folder is refused, and the rows name the
    location's computer."""

    def setUp(self):
        TMP_BASE.mkdir(parents=True, exist_ok=True)
        self.root = Path(tempfile.mkdtemp(dir=TMP_BASE))
        (self.root / "_incoming").mkdir()

    def tearDown(self):
        shutil.rmtree(self.root, ignore_errors=True)

    def run_rooted(self, *args):
        env = {k: v for k, v in os.environ.items() if not k.startswith("SCREENLIB_")}
        r = subprocess.run([str(ENGINE), "--root", str(self.root), *args], env=env, capture_output=True, text=True, timeout=60)
        return r.returncode, (json.loads(r.stdout.strip().splitlines()[-1]) if r.stdout.strip() else {})

    def test_the_root_and_host_come_from_the_capability_and_the_location(self):
        (self.root / "_incoming" / "c.mp4").write_bytes(FAKE_MP4)
        meta = json.dumps({"app": "Mail", "startedAt": "2026-12-05T10:00:00.000Z", "bytes": len(FAKE_MP4)})
        code, out = self.run_rooted("recipe", "add", f"studio-mac:{self.root}", "c.mp4", meta)
        self.assertEqual(code, 0, out)
        self.assertTrue(out["row"]["location"]["path"].startswith(f"studio-mac:{self.root}/clips/"), out)
        code, out = self.run_rooted("recipe", "add", "studio-mac:/srv/other-library", "c.mp4", meta)
        self.assertEqual(code, 2)
        self.assertIn("is not this screen library", out["error"])

    def test_a_relative_root_is_refused(self):
        r = subprocess.run([str(ENGINE), "--root", "relative/lib", "stats"], capture_output=True, text=True, timeout=60)
        self.assertEqual(r.returncode, 2)
        self.assertIn("full path", r.stdout)

    def test_the_capabilitys_check_and_list_apps(self):
        r = subprocess.run([str(ENGINE), "--version"], capture_output=True, text=True, timeout=60)
        self.assertEqual(r.returncode, 0)
        self.assertRegex(r.stdout, r"^screenlib \d+\.\d+\.\d+")
        r = subprocess.run([str(ENGINE), "list-apps"], capture_output=True, text=True, timeout=60)
        self.assertEqual((r.returncode, json.loads(r.stdout)), (0, []))

    def test_no_root_or_a_missing_one_is_refused(self):
        env = {k: v for k, v in os.environ.items() if not k.startswith("SCREENLIB_")}
        r = subprocess.run([str(ENGINE), "stats"], env=env, capture_output=True, text=True, timeout=60)
        self.assertEqual(r.returncode, 2)
        self.assertIn("which library", r.stdout)
        missing = self.root / "unplugged"
        r = subprocess.run([str(ENGINE), "--root", str(missing), "recipe", "prune", f"x:{missing}", "60", "yes"],
                           env=env, capture_output=True, text=True, timeout=60)
        self.assertEqual(r.returncode, 2)
        self.assertIn("is not there", r.stdout)
        self.assertFalse(missing.exists(), "a missing library folder is never created")

    def test_the_recipe_form_takes_literal_meta_and_values_after_the_separator(self):
        (self.root / "_incoming" / "c.mp4").write_bytes(FAKE_MP4)
        (self.root / "meta.json").write_text(json.dumps({"app": "Mail", "startedAt": "2026-12-05T10:00:00.000Z"}))
        code, out = self.run_rooted("recipe", "add", "--", f"x:{self.root}", "c.mp4", f"@{self.root}/meta.json")
        self.assertEqual(code, 2)
        self.assertIn("no @file", out["error"])
        meta = json.dumps({"app": "Mail", "startedAt": "2026-12-05T10:00:00.000Z", "bytes": len(FAKE_MP4)})
        code, out = self.run_rooted("recipe", "add", "--", f"x:{self.root}", "c.mp4", meta)
        self.assertEqual(code, 0, out)
        # A query that starts with "-" is a value, never an option.
        code, out = self.run_rooted("recipe", "search", "--", f"x:{self.root}", "-mail", "[]", "5")
        self.assertEqual(code, 0, out)
        self.assertIn("rows", out)

    def test_a_row_pointing_outside_the_clips_folder_is_never_deleted(self):
        (self.root / "_incoming" / "c.mp4").write_bytes(FAKE_MP4)
        meta = json.dumps({"app": "Mail", "startedAt": "2026-12-05T10:00:00.000Z", "bytes": len(FAKE_MP4)})
        code, out = self.run_rooted("recipe", "add", "--", f"x:{self.root}", "c.mp4", meta)
        self.assertEqual(code, 0, out)
        outside = self.root / "keep-me.mp4"
        outside.write_bytes(b"precious")
        import sqlite3
        con = sqlite3.connect(self.root / "_index" / "screens.db")
        con.execute("UPDATE clips SET path=?", (str(outside),))
        con.commit()
        con.close()
        code, out = self.run_rooted("remove", out["row"]["key"])
        self.assertEqual(code, 2)
        self.assertIn("not inside", out["error"])
        self.assertTrue(outside.exists())

"""Core + API tests for the memory-manager plugin (stdlib unittest).

Run from the plugin directory with Hermes' Python (needs fastapi for the API part):

    python -m unittest discover -s tests -v

Every test works on a throwaway HERMES_HOME; the real profile is never touched.
"""

from __future__ import annotations

import importlib.util
import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

PLUGIN_DIR = Path(__file__).resolve().parent.parent
DASHBOARD = PLUGIN_DIR / "dashboard"


def load_core():
    spec = importlib.util.spec_from_file_location("mm_test_core", DASHBOARD / "core.py")
    mod = importlib.util.module_from_spec(spec)
    sys.modules["mm_test_core"] = mod
    spec.loader.exec_module(mod)
    return mod


class BaseCase(unittest.TestCase):
    def setUp(self):
        self._old_env = os.environ.get("HERMES_HOME")
        self.home = Path(tempfile.mkdtemp(prefix="mm_home_"))
        os.environ["HERMES_HOME"] = str(self.home)
        (self.home / "memories").mkdir()
        (self.home / "skills").mkdir()
        (self.home / "config.yaml").write_text(
            "memory:\n  memory_char_limit: 60\n  user_char_limit: 40\n", encoding="utf-8"
        )
        self.core = load_core()

    def tearDown(self):
        shutil.rmtree(self.home, ignore_errors=True)
        if self._old_env is None:
            os.environ.pop("HERMES_HOME", None)
        else:
            os.environ["HERMES_HOME"] = self._old_env

    # helpers ---------------------------------------------------------------
    def write_memory(self, target, text, raw=False):
        name = "MEMORY.md" if target == "memory" else "USER.md"
        path = self.home / "memories" / name
        if raw:
            path.write_bytes(text)
        else:
            path.write_text(text, encoding="utf-8")
        return path

    def make_skill(self, rel, name, description="does things", created_by="agent", state="active", files=None):
        d = self.home / "skills" / rel
        d.mkdir(parents=True, exist_ok=True)
        (d / "SKILL.md").write_text(
            f"---\nname: {name}\ndescription: \"{description}\"\n---\n\n# {name}\n\nBody text.\n",
            encoding="utf-8",
        )
        for extra_rel, content in (files or {}).items():
            p = d / extra_rel
            p.parent.mkdir(parents=True, exist_ok=True)
            if isinstance(content, bytes):
                p.write_bytes(content)
            else:
                p.write_text(content, encoding="utf-8")
        self.add_usage(name, created_by=created_by, state=state)
        return d

    def add_usage(self, name, created_by="agent", state="active", **extra):
        path = self.home / "skills" / ".usage.json"
        data = {}
        if path.exists():
            data = json.loads(path.read_text(encoding="utf-8"))
        rec = {
            "archived_at": None,
            "created_at": "2026-01-01T00:00:00+00:00",
            "created_by": created_by,
            "pinned": False,
            "state": state,
            "use_count": 2,
            "view_count": 3,
            "patch_count": 1,
        }
        rec.update(extra)
        data[name] = rec
        path.write_text(json.dumps(data, indent=2), encoding="utf-8")

    def usage(self):
        return json.loads((self.home / "skills" / ".usage.json").read_text(encoding="utf-8"))


class MemoryTests(BaseCase):
    def test_missing_file_state(self):
        st = self.core.memory_state("memory")
        self.assertFalse(st["exists"])
        self.assertEqual(st["entries"], [])
        self.assertEqual(st["char_limit"], 60)
        self.assertIsNone(st["error"])

    def test_parse_crlf_bom_and_bare_section_sign(self):
        self.write_memory("memory", "\ufeffalpha § inside\r\n§\r\nbeta\r\n".encode("utf-8"), raw=True)
        st = self.core.memory_state("memory")
        self.assertEqual(st["entries"], ["alpha § inside", "beta"])
        self.assertIsNone(st["error"])

    def test_save_happy_path_backup_and_sha(self):
        path = self.write_memory("memory", "one\n§\ntwo")
        st0 = self.core.memory_state("memory")
        st1 = self.core.save_memory("memory", ["one", "two edited"], st0["sha256"])
        self.assertEqual(st1["entries"], ["one", "two edited"])
        self.assertEqual(path.read_text(encoding="utf-8"), "one\n§\ntwo edited")
        self.assertNotEqual(st1["sha256"], st0["sha256"])
        backups = self.core.list_memory_backups("memory")
        self.assertEqual(len(backups), 1)
        # restore gives the exact original bytes back
        st2 = self.core.restore_memory_backup("memory", backups[0]["name"])
        self.assertEqual(path.read_text(encoding="utf-8"), "one\n§\ntwo")
        self.assertEqual(st2["entries"], ["one", "two"])
        # the restore backed up the pre-restore bytes, so two snapshots exist now
        self.assertEqual(len(self.core.list_memory_backups("memory")), 2)

    def test_save_conflict_on_stale_sha(self):
        self.write_memory("memory", "one")
        st0 = self.core.memory_state("memory")
        self.write_memory("memory", "one\n§\nchanged elsewhere")
        with self.assertRaises(self.core.CoreError) as ctx:
            self.core.save_memory("memory", ["new"], st0["sha256"])
        self.assertEqual(ctx.exception.status, 409)
        self.assertEqual((self.home / "memories" / "MEMORY.md").read_text(encoding="utf-8"), "one\n§\nchanged elsewhere")

    def test_save_over_limit_refused_but_shrink_allowed(self):
        self.write_memory("memory", "x" * 40 + "\n§\n" + "y" * 30)  # 73 > 60 already
        st0 = self.core.memory_state("memory")
        with self.assertRaises(self.core.CoreError) as ctx:
            self.core.save_memory("memory", ["x" * 40, "y" * 30, "z"], st0["sha256"])
        self.assertIn("over the limit", ctx.exception.message)
        # shrinking is allowed even while still above the limit
        st1 = self.core.save_memory("memory", ["x" * 20, "y" * 30], st0["sha256"])
        self.assertEqual(st1["char_count"], 53)
        # once at/under the limit, adding back over it is refused
        with self.assertRaises(self.core.CoreError):
            self.core.save_memory("memory", ["x" * 30, "y" * 30, "z"], st1["sha256"])

    def test_save_rejects_empty_and_delimiter_entries(self):
        self.write_memory("memory", "one")
        sha = self.core.memory_state("memory")["sha256"]
        with self.assertRaises(self.core.CoreError):
            self.core.save_memory("memory", ["ok", "   "], sha)
        with self.assertRaises(self.core.CoreError):
            self.core.save_memory("memory", ["a\n§\nb"], sha)
        with self.assertRaises(self.core.CoreError):
            self.core.save_memory("memory", ["ok"], "")  # base_sha required
        self.assertEqual((self.home / "memories" / "MEMORY.md").read_text(encoding="utf-8"), "one")

    def test_save_clears_when_empty_list(self):
        path = self.write_memory("memory", "one\n§\ntwo")
        sha = self.core.memory_state("memory")["sha256"]
        st = self.core.save_memory("memory", [], sha)
        self.assertEqual(st["entries"], [])
        self.assertEqual(path.read_text(encoding="utf-8"), "")
        self.assertEqual(len(self.core.list_memory_backups("memory")), 1)

    def test_duplicates_are_collapsed_like_hermes_load(self):
        self.write_memory("memory", "one")
        sha = self.core.memory_state("memory")["sha256"]
        st = self.core.save_memory("memory", ["dup", "dup"], sha)
        self.assertEqual(st["entries"], ["dup"])

    def test_restore_rejects_bad_backup_name(self):
        self.write_memory("memory", "one")
        with self.assertRaises(self.core.CoreError):
            self.core.restore_memory_backup("memory", "../evil.md")
        with self.assertRaises(self.core.CoreError) as ctx:
            self.core.restore_memory_backup("memory", "nope.md")
        self.assertEqual(ctx.exception.status, 404)

    def test_overview_shape_and_provider(self):
        self.write_memory("user", "u1")
        ov = self.core.memory_overview()
        self.assertEqual(set(ov["targets"]), {"memory", "user"})
        self.assertEqual(ov["targets"]["user"]["entries"], ["u1"])
        self.assertIsNone(ov["provider"])


class SkillTests(BaseCase):
    def test_list_only_learned_and_archive_toggle(self):
        self.make_skill("cat/alpha", "alpha", created_by="agent")
        self.make_skill("beta", "beta", created_by="learn")
        self.make_skill("handmade", "handmade", created_by=None)
        self.make_skill(".archive/old", "old", created_by="agent", state="archived")
        rows = self.core.list_learned_skills(False)
        self.assertEqual(sorted(r["name"] for r in rows["skills"]), ["alpha", "beta"])
        self.assertEqual({r["name"]: r["category"] for r in rows["skills"]}, {"alpha": "cat", "beta": ""})
        self.assertEqual(rows["archived_count"], 1)
        rows2 = self.core.list_learned_skills(True)
        self.assertEqual(rows2["archived_count"], 1)
        self.assertEqual(sorted(r["name"] for r in rows2["skills"]), ["alpha", "beta", "old"])
        old = next(r for r in rows2["skills"] if r["name"] == "old")
        self.assertTrue(old["archived"])
        self.assertEqual(old["state"], "archived")
        self.assertEqual(old["dir"], ".archive/old")

    def test_detail_and_file_read(self):
        self.make_skill("cat/alpha", "alpha", files={"references/guide.md": "# Guide\n", "scripts/x.bin": b"\x00\x01"})
        d = self.core.skill_detail("cat/alpha")
        self.assertEqual(d["name"], "alpha")
        paths = [f["path"] for f in d["files"]]
        self.assertEqual(paths[0], "SKILL.md")
        self.assertIn("references/guide.md", paths)
        editable = {f["path"]: f["editable"] for f in d["files"]}
        self.assertTrue(editable["references/guide.md"])
        self.assertFalse(editable["scripts/x.bin"])
        f = self.core.read_skill_file("cat/alpha", "references/guide.md")
        self.assertTrue(f["editable"])
        self.assertEqual(f["content"], "# Guide\n")
        b = self.core.read_skill_file("cat/alpha", "scripts/x.bin")
        self.assertFalse(b["editable"])
        self.assertIsNone(b["content"])

    def test_write_file_conflict_and_backup(self):
        self.make_skill("cat/alpha", "alpha", files={"references/guide.md": "v1\n"})
        f = self.core.read_skill_file("cat/alpha", "references/guide.md")
        saved = self.core.write_skill_file("cat/alpha", "references/guide.md", "v2\n", f["sha256"])
        self.assertEqual(saved["content"], "v2\n")
        self.assertNotEqual(saved["sha256"], f["sha256"])
        with self.assertRaises(self.core.CoreError) as ctx:
            self.core.write_skill_file("cat/alpha", "references/guide.md", "v3\n", f["sha256"])
        self.assertEqual(ctx.exception.status, 409)
        self.assertEqual((self.home / "skills" / "cat" / "alpha" / "references" / "guide.md").read_text(encoding="utf-8"), "v2\n")

    def test_write_rejects_traversal_and_missing_files(self):
        self.make_skill("cat/alpha", "alpha")
        sha = self.core.read_skill_file("cat/alpha", "SKILL.md")["sha256"]
        for bad in ("../beta/SKILL.md", "..\\x", "/etc/passwd", "references/../../x", ".hidden/x", "nope.md"):
            with self.assertRaises(self.core.CoreError):
                self.core.write_skill_file("cat/alpha", bad, "x", sha)
        for bad_dir in ("../escape", ".archive", ".hub/x", ".archive/../cat/alpha"):
            with self.assertRaises(self.core.CoreError):
                self.core.skill_detail(bad_dir)

    def test_rename_frontmatter_name_moves_usage_record(self):
        self.make_skill("cat/alpha", "alpha")
        skill_md = self.home / "skills" / "cat" / "alpha" / "SKILL.md"
        old = self.core.read_skill_file("cat/alpha", "SKILL.md")
        new_text = old["content"].replace("name: alpha", "name: alpha-renamed")
        self.core.write_skill_file("cat/alpha", "SKILL.md", new_text, old["sha256"])
        usage = self.usage()
        self.assertNotIn("alpha", usage)
        self.assertIn("alpha-renamed", usage)
        rows = self.core.list_learned_skills(False)["skills"]
        self.assertEqual([r["name"] for r in rows], ["alpha-renamed"])

    def test_create_skill_and_refusals(self):
        d = self.core.create_skill("my-skill", "Use when testing things", category="my-cat")
        self.assertEqual(d["dir"], "my-cat/my-skill")
        md = (self.home / "skills" / "my-cat" / "my-skill" / "SKILL.md").read_text(encoding="utf-8")
        self.assertIn("name: my-skill", md)
        self.assertIn("## When to Use", md)
        self.assertEqual(self.usage()["my-skill"]["created_by"], "learn")
        rows = self.core.list_learned_skills(False)["skills"]
        self.assertEqual([r["name"] for r in rows], ["my-skill"])
        for bad_name in ("Bad Name", "-x", "", "a/b", "x" * 80):
            with self.assertRaises(self.core.CoreError):
                self.core.create_skill(bad_name, "d")
        with self.assertRaises(self.core.CoreError) as ctx:
            self.core.create_skill("my-skill", "again")
        self.assertEqual(ctx.exception.status, 409)
        with self.assertRaises(self.core.CoreError):
            self.core.create_skill("other", "d", category="../evil")

    def test_archive_restore_delete_cycle(self):
        self.make_skill("cat/alpha", "alpha", files={"references/g.md": "g"})
        res = self.core.archive_skill("cat/alpha")
        self.assertEqual(res["dir"], ".archive/alpha")
        self.assertFalse((self.home / "skills" / "cat" / "alpha").exists())
        self.assertTrue((self.home / "skills" / ".archive" / "alpha" / "SKILL.md").is_file())
        self.assertEqual(self.usage()["alpha"]["state"], "archived")
        self.assertEqual(self.core.list_learned_skills(False)["skills"], [])
        archived = self.core.list_learned_skills(True)["skills"]
        self.assertEqual(archived[0]["dir"], ".archive/alpha")

        res = self.core.restore_skill(".archive/alpha")
        self.assertEqual(res["dir"], "alpha")
        self.assertTrue((self.home / "skills" / "alpha" / "SKILL.md").is_file())
        self.assertEqual(self.usage()["alpha"]["state"], "active")
        self.assertEqual(self.core.archive_skill("alpha")["dir"], ".archive/alpha")

        with self.assertRaises(self.core.CoreError):
            self.core.delete_archived_skill("alpha")  # active skill: refused
        res = self.core.delete_archived_skill(".archive/alpha")
        self.assertTrue(res["ok"])
        self.assertFalse((self.home / "skills" / ".archive" / "alpha").exists())
        self.assertNotIn("alpha", self.usage())

    def test_archive_refuses_unlearned(self):
        self.make_skill("handmade", "handmade", created_by=None)
        with self.assertRaises(self.core.CoreError):
            self.core.archive_skill("handmade")

    def test_archive_restore_reject_traversal_names(self):
        # frontmatter name is trusted for archive/restore destinations; a name
        # with / or .. must be refused before any folder is moved.
        for bad in ("../evil", "sub/evil"):
            self.make_skill("cat/tricky", bad)
            with self.assertRaises(self.core.CoreError) as ctx:
                self.core.archive_skill("cat/tricky")
            self.assertEqual(ctx.exception.status, 400)
            self.assertTrue((self.home / "skills" / "cat" / "tricky" / "SKILL.md").is_file())
            self.assertFalse((self.home / "skills" / "evil").exists())
            self.assertFalse((self.home / "skills" / "sub").exists())


class ApiTests(BaseCase):
    def setUp(self):
        super().setUp()
        spec = importlib.util.spec_from_file_location(
            "hermes_dashboard_plugin_memory_manager_api_test", DASHBOARD / "plugin_api.py"
        )
        mod = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = mod
        spec.loader.exec_module(mod)
        self.api_mod = mod
        from fastapi import FastAPI
        from fastapi.testclient import TestClient

        app = FastAPI()
        app.include_router(mod.router, prefix="/api/plugins/memory-manager")
        self.client = TestClient(app)

    def test_routes_roundtrip(self):
        self.write_memory("memory", "one")
        r = self.client.get("/api/plugins/memory-manager/memory")
        self.assertEqual(r.status_code, 200)
        body = r.json()
        sha = body["targets"]["memory"]["sha256"]
        r = self.client.put(
            "/api/plugins/memory-manager/memory/memory", json={"entries": ["one", "two"], "base_sha": sha}
        )
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["entries"], ["one", "two"])
        r = self.client.put(
            "/api/plugins/memory-manager/memory/memory", json={"entries": ["x"], "base_sha": sha}
        )
        self.assertEqual(r.status_code, 409)
        self.assertIn("changed on disk", r.json()["detail"])

        self.make_skill("cat/alpha", "alpha", files={"references/g.md": "g\n"})
        r = self.client.get("/api/plugins/memory-manager/skills?archived=0")
        self.assertEqual(r.status_code, 200)
        self.assertEqual([s["name"] for s in r.json()["skills"]], ["alpha"])
        r = self.client.get("/api/plugins/memory-manager/skills/detail", params={"dir": "cat/alpha"})
        self.assertEqual(r.status_code, 200)
        r = self.client.get("/api/plugins/memory-manager/skills/file", params={"dir": "cat/alpha", "path": "SKILL.md"})
        f = r.json()
        self.assertEqual(r.status_code, 200)
        r = self.client.put(
            "/api/plugins/memory-manager/skills/file",
            json={"dir": "cat/alpha", "path": "SKILL.md", "content": f["content"] + "\nMore.\n", "base_sha": f["sha256"]},
        )
        self.assertEqual(r.status_code, 200, r.text)
        r = self.client.post("/api/plugins/memory-manager/skills/archive", json={"dir": "cat/alpha"})
        self.assertEqual(r.status_code, 200, r.text)
        r = self.client.post("/api/plugins/memory-manager/skills/restore", json={"dir": ".archive/alpha"})
        self.assertEqual(r.status_code, 200, r.text)
        r = self.client.post("/api/plugins/memory-manager/skills", json={"name": "fresh", "description": "d"})
        self.assertEqual(r.status_code, 200, r.text)
        r = self.client.post("/api/plugins/memory-manager/skills/delete", json={"dir": ".archive/nope"})
        self.assertEqual(r.status_code, 404)


if __name__ == "__main__":
    unittest.main(verbosity=2)

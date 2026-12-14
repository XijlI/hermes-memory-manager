"""Memory Manager — backend REST routes for the Desktop page.

Mounted by the Hermes gateway at ``/api/plugins/memory-manager/`` once the plugin
is in ``plugins.enabled``. Every route resolves the profile at call time (the
host scopes ``?profile=`` via HERMES_HOME) through ``core.py``.

Routes:
    GET  /memory                              MEMORY.md + USER.md state
    PUT  /memory/{target}                     {entries, base_sha} -> state
    GET  /memory/{target}/backups             recent backups
    POST /memory/{target}/backups/restore     {name} -> state
    GET  /skills?archived=0|1                 learned skills list
    POST /skills                              {name, description, category?, content?}
    GET  /skills/detail?dir=                  skill metadata + file list
    GET  /skills/file?dir=&path=              file text + sha
    PUT  /skills/file                         {dir, path, content, base_sha}
    POST /skills/archive                      {dir}
    POST /skills/restore                      {dir}
    POST /skills/delete                       {dir} (archived only, permanent)
"""

from __future__ import annotations

import importlib.util
import sys
import threading
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Body, HTTPException

router = APIRouter()

_CORE_MODULE = "hermes_dashboard_plugin_memory_manager_core"
_LOAD_LOCK = threading.Lock()


def _core():
    """Load core.py by path (the host imports this file with no package context)."""
    mod = sys.modules.get(_CORE_MODULE)
    if mod is not None:
        return mod
    with _LOAD_LOCK:
        mod = sys.modules.get(_CORE_MODULE)
        if mod is not None:
            return mod
        path = Path(__file__).with_name("core.py")
        spec = importlib.util.spec_from_file_location(_CORE_MODULE, path)
        if spec is None or spec.loader is None:
            raise ImportError(f"cannot load memory-manager core from {path}")
        mod = importlib.util.module_from_spec(spec)
        sys.modules[_CORE_MODULE] = mod
        try:
            spec.loader.exec_module(mod)
        except Exception:
            sys.modules.pop(_CORE_MODULE, None)
            raise
        return mod


def _run(fn_name: str, *args: Any, **kwargs: Any) -> Any:
    core = _core()
    fn = getattr(core, fn_name)
    try:
        return fn(*args, **kwargs)
    except core.CoreError as exc:
        raise HTTPException(status_code=exc.status, detail=exc.message) from exc


def _body(body: Any) -> dict[str, Any]:
    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="A JSON object body is required.")
    return body


@router.get("/memory")
def get_memory():
    return _run("memory_overview")


@router.put("/memory/{target}")
def put_memory(target: str, body: Any = Body(...)):
    data = _body(body)
    return _run("save_memory", target, data.get("entries"), data.get("base_sha"))


@router.get("/memory/{target}/backups")
def get_memory_backups(target: str):
    return {"backups": _run("list_memory_backups", target)}


@router.post("/memory/{target}/backups/restore")
def post_memory_backup_restore(target: str, body: Any = Body(...)):
    data = _body(body)
    return _run("restore_memory_backup", target, data.get("name"))


@router.get("/skills")
def get_skills(archived: int = 0):
    return _run("list_learned_skills", bool(archived))


@router.post("/skills")
def post_skill(body: Any = Body(...)):
    data = _body(body)
    return _run("create_skill", data.get("name"), data.get("description"), data.get("category"), data.get("content"))


@router.get("/skills/detail")
def get_skill_detail(dir: str = ""):
    return _run("skill_detail", dir)


@router.get("/skills/file")
def get_skill_file(dir: str = "", path: str = ""):
    return _run("read_skill_file", dir, path)


@router.put("/skills/file")
def put_skill_file(body: Any = Body(...)):
    data = _body(body)
    return _run("write_skill_file", data.get("dir"), data.get("path"), data.get("content"), data.get("base_sha"))


@router.post("/skills/archive")
def post_skill_archive(body: Any = Body(...)):
    data = _body(body)
    return _run("archive_skill", data.get("dir"))


@router.post("/skills/restore")
def post_skill_restore(body: Any = Body(...)):
    data = _body(body)
    return _run("restore_skill", data.get("dir"))


@router.post("/skills/delete")
def post_skill_delete(body: Any = Body(...)):
    data = _body(body)
    return _run("delete_archived_skill", data.get("dir"))

"""Memory Manager — pure backend logic (memory files + learned skills).

Everything here is plain stdlib + (optionally) Hermes public helpers, loaded by
``plugin_api.py`` through ``importlib`` by path. Nothing imports this module's
parents as a package.

Memory model (mirrors ``tools.memory_tool_store.MemoryStore``):
  * ``<HERMES_HOME>/memories/MEMORY.md`` (target ``memory``) and ``USER.md``
    (target ``user``) hold entries joined by ``ENTRY_DELIMITER`` ("\\n§\\n").
  * Writes happen under the same ``<file>.lock`` sidecar Hermes uses, re-read
    the file under that lock, check the caller's ``base_sha`` against it, and
    replace the file atomically (temp file + ``os.replace``).
  * Every write first snapshots the previous bytes under
    ``plugin-data/memory-manager/backups/``.

Skills model:
  * Learned skills = folders under ``<HERMES_HOME>/skills/`` (or its
    ``.archive/``) whose ``.usage.json`` record carries ``created_by`` equal to
    ``agent`` (background self-learning) or ``learn`` (created in chat).
  * Archive/restore mirror Hermes' own layout: ``skills/.archive/<name>``
    (flattened, keyed by frontmatter ``name``) and restore back to
    ``skills/<name>``.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import tempfile
from contextlib import contextmanager, suppress
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Iterator, Optional

PLUGIN_ID = "memory-manager"

ENTRY_DELIMITER = "\n§\n"
ARCHIVE_DIRNAME = ".archive"
LEARNED_PROVENANCE = ("agent", "learn")

DEFAULT_MEMORY_LIMIT = 2200
DEFAULT_USER_LIMIT = 1375
#: target -> (filename, config limit key, default limit, config enabled key)
TARGETS: dict[str, tuple[str, str, int, str]] = {
    "memory": ("MEMORY.md", "memory_char_limit", DEFAULT_MEMORY_LIMIT, "memory_enabled"),
    "user": ("USER.md", "user_char_limit", DEFAULT_USER_LIMIT, "user_profile_enabled"),
}

MAX_ENTRIES = 500
MAX_BACKUPS = 20
MAX_SKILL_FILE_BYTES = 1024 * 1024
MAX_SKILL_FILES = 500
MAX_SKILL_DEPTH = 4

SKILL_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,63}$")
CATEGORY_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,63}$")
BACKUP_NAME_RE = re.compile(r"^[0-9A-Za-z._-]+\.md$")

# fcntl is POSIX-only; Windows uses msvcrt.locking on one byte, like Hermes does.
try:
    import fcntl  # type: ignore
except ImportError:  # pragma: no cover - platform specific
    fcntl = None  # type: ignore

msvcrt = None  # type: ignore
if fcntl is None:  # pragma: no cover - platform specific
    with suppress(ImportError):
        import msvcrt  # type: ignore


class CoreError(Exception):
    """A user-facing failure with an HTTP status."""

    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.message = message
        self.status = int(status)


# --------------------------------------------------------------------------- #
# Paths, time, config
# --------------------------------------------------------------------------- #
def hermes_home() -> Path:
    try:
        from hermes_constants import get_hermes_home

        return Path(get_hermes_home())
    except Exception:
        env = os.environ.get("HERMES_HOME", "").strip()
        if env:
            return Path(env)
        base = os.environ.get("LOCALAPPDATA", "").strip()
        return (Path(base) if base else Path.home() / ".local" / "share") / "hermes"


def _memories_dir() -> Path:
    return hermes_home() / "memories"


def _skills_root() -> Path:
    return hermes_home() / "skills"


def _plugin_data_dir() -> Path:
    return hermes_home() / "plugin-data" / PLUGIN_ID


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _stamp() -> str:
    return datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S-%f")


def _memory_section() -> dict[str, Any]:
    """The ``memory:`` section of the active profile's config (read-only)."""
    try:
        from hermes_cli.config import load_config

        cfg = load_config() or {}
        mem = cfg.get("memory") if isinstance(cfg, dict) else None
        if isinstance(mem, dict):
            return mem
    except Exception:
        pass
    try:
        from hermes_yaml import safe_load

        p = hermes_home() / "config.yaml"
        if p.exists():
            cfg = safe_load(p.read_text(encoding="utf-8-sig")) or {}
            mem = cfg.get("memory") if isinstance(cfg, dict) else None
            if isinstance(mem, dict):
                return mem
    except Exception:
        pass
    return {}


def _limit_for(target: str, mem: dict[str, Any]) -> int:
    _, key, default, _ = TARGETS[target]
    try:
        value = int(mem.get(key, default))
        return value if value > 0 else default
    except (TypeError, ValueError):
        return default


# --------------------------------------------------------------------------- #
# Low-level file helpers
# --------------------------------------------------------------------------- #
def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


@contextmanager
def _file_lock(lock_path: Path, *, touch_nonempty: bool = False) -> Iterator[None]:
    """Exclusive cross-process lock on a sidecar lock file (Hermes convention)."""
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    if fcntl is None and msvcrt is None:
        yield
        return
    if msvcrt is not None and touch_nonempty:
        # msvcrt.locking needs a byte range inside the file; Hermes' .usage.json.lock
        # already carries a single space byte. Match skill_usage.skill_file_lock().
        try:
            if not lock_path.exists() or lock_path.stat().st_size == 0:
                lock_path.write_text(" ", encoding="utf-8")
        except OSError:
            pass
    flags = os.O_RDWR | os.O_CREAT
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW
    raw_fd = os.open(str(lock_path), flags, 0o600)
    try:
        if hasattr(os, "fchmod"):
            with suppress(OSError):
                os.fchmod(raw_fd, 0o600)
        fd = os.fdopen(raw_fd, "r+", encoding="utf-8")
    except Exception:
        os.close(raw_fd)
        raise
    with fd:
        def _flock(lock: bool) -> None:
            if fcntl is not None:
                fcntl.flock(fd.fileno(), fcntl.LOCK_EX if lock else fcntl.LOCK_UN)
            elif msvcrt is not None:
                with suppress(OSError, IOError):
                    fd.seek(0)
                    locking = getattr(msvcrt, "locking", None)
                    if callable(locking):
                        mode = getattr(msvcrt, "LK_LOCK" if lock else "LK_UNLCK", 0)
                        locking(fd.fileno(), mode, 1)

        _flock(True)
        try:
            yield
        finally:
            _flock(False)


def _atomic_write_bytes(path: Path, data: bytes) -> None:
    """Write *data* to *path* via a same-directory temp file + ``os.replace``."""
    path.parent.mkdir(parents=True, exist_ok=True)
    mode: Optional[int] = None
    try:
        mode = path.stat().st_mode & 0o777
    except OSError:
        pass
    fd, tmp = tempfile.mkstemp(prefix=".mm_", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        if mode is not None:
            with suppress(OSError):
                os.chmod(tmp, mode)
        os.replace(tmp, path)
    except Exception:
        with suppress(OSError):
            os.unlink(tmp)
        raise


def _read_bytes_or_empty(path: Path) -> bytes:
    """Raw bytes of *path*; missing file reads as empty, other errors surface."""
    try:
        return path.read_bytes()
    except FileNotFoundError:
        return b""


# --------------------------------------------------------------------------- #
# Memory (MEMORY.md / USER.md)
# --------------------------------------------------------------------------- #
def _memory_path(target: str) -> Path:
    if target not in TARGETS:
        raise CoreError(f"Unknown memory target: {target!r}", 404)
    return _memories_dir() / TARGETS[target][0]


def _parse_entries(raw_text: str) -> list[str]:
    text = raw_text.replace("\r\n", "\n").replace("\r", "\n")
    return [e.strip() for e in text.split(ENTRY_DELIMITER) if e.strip()]


def _decode_memory(raw: bytes, filename: str) -> str:
    try:
        return raw.decode("utf-8-sig")
    except UnicodeDecodeError as exc:
        raise CoreError(
            f"{filename} is not valid UTF-8 text ({exc}). Fix its encoding in another editor first.",
            409,
        ) from exc


def _backup_dir(kind: str, *parts: str) -> Path:
    folder = _plugin_data_dir() / "backups" / kind
    for part in parts:
        folder = folder / part
    return folder


def _prune_backups(folder: Path, keep: int) -> None:
    try:
        files = sorted((p for p in folder.iterdir() if p.is_file()), key=lambda p: p.name)
    except OSError:
        return
    for old in files[:-keep] if keep > 0 else files:
        with suppress(OSError):
            old.unlink()


def _write_memory_backup(target: str, raw: bytes) -> Optional[str]:
    if not raw:
        return None
    folder = _backup_dir("memory", target)
    folder.mkdir(parents=True, exist_ok=True)
    name = _stamp() + ".md"
    _atomic_write_bytes(folder / name, raw)
    _prune_backups(folder, MAX_BACKUPS)
    return name


def memory_state(target: str) -> dict[str, Any]:
    if target not in TARGETS:
        raise CoreError(f"Unknown memory target: {target!r}", 404)
    filename, _, _, enabled_key = TARGETS[target]
    mem = _memory_section()
    path = _memory_path(target)
    exists = path.exists()
    try:
        raw = _read_bytes_or_empty(path)
        error: Optional[str] = None
    except OSError as exc:
        raw = b""
        error = f"Could not read {filename}: {exc}"
    entries: list[str] = []
    if error is None:
        try:
            entries = _parse_entries(_decode_memory(raw, filename))
        except CoreError as exc:
            error = exc.message
    limit = _limit_for(target, mem)
    try:
        mtime = path.stat().st_mtime if exists else None
    except OSError:
        mtime = None
    return {
        "target": target,
        "filename": filename,
        "exists": exists,
        "sha256": _sha256(raw),
        "entries": entries,
        "char_count": len(ENTRY_DELIMITER.join(entries)),
        "char_limit": limit,
        "enabled": bool(mem.get(enabled_key, True)),
        "oversized_entry": any(len(e) > limit for e in entries) if limit > 0 else False,
        "mtime": mtime,
        "size": len(raw),
        "error": error,
    }


def memory_overview() -> dict[str, Any]:
    mem = _memory_section()
    provider = mem.get("provider")
    provider = str(provider).strip() if provider else ""
    return {
        "provider": provider or None,
        "targets": {target: memory_state(target) for target in TARGETS},
    }


def save_memory(target: str, entries: Any, base_sha: Any) -> dict[str, Any]:
    if target not in TARGETS:
        raise CoreError(f"Unknown memory target: {target!r}", 404)
    filename = TARGETS[target][0]
    if not isinstance(entries, list):
        raise CoreError("entries must be a list of strings.")
    if len(entries) > MAX_ENTRIES:
        raise CoreError(f"Too many entries (max {MAX_ENTRIES}).")
    normalized: list[str] = []
    for i, item in enumerate(entries, 1):
        if not isinstance(item, str):
            raise CoreError(f"Entry {i} is not text.")
        text = item.replace("\r\n", "\n").replace("\r", "\n").strip()
        if not text:
            raise CoreError(f"Entry {i} is empty. Fill it in or remove it before saving.")
        if ENTRY_DELIMITER in text or text == "§":
            raise CoreError(
                f"Entry {i} has a line containing only '§'. That line is the entry delimiter — "
                f"remove it from inside the entry (use one entry per fact)."
            )
        normalized.append(text)
    # Hermes dedupes on load (first occurrence wins); normalise the same way.
    normalized = list(dict.fromkeys(normalized))
    if not isinstance(base_sha, str) or not base_sha:
        raise CoreError("base_sha is required so a stale edit cannot overwrite newer memory.")

    path = _memory_path(target)
    limit = _limit_for(target, _memory_section())
    with _file_lock(path.with_suffix(path.suffix + ".lock")):
        raw = _read_bytes_or_empty(path)
        if _sha256(raw) != base_sha:
            raise CoreError(
                f"{filename} changed on disk since it was loaded (a chat or another editor saved it). "
                f"Reload to get the latest version, then re-apply your edit.",
                409,
            )
        old_entries = _parse_entries(_decode_memory(raw, filename))
        old_total = len(ENTRY_DELIMITER.join(old_entries))
        new_total = len(ENTRY_DELIMITER.join(normalized))
        if new_total > limit and new_total > old_total:
            raise CoreError(
                f"Saving would put {filename} at {new_total:,}/{limit:,} chars — "
                f"{new_total - limit:,} over the limit. Shorten or remove entries first."
            )
        if path.exists():
            _write_memory_backup(target, raw)
        _atomic_write_bytes(path, ENTRY_DELIMITER.join(normalized).encode("utf-8"))
    return memory_state(target)


def list_memory_backups(target: str) -> list[dict[str, Any]]:
    if target not in TARGETS:
        raise CoreError(f"Unknown memory target: {target!r}", 404)
    folder = _backup_dir("memory", target)
    items: list[dict[str, Any]] = []
    if folder.is_dir():
        for p in sorted(folder.iterdir(), key=lambda q: q.name, reverse=True):
            if not p.is_file() or p.suffix != ".md":
                continue
            try:
                st = p.stat()
            except OSError:
                continue
            items.append({"name": p.name, "size": st.st_size, "mtime": st.st_mtime})
    return items[:MAX_BACKUPS]


def restore_memory_backup(target: str, name: Any) -> dict[str, Any]:
    if target not in TARGETS:
        raise CoreError(f"Unknown memory target: {target!r}", 404)
    if not isinstance(name, str) or not BACKUP_NAME_RE.match(name):
        raise CoreError("Invalid backup name.")
    folder = _backup_dir("memory", target)
    src = folder / name
    try:
        src.resolve().relative_to(folder.resolve())
    except (OSError, ValueError):
        raise CoreError("Invalid backup name.")
    if not src.is_file():
        raise CoreError("Backup not found.", 404)
    data = src.read_bytes()
    path = _memory_path(target)
    with _file_lock(path.with_suffix(path.suffix + ".lock")):
        if path.exists():
            _write_memory_backup(target, _read_bytes_or_empty(path))
        _atomic_write_bytes(path, data)
    return memory_state(target)


# --------------------------------------------------------------------------- #
# Skills (.usage.json sidecar + SKILL.md folders)
# --------------------------------------------------------------------------- #
def _usage_path() -> Path:
    return _skills_root() / ".usage.json"


def _load_usage(strict: bool = False) -> dict[str, Any]:
    path = _usage_path()
    if not path.exists():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8-sig", errors="replace"))
    except (OSError, ValueError) as exc:
        if strict:
            raise CoreError(
                f"skills/.usage.json could not be read ({exc}); refusing to change skill metadata.",
                500,
            ) from exc
        return {}
    if not isinstance(data, dict):
        if strict:
            raise CoreError("skills/.usage.json is not a JSON object; refusing to change skill metadata.", 500)
        return {}
    return data


def _update_usage(mutate: Callable[[dict[str, Any]], None]) -> None:
    path = _usage_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    with _file_lock(path.with_suffix(".json.lock"), touch_nonempty=True):
        data = _load_usage(strict=True)
        mutate(data)
        payload = json.dumps(data, ensure_ascii=False, indent=2).encode("utf-8")
        _atomic_write_bytes(path, payload)


def _parse_frontmatter(text: str) -> dict[str, Any]:
    t = text.lstrip("\ufeff")
    if not t.startswith("---"):
        return {}
    lines = t.split("\n")
    if lines[0].strip() != "---":
        return {}
    end = None
    for i in range(1, min(len(lines), 300)):
        if lines[i].strip() in ("---", "..."):
            end = i
            break
    if end is None:
        return {}
    block = "\n".join(lines[1:end])
    try:
        from hermes_yaml import safe_load

        data = safe_load(block)
        if isinstance(data, dict):
            return data
    except Exception:
        pass
    out: dict[str, Any] = {}
    for line in block.split("\n"):
        m = re.match(r"^([A-Za-z0-9_-]+)\s*:\s*(.*)$", line)
        if m:
            val = m.group(2).strip()
            if len(val) >= 2 and val[0] == val[-1] and val[0] in "'\"":
                val = val[1:-1]
            out[m.group(1)] = val
    return out


def _read_skill_head(skill_md: Path) -> dict[str, str]:
    try:
        with open(skill_md, "rb") as fh:
            head = fh.read(65536)
        text = head.decode("utf-8-sig", errors="replace")
    except OSError:
        text = ""
    fm = _parse_frontmatter(text)
    name = str(fm.get("name") or skill_md.parent.name).strip()
    desc = fm.get("description")
    description = str(desc).strip() if desc is not None else ""
    return {"name": name, "description": description}


def _split_rel(rel: Any) -> list[str]:
    if not isinstance(rel, str) or not rel.strip():
        raise CoreError("A skill directory is required.")
    if "\\" in rel or rel.startswith("/"):
        raise CoreError("Invalid skill path.")
    parts = [p for p in rel.strip().strip("/").split("/") if p]
    if not parts or any(p in (".", "..") for p in parts):
        raise CoreError("Invalid skill path.")
    return parts


def _resolve_skill_dir(rel: Any) -> tuple[Path, str, bool]:
    """``(skill_dir, normalised_rel, archived)`` for a skill folder that holds SKILL.md."""
    parts = _split_rel(rel)
    archived = parts[0] == ARCHIVE_DIRNAME
    rest = parts[1:] if archived else parts
    if not rest or any(p.startswith(".") for p in rest):
        raise CoreError("Invalid skill path.")
    root = _skills_root().resolve()
    target = root.joinpath(*parts).resolve()
    try:
        target.relative_to(root)
    except ValueError:
        raise CoreError("Invalid skill path.")
    if not target.is_dir():
        raise CoreError("Skill folder not found.", 404)
    if not (target / "SKILL.md").is_file():
        raise CoreError("Skill folder has no SKILL.md.", 404)
    return target, "/".join(parts), archived


def _iter_skill_dirs() -> Iterator[tuple[Path, str, bool]]:
    root = _skills_root()
    if not root.is_dir():
        return
    for skill_md in root.rglob("SKILL.md"):
        try:
            rel = skill_md.parent.relative_to(root)
        except ValueError:
            continue
        parts = rel.parts
        if not parts or any(p.startswith(".") or p == "__pycache__" for p in parts):
            continue
        if len(parts) > MAX_SKILL_DEPTH:
            continue
        yield skill_md.parent, "/".join(parts), False


def _iter_archive_dirs() -> Iterator[tuple[Path, str, bool]]:
    archive = _skills_root() / ARCHIVE_DIRNAME
    if not archive.is_dir():
        return
    for skill_md in archive.rglob("SKILL.md"):
        try:
            rel = skill_md.parent.relative_to(_skills_root())
        except ValueError:
            continue
        parts = rel.parts
        if len(parts) < 2 or any(p.startswith(".") or p == "__pycache__" for p in parts[1:]):
            continue
        yield skill_md.parent, "/".join(parts), True


def _record_subset(rec: Any) -> dict[str, Any]:
    rec = rec if isinstance(rec, dict) else {}
    return {
        "created_by": rec.get("created_by"),
        "created_at": rec.get("created_at"),
        "pinned": bool(rec.get("pinned", False)),
        "locked": bool(rec.get("locked", False)),
        "use_count": int(rec.get("use_count") or 0),
        "view_count": int(rec.get("view_count") or 0),
        "patch_count": int(rec.get("patch_count") or 0),
        "last_used_at": rec.get("last_used_at"),
        "last_patched_at": rec.get("last_patched_at"),
    }


def _skill_entry(
    skill_dir: Path, rel: str, archived: bool, usage: dict[str, Any]
) -> Optional[dict[str, Any]]:
    head = _read_skill_head(skill_dir / "SKILL.md")
    rec = usage.get(head["name"])
    if not isinstance(rec, dict) or rec.get("created_by") not in LEARNED_PROVENANCE:
        return None
    subset = _record_subset(rec)
    state = rec.get("state") if isinstance(rec.get("state"), str) else "active"
    if archived:
        state = "archived"
    try:
        mtime = (skill_dir / "SKILL.md").stat().st_mtime
    except OSError:
        mtime = None
    cat_parts = rel.split("/")[1 if archived else 0 : -1]
    return {
        "dir": rel,
        "name": head["name"],
        "description": head["description"],
        "category": "/".join(cat_parts),
        "archived": archived,
        "state": state,
        "mtime": mtime,
        **subset,
    }


def list_learned_skills(include_archived: bool = False) -> dict[str, Any]:
    usage = _load_usage()
    rows: list[dict[str, Any]] = []
    seen: set[str] = set()
    archived_count = 0
    for skill_dir, rel, archived in _iter_skill_dirs():
        if rel in seen:
            continue
        seen.add(rel)
        entry = _skill_entry(skill_dir, rel, archived, usage)
        if entry:
            rows.append(entry)
    for skill_dir, rel, archived in _iter_archive_dirs():
        if rel in seen:
            continue
        seen.add(rel)
        entry = _skill_entry(skill_dir, rel, archived, usage)
        if not entry:
            continue
        archived_count += 1
        if include_archived:
            rows.append(entry)
    rows.sort(key=lambda r: (r["archived"], r["name"].lower()))
    # archived_count is always returned so the desktop switch can show how many
    # archived skills exist before the user flips it on.
    return {"skills": rows, "archived_count": archived_count}


def _classify_file(data: bytes) -> tuple[bool, str]:
    """``(editable, reason)`` for a skill support file, judged on its whole bytes."""
    if len(data) > MAX_SKILL_FILE_BYTES:
        return False, f"Larger than {MAX_SKILL_FILE_BYTES // (1024 * 1024)} MB"
    if b"\x00" in data:
        return False, "Binary file"
    try:
        data.decode("utf-8")
    except UnicodeDecodeError:
        return False, "Not UTF-8 text"
    return True, ""


def _skill_files(skill_dir: Path) -> list[dict[str, Any]]:
    root = skill_dir.resolve()
    out: list[dict[str, Any]] = []
    for p in sorted(skill_dir.rglob("*")):
        try:
            rel = p.relative_to(skill_dir)
        except ValueError:
            continue
        parts = rel.parts
        if not parts or any(part.startswith(".") or part == "__pycache__" for part in parts):
            continue
        if p.is_symlink() or not p.is_file():
            continue
        try:
            size = p.stat().st_size
            resolved = p.resolve()
            resolved.relative_to(root)
        except (OSError, ValueError):
            continue
        if size > MAX_SKILL_FILE_BYTES:
            editable, reason = False, f"Larger than {MAX_SKILL_FILE_BYTES // (1024 * 1024)} MB"
        else:
            try:
                editable, reason = _classify_file(resolved.read_bytes())
            except OSError:
                editable, reason = False, "Unreadable"
        item: dict[str, Any] = {"path": "/".join(parts), "size": size, "editable": editable}
        if reason:
            item["reason"] = reason
        out.append(item)
    out.sort(key=lambda f: (f["path"] != "SKILL.md", f["path"].lower()))
    return out[:MAX_SKILL_FILES]


def skill_detail(rel: str) -> dict[str, Any]:
    skill_dir, norm, archived = _resolve_skill_dir(rel)
    head = _read_skill_head(skill_dir / "SKILL.md")
    rec = _load_usage().get(head["name"])
    subset = _record_subset(rec)
    state = (rec or {}).get("state") if isinstance(rec, dict) and isinstance(rec.get("state"), str) else "active"
    if archived:
        state = "archived"
    return {
        "dir": norm,
        "name": head["name"],
        "description": head["description"],
        "archived": archived,
        "state": state,
        "record": subset,
        "files": _skill_files(skill_dir),
    }


def _resolve_skill_file(skill_dir: Path, rel_file: Any) -> tuple[Path, str]:
    if not isinstance(rel_file, str) or not rel_file.strip():
        raise CoreError("A file path is required.")
    if "\\" in rel_file or rel_file.startswith("/"):
        raise CoreError("Invalid file path.")
    parts = [p for p in rel_file.strip().strip("/").split("/") if p]
    if not parts or any(p in (".", "..") or p.startswith(".") for p in parts):
        raise CoreError("Invalid file path.")
    root = skill_dir.resolve()
    candidate = root.joinpath(*parts)
    try:
        resolved = candidate.resolve()
        resolved.relative_to(root)
    except (OSError, ValueError):
        raise CoreError("Invalid file path.")
    if candidate.is_symlink() or not resolved.is_file():
        raise CoreError("File not found.", 404)
    return resolved, "/".join(parts)


def _file_payload(dir_rel: str, file_rel: str, data: bytes) -> dict[str, Any]:
    editable, reason = _classify_file(data)
    payload: dict[str, Any] = {
        "dir": dir_rel,
        "path": file_rel,
        "size": len(data),
        "editable": editable,
        "content": None,
        "sha256": None,
    }
    if reason:
        payload["reason"] = reason
    if editable:
        try:
            text = data.decode("utf-8-sig")
        except UnicodeDecodeError:  # pragma: no cover - _classify_file already checked
            payload["editable"] = False
            payload["reason"] = "Not UTF-8 text"
            return payload
        # Edit in LF on the wire; saving writes LF (Hermes reads either).
        payload["content"] = text.replace("\r\n", "\n").replace("\r", "\n")
        payload["sha256"] = _sha256(data)
    return payload


def read_skill_file(rel: str, rel_file: str) -> dict[str, Any]:
    skill_dir, norm, _archived = _resolve_skill_dir(rel)
    path, frel = _resolve_skill_file(skill_dir, rel_file)
    return _file_payload(norm, frel, path.read_bytes())


def _skill_lock(norm: str) -> Path:
    h = hashlib.sha1(norm.encode("utf-8")).hexdigest()[:16]
    return _plugin_data_dir() / "locks" / f"skill-{h}.lock"


def _write_skill_backup(norm: str, frel: str, raw: bytes) -> None:
    if not raw:
        return
    norm_hash = hashlib.sha1(norm.encode("utf-8")).hexdigest()[:16]
    file_hash = hashlib.sha1(frel.encode("utf-8")).hexdigest()[:16]
    folder = _backup_dir("skills", norm_hash)
    folder.mkdir(parents=True, exist_ok=True)
    _atomic_write_bytes(folder / f"{file_hash}-{_stamp()}.bak", raw)
    _prune_backups(folder, 10)


def write_skill_file(rel: str, rel_file: str, content: Any, base_sha: Any) -> dict[str, Any]:
    if not isinstance(content, str):
        raise CoreError("content must be text.")
    if not isinstance(base_sha, str) or not base_sha:
        raise CoreError("base_sha is required so a stale edit cannot overwrite newer content.")
    skill_dir, norm, _archived = _resolve_skill_dir(rel)
    path, frel = _resolve_skill_file(skill_dir, rel_file)
    payload = content.encode("utf-8")
    if len(payload) > MAX_SKILL_FILE_BYTES:
        raise CoreError(f"File is larger than {MAX_SKILL_FILE_BYTES // (1024 * 1024)} MB; refusing to save.")

    old_head: Optional[dict[str, str]] = None
    if frel == "SKILL.md":
        old_head = _read_skill_head(skill_dir / "SKILL.md")

    with _file_lock(_skill_lock(norm)):
        current = path.read_bytes()
        if _sha256(current) != base_sha:
            raise CoreError(
                f"{frel} changed on disk since you loaded it (a chat or another editor saved it). "
                f"Reload the file and re-apply your edit.",
                409,
            )
        _write_skill_backup(norm, frel, current)
        _atomic_write_bytes(path, payload)

    if old_head is not None:
        new_head = _read_skill_head(skill_dir / "SKILL.md")
        old_name, new_name = old_head["name"], new_head["name"]
        if old_name and new_name and old_name != new_name:
            usage = _load_usage()
            if old_name in usage:
                if new_name in usage:
                    raise CoreError(
                        f"Saved, but the frontmatter name changed to '{new_name}', which already has a usage record. "
                        f"This skill is now detached from its provenance record (.usage.json).",
                        409,
                    )
                def _rename(data: dict[str, Any]) -> None:
                    rec = data.pop(old_name, None)
                    if rec is not None:
                        data[new_name] = rec
                _update_usage(_rename)
    return read_skill_file(norm, frel)


SKILL_TEMPLATE = """---
name: {name}
description: {description_yaml}
---

# {title}

## When to Use

{description}

## Procedure

1. Step one.

## Pitfalls

- Known failure modes and fixes.

## Verification

- How to confirm it worked.
"""


def _skill_name_taken(name: str) -> Optional[str]:
    for skill_dir, rel, _archived in list(_iter_skill_dirs()) + list(_iter_archive_dirs()):
        if _read_skill_head(skill_dir / "SKILL.md")["name"] == name:
            return rel
    return None


def create_skill(
    name: Any, description: Any, category: Any = None, content: Any = None
) -> dict[str, Any]:
    if not isinstance(name, str) or not SKILL_NAME_RE.match(name.strip()):
        raise CoreError(
            "Skill name must be lowercase letters, digits and hyphens, starting with a letter or digit "
            "(max 64 chars, e.g. my-new-skill)."
        )
    name = name.strip()
    if not isinstance(description, str) or not description.strip():
        raise CoreError("A description is required.")
    description = " ".join(description.split())
    if len(description) > 1024:
        raise CoreError("Description is too long (max 1024 characters).")
    cat: Optional[str] = None
    if isinstance(category, str) and category.strip():
        cat = category.strip().strip("/")
        if not CATEGORY_RE.match(cat):
            raise CoreError("Category must be lowercase letters, digits and hyphens (e.g. software-development).")
    if content is not None and not isinstance(content, str):
        raise CoreError("content must be text.")

    if name in _load_usage():
        raise CoreError(f"A skill named '{name}' already has a usage record.", 409)
    existing = _skill_name_taken(name)
    if existing:
        raise CoreError(f"A skill named '{name}' already exists ({existing}).", 409)

    if content is None or not content.strip():
        title = name.replace("-", " ").title()
        text = SKILL_TEMPLATE.format(
            name=name, description_yaml=json.dumps(description, ensure_ascii=False), title=title, description=description
        )
    else:
        text = content
    if len(text.encode("utf-8")) > MAX_SKILL_FILE_BYTES:
        raise CoreError("SKILL.md would be larger than 1 MB.")

    root = _skills_root()
    parts = [cat, name] if cat else [name]
    norm = "/".join(parts)
    root.mkdir(parents=True, exist_ok=True)
    target_dir = root.joinpath(*parts)
    try:
        target_dir.resolve().relative_to(root.resolve())
    except (OSError, ValueError):
        raise CoreError("Invalid skill path.")
    if target_dir.exists():
        raise CoreError(f"A folder already exists at skills/{norm}.", 409)
    try:
        target_dir.mkdir(parents=True, exist_ok=False)
    except FileExistsError:
        raise CoreError(f"A folder already exists at skills/{norm}.", 409)
    try:
        _atomic_write_bytes(target_dir / "SKILL.md", text.encode("utf-8"))
        now = _now_iso()

        def _add(data: dict[str, Any]) -> None:
            data[name] = {
                "archived_at": None,
                "created_at": now,
                "created_by": "learn",
                "first_seen_at": None,
                "last_patched_at": None,
                "last_reused_patch_generation": 0,
                "last_used_at": None,
                "last_viewed_at": None,
                "patch_count": 0,
                "patch_generation": 0,
                "pinned": False,
                "state": "active",
                "use_count": 0,
                "view_count": 0,
            }

        _update_usage(_add)
    except Exception:
        with suppress(OSError):
            shutil.rmtree(target_dir, ignore_errors=True)
        raise
    return skill_detail(norm)


def _move_dir(src: Path, dest: Path) -> None:
    try:
        os.replace(src, dest)
        return
    except OSError:
        pass
    try:
        shutil.move(str(src), str(dest))
    except Exception as exc:  # noqa: BLE001 - surfaced as a CoreError
        raise CoreError(f"Could not move folder: {exc}", 500) from exc


def _prune_empty_parents(folder: Path, stop: Path) -> None:
    p = folder
    while p != stop and stop in p.parents:
        try:
            next(p.iterdir())
            break
        except StopIteration:
            with suppress(OSError):
                p.rmdir()
            p = p.parent
        except OSError:
            break


def archive_skill(rel: str) -> dict[str, Any]:
    skill_dir, norm, archived = _resolve_skill_dir(rel)
    if archived:
        raise CoreError("Skill is already archived.")
    head = _read_skill_head(skill_dir / "SKILL.md")
    if not SKILL_NAME_RE.fullmatch(head["name"]):
        raise CoreError(f"Invalid skill name {head['name']!r} in SKILL.md frontmatter.", 400)
    usage = _load_usage()
    rec = usage.get(head["name"])
    if not isinstance(rec, dict) or rec.get("created_by") not in LEARNED_PROVENANCE:
        raise CoreError("Only learned skills (agent-created) can be archived here.")
    archive_root = _skills_root() / ARCHIVE_DIRNAME
    archive_root.mkdir(parents=True, exist_ok=True)
    dest = archive_root / head["name"]
    if dest.exists():
        dest = archive_root / f"{head['name']}-{datetime.now(timezone.utc).strftime('%Y%m%d%H%M%S')}"
    if dest.exists():
        raise CoreError(f"The archive already holds {dest.name}.", 409)
    with _file_lock(_skill_lock(norm)):
        _move_dir(skill_dir, dest)
        _prune_empty_parents(skill_dir.parent, _skills_root())
    try:
        def _mark(data: dict[str, Any]) -> None:
            r = data.get(head["name"])
            if isinstance(r, dict):
                r["state"] = "archived"
                r["archived_at"] = _now_iso()

        _update_usage(_mark)
    except Exception:
        with suppress(Exception):
            _move_dir(dest, skill_dir)
        raise
    return {"ok": True, "dir": f"{ARCHIVE_DIRNAME}/{dest.name}", "name": head["name"]}


def restore_skill(rel: str) -> dict[str, Any]:
    skill_dir, norm, archived = _resolve_skill_dir(rel)
    if not archived:
        raise CoreError("Skill is not archived.")
    head = _read_skill_head(skill_dir / "SKILL.md")
    if not SKILL_NAME_RE.fullmatch(head["name"]):
        raise CoreError(f"Invalid skill name {head['name']!r} in SKILL.md frontmatter.", 400)
    dest = _skills_root() / head["name"]
    if dest.exists():
        raise CoreError(
            f"skills/{head['name']} already exists. Rename or move it first, then restore this one.",
            409,
        )
    with _file_lock(_skill_lock(norm)):
        _move_dir(skill_dir, dest)
    try:
        def _mark(data: dict[str, Any]) -> None:
            r = data.get(head["name"])
            if isinstance(r, dict):
                r["state"] = "active"
                r["archived_at"] = None

        _update_usage(_mark)
    except Exception:
        with suppress(Exception):
            _move_dir(dest, skill_dir)
        raise
    return {"ok": True, "dir": head["name"], "name": head["name"]}


def delete_archived_skill(rel: str) -> dict[str, Any]:
    skill_dir, norm, archived = _resolve_skill_dir(rel)
    if not archived:
        raise CoreError("Only archived skills can be deleted permanently. Archive the skill first.")
    archive_root = (_skills_root() / ARCHIVE_DIRNAME).resolve()
    resolved = skill_dir.resolve()
    try:
        resolved.relative_to(archive_root)
    except ValueError:
        raise CoreError("Invalid skill path.")
    if resolved == archive_root or skill_dir.is_symlink():
        raise CoreError("Refusing to delete this folder.")
    head = _read_skill_head(skill_dir / "SKILL.md")
    with _file_lock(_skill_lock(norm)):
        shutil.rmtree(skill_dir)
        _prune_empty_parents(skill_dir.parent, archive_root)

    def _drop(data: dict[str, Any]) -> None:
        data.pop(head["name"], None)

    _update_usage(_drop)
    return {"ok": True, "name": head["name"]}

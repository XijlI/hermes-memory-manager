"""Memory Manager — Hermes Agent plugin (Desktop page + REST backend).

The whole feature is a UI extension: ``dashboard/manifest.json`` declares the
``plugin_api.py`` backend router (mounted by the gateway at
``/api/plugins/memory-manager/``) and ``desktop/plugin.js`` contributes the
Desktop page, sidebar entry and palette command. ``register()`` exists so the
plugin has the standard loader surface; it registers no tools or hooks, so the
agent never gets a write path through this plugin.
"""

from __future__ import annotations

import sys


def register(ctx) -> None:  # noqa: ARG001 — nothing to register for a UI-only plugin
    # Evict the self-loaded core module on (re)registration so a hot-reloaded
    # plugin_api.py serves the current core.py on its next request.
    sys.modules.pop("hermes_dashboard_plugin_memory_manager_core", None)
    return None

"""Standalone runner for Mellow Reader (no Villula installation required)."""

from __future__ import annotations

import argparse
import importlib
import logging
import sys
import threading
import types
from pathlib import Path
from types import SimpleNamespace


def _load_plugin_module():
    root = Path(__file__).resolve().parent
    pkg_name = "mellow_reader"
    if pkg_name not in sys.modules:
        pkg = types.ModuleType(pkg_name)
        pkg.__path__ = [str(root)]
        pkg.__package__ = pkg_name
        sys.modules[pkg_name] = pkg
    return importlib.import_module(f"{pkg_name}.plugin")


def main() -> None:
    parser = argparse.ArgumentParser(description="Run Mellow Reader standalone.")
    parser.add_argument("--host", default="127.0.0.1", help="Bind host (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=8000, help="Bind port (default: 8000)")
    parser.add_argument(
        "--data-dir",
        default=str(Path(__file__).resolve().parent / "data"),
        help="Directory for SQLite DB, logs, and TTS cache (default: ./data)",
    )
    args = parser.parse_args()

    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
    )
    logger = logging.getLogger("mellow_reader")
    data_dir = Path(args.data_dir).resolve()
    data_dir.mkdir(parents=True, exist_ok=True)

    ctx = SimpleNamespace(
        id="reader",
        data_dir=data_dir,
        settings={},
        logger=logger,
        stop_event=threading.Event(),
    )
    plugin_mod = _load_plugin_module()
    plugin = plugin_mod.create_plugin(ctx)
    plugin.start()

    try:
        try:
            from waitress import serve

            logger.info("Serving Mellow Reader (waitress) at http://%s:%s", args.host, args.port)
            serve(plugin.app, host=args.host, port=args.port, threads=8)
        except ImportError:
            logger.info("Serving Mellow Reader (Flask) at http://%s:%s", args.host, args.port)
            plugin.app.run(host=args.host, port=args.port, threaded=True)
    finally:
        plugin.stop()


if __name__ == "__main__":
    main()

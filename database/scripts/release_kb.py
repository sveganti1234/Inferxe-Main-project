"""
release_kb.py
=============
Versioned, immutable knowledge-base release manager for the Inferxe RAG index.

Lifecycle:
  build     Build & verify the verified KB source artifacts, then create a new
            immutable Chroma directory under database/chroma_db_releases/<release_id>/
            with release_manifest.json (status="candidate").
  validate  Run verify_v2_collection integrity + parity + retrieval checks against a
            candidate release and record validation_report.json.
  promote   Verify validation passed and hashes match, then atomically update
            database/config/active_kb_release.json (preserving previous_release_id).
  rollback  Verify the previous (or named) release still passes integrity checks,
            then atomically switch active_kb_release.json back to it.
  status    Print the active release and discovered releases.

Usage (repo root):
  python database/scripts/release_kb.py build [--release-id <id>]
  python database/scripts/release_kb.py validate <release_id>
  python database/scripts/release_kb.py promote <release_id>
  python database/scripts/release_kb.py rollback [<release_id>]
  python database/scripts/release_kb.py status
"""

import argparse
import json
import os
import sys
import tempfile
import time
from typing import Any, Callable, Dict, List, Optional

SCRIPTS_DIR = os.path.dirname(os.path.abspath(__file__))
if SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, SCRIPTS_DIR)

import index_verified_knowledge as v2  # noqa: E402
import verified_knowledge as vk  # noqa: E402
import verify_v2_collection as vv  # noqa: E402


class ReleaseError(Exception):
    """Raised when a release operation violates immutability, validation, or integrity gates."""


def _now_utc() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def _atomic_write_json(path: str, payload: Dict[str, Any]) -> None:
    parent = os.path.dirname(os.path.abspath(path))
    os.makedirs(parent, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(prefix=".tmp_", suffix=".json", dir=parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(payload, f, indent=2, ensure_ascii=False)
            f.write("\n")
        os.replace(tmp_path, path)
    except Exception:
        if os.path.exists(tmp_path):
            os.remove(tmp_path)
        raise


def _read_json(path: str, label: str) -> Dict[str, Any]:
    if not os.path.isfile(path):
        raise ReleaseError(f"Missing {label}: {path}")
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def resolve_release_dir(release_id: str, releases_dir: str = v2.RELEASES_DIR) -> str:
    rid = (release_id or "").strip()
    if not rid or "/" in rid or "\\" in rid or ".." in rid:
        raise ReleaseError(f"Invalid release_id: {release_id!r}")
    return os.path.join(releases_dir, rid)


def load_active_config(active_config_path: str = v2.ACTIVE_RELEASE_CONFIG_PATH) -> Dict[str, Any]:
    if not os.path.isfile(active_config_path):
        return {
            "schema_version": 1,
            "active_release_id": None,
            "active_persist_dir": v2._rel_or_abs(v2.V2_PERSIST_DIR),
            "collection_name": v2.V2_COLLECTION,
            "kb_version": v2._current_kb_version(),
            "embedding_model": v2.EMBEDDING_MODEL,
            "embedding_dimension": v2.EXPECTED_EMBEDDING_DIMENSION,
            "kb_sha256": None,
            "chunks_sha256": None,
            "expected_chunks": None,
            "previous_release_id": None,
            "promoted_at": None,
            "release_manifest_path": None,
            "release_history": [],
        }
    return _read_json(active_config_path, "active release config")


def build_candidate_release(
    release_id: Optional[str] = None,
    dataset_dir: str = vk.DEFAULT_DATASET_DIR,
    manifest_path: str = vk.DEFAULT_MANIFEST,
    output_dir: str = vk.DEFAULT_OUTPUT_DIR,
    report_path: str = vk.DEFAULT_REPORT,
    releases_dir: str = v2.RELEASES_DIR,
    collection_name: str = v2.V2_COLLECTION,
    embed_fn: Callable[[str], List[float]] = v2.embed,
    active_config_path: str = v2.ACTIVE_RELEASE_CONFIG_PATH,
) -> Dict[str, Any]:
    """Deterministically build the verified KB and create an immutable candidate release."""
    try:
        kb_report = vk.build_verified_knowledge(
            dataset_dir=dataset_dir,
            manifest_path=manifest_path,
            output_dir=output_dir,
            report_path=report_path,
            write=True,
        )
    except vk.KnowledgeBuildError as err:
        raise ReleaseError(f"Verified knowledge build failed: {err}") from err

    kb_path = os.path.join(output_dir, vk.KB_FILENAME)
    chunks_path = os.path.join(output_dir, vk.CHUNKS_FILENAME)
    try:
        release_manifest = v2.build_release(
            release_id=release_id,
            releases_dir=releases_dir,
            chunks_path=chunks_path,
            kb_path=kb_path,
            collection_name=collection_name,
            embed_fn=embed_fn,
            kb_version=str(kb_report["kb_version"]),
            active_config_path=active_config_path,
        )
    except v2.V2IndexError as err:
        raise ReleaseError(str(err)) from err

    release_manifest["source_report"] = {
        "total_entries": kb_report["total_entries"],
        "short_answers_sha256": kb_report.get("short_answers_sha256"),
        "duplicates_removed": len(kb_report.get("duplicates_removed", [])),
        "warnings": len(kb_report.get("validation", {}).get("warnings", [])),
        "kb_sha256": kb_report["kb_sha256"],
        "chunks_sha256": kb_report["chunks_sha256"],
    }
    rel_manifest_path = os.path.join(
        resolve_release_dir(release_manifest["release_id"], releases_dir),
        "release_manifest.json",
    )
    _atomic_write_json(rel_manifest_path, release_manifest)
    return release_manifest


def validate_release(
    release_id: str,
    releases_dir: str = v2.RELEASES_DIR,
    kb_path: str = v2.DEFAULT_KB_PATH,
    chunks_path: str = v2.CHUNKS_PATH,
    embed_fn: Optional[Callable[[str], List[float]]] = None,
    expected_dimension: int = v2.EXPECTED_EMBEDDING_DIMENSION,
    run_eval: bool = True,
    check_v1: Optional[bool] = None,
) -> Dict[str, Any]:
    """Validate an immutable candidate release against the verified KB and update its release_manifest.json."""
    release_dir = resolve_release_dir(release_id, releases_dir)
    manifest_path = os.path.join(release_dir, "release_manifest.json")
    manifest = _read_json(manifest_path, "release manifest")

    report = vv.verify(
        kb_path=kb_path,
        chunks_path=chunks_path,
        persist_dir=release_dir,
        collection_name=manifest["collection_name"],
        manifest_path=manifest_path,
        embed_fn=embed_fn,
        expected_dimension=expected_dimension,
        check_v1=check_v1,
        run_eval=run_eval,
        verify_embeddings=True,
    )
    _atomic_write_json(os.path.join(release_dir, "validation_report.json"), report)

    r_prefix = report.get("retrieval_with_query_prefix") or {}
    manifest["validation"] = {
        "validated": True,
        "passed": bool(report["passed"]),
        "failures": list(report["failures"]),
        "verified_at": _now_utc(),
        "checks_passed": sorted(k for k, v in report["checks"].items() if v.get("ok")),
        "retrieval_summary": (
            {k: r_prefix.get(k) for k in ("queries", "hit_at_1", "hit_at_3", "mrr")}
            if r_prefix else None
        ),
    }
    if manifest.get("status") != "promoted":
        manifest["status"] = "validated" if report["passed"] else "failed"
    _atomic_write_json(manifest_path, manifest)
    return report


def _verify_promotable_release(
    release_dir: str,
    manifest: Dict[str, Any],
    manifest_path: str,
    kb_path: str,
    chunks_path: str,
    expected_dimension: int,
    embed_fn: Optional[Callable[[str], List[float]]],
) -> None:
    validation = manifest.get("validation") or {}
    if not validation.get("validated") or not validation.get("passed"):
        raise ReleaseError(
            f"Release {manifest.get('release_id')!r} has not passed validation; run 'validate' before promote/rollback."
        )
    report = vv.verify(
        kb_path=kb_path,
        chunks_path=chunks_path,
        persist_dir=release_dir,
        collection_name=manifest["collection_name"],
        manifest_path=manifest_path,
        embed_fn=embed_fn,
        expected_dimension=expected_dimension,
        check_v1=False,
        run_eval=False,
        verify_embeddings=embed_fn is not None,
    )
    if not report["passed"]:
        raise ReleaseError(
            f"Release {manifest.get('release_id')!r} failed pre-activation integrity check: {report['failures']}"
        )


def _activate_release(
    action: str,
    release_id: str,
    releases_dir: str,
    active_config_path: str,
    kb_path: str,
    chunks_path: str,
    expected_dimension: int,
    embed_fn: Optional[Callable[[str], List[float]]],
) -> Dict[str, Any]:
    release_dir = resolve_release_dir(release_id, releases_dir)
    manifest_path = os.path.join(release_dir, "release_manifest.json")
    manifest = _read_json(manifest_path, "release manifest")
    _verify_promotable_release(
        release_dir, manifest, manifest_path, kb_path, chunks_path, expected_dimension, embed_fn
    )

    current = load_active_config(active_config_path)
    prev_active = current.get("active_release_id")
    previous_release_id = prev_active if prev_active and prev_active != release_id else current.get("previous_release_id")

    now = _now_utc()
    history = list(current.get("release_history") or [])
    history.append({
        "action": action,
        "release_id": release_id,
        "kb_version": manifest.get("kb_version"),
        "kb_sha256": manifest.get("kb_sha256"),
        "chunks_sha256": manifest.get("chunks_sha256"),
        "from_release_id": prev_active,
        "timestamp": now,
    })

    updated = {
        "schema_version": 1,
        "active_release_id": release_id,
        "active_persist_dir": v2._rel_or_abs(release_dir),
        "collection_name": manifest["collection_name"],
        "kb_version": manifest.get("kb_version"),
        "embedding_model": manifest["embedding_model"],
        "embedding_dimension": manifest["embedding_dimension"],
        "kb_sha256": manifest["kb_sha256"],
        "chunks_sha256": manifest["chunks_sha256"],
        "expected_chunks": manifest["indexed_chunks"],
        "previous_release_id": previous_release_id,
        "promoted_at": now,
        "release_manifest_path": v2._rel_or_abs(manifest_path),
        "release_history": history[-25:],
    }
    _atomic_write_json(active_config_path, updated)
    manifest["status"] = "promoted"
    manifest["promoted_at"] = now
    _atomic_write_json(manifest_path, manifest)
    return updated


def promote_release(
    release_id: str,
    releases_dir: str = v2.RELEASES_DIR,
    active_config_path: str = v2.ACTIVE_RELEASE_CONFIG_PATH,
    kb_path: str = v2.DEFAULT_KB_PATH,
    chunks_path: str = v2.CHUNKS_PATH,
    expected_dimension: int = v2.EXPECTED_EMBEDDING_DIMENSION,
    embed_fn: Optional[Callable[[str], List[float]]] = None,
) -> Dict[str, Any]:
    return _activate_release(
        "promote", release_id, releases_dir, active_config_path, kb_path, chunks_path, expected_dimension, embed_fn
    )


def rollback_release(
    target_release_id: Optional[str] = None,
    releases_dir: str = v2.RELEASES_DIR,
    active_config_path: str = v2.ACTIVE_RELEASE_CONFIG_PATH,
    kb_path: str = v2.DEFAULT_KB_PATH,
    chunks_path: str = v2.CHUNKS_PATH,
    expected_dimension: int = v2.EXPECTED_EMBEDDING_DIMENSION,
    embed_fn: Optional[Callable[[str], List[float]]] = None,
) -> Dict[str, Any]:
    current = load_active_config(active_config_path)
    target = (target_release_id or current.get("previous_release_id") or "").strip()
    if not target:
        raise ReleaseError("No previous_release_id recorded in active release config; pass an explicit release_id.")
    if target == current.get("active_release_id"):
        raise ReleaseError(f"Target release {target!r} is already active.")
    return _activate_release(
        "rollback", target, releases_dir, active_config_path, kb_path, chunks_path, expected_dimension, embed_fn
    )


def get_release_status(
    releases_dir: str = v2.RELEASES_DIR,
    active_config_path: str = v2.ACTIVE_RELEASE_CONFIG_PATH,
) -> Dict[str, Any]:
    active = load_active_config(active_config_path)
    discovered: List[Dict[str, Any]] = []
    if os.path.isdir(releases_dir):
        for name in sorted(os.listdir(releases_dir), reverse=True):
            manifest_path = os.path.join(releases_dir, name, "release_manifest.json")
            if not os.path.isfile(manifest_path):
                continue
            m = _read_json(manifest_path, f"manifest for {name}")
            v = m.get("validation") or {}
            discovered.append({
                "release_id": m.get("release_id") or name,
                "kb_version": m.get("kb_version"),
                "status": m.get("status"),
                "indexed_chunks": m.get("indexed_chunks"),
                "validated": bool(v.get("validated")),
                "passed": bool(v.get("passed")),
                "indexed_at": m.get("indexed_at"),
                "active": (m.get("release_id") or name) == active.get("active_release_id"),
            })
    return {"active": active, "releases": discovered}


def main(argv: Optional[List[str]] = None) -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description="Manage immutable Inferxe RAG knowledge releases.")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_build = sub.add_parser("build", help="Build verified KB and create a new immutable candidate release.")
    p_build.add_argument("--release-id", default=None, help="Explicit immutable release id.")

    p_val = sub.add_parser("validate", help="Validate a candidate release before promotion.")
    p_val.add_argument("release_id")
    p_val.add_argument("--skip-eval", action="store_true", help="Skip retrieval evaluation queries.")

    p_pro = sub.add_parser("promote", help="Promote a validated candidate release to active.")
    p_pro.add_argument("release_id")

    p_rb = sub.add_parser("rollback", help="Roll back to previous_release_id or a named validated release.")
    p_rb.add_argument("release_id", nargs="?", default=None)

    sub.add_parser("status", help="Show active release and candidate release inventory.")

    args = parser.parse_args(argv)
    try:
        if args.cmd == "build":
            m = build_candidate_release(release_id=args.release_id)
            print(f"[OK] Built immutable candidate {m['release_id']} ({m['indexed_chunks']} chunks) -> {m['persist_dir']}")
            return 0
        if args.cmd == "validate":
            rep = validate_release(args.release_id, run_eval=not args.skip_eval)
            print(f"[{'OK' if rep['passed'] else 'FAIL'}] Validation for {args.release_id}: failures={rep['failures']}")
            return 0 if rep["passed"] else 1
        if args.cmd == "promote":
            cfg = promote_release(args.release_id)
            print(f"[OK] Promoted {cfg['active_release_id']} (previous={cfg['previous_release_id']})")
            return 0
        if args.cmd == "rollback":
            cfg = rollback_release(args.release_id)
            print(f"[OK] Rolled back to {cfg['active_release_id']} (from={cfg['previous_release_id']})")
            return 0
        if args.cmd == "status":
            print(json.dumps(get_release_status(), indent=2, ensure_ascii=False))
            return 0
    except ReleaseError as err:
        print(f"[FAIL] {err}")
        return 1
    return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

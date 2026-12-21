"""Tests for immutable verified KB releases, integrity validation, rollback, and regression dataset."""

import hashlib
import json
import os
import shutil

import pytest

import index_verified_knowledge as v2
import release_kb
import verified_knowledge as vk


def _fake_embed_dim(dim: int):
    def _embed(text: str):
        digest = hashlib.sha256(text.encode("utf-8")).digest()
        repeats = (dim + len(digest) - 1) // len(digest)
        return ([b / 255.0 + 0.01 for b in digest] * repeats)[:dim]

    return _embed


def _copy_allowlisted_datasets(tmp_path):
    manifest = vk.load_manifest(vk.DEFAULT_MANIFEST)
    root = tmp_path / "datasets"
    for rel in [src["path"] for src in manifest["allowed"]] + [manifest["short_answers"]]:
        dst = root / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(os.path.join(vk.DEFAULT_DATASET_DIR, rel), dst)
    return root


def _build_and_prepare_env(tmp_path):
    dataset_dir = _copy_allowlisted_datasets(tmp_path)
    out_dir = tmp_path / "verified_out"
    report_path = tmp_path / "verified_ingestion_report.json"
    releases_dir = tmp_path / "releases"
    active_cfg = tmp_path / "active_kb_release.json"
    return {
        "dataset_dir": str(dataset_dir),
        "output_dir": str(out_dir),
        "report_path": str(report_path),
        "releases_dir": str(releases_dir),
        "active_cfg": str(active_cfg),
        "kb_path": str(out_dir / vk.KB_FILENAME),
        "chunks_path": str(out_dir / vk.CHUNKS_FILENAME),
    }


def test_regression_dataset_covers_all_observed_failures_and_paraphrases():
    path = os.path.join(vk.REPO_ROOT, "backend", "rag", "evaluation", "assistant_regression_questions.jsonl")
    assert os.path.isfile(path)
    rows = [json.loads(line) for line in open(path, encoding="utf-8") if line.strip()]
    assert len(rows) >= 20
    ids = [r["id"] for r in rows]
    assert len(set(ids)) == len(ids)

    required_keys = {"id", "category", "source_case", "q", "history", "expect", "gold", "columns", "must_contain", "must_not_contain"}
    kb_ids = {e["id"] for e in json.load(open(v2.DEFAULT_KB_PATH, encoding="utf-8"))}
    for r in rows:
        assert required_keys.issubset(r.keys()), f"{r.get('id')} missing keys"
        assert r["expect"] in {"answer", "greeting", "refuse", "clarify", "compare", "meta"}
        for gid in r["gold"]:
            assert gid in kb_ids, f"{r['id']} references unknown KB entry {gid!r}"

    observed = {r["q"]: r for r in rows if r["source_case"] == "observed_failure"}
    assert {
        "Tell me about this website",
        "Hey",
        "GPU",
        "LLM",
        "What is LLM?",
        "Tell me more about it",
    }.issubset(observed.keys())
    assert observed["Tell me more about it"]["history"]
    assert observed["LLM"]["gold"] == ["concept-llm"]
    assert observed["What is LLM?"]["gold"] == ["concept-llm"]
    assert observed["GPU"]["gold"] == ["concept-gpu"]
    assert observed["Tell me about this website"]["gold"] == ["inferxe-overview"]

    source_cases = {r["source_case"] for r in rows}
    assert {"observed_failure", "paraphrase", "multiturn", "guardrail"}.issubset(source_cases)


def test_verified_knowledge_build_is_deterministic_across_repeated_runs(tmp_path):
    r1 = vk.build_verified_knowledge(
        output_dir=str(tmp_path / "run1"),
        report_path=str(tmp_path / "run1_report.json"),
    )
    r2 = vk.build_verified_knowledge(
        output_dir=str(tmp_path / "run2"),
        report_path=str(tmp_path / "run2_report.json"),
    )
    assert r1["total_entries"] == r2["total_entries"] == 95
    assert r1["kb_version"] == r2["kb_version"] == "2026-12-14.1"
    assert r1["kb_sha256"] == r2["kb_sha256"]
    assert r1["chunks_sha256"] == r2["chunks_sha256"]
    assert r1["short_answers_sha256"] == r2["short_answers_sha256"]
    assert (tmp_path / "run1" / vk.KB_FILENAME).read_bytes() == (tmp_path / "run2" / vk.KB_FILENAME).read_bytes()


def test_candidate_release_is_immutable_and_requires_validation_before_promote(tmp_path):
    pytest.importorskip("chromadb")
    env = _build_and_prepare_env(tmp_path)
    embed768 = _fake_embed_dim(768)

    manifest = release_kb.build_candidate_release(
        release_id="rel-001",
        dataset_dir=env["dataset_dir"],
        output_dir=env["output_dir"],
        report_path=env["report_path"],
        releases_dir=env["releases_dir"],
        embed_fn=embed768,
        active_config_path=env["active_cfg"],
    )
    assert manifest["release_id"] == "rel-001"
    assert manifest["status"] == "candidate"
    assert manifest["indexed_chunks"] == 95
    assert manifest["kb_sha256"] == manifest["source_report"]["kb_sha256"]
    assert manifest["chunks_sha256"] == manifest["source_report"]["chunks_sha256"]
    assert manifest["validation"]["validated"] is False
    assert not os.path.exists(env["active_cfg"])

    with pytest.raises(release_kb.ReleaseError, match="already exists"):
        release_kb.build_candidate_release(
            release_id="rel-001",
            dataset_dir=env["dataset_dir"],
            output_dir=env["output_dir"],
            report_path=env["report_path"],
            releases_dir=env["releases_dir"],
            embed_fn=embed768,
            active_config_path=env["active_cfg"],
        )

    with pytest.raises(release_kb.ReleaseError, match="has not passed validation"):
        release_kb.promote_release(
            "rel-001",
            releases_dir=env["releases_dir"],
            active_config_path=env["active_cfg"],
            kb_path=env["kb_path"],
            chunks_path=env["chunks_path"],
            embed_fn=embed768,
        )
    assert not os.path.exists(env["active_cfg"])


def test_validation_failure_blocks_promotion_and_preserves_active_release(tmp_path):
    pytest.importorskip("chromadb")
    env = _build_and_prepare_env(tmp_path)
    embed768 = _fake_embed_dim(768)
    embed384 = _fake_embed_dim(384)

    release_kb.build_candidate_release(
        release_id="rel-good",
        dataset_dir=env["dataset_dir"],
        output_dir=env["output_dir"],
        report_path=env["report_path"],
        releases_dir=env["releases_dir"],
        embed_fn=embed768,
        active_config_path=env["active_cfg"],
    )
    val_good = release_kb.validate_release(
        "rel-good",
        releases_dir=env["releases_dir"],
        kb_path=env["kb_path"],
        chunks_path=env["chunks_path"],
        embed_fn=embed768,
        run_eval=False,
    )
    assert val_good["passed"] is True
    active = release_kb.promote_release(
        "rel-good",
        releases_dir=env["releases_dir"],
        active_config_path=env["active_cfg"],
        kb_path=env["kb_path"],
        chunks_path=env["chunks_path"],
        embed_fn=embed768,
    )
    assert active["active_release_id"] == "rel-good"

    # Build a mismatched 384-dim candidate release; validation must fail and block promotion.
    release_kb.build_candidate_release(
        release_id="rel-bad-dim",
        dataset_dir=env["dataset_dir"],
        output_dir=env["output_dir"],
        report_path=env["report_path"],
        releases_dir=env["releases_dir"],
        embed_fn=embed384,
        active_config_path=env["active_cfg"],
    )
    val_bad = release_kb.validate_release(
        "rel-bad-dim",
        releases_dir=env["releases_dir"],
        kb_path=env["kb_path"],
        chunks_path=env["chunks_path"],
        embed_fn=embed384,
        expected_dimension=768,
        run_eval=False,
    )
    assert val_bad["passed"] is False
    assert "embedding_dimension" in val_bad["failures"]

    bad_manifest = json.loads(open(os.path.join(env["releases_dir"], "rel-bad-dim", "release_manifest.json"), encoding="utf-8").read())
    assert bad_manifest["status"] == "failed"

    with pytest.raises(release_kb.ReleaseError, match="has not passed validation"):
        release_kb.promote_release(
            "rel-bad-dim",
            releases_dir=env["releases_dir"],
            active_config_path=env["active_cfg"],
            kb_path=env["kb_path"],
            chunks_path=env["chunks_path"],
            embed_fn=embed384,
        )
    assert release_kb.load_active_config(env["active_cfg"])["active_release_id"] == "rel-good"


def test_promote_and_rollback_verify_integrity_and_protect_active_dir(tmp_path):
    pytest.importorskip("chromadb")
    env = _build_and_prepare_env(tmp_path)
    embed768 = _fake_embed_dim(768)

    for rid in ("rel-v1", "rel-v2"):
        release_kb.build_candidate_release(
            release_id=rid,
            dataset_dir=env["dataset_dir"],
            output_dir=env["output_dir"],
            report_path=env["report_path"],
            releases_dir=env["releases_dir"],
            embed_fn=embed768,
            active_config_path=env["active_cfg"],
        )
        rep = release_kb.validate_release(
            rid,
            releases_dir=env["releases_dir"],
            kb_path=env["kb_path"],
            chunks_path=env["chunks_path"],
            embed_fn=embed768,
            run_eval=False,
        )
        assert rep["passed"] is True

    release_kb.promote_release(
        "rel-v1",
        releases_dir=env["releases_dir"],
        active_config_path=env["active_cfg"],
        kb_path=env["kb_path"],
        chunks_path=env["chunks_path"],
        embed_fn=embed768,
    )
    cfg2 = release_kb.promote_release(
        "rel-v2",
        releases_dir=env["releases_dir"],
        active_config_path=env["active_cfg"],
        kb_path=env["kb_path"],
        chunks_path=env["chunks_path"],
        embed_fn=embed768,
    )
    assert cfg2["active_release_id"] == "rel-v2"
    assert cfg2["previous_release_id"] == "rel-v1"

    # Active release directory cannot be overwritten even if replace=True.
    with pytest.raises(v2.V2IndexError, match="active release directory"):
        v2.build_v2(
            chunks_path=env["chunks_path"],
            kb_path=env["kb_path"],
            persist_dir=os.path.join(env["releases_dir"], "rel-v2"),
            replace=True,
            embed_fn=embed768,
            manifest_path=None,
            active_config_path=env["active_cfg"],
        )

    # Tampered release manifest blocks activation even if validation flag is forged.
    v1_manifest_path = os.path.join(env["releases_dir"], "rel-v1", "release_manifest.json")
    v1_manifest = json.loads(open(v1_manifest_path, encoding="utf-8").read())
    orig_sha = v1_manifest["kb_sha256"]
    v1_manifest["kb_sha256"] = "0" * 64
    open(v1_manifest_path, "w", encoding="utf-8").write(json.dumps(v1_manifest))

    with pytest.raises(release_kb.ReleaseError, match="pre-activation integrity check"):
        release_kb.rollback_release(
            releases_dir=env["releases_dir"],
            active_config_path=env["active_cfg"],
            kb_path=env["kb_path"],
            chunks_path=env["chunks_path"],
            embed_fn=embed768,
        )
    assert release_kb.load_active_config(env["active_cfg"])["active_release_id"] == "rel-v2"

    # Restore valid hash -> rollback succeeds.
    v1_manifest["kb_sha256"] = orig_sha
    open(v1_manifest_path, "w", encoding="utf-8").write(json.dumps(v1_manifest))
    rolled = release_kb.rollback_release(
        releases_dir=env["releases_dir"],
        active_config_path=env["active_cfg"],
        kb_path=env["kb_path"],
        chunks_path=env["chunks_path"],
        embed_fn=embed768,
    )
    assert rolled["active_release_id"] == "rel-v1"
    assert rolled["previous_release_id"] == "rel-v2"

    status = release_kb.get_release_status(releases_dir=env["releases_dir"], active_config_path=env["active_cfg"])
    assert status["active"]["active_release_id"] == "rel-v1"
    assert len(status["releases"]) == 2

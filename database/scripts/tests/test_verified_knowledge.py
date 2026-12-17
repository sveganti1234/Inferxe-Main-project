"""Tests for the verified knowledge pipeline (verified_knowledge.py) and its validator (validate_knowledge.py).

Every build here writes into pytest's tmp_path; nothing touches the repo's knowledge files or any Chroma collection.
"""

import copy
import hashlib
import json
import os
import shutil

import pytest

import validate_knowledge as vk_validate
import verified_knowledge as vk

DATASETS = vk.DEFAULT_DATASET_DIR
LEGACY_CHUNKS = os.path.join(DATASETS, "knowledge", "cleaned_knowledge_chunks.json")


@pytest.fixture(scope="module")
def reference():
    return vk_validate.load_reference()


@pytest.fixture(scope="module")
def manifest():
    return vk.load_manifest(vk.DEFAULT_MANIFEST)


@pytest.fixture()
def allowlisted_copy(tmp_path, manifest):
    """A dataset dir holding only the allowlisted files and the short answers (same relative paths)."""
    root = tmp_path / "datasets"
    for rel in [src["path"] for src in manifest["allowed"]] + [manifest["short_answers"]]:
        dst = root / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(os.path.join(DATASETS, rel), dst)
    return root


def _build(dataset_dir, tmp_path, manifest_path=vk.DEFAULT_MANIFEST):
    return vk.build_verified_knowledge(
        dataset_dir=str(dataset_dir), manifest_path=str(manifest_path),
        output_dir=str(tmp_path / "out"), report_path=str(tmp_path / "out" / "report.json"),
    )


def _sha(path):
    with open(path, "rb") as f:
        return hashlib.sha256(f.read()).hexdigest()


# ── Build ───────────────────────────────────────────────────────────────────────────────────────────────────────

def test_build_from_real_sources_passes_validation(tmp_path, manifest):
    report = _build(DATASETS, tmp_path)
    assert report["written"] and not report["validation"]["errors"]
    assert report["total_entries"] >= 80
    # Every allowlisted source contributes entries.
    assert set(report["entries_by_source"]) == {s["id"] for s in manifest["allowed"]}
    entries = json.loads((tmp_path / "out" / vk.KB_FILENAME).read_text(encoding="utf-8"))
    chunks = json.loads((tmp_path / "out" / vk.CHUNKS_FILENAME).read_text(encoding="utf-8"))
    assert len(entries) == len(chunks) == report["total_entries"]
    assert len({e["id"] for e in entries}) == len(entries)
    assert all(c["id"].startswith("vkb_") and c["metadata"]["doc_type"] == "verified_kb" for c in chunks)


def test_only_allowlisted_files_are_needed(tmp_path, allowlisted_copy):
    """Excluded files (synthetic 5000-QA, base_qa, website knowledge, ...) are not inputs: the build succeeds with
    the allowlisted files alone and produces the same entries as the full dataset dir."""
    full = _build(DATASETS, tmp_path / "full")
    only = _build(allowlisted_copy, tmp_path / "only")
    assert only["total_entries"] == full["total_entries"]
    entries = json.loads((tmp_path / "only" / "out" / vk.KB_FILENAME).read_text(encoding="utf-8"))
    excluded = {os.path.basename(x["path"]) for x in vk.load_manifest(vk.DEFAULT_MANIFEST)["excluded"]}
    assert not {e["source_file"] for e in entries} & excluded


def test_missing_allowlisted_source_fails_loudly(tmp_path, allowlisted_copy):
    os.remove(allowlisted_copy / "pricing" / "dataset_2_gpu_cloud_pricing.json")
    with pytest.raises(vk.KnowledgeBuildError, match="dataset_2_gpu_cloud_pricing.json"):
        _build(allowlisted_copy, tmp_path)
    assert not (tmp_path / "out" / vk.KB_FILENAME).exists()


def test_missing_or_long_short_answers_fail_the_build(tmp_path, allowlisted_copy, manifest):
    path = allowlisted_copy / manifest["short_answers"]
    shorts = json.loads(path.read_text(encoding="utf-8"))
    del shorts["concept-gpu"]
    shorts["concept-llm"] = "One sentence. " * 4
    path.write_text(json.dumps(shorts), encoding="utf-8")
    with pytest.raises(vk.KnowledgeBuildError) as err:
        _build(allowlisted_copy, tmp_path)
    report = json.loads((tmp_path / "out" / "report.json").read_text(encoding="utf-8"))
    errors = report["validation"]["errors"]
    assert "concept-gpu: missing short answer" in errors and any(e.startswith("concept-llm: short answer exceeds") for e in errors)
    assert not (tmp_path / "out" / vk.KB_FILENAME).exists() and "short answer" in str(err.value)


def test_duplicate_entries_are_removed_and_reported(tmp_path, allowlisted_copy):
    facts_path = allowlisted_copy / "knowledge" / "verified" / "inferxe_product_facts.json"
    facts = json.loads(facts_path.read_text(encoding="utf-8"))
    dup = copy.deepcopy(facts[0])
    dup["id"] = "inferxe-overview-copy"
    facts.append(dup)
    facts_path.write_text(json.dumps(facts), encoding="utf-8")
    report = _build(allowlisted_copy, tmp_path)
    assert report["duplicates_removed"] == [
        {"id": "inferxe-overview-copy", "duplicate_of": facts[0]["id"], "source_id": "product_facts"}
    ]
    assert not report["validation"]["errors"]


def test_invalid_knowledge_is_never_written(tmp_path, allowlisted_copy):
    facts_path = allowlisted_copy / "knowledge" / "verified" / "inferxe_product_facts.json"
    facts = json.loads(facts_path.read_text(encoding="utf-8"))
    facts[0]["answer"] += " Inferxe runs Tier-IV data centres."
    facts_path.write_text(json.dumps(facts), encoding="utf-8")
    with pytest.raises(vk.KnowledgeBuildError, match="banned claim"):
        _build(allowlisted_copy, tmp_path)
    assert not (tmp_path / "out" / vk.KB_FILENAME).exists()
    assert (tmp_path / "out" / "report.json").exists()  # the report explains the failure


def test_build_does_not_touch_legacy_knowledge(tmp_path):
    before = _sha(LEGACY_CHUNKS)
    _build(DATASETS, tmp_path)
    assert _sha(LEGACY_CHUNKS) == before
    assert os.path.abspath(vk.DEFAULT_OUTPUT_DIR) != os.path.dirname(os.path.abspath(LEGACY_CHUNKS))
    assert os.path.basename(vk.DEFAULT_REPORT) != "ingestion_report.json"


# ── Generated entries mirror the datasets ───────────────────────────────────────────────────────────────────────

def _generated(loader, rel_path):
    return {e["id"]: e for e in vk.LOADERS[loader](vk._load_json(os.path.join(DATASETS, rel_path)), rel_path)}


def test_gpu_specs_match_dataset_1():
    rows = vk._load_json(os.path.join(DATASETS, "hardware", "dataset_1_nvidia_gpu_hardware_specs.json"))
    specs = _generated("gpu_specs", "hardware/dataset_1_nvidia_gpu_hardware_specs.json")
    assert len(specs) == len(rows)
    h100 = specs["gpu-spec-h100-sxm"]["answer"]
    row = next(r for r in rows if r["gpu_model"] == "NVIDIA H100 SXM")
    assert f"{row['vram_gb']} GB {row['memory_type']}" in h100
    assert f"{vk._num(row['memory_bandwidth_tb_s'])} TB/s" in h100
    assert "cost_per_1m" not in h100 and "$" not in h100  # unsourced benchmark field is excluded


def test_pricing_labels_planning_and_reference_rates():
    prices = _generated("gpu_pricing", "pricing/dataset_2_gpu_cloud_pricing.json")
    h100, a30 = prices["gpu-price-h100-sxm"], prices["gpu-price-a30"]
    assert h100["status"] == "planning_rate" and "₹275/hr" in h100["answer"]
    assert "indicative planning list rate, not a billed price" in h100["answer"]
    assert a30["status"] == "reference" and "no planning list rate" in a30["answer"]
    # Only L4, L40S and H100 SXM carry an Inferxe planning rate.
    assert {k for k, e in prices.items() if e["status"] == "planning_rate"} == {
        "gpu-price-l4", "gpu-price-l40s", "gpu-price-h100-sxm"}


def test_provider_dates_come_from_their_own_source():
    """Only rows whose source states a date are dated; the others say so instead of borrowing a date."""
    lines = _generated("gpu_pricing", "pricing/dataset_2_gpu_cloud_pricing.json")["gpu-price-h100-sxm"]["answer"].splitlines()
    jarvis = next(line for line in lines if line.startswith("- JarvisLabs.ai"))
    e2e = next(line for line in lines if line.startswith("- E2E Networks"))
    yotta = next(line for line in lines if line.startswith("- Yotta"))
    assert "₹291.42/hr" in jarvis and "reference rate as of October 2026" in jarvis
    for undated in (e2e, yotta):
        assert "date not stated in its source" in undated
        assert "October" not in undated and "2026" not in undated


def test_unverified_rows_are_excluded(tmp_path):
    report = _build(DATASETS, tmp_path)
    ids = {e["id"] for e in json.loads((tmp_path / "out" / vk.KB_FILENAME).read_text(encoding="utf-8"))}
    assert "gpu-spec-rtx-pro-6000-blackwell" not in ids  # unverified TDP / FP8 specs
    assert not any(i.startswith("benchmark-qwen-2-5-32b") for i in ids)  # unverified rate and precision
    assert {(r["source_id"], r["value"]) for r in report["excluded_rows"]} == {
        ("gpu_specs", "NVIDIA RTX Pro 6000 Blackwell"),
        ("benchmarks", "Qwen-2.5-32B on NVIDIA L40S (BF16, Concurrency C=8)"),
    }
    assert all(r["reason"] and r["rows"] == 1 for r in report["excluded_rows"])
    # The RTX Pro 6000 keeps only its provider reference price, which states no hardware figures.
    rtx_price = next(e for e in json.loads((tmp_path / "out" / vk.KB_FILENAME).read_text(encoding="utf-8"))
                     if e["id"] == "gpu-price-rtx-pro-6000-blackwell")
    assert not vk_validate.HARDWARE_FIGURE_RE.search(rtx_price["answer"]) and "TDP" not in rtx_price["answer"]


def test_exclusion_rule_that_matches_nothing_fails(tmp_path, allowlisted_copy):
    manifest = vk._load_json(vk.DEFAULT_MANIFEST)
    rule = next(s for s in manifest["allowed"] if s["id"] == "benchmarks")["exclude_rows"][0]
    rule["equals"] = "A row that does not exist"
    path = tmp_path / "manifest.json"
    path.write_text(json.dumps(manifest), encoding="utf-8")
    with pytest.raises(vk.KnowledgeBuildError, match="matched no row"):
        _build(allowlisted_copy, tmp_path, manifest_path=path)


def test_benchmarks_are_labelled_reference_estimates():
    bench = _generated("benchmarks", "models/dataset_4_inference_benchmarks_and_token_economics.json")
    assert bench and all("reference estimates" in e["answer"] for e in bench.values())


# ── Validator ───────────────────────────────────────────────────────────────────────────────────────────────────

def _entry(**overrides):
    base = {
        "id": "test-entry",
        "category": "test",
        "status": "available",
        "question": "How do I change my name or password?",
        "answer": "Open Settings in the console to edit your display name and change your password.",
        "aliases": [],
        "links": ["/dashboard/app/settings"],
        "source_of_truth": ["frontend/src/data/docs.ts#faq"],
        "source_id": "product_facts",
        "source_file": "inferxe_product_facts.json",
        "last_verified": "2026-12-08",
    }
    base.update(overrides)
    return base


def _errors(reference, **overrides):
    return vk_validate.validate_entry(_entry(**overrides), reference)


def test_valid_entry_has_no_errors(reference):
    assert _errors(reference) == []


@pytest.mark.parametrize("answer, expected", [
    ("The NVIDIA H100 costs ₹330/hr on Inferxe today, billed hourly.", "not in dataset_2"),
    ("The NVIDIA L4 is listed at ₹60/hr on the Pricing page for planning.", "must be labelled 'indicative planning'"),
    ("JarvisLabs charges ₹291.42/hr for the NVIDIA H100 SXM on-demand.", "must be labelled as a reference rate"),
    ("E2E Networks: ₹267/hr reference rate as of October 2026 for the H100 SXM.", "which its source does not establish"),
    ("E2E Networks lists the H100 SXM at ₹267/hr as a reference rate for planning.", "must carry its source date"),
    ("Provider reference rates on the Pricing page are an October 2026 snapshot.", "dates rates"),
    ("Inferxe runs GPUs in Tier-IV data centres across India for customers.", "banned claim"),
    ("Point the OpenAI SDK at /v1/chat/completions on your Inferxe host.", "banned claim"),
    ("Pay for credits with UPI or RuPay cards in the Billing page today.", "banned claim"),
    ("Deploy a model with POST /api/v1/deploy and your Inferxe API key.", "is not a backend route"),
    ("Open /dashboard/app/marketplace-pro to see every GPU you can rent.", "is not a frontend route"),
    ("Inferxe offers NVIDIA B200 GPUs for the largest training workloads.", "is not in dataset_1/dataset_2"),
    ("The H100 SXM delivers 3.35 TB/s of memory bandwidth for decoding.", "hardware figure"),
])
def test_validator_rejects_fabrications(reference, answer, expected):
    errs = _errors(reference, answer=answer)
    assert any(expected in e for e in errs), errs


def test_real_endpoints_and_links_pass(reference):
    answer = "Call POST /api/v1/inference or chat at /llm; manage keys at /dashboard/app/api-keys and read /docs/inference-api."
    assert _errors(reference, answer=answer, links=["/contact", "/pricing", "/docs/faq"]) == []
    assert any(p.match("/api/v1/api-keys/abc123") for p in reference["api_routes"])  # {key_id} parameter


def test_unverified_status_must_say_so(reference):
    errs = _errors(reference, status="implemented_unverified")
    assert any("has not been verified" in e for e in errs)
    assert _errors(reference, status="implemented_unverified",
                   answer=_entry()["answer"] + " Availability on the live site has not been verified.") == []


def test_schema_errors(reference):
    assert any("status" in e for e in _errors(reference, status="live-ish"))
    assert any("source_of_truth path does not exist" in e for e in _errors(reference, source_of_truth=["backend/nope.py"]))
    assert any("missing required field 'answer'" in e for e in _errors(reference, answer=""))


def test_dated_provider_rate_passes_only_in_generated_pricing(reference):
    answer = "- JarvisLabs.ai: ₹291.42/hr on-demand; reference rate as of October 2026 (source: rate card)."
    assert _errors(reference, answer=answer, source_id="gpu_pricing") == []
    # The same line typed by hand is refused: rate dates come only from dataset_2 rows.
    assert any("dates rates" in e for e in _errors(reference, answer=answer))


# ── Reindex safety ──────────────────────────────────────────────────────────────────────────────────────────────

def test_index_knowledge_refuses_legacy_chunks_without_opt_in(monkeypatch):
    import index_knowledge as ik

    def no_embedding(_text):
        raise AssertionError("legacy chunks must be refused before any embedding or Chroma access")

    monkeypatch.setattr(ik, "get_embedding", no_embedding)
    assert os.path.abspath(ik.CHUNKS_FILE) == os.path.abspath(LEGACY_CHUNKS)
    with pytest.raises(ik.LegacyIndexingDisabledError):
        ik.index_all_chunks(force=True)


def test_admin_reindex_endpoint_writes_no_vectors():
    """POST /api/knowledge/reindex must only build the verified KB: no index_knowledge import, no vector writes."""
    import ast

    server = os.path.join(vk.REPO_ROOT, "backend", "rag", "server.py")
    tree = ast.parse(open(server, encoding="utf-8").read())
    fn = next(n for n in ast.walk(tree) if isinstance(n, ast.FunctionDef) and n.name == "reindex_knowledge")
    names = {n.id for n in ast.walk(fn) if isinstance(n, ast.Name)} | {n.attr for n in ast.walk(fn) if isinstance(n, ast.Attribute)}
    strings = {n.value for n in ast.walk(fn) if isinstance(n, ast.Constant) and isinstance(n.value, str)}
    assert "index_all_chunks" not in names and "index_knowledge" not in strings
    assert not names & {"add", "upsert", "delete", "get_chroma_collection", "PersistentClient"}
    assert "run_all" in names  # the verified pipeline, never run_legacy
    assert "run_legacy" not in names


def test_unverified_gpu_memory_figure_is_marked_provisional(tmp_path, reference):
    report = _build(DATASETS, tmp_path)
    entries = {e["id"]: e for e in json.loads((tmp_path / "out" / vk.KB_FILENAME).read_text(encoding="utf-8"))}
    qwen = entries["model-sizing-qwen2-5-72b-instruct-awq"]["answer"]
    assert "RTX Pro 6000 Blackwell (96GB)" in qwen and "not yet verified" in qwen
    assert report["provisional_gpu_notes"] == ["model-sizing-qwen2-5-72b-instruct-awq"]
    assert "not yet verified" not in entries["gpu-price-rtx-pro-6000-blackwell"]["answer"]  # quotes no memory figure
    errs = _errors(reference, answer="For Qwen 72B AWQ use 1x NVIDIA RTX Pro 6000 Blackwell (96GB).", source_id="model_sizing")
    assert any("whose specs are unverified" in e for e in errs)


# ── v2 collection indexer (fake embeddings, temporary Chroma directory) ─────────────────────────────────────────

def _fake_embedding(text):
    digest = hashlib.sha256(text.encode("utf-8")).digest()
    return [b / 255.0 + 0.01 for b in digest] * 24  # 768 dims, deterministic


def test_v2_indexer_refuses_v1_location_and_name(tmp_path):
    import index_verified_knowledge as iv
    with pytest.raises(iv.V2IndexError, match="v1 persist directory"):
        iv.build_v2(persist_dir=iv.V1_PERSIST_DIR, embed_fn=_fake_embedding, manifest_path=None)
    with pytest.raises(iv.V2IndexError, match="v1 collection name"):
        iv.build_v2(persist_dir=str(tmp_path / "chroma"), collection_name=iv.V1_COLLECTION,
                    embed_fn=_fake_embedding, manifest_path=None)


def test_v2_indexer_builds_a_separate_collection(tmp_path):
    pytest.importorskip("chromadb")
    import chromadb
    import index_verified_knowledge as iv

    v1_db = os.path.join(iv.V1_PERSIST_DIR, "chroma.sqlite3")
    v1_before = _sha(v1_db) if os.path.exists(v1_db) else None
    _build(DATASETS, tmp_path)
    kb, chunks = tmp_path / "out" / vk.KB_FILENAME, tmp_path / "out" / vk.CHUNKS_FILENAME
    persist = tmp_path / "chroma_v2"
    seen = []

    def recording_embed(text):
        seen.append(text)
        return _fake_embedding(text)

    manifest = iv.build_v2(chunks_path=str(chunks), kb_path=str(kb), persist_dir=str(persist),
                           embed_fn=recording_embed, manifest_path=None)
    n = len(json.loads(chunks.read_text(encoding="utf-8")))
    assert manifest["indexed_chunks"] == n and manifest["embedding_dimension"] == 768
    assert len(seen) == n and all(t.startswith("search_document: ") for t in seen)

    col = chromadb.PersistentClient(path=str(persist)).get_collection(iv.V2_COLLECTION)
    got = col.get(include=["documents", "metadatas"])
    assert all(not d.startswith("search_document:") for d in got["documents"])  # stored text has no prefix
    assert all(m["security_version"] == 1 and m["visibility"] == "public" for m in got["metadatas"])

    with pytest.raises(iv.V2IndexError, match="already exists"):
        iv.build_v2(chunks_path=str(chunks), kb_path=str(kb), persist_dir=str(persist), embed_fn=_fake_embedding, manifest_path=None)
    assert iv.build_v2(chunks_path=str(chunks), kb_path=str(kb), persist_dir=str(persist), replace=True,
                       embed_fn=_fake_embedding, manifest_path=None)["indexed_chunks"] == n
    if v1_before is not None:
        assert _sha(v1_db) == v1_before
    else:
        assert not os.path.exists(v1_db)


def test_v2_embedding_failure_creates_nothing(tmp_path):
    import index_verified_knowledge as iv
    _build(DATASETS, tmp_path)

    def failing_embed(_text):
        raise ConnectionError("Ollama is down")

    with pytest.raises(iv.V2IndexError, match="no collection was created"):
        iv.build_v2(chunks_path=str(tmp_path / "out" / vk.CHUNKS_FILENAME), kb_path=str(tmp_path / "out" / vk.KB_FILENAME),
                    persist_dir=str(tmp_path / "chroma_v2"), embed_fn=failing_embed, manifest_path=None)
    assert not (tmp_path / "chroma_v2").exists()


def test_duplicates_are_errors(reference):
    result = vk_validate.validate_entries([_entry(), _entry(id="test-entry-2")], reference)
    assert any("duplicate question" in e for e in result["errors"])
    assert any("duplicate answer" in e for e in result["errors"])

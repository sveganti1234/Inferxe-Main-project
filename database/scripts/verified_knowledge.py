"""
verified_knowledge.py
=====================
Builds the verified Inferxe RAG knowledge base from the allowlist in database/config/knowledge_sources.json.

- Only allowlisted files are read; paths are relative to database/datasets (hardware/, pricing/, models/, knowledge/).
- A missing allowlisted file stops the build (no silent skips).
- Hand-written product facts are loaded as-is; GPU specs, prices, model sizing, benchmarks and catalog models are
  generated from the same datasets the product serves, so they cannot drift from the Pricing page or /api/v1/gpus.
- Entries are de-duplicated (normalised question and answer), then validated (validate_knowledge.py). Invalid
  knowledge is never written.

Outputs (new files; the legacy cleaned_knowledge_chunks.json and the v1 Chroma collection are never touched):
  database/datasets/knowledge/verified/inferxe_verified_kb.json        entries (reviewable)
  database/datasets/knowledge/verified/verified_knowledge_chunks.json  index-ready chunks (for a future v2 collection)
  database/config/verified_ingestion_report.json                       coverage, duplicates, validation

Usage: python database/scripts/verified_knowledge.py
"""

import hashlib
import json
import os
import re
import sys
import time
from collections import Counter, defaultdict
from typing import Any, Dict, List, Optional

SCRIPTS_DIR = os.path.dirname(os.path.abspath(__file__))
if SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, SCRIPTS_DIR)

from validate_knowledge import (  # noqa: E402
    REPO_ROOT, DEFAULT_DATASET_DIR, UNDATED_LABEL, load_reference, source_date, validate_entries,
)

DB_ROOT = os.path.join(REPO_ROOT, "database")
DEFAULT_MANIFEST = os.path.join(DB_ROOT, "config", "knowledge_sources.json")
DEFAULT_OUTPUT_DIR = os.path.join(DEFAULT_DATASET_DIR, "knowledge", "verified")
DEFAULT_REPORT = os.path.join(DB_ROOT, "config", "verified_ingestion_report.json")
KB_FILENAME = "inferxe_verified_kb.json"
CHUNKS_FILENAME = "verified_knowledge_chunks.json"

LIST_RATE_PROVIDER = "Inferxe Marketplace (List Rate)"  # same constant as backend/inference/catalog.py


class KnowledgeBuildError(Exception):
    """The knowledge base could not be built (missing allowlisted source, bad manifest, or failed validation)."""


def _rel(path: str) -> str:
    return os.path.relpath(path, REPO_ROOT).replace(os.sep, "/")


def _slug(text: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", str(text).lower()).strip("-")


def _num(value: Any) -> str:
    """60.0 -> '60', 36.74 -> '36.74' (same digits the dataset holds, so the validator can match them)."""
    if isinstance(value, bool) or value is None:
        return str(value)
    if isinstance(value, (int, float)):
        return ("%f" % value).rstrip("0").rstrip(".")
    return str(value)


def _short(gpu_name: str) -> str:
    return re.sub(r"^NVIDIA\s+", "", gpu_name).strip()


def _load_json(path: str) -> Any:
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


# ── Loaders: one per manifest `loader`, each returns a list of entries ───────────────────────────────────────────

def load_product_facts(data: Any, rel_path: str) -> List[Dict[str, Any]]:
    if not isinstance(data, list):
        raise KnowledgeBuildError(f"{rel_path} must be a JSON list of entries.")
    return [dict(item) for item in data]


def gen_gpu_specs(data: List[Dict[str, Any]], rel_path: str) -> List[Dict[str, Any]]:
    entries = []
    for hw in data:
        name = hw["gpu_model"]
        short = _short(name)
        lines = [f"{name} reference specifications (from Inferxe's GPU catalogue):"]
        if hw.get("architecture"):
            lines.append(f"- Architecture: {hw['architecture']}")
        if hw.get("vram_gb"):
            mem = f"- Memory: {_num(hw['vram_gb'])} GB {hw.get('memory_type') or ''}".rstrip()
            if hw.get("memory_bandwidth_tb_s"):
                mem += f", {_num(hw['memory_bandwidth_tb_s'])} TB/s bandwidth"
            lines.append(mem)
        tensor = []
        if hw.get("fp8_tensor_tflops"):
            tensor.append(f"{_num(hw['fp8_tensor_tflops'])} FP8")
        for key, label in (("fp16_tensor_tflops", "FP16"), ("bfloat16_tensor_tflops", "BF16"), ("tf32_tensor_tflops", "TF32")):
            if hw.get(key):
                tensor.append(f"{_num(hw[key])} {label}")
        if tensor:
            fp8_note = "" if hw.get("fp8_tensor_tflops") else " (no native FP8)"
            lines.append(f"- Peak Tensor throughput: {', '.join(tensor)} TFLOPS{fp8_note}")
        if hw.get("fp32_tflops"):
            lines.append(f"- FP32: {_num(hw['fp32_tflops'])} TFLOPS")
        if hw.get("int8_tensor_tops"):
            lines.append(f"- INT8: {_num(hw['int8_tensor_tops'])} TOPS")
        if hw.get("tdp_watts"):
            lines.append(f"- Power (TDP): {_num(hw['tdp_watts'])} W")
        if hw.get("form_factor") or hw.get("interconnect"):
            lines.append(f"- Form factor: {hw.get('form_factor') or 'n/a'}; interconnect: {hw.get('interconnect') or 'n/a'}")
        if hw.get("mig_support") or hw.get("transformer_engine"):
            lines.append(f"- MIG: {hw.get('mig_support') or 'n/a'}; Transformer Engine: {hw.get('transformer_engine') or 'n/a'}")
        if hw.get("recommended_workloads"):
            lines.append(f"- Typical workloads: {hw['recommended_workloads']}")
        # cost_per_1m_tokens_benchmark is deliberately left out: it has no source.
        lines.append("")
        lines.append(
            "Tensor figures are vendor peak numbers and may assume structured sparsity, so dense throughput is lower. "
            "These are reference specs: a GPU being listed does not mean Inferxe has it available to rent."
        )
        if hw.get("source_url"):
            lines.append(f"Source: {hw['source_url']}")
        entries.append({
            "id": f"gpu-spec-{_slug(short)}",
            "category": "gpu_specs",
            "status": "reference",
            "question": f"What are the specifications of the {name}?",
            "aliases": [f"{short} specs", f"How much VRAM does the {short} have?", f"{short} memory bandwidth"],
            "answer": "\n".join(lines),
            "links": ["/pricing", "/gpus"],
            "source_of_truth": [rel_path, "backend/inference/catalog.py"],
        })
    return entries


def _rate(row: Dict[str, Any], kind: str) -> Optional[str]:
    inr, usd = row.get(f"{kind}_hourly_inr"), row.get(f"{kind}_hourly_usd")
    if inr is None and usd is None:
        return None
    parts = []
    if inr is not None:
        parts.append(f"₹{_num(inr)}/hr")
    if usd is not None:
        parts.append(f"(${_num(usd)}/hr)" if inr is not None else f"${_num(usd)}/hr")
    return " ".join(parts)


def gen_gpu_pricing(data: List[Dict[str, Any]], rel_path: str) -> List[Dict[str, Any]]:
    by_gpu: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
    for row in data:
        by_gpu[row["gpu_model"]].append(row)

    entries = []
    for gpu, rows in by_gpu.items():
        short = _short(gpu)
        listed = [r for r in rows if r["provider"] == LIST_RATE_PROVIDER]
        providers = [r for r in rows if r["provider"] != LIST_RATE_PROVIDER]
        lines = []
        if listed:
            r = listed[0]
            spot = _rate(r, "spot")
            lines.append(
                f"Indicative Inferxe planning list rate for the {gpu}: {_rate(r, 'on_demand')} on-demand"
                + (f", {spot} spot" if spot else "")
                + ". This is an indicative planning list rate, not a billed price, and you cannot buy capacity at it today."
            )
        else:
            lines.append(f"Inferxe has no planning list rate for the {gpu}.")
        if providers:
            lines.append("")
            lines.append("Provider reference rates (for comparison only, not Inferxe prices):")
            for r in providers:
                spot = _rate(r, "spot")
                count = f"{r['gpu_count']}x " if (r.get("gpu_count") or 1) > 1 else ""
                date = source_date(r.get("source"))
                dated = f"reference rate as of {date}" if date else f"reference rate, {UNDATED_LABEL} in its source"
                lines.append(
                    f"- {r['provider']}: {count}{_rate(r, 'on_demand')} on-demand"
                    + (f", {spot} spot" if spot else "")
                    + f"; {dated}"
                    + (f" (source: {r['source']})" if r.get("source") else "")
                )
        lines.append("")
        lines.append("Inferxe does not sell GPU time yet. The Pricing page shows the current catalogue.")
        pricing_type = "inferxe_planning_list_rate+provider_reference_rate" if listed else "provider_reference_rate"
        entries.append({
            "id": f"gpu-price-{_slug(short)}",
            "category": "gpu_pricing",
            "status": "planning_rate" if listed else "reference",
            "pricing_type": pricing_type,
            "question": f"How much does an {gpu} cost per hour?",
            "aliases": [f"{short} price", f"{short} hourly rate", f"{short} rental cost"],
            "answer": "\n".join(lines),
            "links": ["/pricing"],
            "source_of_truth": [rel_path, "backend/inference/catalog.py", "frontend/src/lib/pricingCatalog.ts"],
        })
    return entries


def gen_model_sizing(data: List[Dict[str, Any]], rel_path: str) -> List[Dict[str, Any]]:
    entries = []
    for m in data:
        model_id = m["model_id"]
        name = model_id.split("/")[-1]
        ctx = [(k, m.get(f"min_vram_{k}_ctx_gb")) for k in ("4k", "8k", "32k", "128k")]
        ctx_text = ", ".join(f"{_num(v)} GB at {k} context" for k, v in ctx if v is not None)
        lines = [
            f"Reference sizing for {model_id} ({_num(m.get('parameters_billion'))}B parameters, {m.get('precision')}): "
            f"the weights take about {_num(m.get('weight_size_gb'))} GB."
        ]
        if ctx_text:
            lines.append(f"Minimum VRAM including KV cache: about {ctx_text}.")
        if m.get("recommended_gpu_single_user"):
            lines.append(f"- Single user: {m['recommended_gpu_single_user']}")
        if m.get("recommended_gpu_high_concurrency"):
            lines.append(f"- High concurrency: {m['recommended_gpu_high_concurrency']}")
        if m.get("vllm_launch_command"):
            lines.append(f"- Example vLLM launch: {m['vllm_launch_command']}")
        lines.append("")
        lines.append(
            "These are reference planning estimates, not measurements on Inferxe hardware; confirm with Estimate fit "
            "in the LLM catalog. GPU deployments are not available to Inferxe customers yet."
        )
        entries.append({
            "id": f"model-sizing-{_slug(name)}",
            "category": "model_sizing",
            "status": "reference",
            "question": f"How much GPU memory does {model_id} need?",
            "aliases": [f"Which GPU do I need for {name}?", f"{name} VRAM requirements"],
            "answer": "\n".join(lines),
            "links": ["/llm/models", "/docs/choosing-a-gpu"],
            "source_of_truth": [rel_path],
        })
    return entries


def gen_benchmarks(data: List[Dict[str, Any]], rel_path: str) -> List[Dict[str, Any]]:
    entries = []
    for b in data:
        profile = b["workload_profile"]
        lines = [
            f"Reference estimate for {profile}, served with {b.get('serving_engine')} at "
            f"{_num(b.get('concurrency_streams'))} concurrent streams: time to first token about {_num(b.get('ttft_ms'))} ms, "
            f"decode about {_num(b.get('decode_tokens_per_sec'))} tokens/s and total throughput about "
            f"{_num(b.get('effective_throughput_tokens_per_sec'))} tokens/s."
        ]
        if b.get("hourly_gpu_rate_inr") is not None:
            cost = f"about ${_num(b.get('effective_cost_per_1m_tokens_usd'))}"
            if b.get("effective_cost_per_1m_tokens_inr") is not None:
                cost += f" (₹{_num(b['effective_cost_per_1m_tokens_inr'])})"
            lines.append(
                f"At an assumed GPU rate of ₹{_num(b['hourly_gpu_rate_inr'])}/hr that is {cost} per million output tokens"
                + (f", compared with a serverless API reference rate of ${_num(b['serverless_api_reference_rate_usd'])} per million tokens."
                   if b.get("serverless_api_reference_rate_usd") is not None else ".")
            )
        lines.append("")
        lines.append(
            "These figures are reference estimates, not benchmarks measured on Inferxe infrastructure, and Inferxe "
            "does not sell GPU time or charge for inference today."
        )
        entries.append({
            "id": f"benchmark-{_slug(profile)}",
            "category": "benchmarks",
            "status": "reference",
            "pricing_type": "reference_estimate",
            "question": f"What throughput can I expect for {profile}?",
            "aliases": [f"Tokens per second for {profile}", f"Cost per million tokens for {profile}"],
            "answer": "\n".join(lines),
            "source_of_truth": [rel_path],
        })
    return entries


_SERVING_STATUS = {
    "planned": "Catalog status: planned. It is documented but not yet validated on real hardware.",
    "estimate_only": "Catalog status: estimate only. It is used for GPU sizing recommendations and cannot be deployed.",
}


def gen_model_registry(data: Dict[str, Any], rel_path: str) -> List[Dict[str, Any]]:
    models = data.get("models") or []
    entries = []
    for m in models:
        display = m.get("display_name") or m["key"]
        facts = [f"{_num(m.get('params_billion'))} billion parameters"]
        lic = (m.get("license") or {}).get("name")
        if lic:
            facts.append(f"license: {lic}")
        if m.get("gated"):
            facts.append("gated on Hugging Face (you must accept the license to download it)")
        ctx = m.get("context") or {}
        if ctx.get("native_context"):
            c = f"native context {ctx['native_context']:,} tokens"
            if ctx.get("max_context") and ctx["max_context"] > ctx["native_context"]:
                c += f" (up to {ctx['max_context']:,} with context extension)"
            facts.append(c)
        status_line = _SERVING_STATUS.get(m.get("serving_status"), f"Catalog status: {m.get('serving_status')}.")
        answer = (
            f"{display} ({m.get('hf_repo')}) is in Inferxe's LLM catalog: {'; '.join(facts)}.\n{status_line}\n\n"
            "The catalog is a reference for sizing with Estimate fit; it does not show what Inferxe serves. The Inference "
            "API runs the operator-configured NVIDIA-hosted models instead."
        )
        entries.append({
            "id": f"catalog-model-{_slug(m['key'])}",
            "category": "llm_catalog",
            "status": "reference",
            "question": f"What is {display} in the Inferxe LLM catalog?",
            "aliases": [f"Can I run {display} on Inferxe?", f"{m['key']} model details"],
            "answer": answer,
            "links": ["/llm/models"],
            "source_of_truth": [rel_path, "backend/inference/model_registry.py"],
        })
    if models:
        names = ", ".join(m.get("display_name") or m["key"] for m in models)
        entries.append({
            "id": "catalog-models-list",
            "category": "llm_catalog",
            "status": "reference",
            "question": "Which models are in the Inferxe LLM catalog?",
            "aliases": ["Which LLMs does Inferxe support?", "List of models on Inferxe"],
            "answer": (
                f"The LLM catalog lists these open-weight models: {names}. It is a reference catalogue of model "
                "specifications with a GPU memory estimator (Estimate fit). It shows no prices or availability and does "
                "not reflect what Inferxe serves: the Inference API runs the operator-configured NVIDIA-hosted models."
            ),
            "links": ["/llm/models"],
            "source_of_truth": [rel_path, "frontend/src/data/docs.ts#faq"],
        })
    return entries


LOADERS = {
    "product_facts": load_product_facts,
    "gpu_specs": gen_gpu_specs,
    "gpu_pricing": gen_gpu_pricing,
    "model_sizing": gen_model_sizing,
    "benchmarks": gen_benchmarks,
    "model_registry": gen_model_registry,
}


# ── Pipeline ─────────────────────────────────────────────────────────────────────────────────────────────────────

def _norm(text: str) -> str:
    return re.sub(r"\s+", " ", re.sub(r"[^\w\s₹$]", " ", str(text).lower())).strip()


def dedupe(entries: List[Dict[str, Any]]):
    """Keep the first entry per normalised question and per normalised answer; report the rest."""
    kept, removed = [], []
    seen_q: Dict[str, str] = {}
    seen_a: Dict[str, str] = {}
    for e in entries:
        q, a = _norm(e.get("question", "")), _norm(e.get("answer", ""))
        dup_of = seen_a.get(a) or seen_q.get(q)
        if dup_of:
            removed.append({"id": e.get("id"), "duplicate_of": dup_of, "source_id": e.get("source_id")})
            continue
        seen_q[q] = seen_a[a] = e.get("id")
        kept.append(e)
    return kept, removed


def to_chunk(entry: Dict[str, Any]) -> Dict[str, Any]:
    parts = [f"Question: {entry['question']}"]
    if entry.get("aliases"):
        parts.append("Also asked as: " + "; ".join(entry["aliases"]))
    parts.append(f"Answer: {entry['answer']}")
    if entry.get("links"):
        parts.append("Related pages: " + ", ".join(entry["links"]))
    return {
        "id": f"vkb_{entry['id']}",
        "content": "\n".join(parts),
        "metadata": {
            "entry_id": entry["id"],
            "source_id": entry["source_id"],
            "source_file": entry["source_file"],
            "category": entry["category"],
            "status": entry["status"],
            "doc_type": "verified_kb",
            "pricing_type": entry.get("pricing_type", "none"),
            "last_verified": entry["last_verified"],
            "source_of_truth": "; ".join(entry["source_of_truth"]),
            # returned by default instead of the full answer; kept out of `content` so embeddings are unchanged
            "short_answer": entry.get("short_answer", ""),
        },
    }


def apply_row_exclusions(src: Dict[str, Any], data: Any):
    """Drop rows the manifest marks as unverified. Returns (kept data, excluded-rows report).
    A rule that matches no row stops the build, so a renamed row cannot silently slip back in."""
    rules = src.get("exclude_rows") or []
    if not rules:
        return data, []
    if not isinstance(data, list):
        raise KnowledgeBuildError(f"exclude_rows on source {src['id']!r} needs a list of rows.")
    report = []
    for rule in rules:
        matched = [r for r in data if r.get(rule["field"]) == rule["equals"]]
        if not matched:
            raise KnowledgeBuildError(
                f"exclude_rows rule on source {src['id']!r} matched no row: {rule['field']} == {rule['equals']!r}")
        data = [r for r in data if r.get(rule["field"]) != rule["equals"]]
        report.append({"source_id": src["id"], "field": rule["field"], "value": rule["equals"],
                       "rows": len(matched), "reason": rule.get("reason", "")})
    return data, report


def unverified_gpu_names(manifest: Dict[str, Any]) -> List[str]:
    """Short names of GPUs whose spec rows the manifest excludes as unverified (e.g. 'RTX Pro 6000 Blackwell')."""
    return [_short(rule["equals"]) for src in manifest["allowed"] if src["loader"] == "gpu_specs"
            for rule in src.get("exclude_rows") or [] if rule.get("field") == "gpu_model"]


def annotate_unverified_gpus(entries: List[Dict[str, Any]], names: List[str]) -> List[str]:
    """Generated entries that quote a memory figure for a GPU with unverified specs get a provisional note.
    Returns the ids annotated."""
    annotated = []
    for e in entries:
        if e.get("source_id") == "product_facts":
            continue  # hand-written entries may not state hardware figures at all (validator)
        hits = [n for n in names if any(n.lower() in line.lower() and re.search(r"\d+\s*GB", line)
                                        for line in e["answer"].splitlines())]
        if hits:
            e["answer"] += "\n\n" + " ".join(
                f"Note: the {n}'s specifications, including the memory figure quoted here, are not yet verified in "
                "Inferxe's catalogue, so treat that option as provisional." for n in hits)
            annotated.append(e["id"])
    return annotated


MAX_SHORT_WORDS = 45
MAX_SHORT_SENTENCES = 3


def attach_short_answers(entries: List[Dict[str, Any]], dataset_dir: str, manifest: Dict[str, Any]) -> List[str]:
    """Add each entry's reviewed short answer (the manifest's 'short_answers' file, keyed by id). Returns errors:
    a missing, unknown, empty or too long short answer fails the build. The full answer is never changed; that the
    short answer states only facts of its own entry is checked by backend/rag/tests/test_short_answers.py."""
    rel = manifest.get("short_answers")
    if not rel:
        return ["manifest has no 'short_answers' file"]
    path = os.path.join(dataset_dir, rel)
    if not os.path.isfile(path):
        return [f"short answers file is missing: {rel}"]
    shorts = {k: v for k, v in _load_json(path).items() if not k.startswith("_")}
    ids = {e["id"] for e in entries}
    errors = [f"{i}: short answer for an unknown entry" for i in sorted(set(shorts) - ids)]
    for e in entries:
        text = str(shorts.get(e["id"]) or "").strip()
        if not text:
            errors.append(f"{e['id']}: missing short answer")
            continue
        sentences = len(re.findall(r"[.!?](?:\s|$)", text))
        if len(text.split()) > MAX_SHORT_WORDS or sentences > MAX_SHORT_SENTENCES:
            errors.append(f"{e['id']}: short answer exceeds {MAX_SHORT_SENTENCES} sentences / {MAX_SHORT_WORDS} words")
        e["short_answer"] = text
    return errors


def load_manifest(manifest_path: str) -> Dict[str, Any]:
    manifest = _load_json(manifest_path)
    allowed = manifest.get("allowed")
    if not isinstance(allowed, list) or not allowed:
        raise KnowledgeBuildError(f"{manifest_path}: 'allowed' must be a non-empty list.")
    for src in allowed:
        if src.get("loader") not in LOADERS:
            raise KnowledgeBuildError(f"{manifest_path}: unknown loader {src.get('loader')!r} for source {src.get('id')!r}.")
    return manifest


def build_verified_knowledge(
    dataset_dir: str = DEFAULT_DATASET_DIR,
    manifest_path: str = DEFAULT_MANIFEST,
    output_dir: str = DEFAULT_OUTPUT_DIR,
    report_path: str = DEFAULT_REPORT,
    write: bool = True,
) -> Dict[str, Any]:
    """Build, de-duplicate and validate the verified knowledge base. Returns the report.

    Raises KnowledgeBuildError when an allowlisted source is missing or validation fails; in that case only the
    report is written (never the knowledge files)."""
    manifest = load_manifest(manifest_path)
    last_verified = manifest.get("last_verified") or time.strftime("%Y-%m-%d")

    missing = [s["path"] for s in manifest["allowed"] if not os.path.isfile(os.path.join(dataset_dir, s["path"]))]
    if missing:
        raise KnowledgeBuildError(f"Allowlisted knowledge sources are missing under {dataset_dir}: {', '.join(missing)}")

    entries: List[Dict[str, Any]] = []
    sources_report = []
    excluded_rows: List[Dict[str, Any]] = []
    for src in manifest["allowed"]:
        path = os.path.join(dataset_dir, src["path"])
        rel_path = f"database/datasets/{src['path']}"  # canonical repo location, wherever this build reads from
        data, dropped = apply_row_exclusions(src, _load_json(path))
        excluded_rows.extend(dropped)
        produced = LOADERS[src["loader"]](data, rel_path)
        for e in produced:
            e["source_id"] = src["id"]
            e["source_file"] = os.path.basename(src["path"])
            e.setdefault("last_verified", last_verified)
            e.setdefault("aliases", [])
            e.setdefault("links", [])
        with open(path, "rb") as f:
            digest = hashlib.sha256(f.read()).hexdigest()
        sources_report.append({"id": src["id"], "path": src["path"], "sha256": digest, "entries": len(produced)})
        entries.extend(produced)

    annotated = annotate_unverified_gpus(entries, unverified_gpu_names(manifest))
    entries, removed = dedupe(entries)
    entries = sorted(entries, key=lambda e: e["id"])
    reference = load_reference(dataset_dir, manifest_path=manifest_path)
    validation = validate_entries(entries, reference)
    validation["errors"].extend(attach_short_answers(entries, dataset_dir, manifest))

    kb_payload = json.dumps(entries, indent=2, ensure_ascii=False) + "\n"
    chunks_payload = json.dumps([to_chunk(e) for e in entries], indent=2, ensure_ascii=False) + "\n"
    kb_sha256 = hashlib.sha256(kb_payload.encode("utf-8")).hexdigest()
    chunks_sha256 = hashlib.sha256(chunks_payload.encode("utf-8")).hexdigest()
    short_rel = manifest.get("short_answers")
    short_path = os.path.join(dataset_dir, short_rel) if short_rel else ""
    short_sha256 = None
    if short_path and os.path.isfile(short_path):
        with open(short_path, "rb") as f:
            short_sha256 = hashlib.sha256(f.read()).hexdigest()

    kb_version = str(manifest.get("kb_version") or manifest.get("version") or "1")
    report = {
        "generated_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "manifest": _rel(manifest_path) if os.path.abspath(manifest_path).startswith(REPO_ROOT) else manifest_path,
        "manifest_version": manifest.get("version"),
        "kb_version": kb_version,
        "last_verified": last_verified,
        "sources": sources_report,
        "short_answers_sha256": short_sha256,
        "excluded_sources": manifest.get("excluded", []),
        "excluded_rows": excluded_rows,
        "provisional_gpu_notes": annotated,
        "total_entries": len(entries),
        "kb_sha256": kb_sha256,
        "chunks_sha256": chunks_sha256,
        "entries_by_status": dict(Counter(e["status"] for e in entries)),
        "entries_by_category": dict(sorted(Counter(e["category"] for e in entries).items())),
        "entries_by_source": dict(Counter(e["source_id"] for e in entries)),
        "duplicates_removed": removed,
        "validation": validation,
        "written": False,
    }

    ok = not validation["errors"]
    if write and ok:
        os.makedirs(output_dir, exist_ok=True)
        with open(os.path.join(output_dir, KB_FILENAME), "w", encoding="utf-8", newline="\n") as f:
            f.write(kb_payload)
        with open(os.path.join(output_dir, CHUNKS_FILENAME), "w", encoding="utf-8", newline="\n") as f:
            f.write(chunks_payload)
        report["written"] = True
    if write:
        os.makedirs(os.path.dirname(report_path), exist_ok=True)
        with open(report_path, "w", encoding="utf-8", newline="\n") as f:
            json.dump(report, f, indent=2, ensure_ascii=False)
            f.write("\n")
    if not ok:
        raise KnowledgeBuildError(
            f"Validation failed with {len(validation['errors'])} error(s); knowledge files were not written. "
            f"First error: {validation['errors'][0]}"
        )
    return report


def main(argv: List[str]) -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    try:
        report = build_verified_knowledge()
    except KnowledgeBuildError as err:
        print(f"[FAIL] {err}")
        return 1
    v = report["validation"]
    print(f"[OK] {report['total_entries']} verified entries written to {_rel(DEFAULT_OUTPUT_DIR)}")
    print(f"     by source: {report['entries_by_source']}")
    print(f"     by status: {report['entries_by_status']}")
    print(f"     duplicates removed: {len(report['duplicates_removed'])}; warnings: {len(v['warnings'])}")
    for w in v["warnings"]:
        print(f"     warning: {w}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

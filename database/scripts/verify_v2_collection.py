"""
verify_v2_collection.py
=======================
Read-only verification of inferxe_knowledge_base_v2 against the verified knowledge base, plus a read-only check of
the v1 collection. Writes database/config/v2_verification_report.json.

Checks
  collection   exists in the v2 directory, cosine space, count == knowledge base entries
  vectors      one dimension for all vectors (768 for nomic-embed-text), finite values
  parity       ids, documents and metadata equal the verified chunks (+ security tags)
  embeddings   every stored vector equals a fresh embedding of "search_document: " + document (cosine >= 0.9999),
               and differs from the unprefixed embedding (the prefix really was applied)
  security     the server's retrieval_filter() shape returns results (vectors are visible to guests)
  retrieval    paraphrased questions (not the stored wording) -> hit@1, hit@3, MRR, with and without query prefix
  v1           read-only SQLite: collection names and vector count

Usage: python database/scripts/verify_v2_collection.py
"""

import json
import math
import os
import sqlite3
import sys
import time
from typing import Any, Dict, List

SCRIPTS_DIR = os.path.dirname(os.path.abspath(__file__))
if SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, SCRIPTS_DIR)

import index_verified_knowledge as v2  # noqa: E402

REPORT_PATH = os.path.join(v2.REPO_ROOT, "database", "config", "v2_verification_report.json")
EXPECTED_DIMENSION = 768  # nomic-embed-text

# Paraphrased customer questions -> acceptable entry ids (an id ending in '*' matches by prefix).
EVAL_QUERIES = [
    ("how much is an H100 per hour?", ["gpu-price-h100-sxm"]),
    ("what's the price of an L4 GPU", ["gpu-price-l4"]),
    ("is inferxe free to use", ["pricing-overview", "pricing-inference-cost"]),
    ("I lost my password and can't log in", ["account-forgot-password"]),
    ("how do I register for an account", ["account-sign-up"]),
    ("where do I get an API key", ["api-keys"]),
    ("show me a curl request for the inference endpoint", ["api-inference-example", "api-inference-endpoint"]),
    ("what does a 401 error mean", ["api-errors"]),
    ("can I use the openai python library with inferxe", ["api-openai-compatibility"]),
    ("can I deploy my own model on a GPU", ["gpu-deployments"]),
    ("do you have a python sdk", ["api-sdk"]),
    ("how much VRAM does Llama 3.1 70B need", ["model-sizing-llama-3-1-70b-instruct*"]),
    ("H200 memory bandwidth", ["gpu-spec-h200-sxm"]),
    ("how do I top up my wallet", ["billing-wallet"]),
    ("is my data stored in India", ["data-residency"]),
    ("which GPU cloud providers do you use", ["gpu-providers"]),
    ("what is a KV cache", ["concept-kv-cache"]),
    ("explain quantization like AWQ and FP8", ["concept-quantization"]),
    ("what is the /llm chat portal", ["llm-portal"]),
    ("how many tokens per second does Llama 8B get on an L4", ["benchmark-llama-3-1-8b-on-nvidia-l4*", "model-sizing-llama-3-1-8b*"]),
    ("how do I contact the inferxe team", ["support-contact"]),
    ("which models are in your catalog", ["catalog-models-list"]),
    ("are there rate limits on the API", ["api-limits"]),
    ("can I connect to a jupyter notebook", ["notebooks"]),
    ("what can I actually do on inferxe right now", ["whats-available", "inferxe-overview"]),
    ("is the checkout real or a demo", ["checkout-orders-rewards"]),
    ("which LLM answers my API calls", ["api-models"]),
    ("A100 80GB specifications", ["gpu-spec-a100-80gb-sxm"]),
    ("can I upload my datasets and model weights", ["workspace-storage"]),
    ("how secure is inferxe", ["security"]),
    ("what GPU do I need for Qwen 72B", ["model-sizing-qwen2-5-72b-instruct-awq"]),
    ("what is the difference between an inference API and renting a GPU", ["concept-inference-vs-gpu-rental"]),
]

# Same shape as backend/rag/server.py retrieval_filter(None) (guest: public documents only).
GUEST_FILTER = {"$and": [{"security_version": {"$eq": 1}}, {"visibility": {"$eq": "public"}}]}


def _cos(a: List[float], b: List[float]) -> float:
    dot = sum(x * y for x, y in zip(a, b))
    return dot / (math.sqrt(sum(x * x for x in a)) * math.sqrt(sum(y * y for y in b)))


def _hit(entry_id: str, accepted: List[str]) -> bool:
    return any(entry_id.startswith(a[:-1]) if a.endswith("*") else entry_id == a for a in accepted)


def evaluate_retrieval(collection, prefix: str) -> Dict[str, Any]:
    rows, hit1, hit3, rr = [], 0, 0, 0.0
    for query, accepted in EVAL_QUERIES:
        res = collection.query(query_embeddings=[v2.embed(prefix + query)], n_results=5, where=GUEST_FILTER)
        ranked = [m["entry_id"] for m in res["metadatas"][0]]
        rank = next((i + 1 for i, eid in enumerate(ranked) if _hit(eid, accepted)), None)
        hit1 += rank == 1
        hit3 += bool(rank and rank <= 3)
        rr += 1.0 / rank if rank else 0.0
        rows.append({"query": query, "expected": accepted, "rank": rank, "top3": ranked[:3],
                     "top1_distance": round(res["distances"][0][0], 4)})
    n = len(EVAL_QUERIES)
    return {"query_prefix": prefix or "(none)", "queries": n, "hit_at_1": round(hit1 / n, 3),
            "hit_at_3": round(hit3 / n, 3), "mrr": round(rr / n, 3), "results": rows}


def v1_readonly_state() -> Dict[str, Any]:
    db = os.path.join(v2.V1_PERSIST_DIR, "chroma.sqlite3")
    con = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
    try:
        return {
            "collections": [r[0] for r in con.execute("select name from collections order by name")],
            "vectors": con.execute("select count(*) from embeddings").fetchone()[0],
        }
    finally:
        con.close()


def verify() -> Dict[str, Any]:
    import chromadb

    checks: Dict[str, Any] = {}
    failures: List[str] = []

    def check(name: str, ok: bool, detail: Any):
        checks[name] = {"ok": bool(ok), "detail": detail}
        if not ok:
            failures.append(name)

    kb = v2._load(v2.DEFAULT_KB_PATH)
    chunks = {c["id"]: c for c in v2._load(v2.CHUNKS_PATH)}
    client = chromadb.PersistentClient(path=v2.V2_PERSIST_DIR)
    names = [c.name for c in client.list_collections()]
    check("collection_exists_separately", names == [v2.V2_COLLECTION],
          {"persist_dir": os.path.relpath(v2.V2_PERSIST_DIR, v2.REPO_ROOT), "collections": names})
    col = client.get_collection(v2.V2_COLLECTION)
    meta = col.metadata or {}
    check("collection_metadata", meta.get("hnsw:space") == "cosine" and meta.get("document_prefix") == v2.DOCUMENT_PREFIX
          and meta.get("embedding_model") == v2.EMBEDDING_MODEL, meta)
    check("document_count", col.count() == len(kb) == len(chunks),
          {"collection": col.count(), "kb_entries": len(kb), "chunks": len(chunks)})

    got = col.get(include=["documents", "metadatas", "embeddings"])
    stored = {i: (d, m, list(e)) for i, d, m, e in zip(got["ids"], got["documents"], got["metadatas"], got["embeddings"])}
    dims = sorted({len(v[2]) for v in stored.values()})
    finite = all(math.isfinite(x) for v in stored.values() for x in v[2])
    check("embedding_dimension", dims == [EXPECTED_DIMENSION] and finite, {"dimensions": dims, "all_finite": finite})

    check("ids_match_kb", set(stored) == set(chunks),
          {"missing": sorted(set(chunks) - set(stored)), "unexpected": sorted(set(stored) - set(chunks))})
    doc_mismatch = [i for i in chunks if i in stored and stored[i][0] != chunks[i]["content"]]
    check("documents_match_kb", not doc_mismatch, {"mismatched": doc_mismatch})
    meta_mismatch = [i for i in chunks if i in stored and stored[i][1] != v2.vector_metadata(chunks[i])]
    check("metadata_match_kb", not meta_mismatch, {"mismatched": meta_mismatch, "keys": sorted(v2.vector_metadata(next(iter(chunks.values()))))})

    started = time.time()
    parity, prefix_effect = [], []
    for cid, chunk in chunks.items():
        fresh = v2.embed(v2.DOCUMENT_PREFIX + chunk["content"])
        parity.append((cid, _cos(fresh, stored[cid][2])))
        prefix_effect.append(_cos(v2.embed(chunk["content"]), stored[cid][2]))
    low = [(cid, round(c, 6)) for cid, c in parity if c < 0.9999]
    check("embeddings_are_prefixed_documents", not low,
          {"min_cosine_to_fresh_prefixed_embedding": round(min(c for _, c in parity), 6), "below_0.9999": low})
    check("prefix_changes_embedding", max(prefix_effect) < 0.999,
          {"max_cosine_to_unprefixed_embedding": round(max(prefix_effect), 4),
           "mean_cosine_to_unprefixed_embedding": round(sum(prefix_effect) / len(prefix_effect), 4)})
    checks["embeddings_are_prefixed_documents"]["detail"]["seconds"] = round(time.time() - started, 1)

    guest = col.get(where=GUEST_FILTER, include=[])
    check("server_guest_filter_sees_all_vectors", len(guest["ids"]) == len(chunks), {"visible_to_guests": len(guest["ids"])})

    with_prefix = evaluate_retrieval(col, v2.QUERY_PREFIX)
    without_prefix = evaluate_retrieval(col, "")
    check("retrieval_quality", with_prefix["hit_at_3"] >= 0.9,
          {k: with_prefix[k] for k in ("queries", "hit_at_1", "hit_at_3", "mrr")})

    v1 = v1_readonly_state()
    check("v1_untouched_count", v1["vectors"] == 5032 and v1["collections"] == [v2.V1_COLLECTION], v1)

    return {
        "verified_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "passed": not failures,
        "failures": failures,
        "checks": checks,
        "retrieval_with_query_prefix": with_prefix,
        "retrieval_without_query_prefix": {k: without_prefix[k] for k in ("query_prefix", "queries", "hit_at_1", "hit_at_3", "mrr")},
    }


def main() -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    report = verify()
    with open(REPORT_PATH, "w", encoding="utf-8") as f:
        json.dump(report, f, indent=2, ensure_ascii=False)
        f.write("\n")
    for name, c in report["checks"].items():
        print(f"[{'OK' if c['ok'] else 'FAIL'}] {name}: {json.dumps(c['detail'], ensure_ascii=False)[:220]}")
    r = report["retrieval_with_query_prefix"]
    print(f"retrieval (search_query: prefix): hit@1 {r['hit_at_1']}  hit@3 {r['hit_at_3']}  MRR {r['mrr']}")
    n = report["retrieval_without_query_prefix"]
    print(f"retrieval (no prefix, for comparison): hit@1 {n['hit_at_1']}  hit@3 {n['hit_at_3']}  MRR {n['mrr']}")
    for row in r["results"]:
        if row["rank"] != 1:
            print(f"  rank {row['rank']}: {row['query']!r} -> top3 {row['top3']}")
    print("PASSED" if report["passed"] else f"FAILED: {report['failures']}")
    return 0 if report["passed"] else 1


if __name__ == "__main__":
    sys.exit(main())

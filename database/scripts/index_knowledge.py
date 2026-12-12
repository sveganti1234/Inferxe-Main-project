"""
Vector indexing pipeline for the Inferxe RAG knowledge base.
Uses ChromaDB for local persistent storage and the shared embedding provider configured in
`backend.rag.server` (`local_hash` 384-dim offline default, `ollama`, or `nvidia`).
Stores chunks with sanitized metadata and tracks indexing manifests.
"""

import os
import sys
import json
import time
import hashlib
from typing import List, Dict, Any, Optional

sys.stdout.reconfigure(encoding='utf-8')

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DB_ROOT = os.path.abspath(os.path.join(BASE_DIR, ".."))
REPO_ROOT = os.path.abspath(os.path.join(DB_ROOT, ".."))
if REPO_ROOT not in sys.path:
    sys.path.insert(0, REPO_ROOT)

from backend.rag.server import (
    CHROMA_PERSIST_DIR,
    active_embedding_config,
    compute_embeddings_batch,
)

CHUNKS_FILE = os.path.join(DB_ROOT, "datasets", "knowledge", "cleaned_knowledge_chunks.json")
# The legacy chunks (synthetic and unverified sources) behind the v1 collection. Re-indexing them needs an explicit
# allow_legacy=True / --legacy, so no caller can refresh v1 from legacy data by accident.
LEGACY_CHUNKS_FILE = CHUNKS_FILE


class LegacyIndexingDisabledError(RuntimeError):
    """index_all_chunks was asked to index the legacy chunks file without allow_legacy=True."""
MANIFEST_FILE = os.path.join(DB_ROOT, "config", "index_manifest.json")
COLLECTION_NAME = "inferxe_knowledge_base"
EMBEDDING_MODEL = "local-subword-hash-384"
OLLAMA_EMBED_URL = "http://127.0.0.1:11434/api/embeddings"


def get_file_sha256(filepath: str) -> str:
    h = hashlib.sha256()
    with open(filepath, "rb") as f:
        while chunk := f.read(8192):
            h.update(chunk)
    return h.hexdigest()


def get_embedding(text: str, timeout: int = 15) -> Optional[List[float]]:
    res = compute_embeddings_batch([text], timeout=timeout)
    return res[0] if res else None


def sanitize_metadata(meta: Dict[str, Any]) -> Dict[str, Any]:
    """Ensure all metadata values are primitive types (str, int, float, bool) for ChromaDB."""
    clean = {}
    for k, v in meta.items():
        if isinstance(v, (str, int, float, bool)):
            clean[k] = v
        elif v is None:
            clean[k] = ""
        else:
            clean[k] = str(v)
    return clean


# Security tags for the curated dataset (admin-maintained, public). Retrieval only matches vectors with
# security_version (backend/rag/server.py retrieval_filter); uploaded documents carry their own tags.
CURATED_SECURITY_METADATA = {
    "visibility": "public",
    "organization_id": "",
    "security_version": 1,
    "source_kind": "curated",
    "document_id": "curated_dataset",
}


def curated_metadata(item) -> dict:
    meta = sanitize_metadata(item.get("metadata", {}))
    kind = "synthetic" if meta.get("source_file") == "inferxe_5000_customer_queries.json" else "curated"
    return {**meta, **CURATED_SECURITY_METADATA, "source_kind": kind}


def secure_existing_curated_vectors(collection, chunks) -> int:
    """Tag the curated chunks already in the persistent collection as public, without re-embedding.

    Only ids from the curated chunks file are touched. Legacy uploaded vectors (doc_*_chunk_*) stay untagged and
    therefore excluded from retrieval until an admin re-uploads them. Returns the number of vectors tagged."""
    by_id = {item["id"]: item for item in chunks}
    ids = list(by_id)
    tagged = 0
    for i in range(0, len(ids), 100):
        batch = ids[i:i + 100]
        present = collection.get(ids=batch, include=[]).get("ids", [])
        if present:
            collection.update(ids=present, metadatas=[curated_metadata(by_id[x]) for x in present])
            tagged += len(present)
    return tagged


def index_all_chunks(force: bool = False, allow_legacy: bool = False):
    if os.path.abspath(CHUNKS_FILE) == os.path.abspath(LEGACY_CHUNKS_FILE) and not allow_legacy:
        raise LegacyIndexingDisabledError(
            f"Refusing to index the legacy chunks file ({LEGACY_CHUNKS_FILE}). It holds unverified data; pass "
            "allow_legacy=True (CLI: --legacy) only if you really mean to rebuild the v1 collection from it."
        )
    provider_name, model_name = active_embedding_config()
    print("=" * 80)
    print("INFERXE RAG VECTOR INDEXING PIPELINE")
    print("=" * 80)
    print(f"Embedding Provider:{provider_name}")
    print(f"Embedding Model:   {model_name}")
    print("Vector Database:   ChromaDB (Persistent)")
    print(f"Persist Directory: {CHROMA_PERSIST_DIR}")
    print(f"Collection Name:   {COLLECTION_NAME}\n")

    if not os.path.exists(CHUNKS_FILE):
        print(f"Error: Chunks file not found at '{CHUNKS_FILE}'. Run 'database/scripts/ingest_dataset.py' first.")
        sys.exit(1)

    with open(CHUNKS_FILE, "r", encoding="utf-8") as f:
        chunks = json.load(f)

    total_chunks = len(chunks)
    print(f"Loaded {total_chunks} cleaned knowledge chunks.")

    current_hash = get_file_sha256(CHUNKS_FILE)

    # Check manifest
    if not force and os.path.exists(MANIFEST_FILE):
        try:
            with open(MANIFEST_FILE, "r", encoding="utf-8") as mf:
                manifest = json.load(mf)
            if (
                manifest.get("file_hash") == current_hash
                and manifest.get("embedding_provider") == provider_name
                and manifest.get("embedding_model") == model_name
                and manifest.get("indexed_chunks", 0) == total_chunks
            ):
                print(f"Index is already up to date with dataset version (SHA256: {current_hash[:12]}...).")
                print("Use '--force' or pass force=True to reindex.")
                return manifest
        except Exception:
            pass

    # Verify active embedding backend availability
    print(f"Verifying embedding provider '{provider_name}' (model: '{model_name}')...")
    test_vec = get_embedding("Inferxe GPU and LLM Portal indexing verification")
    if not test_vec:
        print(f"Fatal: Embedding provider '{provider_name}' ({model_name}) is not responding.")
        print("Set RAG_EMBEDDING_PROVIDER=local_hash for offline zero-dependency indexing, or ensure Ollama/NVIDIA is configured.")
        sys.exit(1)
    emb_dim = len(test_vec)
    print(f"Embedding service active! Provider={provider_name}, Model={model_name}, Dim={emb_dim}")

    # Initialize ChromaDB
    import chromadb
    client = chromadb.PersistentClient(path=CHROMA_PERSIST_DIR)

    # Safe reindexing: replace only the curated chunks (by their ids). The collection is never deleted, so
    # documents uploaded through the API (doc_* ids, tenant-tagged) survive a reindex unless dimension changed
    # with zero uploaded documents present.
    collection = client.get_or_create_collection(
        name=COLLECTION_NAME,
        metadata={"hnsw:space": "cosine"}
    )
    existing_ids = collection.get(include=[]).get("ids", [])
    has_uploaded_docs = any(not x.startswith("chunk_") for x in existing_ids)
    if existing_ids and not has_uploaded_docs:
        peek = collection.get(ids=existing_ids[:1], include=["embeddings"])
        embs = peek.get("embeddings")
        if embs is not None and len(embs) > 0 and len(embs[0]) != emb_dim:
            client.delete_collection(name=COLLECTION_NAME)
            collection = client.get_or_create_collection(
                name=COLLECTION_NAME,
                metadata={"hnsw:space": "cosine"}
            )
            print(f"Recreated collection due to embedding dimension change ({len(embs[0])} -> {emb_dim}).")

    curated_ids = [item["id"] for item in chunks]
    for i in range(0, len(curated_ids), 500):
        collection.delete(ids=curated_ids[i:i + 500])

    # Curated vectors from an older chunks file (ids changed) would linger untagged and stale: remove `chunk_*` ids
    # that are no longer curated. Uploaded documents use `doc_*` ids and are never touched.
    current_ids = set(curated_ids)
    stale_ids = [x for x in collection.get(include=[]).get("ids", []) if x.startswith("chunk_") and x not in current_ids]
    for i in range(0, len(stale_ids), 500):
        collection.delete(ids=stale_ids[i:i + 500])
    if stale_ids:
        print(f"Removed {len(stale_ids)} stale curated vectors from an earlier dataset version.")

    print(f"\nGenerating embeddings and storing {total_chunks} chunks...")
    batch_size = 100 if provider_name == "local_hash" else 25
    start_time = time.time()
    successful_count = 0

    for i in range(0, total_chunks, batch_size):
        batch = chunks[i : i + batch_size]
        raw_texts = [item["content"] for item in batch]
        embs = compute_embeddings_batch(raw_texts, timeout=30)

        batch_ids = []
        batch_texts = []
        batch_metas = []
        batch_embs = []

        for item, emb in zip(batch, embs):
            if emb:
                batch_ids.append(item["id"])
                batch_texts.append(item["content"])
                batch_metas.append(curated_metadata(item))
                batch_embs.append(emb)
            else:
                print(f"Warning: Failed to embed chunk {item['id']}")

        if batch_ids:
            collection.add(
                ids=batch_ids,
                documents=batch_texts,
                metadatas=batch_metas,
                embeddings=batch_embs
            )
            successful_count += len(batch_ids)

        progress = min(100.0, (i + len(batch)) / total_chunks * 100.0)
        elapsed = time.time() - start_time
        if progress >= 100.0 or (i // batch_size) % 10 == 0:
            print(f"  [{progress:5.1f}%] Indexed {successful_count}/{total_chunks} chunks (Elapsed: {elapsed:.1f}s)")

    # Verification
    final_count = successful_count  # curated chunks only; the collection may also hold uploaded documents
    print(f"\nVerification: curated chunks indexed = {final_count} (collection total {collection.count()})")
    if final_count != total_chunks:
        print(f"Warning: Indexed {final_count} items, expected {total_chunks}.")
    else:
        print("Document count strictly matches expected dataset size!")

    # Write Manifest
    os.makedirs(os.path.dirname(MANIFEST_FILE), exist_ok=True)
    manifest_data = {
        "indexed_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "collection_name": COLLECTION_NAME,
        "embedding_provider": provider_name,
        "embedding_model": model_name,
        "embedding_dimension": emb_dim,
        "source_chunks_file": CHUNKS_FILE,
        "file_hash": current_hash,
        "indexed_chunks": final_count,
        "status": "success"
    }

    with open(MANIFEST_FILE, "w", encoding="utf-8") as f:
        json.dump(manifest_data, f, indent=2)
    print(f"Saved manifest to: {MANIFEST_FILE}")

    # Test Search Query
    print("\nRunning smoke query test: 'NVIDIA L4 specifications and VRAM'")
    query_emb = get_embedding("NVIDIA L4 specifications and VRAM")
    results = collection.query(
        query_embeddings=[query_emb],
        n_results=2
    )
    print("Smoke Test Results:")
    for idx, (doc, dist) in enumerate(zip(results["documents"][0], results["distances"][0])):
        print(f"  Result #{idx+1} [Cosine Distance: {dist:.4f}]:\n    {doc[:120]}...\n")

    print("=" * 80)
    print("RAG KNOWLEDGE INDEXING COMPLETED SUCCESSFULLY!")
    print("=" * 80)
    return manifest_data


if __name__ == "__main__":
    if "--secure-existing" in sys.argv:
        import chromadb
        with open(CHUNKS_FILE, "r", encoding="utf-8") as f:
            _chunks = json.load(f)
        _collection = chromadb.PersistentClient(path=CHROMA_PERSIST_DIR).get_or_create_collection(
            name=COLLECTION_NAME, metadata={"hnsw:space": "cosine"})
        print(f"Tagged {secure_existing_curated_vectors(_collection, _chunks)} curated vectors as public.")
    else:
        if "--provider" in sys.argv:
            idx = sys.argv.index("--provider")
            if idx + 1 < len(sys.argv):
                os.environ["RAG_EMBEDDING_PROVIDER"] = sys.argv[idx + 1]
        force_flag = "--force" in sys.argv
        try:
            index_all_chunks(force=force_flag, allow_legacy="--legacy" in sys.argv)
        except LegacyIndexingDisabledError as err:
            print(f"[REFUSED] {err}")
            sys.exit(1)

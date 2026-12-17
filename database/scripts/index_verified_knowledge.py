"""
index_verified_knowledge.py
===========================
Creates the inferxe_knowledge_base_v2 Chroma collection from the verified knowledge base
(database/datasets/knowledge/verified/verified_knowledge_chunks.json).

- Separate persist directory (database/chroma_db_v2): Chroma keeps every collection of a directory in one
  chroma.sqlite3, so writing v2 next to v1 would modify v1's database file. The v1 directory and collection name
  are refused outright.
- Documents are embedded with nomic-embed-text using the "search_document: " task prefix; queries against this
  collection must use "search_query: ".
- The knowledge base is validated first, and every chunk is embedded before Chroma is touched, so a failure never
  leaves a partial collection.
- Vectors carry the security metadata backend/rag/server.py retrieval_filter() requires (public, security_version 1).

The chatbot does not read this collection until it is switched over explicitly (Phase 2).

Usage: python database/scripts/index_verified_knowledge.py [--replace]   (--replace rebuilds v2 only)
"""

import hashlib
import json
import os
import sys
import time
import urllib.request
from typing import Any, Callable, Dict, List, Optional

SCRIPTS_DIR = os.path.dirname(os.path.abspath(__file__))
if SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, SCRIPTS_DIR)

from validate_knowledge import REPO_ROOT, DEFAULT_KB_PATH, validate_entries  # noqa: E402

V1_PERSIST_DIR = os.path.join(REPO_ROOT, "database", "chroma_db")
V1_COLLECTION = "inferxe_knowledge_base"
V2_PERSIST_DIR = os.environ.get("CHROMA_V2_PERSIST_DIR", os.path.join(REPO_ROOT, "database", "chroma_db_v2"))
V2_COLLECTION = "inferxe_knowledge_base_v2"
RELEASES_DIR = os.environ.get("CHROMA_RELEASES_DIR", os.path.join(REPO_ROOT, "database", "chroma_db_releases"))
ACTIVE_RELEASE_CONFIG_PATH = os.path.join(REPO_ROOT, "database", "config", "active_kb_release.json")
KNOWLEDGE_SOURCES_PATH = os.path.join(REPO_ROOT, "database", "config", "knowledge_sources.json")
CHUNKS_PATH = os.path.join(os.path.dirname(DEFAULT_KB_PATH), "verified_knowledge_chunks.json")
MANIFEST_PATH = os.path.join(REPO_ROOT, "database", "config", "index_manifest_v2.json")

EMBEDDING_MODEL = "nomic-embed-text"
EXPECTED_EMBEDDING_DIMENSION = 768
DOCUMENT_PREFIX = "search_document: "
QUERY_PREFIX = "search_query: "
OLLAMA_BASE_URL = os.environ.get("OLLAMA_BASE_URL", "http://127.0.0.1:11434")

# Same tags backend/rag/server.py retrieval_filter() requires; the verified KB is public, curated knowledge.
SECURITY_METADATA = {
    "visibility": "public",
    "organization_id": "",
    "security_version": 1,
    "source_kind": "verified",
    "document_id": "verified_kb",
}


class V2IndexError(Exception):
    """The v2 collection was not created (guard, validation or embedding failure)."""


def embed(text: str, timeout: float = 30.0) -> List[float]:
    req = urllib.request.Request(
        f"{OLLAMA_BASE_URL}/api/embeddings",
        data=json.dumps({"model": EMBEDDING_MODEL, "prompt": text}).encode("utf-8"),
        headers={"Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        vector = json.loads(resp.read().decode("utf-8")).get("embedding")
    if not vector:
        raise V2IndexError("Ollama returned an empty embedding.")
    return vector


def _sha256(path: str) -> str:
    with open(path, "rb") as f:
        return hashlib.sha256(f.read()).hexdigest()


def _load(path: str) -> Any:
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def vector_metadata(chunk: Dict[str, Any]) -> Dict[str, Any]:
    return {**chunk["metadata"], **SECURITY_METADATA}


def _rel_or_abs(path: str) -> str:
    abs_path = os.path.abspath(path)
    abs_root = os.path.abspath(REPO_ROOT)
    if abs_path == abs_root or abs_path.startswith(abs_root + os.sep):
        return os.path.relpath(abs_path, abs_root).replace(os.sep, "/")
    return abs_path.replace(os.sep, "/")


def _current_kb_version(sources_path: str = KNOWLEDGE_SOURCES_PATH) -> str:
    if os.path.isfile(sources_path):
        data = _load(sources_path)
        return str(data.get("kb_version") or data.get("version") or "1")
    return "1"


def default_release_id(chunks_path: str = CHUNKS_PATH, kb_version: Optional[str] = None) -> str:
    version = kb_version or _current_kb_version()
    short_hash = _sha256(chunks_path)[:8]
    stamp = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())
    return f"kb-{version}-{stamp}-{short_hash}"


def build_v2(
    chunks_path: str = CHUNKS_PATH,
    kb_path: str = DEFAULT_KB_PATH,
    persist_dir: str = V2_PERSIST_DIR,
    collection_name: str = V2_COLLECTION,
    replace: bool = False,
    embed_fn: Callable[[str], List[float]] = embed,
    manifest_path: Optional[str] = MANIFEST_PATH,
    release_id: Optional[str] = None,
    kb_version: Optional[str] = None,
    immutable: bool = False,
    active_config_path: str = ACTIVE_RELEASE_CONFIG_PATH,
) -> Dict[str, Any]:
    if os.path.abspath(persist_dir) == os.path.abspath(V1_PERSIST_DIR):
        raise V2IndexError(f"Refusing to write into the v1 persist directory ({V1_PERSIST_DIR}).")
    if collection_name == V1_COLLECTION:
        raise V2IndexError(f"Refusing to use the v1 collection name ({V1_COLLECTION}).")
    if immutable and os.path.exists(persist_dir):
        raise V2IndexError(f"Immutable release directory already exists: {persist_dir}")
    if os.path.isfile(active_config_path):
        try:
            active_cfg = _load(active_config_path)
            active_dir = active_cfg.get("active_persist_dir")
            if active_dir:
                resolved_active = active_dir if os.path.isabs(active_dir) else os.path.join(REPO_ROOT, active_dir)
                if active_cfg.get("active_release_id") and os.path.abspath(persist_dir) == os.path.abspath(resolved_active):
                    raise V2IndexError(f"Refusing to overwrite active release directory ({persist_dir}).")
        except (OSError, ValueError):
            pass

    entries, chunks = _load(kb_path), _load(chunks_path)
    validation = validate_entries(entries)
    if validation["errors"]:
        raise V2IndexError(f"Knowledge base failed validation ({len(validation['errors'])} errors): {validation['errors'][0]}")
    if sorted(f"vkb_{e['id']}" for e in entries) != sorted(c["id"] for c in chunks):
        raise V2IndexError("Chunks file does not match the knowledge base; rebuild with verified_knowledge.py first.")

    # Embed everything before touching Chroma: a failure here creates nothing.
    started = time.time()
    try:
        embeddings = [embed_fn(DOCUMENT_PREFIX + c["content"]) for c in chunks]
    except Exception as err:
        raise V2IndexError(f"Embedding failed; no collection was created: {err}") from err
    dims = {len(v) for v in embeddings}
    if len(dims) != 1:
        raise V2IndexError(f"Inconsistent embedding dimensions: {sorted(dims)}")
    dimension = dims.pop()

    kb_sha256 = _sha256(kb_path)
    chunks_sha256 = _sha256(chunks_path)
    resolved_kb_version = kb_version or _current_kb_version()

    import chromadb
    os.makedirs(persist_dir, exist_ok=True)
    client = chromadb.PersistentClient(path=persist_dir)
    if collection_name in [c.name for c in client.list_collections()]:
        if immutable or not replace:
            raise V2IndexError(f"Collection {collection_name} already exists in {persist_dir}; pass --replace to rebuild it.")
        client.delete_collection(collection_name)  # v2 only: the guards above exclude v1's directory and name
    col_metadata: Dict[str, Any] = {
        "hnsw:space": "cosine",
        "embedding_model": EMBEDDING_MODEL,
        "embedding_dimension": dimension,
        "document_prefix": DOCUMENT_PREFIX,
        "query_prefix": QUERY_PREFIX,
        "kb_sha256": kb_sha256,
        "chunks_sha256": chunks_sha256,
        "kb_version": resolved_kb_version,
    }
    if release_id:
        col_metadata["release_id"] = release_id
    collection = client.create_collection(name=collection_name, metadata=col_metadata)
    collection.add(
        ids=[c["id"] for c in chunks],
        documents=[c["content"] for c in chunks],  # stored without the prefix: this is what the LLM reads
        metadatas=[vector_metadata(c) for c in chunks],
        embeddings=embeddings,
    )

    manifest = {
        "schema_version": 1,
        "release_id": release_id,
        "kb_version": resolved_kb_version,
        "indexed_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "collection_name": collection_name,
        "persist_dir": _rel_or_abs(persist_dir),
        "embedding_model": EMBEDDING_MODEL,
        "document_prefix": DOCUMENT_PREFIX,
        "query_prefix": QUERY_PREFIX,
        "embedding_dimension": dimension,
        "distance": "cosine",
        "source_kb": _rel_or_abs(kb_path),
        "source_chunks": _rel_or_abs(chunks_path),
        "kb_sha256": kb_sha256,
        "chunks_sha256": chunks_sha256,
        "indexed_chunks": collection.count(),
        "embedding_seconds": round(time.time() - started, 1),
        "status": "candidate" if release_id else "success",
        "validation": {"validated": False, "passed": False, "failures": [], "verified_at": None},
    }
    if manifest_path:
        os.makedirs(os.path.dirname(os.path.abspath(manifest_path)), exist_ok=True)
        with open(manifest_path, "w", encoding="utf-8") as f:
            json.dump(manifest, f, indent=2)
            f.write("\n")
    return manifest


def build_release(
    release_id: Optional[str] = None,
    releases_dir: str = RELEASES_DIR,
    chunks_path: str = CHUNKS_PATH,
    kb_path: str = DEFAULT_KB_PATH,
    collection_name: str = V2_COLLECTION,
    embed_fn: Callable[[str], List[float]] = embed,
    kb_version: Optional[str] = None,
    active_config_path: str = ACTIVE_RELEASE_CONFIG_PATH,
) -> Dict[str, Any]:
    """Build a new immutable candidate Chroma release directory and write its release_manifest.json."""
    resolved_kb_version = kb_version or _current_kb_version()
    rid = (release_id or default_release_id(chunks_path=chunks_path, kb_version=resolved_kb_version)).strip()
    if not rid or "/" in rid or "\\" in rid or ".." in rid:
        raise V2IndexError(f"Invalid release_id: {release_id!r}")
    persist_dir = os.path.join(releases_dir, rid)
    manifest_path = os.path.join(persist_dir, "release_manifest.json")
    return build_v2(
        chunks_path=chunks_path,
        kb_path=kb_path,
        persist_dir=persist_dir,
        collection_name=collection_name,
        replace=False,
        embed_fn=embed_fn,
        manifest_path=manifest_path,
        release_id=rid,
        kb_version=resolved_kb_version,
        immutable=True,
        active_config_path=active_config_path,
    )


def main(argv: List[str]) -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    try:
        manifest = build_v2(replace="--replace" in argv)
    except V2IndexError as err:
        print(f"[FAIL] {err}")
        return 1
    print(f"[OK] {manifest['indexed_chunks']} vectors ({manifest['embedding_dimension']}-dim) in "
          f"{manifest['collection_name']} at {manifest['persist_dir']} ({manifest['embedding_seconds']} s)")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

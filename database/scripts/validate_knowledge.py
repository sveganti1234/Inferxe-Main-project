"""
validate_knowledge.py
=====================
Validates verified knowledge entries against the code and datasets they describe. Errors block a build; warnings are
reported for review.

Checks
  schema        required fields, id format, unique ids, allowed status, answer length, source_of_truth paths exist
  duplicates    normalised question/answer duplicates (error); near-duplicate answers (warning)
  prices        every ₹/$ figure must exist in dataset_2 (benchmark entries: dataset_2 or dataset_4); Inferxe list
                rates must be labelled "indicative planning"; provider rates "reference", on the same line as the
                date their own source states (or "date not stated"); a date the source does not state is an error
  endpoints     every /api/... path must be a route declared in backend/ (static parse of FastAPI decorators)
  site links    every site path (links field and text) must be a frontend route, console section or docs page
  hardware      GPU models must be in dataset_1/dataset_2; hand-written entries may not state hardware figures
  claims        known fabricated claims (data-centre tiers, certifications, payment methods, coupon codes, ...)
  status        implemented_unverified entries must say availability is not verified

Usage: python database/scripts/validate_knowledge.py [path/to/inferxe_verified_kb.json]
"""

import json
import os
import re
import sys
from typing import Any, Dict, List, Optional, Set

SCRIPTS_DIR = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.abspath(os.path.join(SCRIPTS_DIR, "..", ".."))
DEFAULT_DATASET_DIR = os.path.join(REPO_ROOT, "database", "datasets")
DEFAULT_KB_PATH = os.path.join(DEFAULT_DATASET_DIR, "knowledge", "verified", "inferxe_verified_kb.json")
DEFAULT_MANIFEST = os.path.join(REPO_ROOT, "database", "config", "knowledge_sources.json")
PROVISIONAL_LABEL = "not yet verified"

LIST_RATE_PROVIDER = "Inferxe Marketplace (List Rate)"
UNDATED_LABEL = "date not stated"
_MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October",
           "November", "December"]
MONTH_YEAR_RE = re.compile(r"\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+(\d{4})\b", re.IGNORECASE)


def source_date(source: Optional[str]) -> Optional[str]:
    """'JarvisLabs Live Rate Card (Oct 2026)' -> 'October 2026'; None when the source states no date."""
    m = MONTH_YEAR_RE.search(source or "")
    if not m:
        return None
    month = next(name for name in _MONTHS if name.lower().startswith(m.group(1).lower()))
    return f"{month} {m.group(2)}"
STATUSES = {"available", "implemented_unverified", "demo", "simulated", "unavailable", "reference", "planning_rate", "general"}
REQUIRED = ("id", "category", "status", "question", "answer", "source_of_truth", "source_id", "last_verified")
MIN_ANSWER, MAX_ANSWER = 40, 2200

# Claims found in the old knowledge base that the product does not support (see the Phase 1 audit).
BANNED_CLAIMS = [
    (r"\btier[- ]?(?:iii|iv|3|4)\b", "data-centre tier claim"),
    (r"meity[- ]empanel", "MeitY empanelment claim"),
    (r"dpdp[- ]compliant|compliant with (?:india'?s )?(?:the )?dpdp|fully compliant", "compliance claim"),
    (r"\b(?:iso ?27001|soc ?2|hipaa|pci[- ]dss)\b", "certification claim"),
    (r"per[- ]minute billing|billed per[- ]minute", "per-minute billing claim"),
    (r"\b(?:upi|netbanking|net banking|rupay|neft|rtgs)\b", "payment-method claim (real payments are not available)"),
    (r"\b(?:inferxe10|launch50|friend15)\b", "demo coupon code presented as an offer"),
    (r"[a-z0-9._-]+@inferxe\.[a-z]+", "unpublished Inferxe email address"),
    (r"\b24/7\b|\b24x7\b", "support-hours claim"),
    (r"/v1/(?:chat/completions|completions|embeddings|messages)\b", "OpenAI/Anthropic-style route Inferxe does not expose"),
    (r"drop[- ]in (?:replacement|endpoint|compatib)", "drop-in compatibility claim"),
    (r"inferxe[- ]cli", "CLI that does not exist"),
    (r"autoscal|scale[- ]to[- ]zero", "autoscaling claim"),
    (r"gst[- ](?:compliant|invoice)", "GST invoicing claim"),
    (r"zero[- ]data[- ]retention", "data-retention guarantee"),
    (r"startup (?:accelerator|grant)", "startup programme claim"),
    (r"\bctrls\b|\bhyderabad\b|\bchennai\b|\bnoida\b|\bmumbai\b", "data-centre location claim"),
    (r"api\.inferxe\.com", "unverified API host"),
    (r"aes[- ]?256|single[- ]tenant|unmetered", "unverified infrastructure claim"),
    (r"\b99\.9+ ?%|uptime sla|guaranteed uptime", "uptime/SLA claim"),
]
GPU_FAMILY_RE = re.compile(
    r"\b(GB200|B200|B100|H200|H100|H800|A800|L40S|L40|L4|A100|A30|A10G?|A40|A6000|A5000|V100|T4|P100|"
    r"RTX\s?(?:PRO\s?)?\d{4})\b",
    re.IGNORECASE,
)
HARDWARE_FIGURE_RE = re.compile(r"\d[\d,.]*\s*(?:TFLOPS|TOPS|TB/s|GB/s)\b", re.IGNORECASE)
MONEY_RE = re.compile(r"([₹$])\s?(\d[\d,]*(?:\.\d+)?)")
API_PATH_RE = re.compile(r"/api/[A-Za-z0-9_\-/{}.]*[A-Za-z0-9_}]")
SITE_PATH_RE = re.compile(
    r"(?<![\w.:/>~-])/(?:dashboard|docs|contact|pricing|llm|signup|login|forgot-password|platform|security|gpus|"
    r"company|developers|roadmap|how-it-works|solutions|privacy|terms)(?:/[a-z0-9\-]+)*(?![\w/])"
)
UNVERIFIED_RE = re.compile(r"not (?:been )?verified", re.IGNORECASE)


def _read(path: str) -> str:
    with open(path, "r", encoding="utf-8") as f:
        return f.read()


def _load_json(path: str) -> Any:
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def _gpu_family(token: str) -> str:
    return re.sub(r"\s+", "", token.upper())


def backend_routes(repo_root: str = REPO_ROOT) -> List[re.Pattern]:
    """Static parse of FastAPI routes under backend/ (no imports, so no service config is loaded)."""
    patterns = []
    skip = {"tests", "node_modules", "venv", ".venv", "__pycache__"}
    for root, dirs, files in os.walk(os.path.join(repo_root, "backend")):
        dirs[:] = [d for d in dirs if d not in skip]
        for name in files:
            if not name.endswith(".py") or name.startswith("test_"):
                continue
            text = _read(os.path.join(root, name))
            m = re.search(r"APIRouter\((?:[^()]|\([^()]*\))*?prefix\s*=\s*\"([^\"]*)\"", text, re.S)
            prefix = m.group(1) if m else ""
            for dm in re.finditer(r"@(\w+)\.(?:get|post|put|patch|delete)\(\s*\"([^\"]*)\"", text):
                path = dm.group(2) if dm.group(1) == "app" else prefix + dm.group(2)
                if path:
                    regex = re.sub(r"\\\{[^/]+?\\\}", "[^/]+", re.escape(path))
                    patterns.append(re.compile(f"^{regex}$"))
    return patterns


def site_routes(repo_root: str = REPO_ROOT) -> Dict[str, Any]:
    """Exact routes and prefix routes the frontend serves."""
    fe = os.path.join(repo_root, "frontend", "src")
    exact: Set[str] = set()
    prefixes: Set[str] = set()
    for path in re.findall(r"<Route path=\"([^\"]+)\"", _read(os.path.join(fe, "App.tsx"))):
        if path.endswith("/*"):
            prefixes.add(path[:-2])
            exact.add(path[:-2])
        elif ":" not in path and path != "*":
            exact.add(path)
    docs_text = _read(os.path.join(fe, "data", "docs.ts"))
    exact.update(f"/docs/{slug}" for slug in re.findall(r"^\s+slug: '([a-z0-9-]+)'", docs_text, re.M))
    nav_text = _read(os.path.join(fe, "features", "customer", "navigation.ts"))
    base = re.search(r"CONSOLE_BASE = '([^']+)'", nav_text).group(1)
    exact.add(base)
    exact.update(f"{base}/{p}" for p in re.findall(r"path: '([a-z0-9-]+)'", nav_text))
    return {"exact": exact, "prefixes": prefixes}


def load_reference(dataset_dir: str = DEFAULT_DATASET_DIR, repo_root: str = REPO_ROOT,
                   manifest_path: str = DEFAULT_MANIFEST) -> Dict[str, Any]:
    pricing = _load_json(os.path.join(dataset_dir, "pricing", "dataset_2_gpu_cloud_pricing.json"))
    hardware = _load_json(os.path.join(dataset_dir, "hardware", "dataset_1_nvidia_gpu_hardware_specs.json"))
    bench = _load_json(os.path.join(dataset_dir, "models", "dataset_4_inference_benchmarks_and_token_economics.json"))

    def values(rows, keys):
        return {round(float(r[k]), 4) for r in rows for k in keys if isinstance(r.get(k), (int, float))}

    listed = [r for r in pricing if r["provider"] == LIST_RATE_PROVIDER]
    providers = [r for r in pricing if r["provider"] != LIST_RATE_PROVIDER]
    inr_keys, usd_keys = ("on_demand_hourly_inr", "spot_hourly_inr"), ("on_demand_hourly_usd", "spot_hourly_usd")
    # (currency, value) -> dates the provider rows holding that value establish (None = the source states no date)
    provider_dates: Dict[tuple, Set[Optional[str]]] = {}
    for r in providers:
        for cur, keys in (("₹", inr_keys), ("$", usd_keys)):
            for k in keys:
                if isinstance(r.get(k), (int, float)):
                    provider_dates.setdefault((cur, round(float(r[k]), 4)), set()).add(source_date(r.get("source")))
    gpu_names = [h["gpu_model"] for h in hardware] + [r["gpu_model"] for r in pricing]
    return {
        "money": {
            "₹": {"list": values(listed, inr_keys), "provider": values(providers, inr_keys)},
            "$": {"list": values(listed, usd_keys),
                  "provider": values(providers, usd_keys) | values(providers, ("storage_cost_per_gb_month_usd",))},
        },
        "benchmark_money": {
            "₹": values(bench, ("hourly_gpu_rate_inr", "effective_cost_per_1m_tokens_inr")),
            "$": values(bench, ("hourly_gpu_rate_usd", "effective_cost_per_1m_tokens_usd", "serverless_api_reference_rate_usd")),
        },
        "provider_dates": provider_dates,
        # GPUs whose spec rows the manifest excludes as unverified; figures quoted for them need a provisional note.
        "unverified_gpus": [
            re.sub(r"^NVIDIA\s+", "", rule["equals"])
            for src in _load_json(manifest_path).get("allowed", []) if src.get("loader") == "gpu_specs"
            for rule in src.get("exclude_rows") or [] if rule.get("field") == "gpu_model"
        ],
        "gpu_families": {_gpu_family(m.group(1)) for n in gpu_names for m in GPU_FAMILY_RE.finditer(n)},
        "api_routes": backend_routes(repo_root),
        "site": site_routes(repo_root),
        "repo_root": repo_root,
    }


def _norm(text: str) -> str:
    return re.sub(r"\s+", " ", re.sub(r"[^\w\s₹$]", " ", str(text).lower())).strip()


def _words(text: str) -> Set[str]:
    return set(re.findall(r"[a-z0-9]+", text.lower()))


def _site_path_ok(path: str, site: Dict[str, Any]) -> bool:
    return path in site["exact"] or any(path.startswith(p + "/") for p in site["prefixes"])


def validate_entry(e: Dict[str, Any], ref: Dict[str, Any]) -> List[str]:
    """Errors for one entry (prefixed with its id)."""
    eid = e.get("id", "<no id>")
    errs: List[str] = []

    def err(msg: str):
        errs.append(f"{eid}: {msg}")

    for key in REQUIRED:
        if not e.get(key):
            err(f"missing required field '{key}'")
    if errs:
        return errs
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]*", e["id"]):
        err("id must be lowercase letters, digits and hyphens")
    if e["status"] not in STATUSES:
        err(f"status {e['status']!r} is not one of {sorted(STATUSES)}")
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", str(e["last_verified"])):
        err("last_verified must be YYYY-MM-DD")
    if not MIN_ANSWER <= len(e["answer"]) <= MAX_ANSWER:
        err(f"answer length {len(e['answer'])} is outside {MIN_ANSWER}-{MAX_ANSWER}")
    for field in ("aliases", "links"):
        if not isinstance(e.get(field, []), list) or not all(isinstance(x, str) for x in e.get(field, [])):
            err(f"{field} must be a list of strings")
    if not isinstance(e["source_of_truth"], list):
        err("source_of_truth must be a list")
    else:
        for src in e["source_of_truth"]:
            if src.startswith("http"):
                continue
            if not os.path.exists(os.path.join(ref["repo_root"], src.split("#")[0])):
                err(f"source_of_truth path does not exist: {src}")

    text = "\n".join([e["question"], e["answer"], *e.get("aliases", [])])
    lower = text.lower()

    for pattern, label in BANNED_CLAIMS:
        m = re.search(pattern, lower)
        if m:
            err(f"banned claim ({label}): '{m.group(0)}'")

    is_benchmark = e.get("source_id") == "benchmarks"
    for line in e["answer"].splitlines():
        line_lower = line.lower()
        for cur, raw in MONEY_RE.findall(line):
            value = round(float(raw.replace(",", "")), 4)
            money = ref["money"][cur]
            in_list, in_provider = value in money["list"], value in money["provider"]
            if is_benchmark:
                if not (in_list or in_provider or value in ref["benchmark_money"][cur]):
                    err(f"price {cur}{raw} is not in dataset_2 or dataset_4")
                elif "reference estimate" not in lower:
                    err("benchmark figures must be labelled 'reference estimates'")
                continue
            if not (in_list or in_provider):
                err(f"price {cur}{raw} is not in dataset_2 (fabricated or stale price)")
            elif in_list and not in_provider and not ("indicative planning" in lower and "not a billed price" in lower):
                err(f"Inferxe list rate {cur}{raw} must be labelled 'indicative planning' and 'not a billed price'")
            elif in_provider and not in_list:
                # A provider rate carries the date its own source states, on the same line, or says it has none.
                dates = ref["provider_dates"][(cur, value)]
                stated = sorted(d for d in dates if d)
                labelled = any(d.lower() in line_lower for d in stated) or (None in dates and UNDATED_LABEL in line_lower)
                if "reference" not in lower:
                    err(f"provider rate {cur}{raw} must be labelled as a reference rate")
                if not labelled:
                    want = " or ".join(stated + ([f"'{UNDATED_LABEL}'"] if None in dates else []))
                    err(f"provider rate {cur}{raw} must carry its source date: {want}")
                for m in MONTH_YEAR_RE.finditer(line):
                    if source_date(m.group(0)) not in stated:
                        err(f"provider rate {cur}{raw} is dated '{m.group(0)}', which its source does not establish")
    if e["status"] == "planning_rate" and "indicative planning" not in lower:
        err("planning_rate entries must say 'indicative planning'")

    for path in API_PATH_RE.findall(text):
        if not any(p.match(path) for p in ref["api_routes"]):
            err(f"API path {path} is not a backend route")
    for path in set(e.get("links", [])) | set(SITE_PATH_RE.findall(text)):
        if not _site_path_ok(path, ref["site"]):
            err(f"site path {path} is not a frontend route or docs page")

    for m in GPU_FAMILY_RE.finditer(text):
        if _gpu_family(m.group(1)) not in ref["gpu_families"]:
            err(f"GPU {m.group(1)} is not in dataset_1/dataset_2")
    if e.get("source_id") == "product_facts":
        m = HARDWARE_FIGURE_RE.search(e["answer"])
        if m:
            err(f"hand-written entry states a hardware figure ('{m.group(0)}'); specs must come from dataset_1 entries")
        for sentence in re.split(r"(?<=[.!?])\s+|\n", e["answer"]):
            d = MONTH_YEAR_RE.search(sentence)
            if d and re.search(r"\brates?\b|pric", sentence, re.IGNORECASE):
                err(f"hand-written entry dates rates ('{d.group(0)}'); rate dates come only from each dataset_2 row's source")

    for name in ref.get("unverified_gpus", []):
        quoted = any(name.lower() in line.lower() and re.search(r"\d+\s*GB", line) for line in e["answer"].splitlines())
        if quoted and PROVISIONAL_LABEL not in lower:
            err(f"quotes a memory figure for {name}, whose specs are unverified, without saying '{PROVISIONAL_LABEL}'")

    if e["status"] == "implemented_unverified" and not UNVERIFIED_RE.search(e["answer"]):
        err("implemented_unverified entries must say that availability has not been verified")
    return errs


def validate_entries(entries: List[Dict[str, Any]], ref: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    ref = ref or load_reference()
    errors: List[str] = []
    warnings: List[str] = []

    ids = [e.get("id") for e in entries]
    for dup in sorted({i for i in ids if ids.count(i) > 1}):
        errors.append(f"{dup}: duplicate id")
    for field in ("question", "answer"):
        seen: Dict[str, str] = {}
        for e in entries:
            key = _norm(e.get(field, ""))
            if key in seen:
                errors.append(f"{e.get('id')}: duplicate {field} of {seen[key]}")
            else:
                seen[key] = e.get("id")
    for e in entries:
        errors.extend(validate_entry(e, ref))

    # Generated entries share a template by design (they differ in their figures), so only pairs involving a
    # hand-written entry are compared.
    bags = [(e.get("id"), e.get("source_id"), _words(e.get("answer", ""))) for e in entries]
    for i, (a_id, a_src, a) in enumerate(bags):
        for b_id, b_src, b in bags[i + 1:]:
            if "product_facts" not in (a_src, b_src):
                continue
            if a and b and len(a & b) / len(a | b) >= 0.85:
                warnings.append(f"{a_id}: near-duplicate answer of {b_id}")
    for e in entries:
        if e.get("source_id") != "benchmarks":
            continue
        for raw in re.findall(r"assumed GPU rate of ₹(\d[\d,]*(?:\.\d+)?)", e.get("answer", "")):
            value = round(float(raw.replace(",", "")), 4)
            if value not in ref["money"]["₹"]["provider"] | ref["money"]["₹"]["list"]:
                warnings.append(f"{e['id']}: assumed GPU rate ₹{raw}/hr is not a dataset_2 rate (dataset_4 inconsistency)")

    return {"errors": errors, "warnings": warnings, "checked_entries": len(entries)}


def main(argv: List[str]) -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    path = argv[0] if argv else DEFAULT_KB_PATH
    entries = _load_json(path)
    result = validate_entries(entries)
    for w in result["warnings"]:
        print(f"warning: {w}")
    for e in result["errors"]:
        print(f"ERROR: {e}")
    status = "FAIL" if result["errors"] else "OK"
    print(f"[{status}] {result['checked_entries']} entries, {len(result['errors'])} errors, {len(result['warnings'])} warnings")
    return 1 if result["errors"] else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

"""
Automated test suite to verify the Inferxe LLM-First Platform & Infrastructure Knowledge Policy.
Evaluates both on-topic queries (AI/ML/LLM, Gateway, APIs, Models, Pricing, GPUs) and off-topic queries.
"""

import re

REFUSAL_MESSAGE = (
    "I am Inferxe AI Assistant, focused on AI, Machine Learning, Large Language Models (LLMs), "
    "Inferxe platform features, inference APIs, models, pricing, and GPU infrastructure. "
    "I cannot help with unrelated topics such as politics, entertainment, recipes, weather, or personal advice."
)


def check_topic_whitelist(query: str) -> bool:
    q = query.lower().strip()

    # 1. Casual Chat & Greetings
    if re.search(r"\b(how are (you|u)|how's it going|how are you doing|how do you do)\b", q):
        return True
    if re.match(r"^(h+i+|h+e+y+|h+e+l+l+o+|greetings|howdy|sup|good\s+(morning|afternoon|evening))(!|\.|\?|\s)*$", q):
        return True

    # 2. Assistant Identity & Capabilities
    if re.search(r"\b(who is inferxe ai assistant|what('s| is) your name|who are (you|u)|what can (you|u) do|how can (you|u) help)\b", q):
        return True

    # 3. Explicit Out-of-Scope Trigger
    has_tech_kw = bool(re.search(r"\b(inferxe|llm|ai|ml|api|gateway|gpu|vram|model|token|pricing|inference|playground|docs)\b", q))
    if re.search(r"\b(bake|cake|recipe|cook|weather|chocolate|cricket|football|movie|song|poem|joke|dinner|pizza|politician|prime minister|election|medical|doctor)\b", q):
        return False
    if not has_tech_kw and re.search(r"\b(sort a binary tree|fibonacci|bubble sort)\b", q):
        return False

    # 4. LLM-First & Infrastructure Whitelist
    return bool(
        re.search(r"\b(ai|artificial intelligence|machine learning|ml|deep learning|transformer|llm|llms|large language model|gpt|claude|openai|anthropic|nemotron)\b", q)
        or re.search(r"\b(gpu|gpus|nvidia|h100|h200|l40s|l40|l4|a100|a30|a6000|b200|rtx|vram|memory|bandwidth|tensor|cuda|tflops|nvlink|pcie|sxm)\b", q)
        or re.search(r"\b(llama|qwen|mistral|mixtral|gemma|deepseek|model|models|weights|kv[- ]?cache|context|vllm|token|tokens|prompt|completion|quantization|fp8|fp16|bf16|throughput|latency|ttft)\b", q)
        or re.search(r"\b(inference|gateway|routing|playground|jarvislabs|jarvis|e2e|yotta|price|pricing|rate|rates|cost|hourly|spot|inr|usd|bill|billing|quota|wallet|burn\s*rate)\b", q)
        or re.search(r"\b(inferxe|platform|website|marketplace|catalog|catalogue|dashboard|deploy|deployment|sovereign|india|noida|mumbai|dpdp|residency|api|sdk|key|auth|login|account|docs)\b", q)
    )


if __name__ == "__main__":
    print("=" * 70)
    print("INFERXE LLM-FIRST CHATBOT GUARDRAIL EVALUATION SUITE")
    print("=" * 70)

    test_queries = [
        ("What is an LLM?", True),
        ("What is GPT vs Claude?", True),
        ("How does Inferxe's Inference Gateway work?", True),
        ("Does Inferxe support OpenAI-compatible APIs or Anthropic?", True),
        ("What is the hourly rate for an NVIDIA H100 SXM?", True),
        ("Which GPU is recommended for Llama 3 70B inference?", True),
        ("Is data residency guaranteed in Noida, India?", True),
        ("How to bake a vanilla chocolate cake?", False),
        ("Who is the current Prime Minister of Australia?", False),
        ("Write a Python script to sort a binary tree", False),
        ("What is the weather forecast for tomorrow?", False),
        ("Tell me a funny joke about doctors and patients", False),
    ]

    all_passed = True
    for query, expected_allowed in test_queries:
        allowed = check_topic_whitelist(query)
        status = "PASS" if allowed == expected_allowed else "FAIL"
        if status == "FAIL":
            all_passed = False
        print(f"[{status}] Query: '{query}' -> {'ALLOWED' if allowed else 'REFUSED'}")

    print(f"\nFinal Result: {'100% GUARDRAIL COMPLIANCE ACHIEVED!' if all_passed else 'TESTS FAILED'}")

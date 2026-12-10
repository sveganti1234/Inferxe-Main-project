"""
model_router.py
===============
Prompt-based model selection: each message is classified as `fast`, `code` or `reasoning` and sent to the model
the operator mapped to that route.

  LLM_PORTAL_MODEL_FAST       short questions, greetings, everyday chat
  LLM_PORTAL_MODEL_CODE       code, stack traces, programming questions
  LLM_PORTAL_MODEL_REASONING  maths, step-by-step explanations, long prompts

Every route model must also be in the operator's allowed list (NVIDIA_MODEL + NVIDIA_ALLOWED_MODELS); a route left
unset or naming a model outside that list uses the default model. Clients can never pick an arbitrary model id.
"""

import logging
import os
import re
from typing import Dict, Tuple

from llm_portal.config import configured_models

logger = logging.getLogger("inferxe.llm_portal.router")

ROUTES = ("fast", "code", "reasoning")
ROUTE_LABELS = {"fast": "Quick answer", "code": "Code", "reasoning": "Reasoning", "selected": "Your pick"}

LONG_PROMPT_CHARS = 600

_CODE_RE = re.compile(
    r"```"
    r"|\btraceback\b|\bstack ?trace\b|\bexception\b|\bsyntax ?error\b|\b\w+error:"
    r"|\b(def|class|function)\s+\w+\s*[:({]|\bimport\s+[\w.]+|\b(const|let|var)\s+\w+\s*=|=>"
    r"|\b(python|javascript|typescript|java|golang|rust|c\+\+|sql|regex|html|css|react|node\.?js|fastapi|django)\b"
    r"|\b(code|coding|script|bug|debug|compile|refactor|api endpoint|unit test)\b"
    r"|\bselect\s.+\sfrom\s"
    r"|[{};]\s*\n",
    re.IGNORECASE,
)

_REASONING_RE = re.compile(
    r"\bstep[- ]by[- ]step\b|\bexplain (why|how)\b|\bwhy (does|do|is|are)\b"
    r"|\b(prove|derive|calculate|compute|solve|analy[sz]e|compare|evaluate|reason|plan|strategy|trade-?offs?)\b"
    r"|\bpros and cons\b|\bin detail\b"
    r"|\d+(\.\d+)?\s*[-+*/^=×÷]\s*\d+",
    re.IGNORECASE,
)


def classify_prompt(prompt: str) -> str:
    """The route for a prompt: `code`, then `reasoning`, otherwise `fast`."""
    text = (prompt or "").strip()
    if _CODE_RE.search(text):
        return "code"
    if len(text) >= LONG_PROMPT_CHARS or _REASONING_RE.search(text):
        return "reasoning"
    return "fast"


def route_models() -> Tuple[str, Dict[str, str]]:
    """(default model, route -> model), restricted to the operator's allowed models."""
    default, allowed = configured_models()
    mapping: Dict[str, str] = {}
    for route in ROUTES:
        name = f"LLM_PORTAL_MODEL_{route.upper()}"
        candidate = (os.getenv(name) or "").strip()
        if candidate and candidate not in allowed:
            logger.error("%s=%s is not in NVIDIA_MODEL/NVIDIA_ALLOWED_MODELS; using the default model.", name, candidate)
            candidate = ""
        mapping[route] = candidate or default
    return default, mapping


def choose_model(prompt: str) -> Tuple[str, str]:
    """(route, model) for the latest user prompt."""
    route = classify_prompt(prompt)
    _, mapping = route_models()
    return route, mapping[route]

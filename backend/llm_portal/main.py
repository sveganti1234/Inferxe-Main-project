"""Inferxe LLM Portal API. Run from backend/:  python -m uvicorn llm_portal.main:app --port 8003"""

import asyncio
import logging
import sys
from contextlib import asynccontextmanager
from pathlib import Path

from dotenv import load_dotenv
from fastapi import FastAPI

BACKEND_DIR = Path(__file__).resolve().parents[1]
if "pytest" not in sys.modules:  # tests never read the project .env
    load_dotenv(BACKEND_DIR / ".env", override=False)

from llm_portal import config  # noqa: E402
from llm_portal.router import router as chat_router  # noqa: E402

logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(name)s: %(message)s")
logger = logging.getLogger("inferxe.llm_portal")


@asynccontextmanager
async def lifespan(app: FastAPI):
    app.state.chat_slots = asyncio.Semaphore(config.max_concurrency())
    logger.info(
        "LLM portal API starting (ollama=%s, demo=%s, provider_key=%s, concurrency=%d).",
        config.ollama_enabled(), config.demo_enabled(), config.nvidia_key_configured(), config.max_concurrency(),
    )
    yield


app = FastAPI(title="Inferxe LLM Portal API", version="0.1.0", lifespan=lifespan)
app.include_router(chat_router)


@app.get("/api/llm/health", tags=["LLM Portal"])
def health() -> dict:
    return {
        "status": "ok",
        "service": "inferxe-llm-portal-api",
        "chat_enabled": config.chat_enabled(),
        "provider": (
            "configured"
            if config.nvidia_key_configured()
            else ("ollama" if config.ollama_enabled() else ("demo" if config.demo_enabled() else "missing_api_key"))
        ),
    }

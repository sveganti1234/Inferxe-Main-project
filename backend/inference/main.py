"""
FastAPI application entry point for the Inferxe Inference API service.
Provides Swagger UI at /docs, CORS middleware, and global error handling.

Usage:
  cd backend
  uvicorn inference.main:app --host 127.0.0.1 --port 8001 --reload
"""

import os
import sys
import logging
import asyncio
from pathlib import Path
from contextlib import asynccontextmanager

from fastapi import Depends, FastAPI, Request, status
from fastapi.responses import JSONResponse
from fastapi.middleware.cors import CORSMiddleware
from fastapi.exceptions import RequestValidationError

# Ensure backend root is on Python path
BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from inference.supabase_config import load_backend_env, get_supabase_settings, SupabaseConfigurationError, get_inference_max_concurrency, get_inference_queue_seconds
load_backend_env()

from inference.supabase_ssh_keys import close_shared_ssh_keys_http_client
from inference.supabase_notebooks import close_shared_notebooks_http_client
from inference.deployment_reconciler import (
    build_default_reconciler,
    get_reconciler_interval_seconds,
    is_reconciler_enabled,
    run_reconciliation_loop,
)
from inference.database import (
    LEGACY_SQL_CONFIGURED,
    init_db,
    check_database_connection,
    get_masked_url,
    DATABASE_URL,
    engine,
)
from inference.routes import router, _close_health_http_client
from inference.chat_gateway import set_stats_repository
from inference.supabase_telemetry import get_telemetry_repository
from providers.capacity_overrides import CapacityOverrides
from providers.llm_router import set_catalog_loader
from providers.registry import get_registry as get_gpu_provider_registry
from gpu_health.routes import router as gpu_health_router
from llm_health.routes import router as llm_health_router
from inference.notebook_proxy import router as notebook_proxy_router
from inference.admin_auth import require_admin_session
from inference.volume_auth import VolumeAPIError
from inference.volume_sync_routes import router as volume_sync_router
from inference.volume_cleanup import router as volume_cleanup_router
from inference.serverless_routes import router as serverless_router

# Configure logging
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s"
)
logger = logging.getLogger("inferxe.api")


@asynccontextmanager
async def lifespan(app: FastAPI):
    """Application lifespan: verify database/Supabase REST and log startup configuration."""
    logger.info("Initializing Inferxe Inference Service...")
    supabase_configured = False
    try:
        supabase_info = get_supabase_settings(auto_load=False).masked_summary()
        supabase_configured = True
        logger.info(
            "Supabase REST backend configured (scheme=%s, key_format=%s).",
            supabase_info["scheme"],
            supabase_info["key_format"],
        )
    except SupabaseConfigurationError as sb_err:
        logger.warning(f"Supabase REST configuration note: {sb_err}")

    if LEGACY_SQL_CONFIGURED:
        logger.info(f"Legacy SQLAlchemy Target Database: {get_masked_url(DATABASE_URL)}")
        if check_database_connection():
            logger.info("Connected to legacy PostgreSQL database. Verifying tables...")
            try:
                init_db()
                logger.info("Legacy database tables initialized successfully.")
            except Exception as e:
                logger.error(f"Error initializing legacy database schema: {e}")
        elif supabase_configured:
            logger.info(
                "Local legacy PostgreSQL is inactive; active runtime persists via Supabase REST."
            )
        else:
            logger.warning(
                "PostgreSQL database is unreachable and Supabase REST is not configured. "
                "Please configure SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in backend/.env."
            )
    elif supabase_configured:
        logger.info("Local legacy PostgreSQL is not configured; runtime persists via Supabase REST.")
    else:
        logger.warning(
            "Neither Supabase REST nor legacy PostgreSQL is configured in backend/.env."
        )

    if supabase_configured:
        # LLM catalogue (llm_model_endpoints) and live provider stats come from Supabase; both fall back when it is absent.
        telemetry = get_telemetry_repository()
        set_catalog_loader(telemetry.list_llm_model_endpoints)
        # Admin GPU capacity overrides (migration 048): paused/maintenance offers are never listed as available or selected.
        get_gpu_provider_registry().set_capacity_overrides(CapacityOverrides(telemetry.list_capacity_overrides))
        set_stats_repository(telemetry)

    # Initialize inference concurrency semaphore
    max_concurrency = get_inference_max_concurrency()
    queue_seconds = get_inference_queue_seconds()
    # Created here (inside the serving event loop): an asyncio.Semaphore binds to the loop it first waits on.
    app.state.inference_slots = asyncio.Semaphore(max_concurrency)
    app.state.inference_queue_seconds = queue_seconds
    logger.info(
        "Inference concurrency configured (max_concurrency=%d, queue_timeout=%ds).",
        max_concurrency,
        queue_seconds,
    )

    reconciler_stop = asyncio.Event()
    reconciler_task = None
    app.state.deployment_reconciler = None
    if supabase_configured and is_reconciler_enabled():
        reconciler = build_default_reconciler()
        app.state.deployment_reconciler = reconciler
        reconciler_task = asyncio.create_task(
            run_reconciliation_loop(
                reconciler,
                get_reconciler_interval_seconds(),
                reconciler_stop,
            )
        )

    try:
        yield
    finally:
        reconciler_stop.set()
        if reconciler_task is not None:
            reconciler_task.cancel()
            try:
                await reconciler_task
            except asyncio.CancelledError:
                pass
        app.state.deployment_reconciler = None
        app.state.inference_slots = None  # do not leave a semaphore bound to a finished loop
        close_shared_ssh_keys_http_client()
        close_shared_notebooks_http_client()
        _close_health_http_client()
        logger.info("Shutting down Inferxe Inference Service.")


app = FastAPI(
    title="Inferxe Inference API",
    description=(
        "Enterprise LLM Inference Gateway. Bridges customer prompts to the NVIDIA Nemotron provider, "
        "enforces SHA-256 hashed customer API key authentication, and records token usage in PostgreSQL."
    ),
    version="1.0.0",
    docs_url="/docs",
    redoc_url="/redoc",
    openapi_url="/api/v1/openapi.json",
    lifespan=lifespan
)

def _get_cors_origins() -> list[str]:
    origins = [
        "http://localhost:5173",
        "http://127.0.0.1:5173",
        "http://localhost:3000",
        "http://127.0.0.1:3000",
    ]
    for env_key in ("FRONTEND_URL", "CORS_ALLOWED_ORIGINS"):
        raw = os.getenv(env_key, "")
        for item in raw.split(","):
            cleaned = item.strip().rstrip("/")
            if cleaned and cleaned not in origins:
                origins.append(cleaned)
    return origins


# CORS configuration: explicit origins only (no *.vercel.app pattern: anyone can deploy there). On Render the
# gateway replaces these headers with its own allowlist (backend/scripts/corsPolicy.mjs).
app.add_middleware(
    CORSMiddleware,
    allow_origins=_get_cors_origins(),
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Mount inference endpoints
app.include_router(router)
# Mount GPU Health Check Engine endpoints
app.include_router(gpu_health_router, dependencies=[Depends(require_admin_session)])  # admin/superadmin only: checks run on the host GPU and write fleet history
# Mount LLM Health Check Engine endpoints
app.include_router(llm_health_router, dependencies=[Depends(require_admin_session)])
# Mount the notebook proxy (/nb/<notebook id>/... -> the notebook's JupyterLab)
app.include_router(notebook_proxy_router)
# Mount Persistent Volume Sync file endpoints (/api/v1/storage/volumes/{id}/files|uploads|downloads)
app.include_router(volume_sync_router)
# Internal cleanup endpoint for the scheduled job (404 until INFERXE_CLEANUP_TOKEN_SHA256 is set)
app.include_router(volume_cleanup_router)
# Serverless GPU capability and lifecycle routes (strictly separate from Dedicated GPU deployments)
app.include_router(serverless_router)


@app.exception_handler(VolumeAPIError)
async def volume_api_exception_handler(request: Request, exc: VolumeAPIError):
    return JSONResponse(status_code=exc.status_code, content={"detail": exc.detail, "code": exc.code},
                        headers=exc.headers)


# Custom validation error handler (HTTP 422)
@app.exception_handler(RequestValidationError)
async def validation_exception_handler(request: Request, exc: RequestValidationError):
    errors = exc.errors()
    first_error = errors[0]["msg"] if errors else "Invalid request data"
    # Format safe JSON-serializable error details
    safe_errors = [
        {
            "loc": list(err.get("loc", [])),
            "msg": str(err.get("msg", "")),
            "type": str(err.get("type", ""))
        }
        for err in errors
    ]
    return JSONResponse(
        status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
        content={
            "success": False,
            "error": first_error,
            "code": "VALIDATION_ERROR",
            "details": safe_errors
        }
    )


# Root welcome endpoint
@app.get("/", tags=["General"])
async def root():
    return {
        "service": "Inferxe Inference API",
        "version": "1.0.0",
        "docs": "/docs",
        "health": "/api/v1/health"
    }


if __name__ == "__main__":
    import uvicorn
    port = int(os.getenv("PORT") or os.getenv("INFERENCE_PORT") or 8001)
    host = os.getenv("HOST", "0.0.0.0" if (os.getenv("PORT") or os.getenv("RENDER")) else "127.0.0.1")
    reload_enabled = os.getenv("RENDER") is None and os.getenv("NODE_ENV") != "production"
    uvicorn.run("inference.main:app", host=host, port=port, reload=reload_enabled)

# Plug-and-Play GPU Provider Starter Template

Use this template to add any new cloud GPU provider (for example Lambda Cloud, Vast.ai, AWS, or CoreWeave) to Inferxe without duplicating HTTP retries, secret masking, currency conversion, or health-engine integration.

## What Is Already Provided by the Shared Framework

You **do not** need to re-implement:
- **HTTP client, timeouts, rate limits & retries** -> [`http_client.py`](../http_client.py) (`ProviderHttpClient`)
  - Retries safe `GET` and read-only GraphQL queries on `429` / `5xx` / timeouts.
  - **Never** retries `POST` / `DELETE` / GraphQL mutations.
  - Redacts API keys and Bearer tokens from logs and errors automatically.
- **Data normalization & USD/INR pricing** -> [`normalization.py`](../normalization.py) (`normalize_gpu_offering`)
  - Normalizes GPU vendor, slug, model name, architecture, and pricing metadata.
  - Converts USD/INR only when an explicit exchange rate (`INFERXE_USD_TO_INR_RATE`) is configured; otherwise marks `conversion_status="unavailable"` cleanly.
- **Registry & lifecycle management** -> [`registry.py`](../registry.py)
- **Capability declarations** -> [`capabilities.py`](../capabilities.py)
- **GPU Health Check integration** -> [`provider_collector.py`](../../gpu_health/collectors/provider_collector.py)

## Step-by-Step Guide to Add a New Provider

1. **Copy the template folder**
   Copy `backend/providers/template/` to `backend/providers/<provider_name>/`.

2. **Configure environment variables (`config.py`)**
   Follow Inferxe naming:
   ```env
   GPU_PROVIDER_<NAME>_ENABLED=false
   GPU_PROVIDER_<NAME>_API_KEY=
   GPU_PROVIDER_<NAME>_API_URL=https://api.provider.com/v1
   ```
   Never commit real API keys into `.env.example` or Python files.

3. **Set capabilities (`adapter.py`)**
   Set the boolean flags on your adapter class accurately:
   - `supports_pause_resume`, `supports_stop_gpu`, `supports_ssh_keys`, `supports_custom_images`, `supports_exposed_ports`
   - Only enable `supports_temperature_telemetry`, `supports_utilization_telemetry`, or `supports_memory_telemetry` if the provider API actually returns those metrics.

4. **Implement provider API mapping (`adapter.py`)**
   - Update `provider_id` and `display_name`.
   - Choose the right `auth_type` in `ProviderAuthConfig` (`"bearer"`, `"api_key_header"`, `"custom_headers"`, `"query_param"`).
   - Map catalog JSON fields into `normalize_gpu_offering(...)`. Leave unknown specs as `None` — never invent hardware numbers.
   - Implement `provision_instance`, `get_instance_status`, `terminate_instance`, and `find_instance_by_deployment(deployment_id)` for launch reconciliation after timeouts.

5. **Auto-discovery (`backend/providers/registry.py`)**
   `ProviderRegistry` automatically discovers every folder under `backend/providers/<name>/` that contains an `adapter.py` with a concrete `BaseGpuProvider` subclass — no edits to `registry.py` or `__init__.py` are needed, and deleting the folder later will never cause import errors.
   Missing API keys safely mark the provider `missing_credentials` without crashing startup.

6. **Run the contract tests**
   Subclass `ProviderContractTestMixin` from `backend/providers/tests/contract.py` with `httpx.MockTransport` and run:
   ```powershell
   .\venv\Scripts\python.exe -m unittest discover -s providers\tests -v
   ```

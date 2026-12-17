"""
CLI utility to generate a customer API key, display the raw secret key ONCE,
and store only its SHA-256 hash in Supabase `api_keys` (same path as the API: SupabaseAPIKeyRepository).

The user must already exist (api_keys.user_id references profiles.user_id).

Usage:
  python -m inference.scripts.create_api_key --name "Dev Key" --user "<cognito sub>" --env live
"""

import sys
import argparse
from pathlib import Path

# Add backend directory to path
BACKEND_DIR = Path(__file__).resolve().parents[2]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from inference.auth import generate_api_key
from inference.supabase_api_keys import (
    SupabaseAPIKeyRepository,
    SupabaseAPIKeyServiceUnavailableError,
    SupabaseAPIKeyValidationError,
)


def main(argv=None, repository=None) -> int:
    parser = argparse.ArgumentParser(description="Create a new customer Inferxe API key")
    parser.add_argument("--name", default="Default Key", help="Name or label for the key")
    parser.add_argument("--user", required=True, help="Existing customer user ID (Cognito sub, profiles.user_id)")
    parser.add_argument("--env", choices=["live", "test"], default="live", help="Environment (live or test)")
    args = parser.parse_args(argv)

    raw_key, key_prefix, key_hash = generate_api_key(environment=args.env)
    repo = repository or SupabaseAPIKeyRepository()
    try:
        record = repo.create_api_key(user_id=args.user, name=args.name, key_prefix=key_prefix, secret_hash=key_hash)
    except (SupabaseAPIKeyValidationError, SupabaseAPIKeyServiceUnavailableError) as e:
        print(f"[ERROR] Failed to save key: {e}")
        return 1

    print("\n" + "=" * 65)
    print("Inferxe Customer API Key Created Successfully")
    print("=" * 65)
    print(f"Key ID:       {record.id}")
    print(f"Name:         {record.name}")
    print(f"User ID:      {record.user_id}")
    print(f"Prefix:       {record.key_prefix}")
    print(f"Environment:  {record.environment}")
    print(f"Status:       {record.status}")
    print("-" * 65)
    print("YOUR SECRET API KEY (Save this now - it will never be shown again):")
    print(f"\n  {raw_key}\n")
    print("=" * 65 + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())

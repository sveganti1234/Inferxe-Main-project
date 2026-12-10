"""Inferxe LLM Portal API (part 2): chat across several LLMs, served separately from the GPU inference service.

This package shares no code with backend/inference. It reads the same NVIDIA_* variables from backend/.env so one
key can serve both projects, and it verifies the same Cognito sign-in as the other portals.
"""

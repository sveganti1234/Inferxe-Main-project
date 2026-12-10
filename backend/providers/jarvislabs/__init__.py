"""
JarvisLabs.ai Provider Adapter Package
======================================
Plug-and-play cloud GPU adapter following the same layout as RunPodGpuProvider.
"""

from .adapter import JarvisLabsGpuProvider
from .config import JarvisLabsConfig, load_jarvislabs_config

__all__ = ["JarvisLabsGpuProvider", "JarvisLabsConfig", "load_jarvislabs_config"]

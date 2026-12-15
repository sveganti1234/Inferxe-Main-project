import base64

import pytest
from pydantic import ValidationError

from inference.schemas import ChatCompletionRequest


def image_part(data: bytes = b"\x89PNG\r\n\x1a\n\x00\x00\x00\x00"):
    encoded = base64.b64encode(data).decode("ascii")
    return {"type": "image_url", "image_url": {"url": f"data:image/png;base64,{encoded}", "detail": "auto"}}


def test_chat_completion_accepts_openai_image_parts():
    request = ChatCompletionRequest.model_validate({
        "model": "vision",
        "messages": [{"role": "user", "content": [{"type": "text", "text": "Describe this."}, image_part()]}],
    })

    content = request.messages[0].model_dump()["content"]
    assert content[0] == {"type": "text", "text": "Describe this."}
    assert content[1]["type"] == "image_url"


def test_chat_completion_rejects_remote_or_non_image_urls():
    with pytest.raises(ValidationError, match="Images must be inline"):
        ChatCompletionRequest.model_validate({
            "model": "vision",
            "messages": [{
                "role": "user",
                "content": [{"type": "image_url", "image_url": {"url": "data:image/svg+xml;base64,abc"}}],
            }],
        })

    with pytest.raises(ValidationError, match="Images must be inline"):
        ChatCompletionRequest.model_validate({
            "model": "vision",
            "messages": [{
                "role": "user",
                "content": [{"type": "image_url", "image_url": {"url": "https://example.com/image.png"}}],
            }],
        })


def test_chat_completion_rejects_image_content_from_assistant():
    with pytest.raises(ValidationError, match="Only user messages"):
        ChatCompletionRequest.model_validate({
            "model": "vision",
            "messages": [{"role": "assistant", "content": [image_part()]}],
        })

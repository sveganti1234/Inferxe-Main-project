"""Request and response models for the LLM portal chat API."""

from typing import Dict, List, Literal, Optional

from pydantic import BaseModel, Field, field_validator, model_validator

CHAT_MAX_MESSAGES = 20
CHAT_MAX_MESSAGE_CHARS = 4000
CHAT_MAX_TOTAL_CHARS = 16000
CHAT_MAX_TOKENS = 1024


class ChatMessage(BaseModel):
    role: Literal["user", "assistant"]
    content: str = Field(..., min_length=1, max_length=CHAT_MAX_MESSAGE_CHARS)

    @field_validator("content")
    @classmethod
    def validate_content(cls, v: str) -> str:
        if not v.strip():
            raise ValueError("Message content cannot be empty.")
        return v.strip()


class ChatRequest(BaseModel):
    """A conversation; the server picks the model from the latest user message unless `model` pins an allowed one."""

    model: Optional[str] = Field(default=None, max_length=200, description="A model from GET /models; omit for automatic routing")
    messages: List[ChatMessage] = Field(..., min_length=1, max_length=CHAT_MAX_MESSAGES)
    max_tokens: int = Field(default=512, ge=1, le=CHAT_MAX_TOKENS)
    temperature: float = Field(default=0.3, ge=0.0, le=2.0)

    @model_validator(mode="after")
    def validate_conversation(self) -> "ChatRequest":
        if self.messages[-1].role != "user":
            raise ValueError("The last message must be from the user.")
        if sum(len(m.content) for m in self.messages) > CHAT_MAX_TOTAL_CHARS:
            raise ValueError(f"The conversation is too long (over {CHAT_MAX_TOTAL_CHARS} characters). Start a new chat.")
        return self


class Usage(BaseModel):
    prompt_tokens: int
    completion_tokens: int
    total_tokens: int


class ChatResponse(BaseModel):
    reply: str
    model: str = Field(..., description="Model that answered")
    route: Literal["fast", "code", "reasoning", "selected"]
    route_label: str
    provider: str
    usage: Usage


class ChatModelsResponse(BaseModel):
    enabled: bool
    demo: bool
    default_model: str
    routes: Dict[str, str]
    models: List[str] = Field(..., description="Every model the portal may use, default first")

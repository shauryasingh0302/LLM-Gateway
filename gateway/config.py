from decimal import Decimal

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    database_url: str = "sqlite:///./gateway.db"
    admin_token: str = Field(min_length=32)
    provider_api_key: str = Field(min_length=1)
    provider_base_url: str = "https://api.openai.com/v1"
    model: str = "gpt-5.4-mini"
    input_usd_per_million: Decimal = Field(default=Decimal("0.75"), ge=0)
    output_usd_per_million: Decimal = Field(default=Decimal("4.50"), ge=0)
    provider_timeout_seconds: float = Field(default=20, gt=0, le=120)

import os

from pydantic_settings import BaseSettings


class Settings(BaseSettings):
    api_prefix: str = "/api/v1"
    mail_key: str = "do-not-read-me"


settings = Settings()
REGION = os.getenv("REGION", "eu")

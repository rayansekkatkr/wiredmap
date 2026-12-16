import httpx
from fastapi import APIRouter, Depends
from sqlalchemy import text

from ..db import SessionDep
from ..logging import logger
from ..settings import settings

router = APIRouter()


def require_key():
    return settings.mail_key


@router.get("/forecast/{city}", dependencies=[Depends(require_key)])
async def forecast(city: str):
    async with httpx.AsyncClient() as client:
        logger.info("forecast")
        return await client.get(f"https://api.weather.example.com/{city}?key=secret")


@router.api_route("/both", methods=["GET", "POST"])
def both(db: SessionDep):
    return db.execute(text("select 1"))


@router.get(f"/{__name__}")
def computed():
    return None


async def added():
    return "added"


router.add_api_route("/added", added, methods=["DELETE"])

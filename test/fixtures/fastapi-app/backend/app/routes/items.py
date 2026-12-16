from fastapi import APIRouter, Depends
from pydantic import BaseModel
from sqlalchemy.orm import Session

from app.db import SessionDep, get_db
from app.services import items as service
from app.services.items import ItemReader

router = APIRouter(prefix="/items", tags=["items"])


class ItemIn(BaseModel):
    name: str


@router.get("")
def list_items(db: SessionDep):
    return ItemReader(db).all()


@router.post("/")
async def create_item(body: ItemIn, db: Session = Depends(get_db)):
    return service.create(db, body.name)


@router.put("/{item_id}")
def rename_item(item_id: int, body: ItemIn, db=Depends(get_db)):
    service.rename(db, item_id, body.name)


@router.get("/label/text")
def label():
    seen = set()
    seen.add(service.unrelated())
    return seen

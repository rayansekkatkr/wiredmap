from sqlalchemy import select

from app.db import Item


def create(db, name):
    item = Item(name=name)
    db.add(item)
    db.commit()
    return item


def rename(db, item_id, name):
    item = db.get(Item, item_id)
    item.name = name
    db.commit()


class ItemReader:
    def __init__(self, session):
        self.session = session

    def all(self):
        statement = select(Item).order_by(Item.name)
        return self.session.execute(statement).scalars().all()

    def label(self):
        return "items"


def unrelated():
    return "Item(name='never'); db.add(item)"

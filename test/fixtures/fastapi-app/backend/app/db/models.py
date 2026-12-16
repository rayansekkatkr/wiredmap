from sqlalchemy import Column, Integer, String
from sqlalchemy.orm import DeclarativeBase


class Base(DeclarativeBase):
    pass


class Item(Base):
    __tablename__ = "items"
    id = Column(Integer, primary_key=True)
    name = Column(String)


class Owner(Base):
    __tablename__ = "owners"
    id = Column(Integer, primary_key=True)


class Unused(Base):
    __tablename__ = "unused"
    id = Column(Integer, primary_key=True)

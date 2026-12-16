from fastapi import Depends, FastAPI

from app.db import Owner, SessionDep
from app.routes import extra, items
from app.settings import settings


def current_owner(db: SessionDep):
    return db.query(Owner).first()


def create_app() -> FastAPI:
    application = FastAPI()
    application.include_router(items.router, prefix=settings.api_prefix)
    for router in [extra.router]:
        application.include_router(router, prefix=f"{settings.api_prefix}/extra", dependencies=[Depends(current_owner)])
    return application


app = create_app()


@app.middleware("http")
async def add_header(request, call_next):
    return await call_next(request)


@app.get("/health")
def health():
    return {"ok": True}


try:
    import uvicorn
except ImportError, ValueError:
    uvicorn = None

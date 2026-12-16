import { Inject, Injectable } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { BaseService, CatStore, Clock } from "./cats.store";

@Injectable()
export class CatsService extends BaseService {
  private readonly seen = new Map<string, number>();

  constructor(
    private readonly store: CatStore,
    private readonly prisma: PrismaService,
    @Inject("CLOCK") private readonly clock: Clock
  ) {
    super();
  }

  list() {
    return this.store.all();
  }

  log() {
    return this.prisma.log.create({ data: {} });
  }

  name() {
    this.seen.set("name", 1);
    return this.describe();
  }

  time() {
    return this.clock.now();
  }
}

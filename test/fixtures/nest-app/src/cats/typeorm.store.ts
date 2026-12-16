import { InjectRepository } from "@nestjs/typeorm";
import { Repository } from "typeorm";
import { Cat } from "./cat.entity";
import { CatStore } from "./cats.store";

export class TypeormCatStore implements CatStore {
  constructor(@InjectRepository(Cat) private readonly cats: Repository<Cat>) {}

  all() {
    return this.cats.find();
  }
}

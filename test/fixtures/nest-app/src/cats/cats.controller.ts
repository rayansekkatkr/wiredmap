import { Body, Controller, Get, Param, Post, UseGuards } from "@nestjs/common";
import { AuthGuard } from "../auth/auth.guard";
import { CatsService } from "./cats.service";

@Controller({ path: "cats", version: "2" })
@UseGuards(AuthGuard)
export class CatsController {
  constructor(private readonly cats: CatsService) {}

  @Get()
  list() {
    return this.cats.list();
  }

  @Post("log")
  log(@Body() body: unknown) {
    return this.cats.log();
  }

  @Get([":id/name", ":id/title"])
  name(@Param("id") id: string) {
    return this.cats.name();
  }

  @Get("time")
  time() {
    return this.cats.time();
  }
}

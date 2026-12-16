import { MiddlewareConsumer, Module } from "@nestjs/common";
import { TraceMiddleware } from "./auth/trace.middleware";
import { CatsController } from "./cats/cats.controller";
import { CatsService } from "./cats/cats.service";
import { CatStore } from "./cats/cats.store";
import { TypeormCatStore } from "./cats/typeorm.store";
import { HealthController } from "./health.controller";

@Module({
  controllers: [CatsController, HealthController],
  providers: [CatsService, { provide: CatStore, useClass: TypeormCatStore }],
})
export class AppModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(TraceMiddleware).forRoutes("cats/log");
  }
}

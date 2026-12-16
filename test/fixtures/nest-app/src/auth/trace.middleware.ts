export class TraceMiddleware {
  use(req: unknown, res: unknown, next: () => void) {
    next();
  }
}

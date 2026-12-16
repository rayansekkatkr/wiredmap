export abstract class CatStore {
  abstract all(): Promise<unknown[]>;
}

export abstract class BaseService {
  protected describe() {
    return "cats";
  }
}

export interface Clock {
  now(): number;
}

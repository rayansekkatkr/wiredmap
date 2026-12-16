import { Router } from "express";
import { load } from "../middleware/session";

const PATHS = { profile: "/profile" };

export class AccountRoutes {
  public router = Router();

  constructor() {
    this.router.get("/open", this.open);
    this.router.use(load);
    this.router.get(PATHS.profile, this.profile);
  }

  open = (req: any, res: any) => res.send("open");
  profile = (req: any, res: any) => res.send("profile");
}

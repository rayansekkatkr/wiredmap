const express = require("express");
const helmet = require("helmet");
const { AccountRoutes } = require("./routes/account");
const session = require("./middleware/session");
const db = require("./db");

const app = express();
app.set("name", "shop");
app.use(helmet());

const mounts = [{ path: "/users", router: require("./routes/users") }];
mounts.forEach((mount) => app.use(mount.path, mount.router));

app.use("/account", new AccountRoutes().router);
app.use("/reports", require("./routes/reports"));
require("./routes/admin")(app);

app.get("/health", (req, res) => res.send(app.get("name")));
app.use(session.onError);

db.query("create table if not exists t ()").then(() => app.listen(3000));

const db = require("../db");

module.exports = (app) => {
  app.get("/admin/ping", (req, res) => res.send(db.ping()));
  app.delete(`/admin/${process.env.ADMIN_PATH}`, (req, res) => res.send("gone"));
};

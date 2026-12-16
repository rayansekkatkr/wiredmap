const db = require("../db");

exports.load = async (req, res, next) => {
  req.session = await db.query("select 1");
  next();
};
exports.onError = (error, req, res, next) => res.status(500).json(db.query("select 2"));

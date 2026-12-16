const { Router } = require("express");
const { Report, run } = require("../services/report");

module.exports = Router()
  .get("/count", (req, res) => res.json(new Report("a").count()))
  .get("/rows", async (req, res) => {
    const report = new Report("b");
    res.json(await report.rows());
  })
  .get("/whole", async (req, res) => {
    const report = new Report("c");
    res.json(await run(report));
  });

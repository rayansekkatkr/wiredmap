const express = require("express");
const { userService } = require("../services");

const router = express.Router();

router
  .route("/")
  .get(async (req, res) => res.json(await userService.list()))
  .post(async (req, res) => res.json(await userService.create(req.body)));

router.get("/:id/label", (req, res) => res.send(userService.label(req.user)));

module.exports = router;

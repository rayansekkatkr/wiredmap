const { Router } = require("express");

const router = Router();
router.get("/lonely", (req, res) => res.send("not mounted"));

module.exports = router;

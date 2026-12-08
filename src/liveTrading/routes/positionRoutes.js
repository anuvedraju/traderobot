const express = require("express");
const router = express.Router();
router.use(require("../middleware/liveRequestGuard").liveRequestGuard);
const { getPositions } = require("../controllers/positionController");

router.get("/", getPositions);

module.exports = router;
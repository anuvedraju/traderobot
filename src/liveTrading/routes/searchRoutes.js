const express = require("express");
const router = express.Router();
const { searchSymbol } = require("../../common/controllers/searchController");

router.get("/:query", (req,res,next)=>{req.searchCooldownRemainingMs=require("../services/searchCooldown").getSearchCooldownRemainingMs();next();}, searchSymbol);

module.exports = router;
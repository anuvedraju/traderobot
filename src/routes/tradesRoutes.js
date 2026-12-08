// src/routes/tradesRoutes.js
const express = require("express");
const router = express.Router();
router.use(require("../modules/execution/interface").liveRequestGuard);
const {
  getTradeBookData,
  deleteClosedTrades,
} = require("../controllers/tradesController");

// GET all trades
router.get("/gettrades", getTradeBookData);
router.delete("/closed/:symboltoken",(req,res,next)=>{
 if(String(req.params.symboltoken||'').startsWith('PAPER-'))return res.status(400).json({success:false,error:'Paper identity forbidden in live history'});
 return require('../modules/execution/interface').liveRequestGuard(req,res,next);
}, deleteClosedTrades);

module.exports = router;

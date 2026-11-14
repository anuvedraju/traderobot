const express = require("express");
const router = express.Router();
const { placeOrder, modifyOrder, cancelOrder, sellMarket, getAllOrders } = require("../controllers/orderController");

router.post("/place", (req,res) => {
  // Untagged manual orders use the original path without loading the optional plugin.
  if (!req.get("x-telegram-signal-id")) return placeOrder(req,res);
  try {
    const manager = require("../plugins/telegramSignals").getManager();
    if (!manager || manager.closed) return res.status(503).json({ success:false,error:"Telegram form is unavailable; refresh the plugin" });
    return manager.placeBuy(req,res,placeOrder).catch(error => {
      if (!res.headersSent) res.status(409).json({ success:false,error:error.message });
    });
  } catch (_) { return res.status(503).json({ success:false,error:"Telegram form is unavailable; existing trading remains active" }); }
});
router.post("/modify",modifyOrder)
router.post("/cancel", cancelOrder);
router.post("/sellmarket", sellMarket); // 🔹 New route
router.get("/book", getAllOrders); // 🆕 New route

module.exports = router;
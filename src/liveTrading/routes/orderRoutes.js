const express = require("express");
const router = express.Router();
router.use(require("../middleware/liveRequestGuard").liveRequestGuard);
const controller = require("../controllers/orderController");
const { executionInterface } = require("../../common/execution/interface");
const live = executionInterface('LIVE', {
  place: ({request,response}) => controller.placeOrder(request,response),
  modify: ({request,response}) => controller.modifyOrder(request,response),
  cancel: ({request,response}) => controller.cancelOrder(request,response),
});
const call = action => (req,res) => live[action]({ ...req.body, execution_mode: req.body?.execution_mode ?? req.get('x-execution-mode'), request:req, response:res });
const placeOrder = call('place'), modifyOrder = call('modify'), cancelOrder = call('cancel');
const { sellMarket, getAllOrders } = controller;

router.post("/place", (req,res) => {
  // Untagged manual orders use the original path without loading the optional plugin.
  if (!req.get("x-telegram-signal-id")) return placeOrder(req,res);
  try {
    const manager = require("../../integrations/telegram.js").getManager();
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
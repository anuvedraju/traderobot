const { getSmartApi } = require("../../common/controllers/authorizationController");

exports.getPositions = async (req, res) => {
  try {
    const smartApi = getSmartApi();
    const response = await smartApi.getPosition();
    res.json({ success: true, data: (response?.data || []).map(position => ({ ...position, execution_mode: "LIVE" })) });
  } catch (err) {
    console.error("Positions error:", err);
    res.status(500).json({ success: false, error: err.message || err });
  }
};

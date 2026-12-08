const axios = require("axios");
const fs = require("fs");
const path = require("path");

const CACHE_PATH = path.join(__dirname, "../../data/scripmaster.json");
let cachedAt = 0;
let cachedData = null; // in-memory cache

// ✅ Load and cache the scrip master (once per 24 hrs)
async function loadScripMaster() {
  try {
    if (cachedData && Date.now() - cachedAt < 86400000) return cachedData;

    if (fs.existsSync(CACHE_PATH)) {
      const ageHrs = (Date.now() - fs.statSync(CACHE_PATH).mtimeMs) / 36e5;
      if (ageHrs < 24) {
        console.log("📦 Using cached ScripMaster");
        cachedData = JSON.parse(fs.readFileSync(CACHE_PATH, "utf-8"));
        cachedAt = fs.statSync(CACHE_PATH).mtimeMs;
        return cachedData;
      }
    }

    console.log("⬇️ Downloading ScripMaster JSON...");
    const { data } = await axios.get(
      "https://margincalculator.angelbroking.com/OpenAPI_File/files/OpenAPIScripMaster.json"
    );

    fs.mkdirSync(path.dirname(CACHE_PATH), { recursive: true });
    fs.writeFileSync(CACHE_PATH, JSON.stringify(data));
    cachedData = data;
    cachedAt = Date.now();
    console.log("✅ Cached ScripMaster successfully!");
    return data;
  } catch (err) {
    console.error("❌ Failed to load ScripMaster:", err.message);
    throw err;
  }
}


module.exports={loadScripMaster};

import express from "express"
import axios from "axios"
import path from "path"
import { fileURLToPath } from "url"
import rateLimit from "express-rate-limit"

const app = express()
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PORT = process.env.PORT || 3000
const APP_URL = process.env.RENDER_EXTERNAL_URL || process.env.KEEPALIVE_URL || ""
const IS_RENDER = !!process.env.RENDER
const IS_VERCEL = !!process.env.VERCEL

const downloadHistory = []
const MAX_HISTORY = 50

const fetchCache = new Map()
const CACHE_TTL = 5 * 60 * 1000
setInterval(() => {
  const now = Date.now()
  for (const [key, entry] of fetchCache) {
    if (now - entry.timestamp > CACHE_TTL) fetchCache.delete(key)
  }
}, 60 * 1000)

app.set("trust proxy", 1)
app.use(express.json({ limit: "1mb" }))
app.use(express.static(path.join(__dirname, "public")))

app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*")
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
  res.setHeader("Access-Control-Allow-Headers", "Content-Type")
  if (req.method === "OPTIONS") return res.status(200).end()
  next()
})

const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  message: { error: "Too many requests. Please slow down." }
})
app.use("/api/", apiLimiter)

function extractTikTokUrl(text) {
  const m = text.match(/(?:https?:\/\/)?(?:www\.)?(?:vm\.|vt\.|m\.)?tiktok\.com\/\S+/i)
  return m ? m[0].replace(/[,\s]+$/, "") : null
}

const API_SOURCES = [
  {
    name: "tikwm",
    url: "https://www.tikwm.com/api/",
    async fetch(rawUrl) {
      const res = await axios.post(this.url, { url: rawUrl, hd: 1 }, {
        headers: {
          "Accept": "application/json",
          "Content-Type": "application/x-www-form-urlencoded"
        },
        timeout: 15000
      })
      if (res.data?.code !== 0) throw new Error(res.data?.msg || "API error")
      return res.data.data
    }
  }
]

app.post("/api/fetch", async (req, res) => {
  try {
    const rawUrl = req.body.url
    if (!rawUrl) return res.status(400).json({ error: "Please provide a TikTok URL" })

    const url = extractTikTokUrl(rawUrl)
    if (!url) return res.status(400).json({ error: "Invalid TikTok URL format" })

    const cached = fetchCache.get(url)
    if (cached) return res.json(cached.data)

    let lastErr = null
    for (const source of API_SOURCES) {
      try {
        const data = await source.fetch(url)
        data.source_url = url
        fetchCache.set(url, { data, timestamp: Date.now() })
        if (data.author?.unique_id || data.id) {
          downloadHistory.unshift({
            id: data.id,
            author: data.author?.nickname || "Unknown",
            avatar: data.author?.avatar || "",
            type: data.images?.length ? "photo" : "video",
            url: data.source_url,
            timestamp: Date.now()
          })
          if (downloadHistory.length > MAX_HISTORY) downloadHistory.pop()
        }
        return res.json(data)
      } catch (err) {
        lastErr = err
        console.error(`${source.name} failed:`, err.message)
      }
    }
    throw lastErr || new Error("All sources failed")
  } catch (err) {
    console.error("Fetch error:", err.message)
    if (["ECONNABORTED", "ETIMEDOUT"].includes(err.code)) {
      return res.status(504).json({ error: "Request timed out. Please try again." })
    }
    res.status(500).json({
      error: err.response?.data?.msg || err.message || "Failed to fetch. The URL may be invalid."
    })
  }
})

app.get("/api/download", async (req, res) => {
  try {
    const url = req.query.url
    if (!url) return res.status(400).json({ error: "Missing download URL" })
    try { new URL(url) } catch { return res.status(400).json({ error: "Invalid download URL" }) }

    const response = await axios.get(url, {
      responseType: "stream",
      timeout: 30000,
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        "Referer": "https://www.tiktok.com/"
      }
    })

    res.setHeader("Cache-Control", "public, max-age=86400")
    const ct = response.headers["content-type"] || "application/octet-stream"
    const disp = response.headers["content-disposition"] || ""
    res.setHeader("Content-Type", ct)
    if (disp) res.setHeader("Content-Disposition", disp)
    if (response.headers["content-length"]) {
      res.setHeader("Content-Length", response.headers["content-length"])
    }
    response.data.pipe(res)
  } catch (err) {
    console.error("Download error:", err.message)
    res.status(500).json({ error: "Download failed. The media may no longer be available." })
  }
})

app.get("/api/health", (req, res) => {
  res.json({ status: "ok", uptime: process.uptime(), timestamp: Date.now(), render: IS_RENDER })
})

app.get("/api/history", (req, res) => {
  res.json(downloadHistory.slice(0, 20))
})

app.get("/api/ping", (req, res) => {
  res.json({ pong: true, time: Date.now() })
})

if (!IS_VERCEL) {
  const server = app.listen(PORT, "0.0.0.0", () => {
    const addr = `http://0.0.0.0:${PORT}`
    console.log(`\n  TIKYDL Pro v3`)
    console.log(`  ${IS_RENDER ? "Hosted on Render" : "Local"}  ${addr}`)
    console.log(`  Health  ${addr}/api/health`)
    console.log()

    if (APP_URL && !IS_RENDER) {
      console.log("  Keep-alive enabled — pinging every 10 min")
      setInterval(async () => {
        try {
          await axios.get(`${APP_URL}/api/ping`, { timeout: 10000 })
          console.log("  Keep-alive ping OK")
        } catch (e) {
          console.log(`  Keep-alive ping failed: ${e.message}`)
        }
      }, 10 * 60 * 1000)
    }
  })

  process.on("SIGTERM", () => {
    console.log("  SIGTERM received — shutting down")
    server.close(() => process.exit(0))
  })
}

export default app

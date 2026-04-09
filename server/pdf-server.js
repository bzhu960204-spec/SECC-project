import express from 'express'
import puppeteer from 'puppeteer-core'
import { existsSync } from 'fs'

const app = express()
const PORT = 3001

// Candidate paths for browsers already installed on this Windows machine.
// puppeteer-core does NOT download anything — it uses whatever is found here.
const BROWSER_CANDIDATES = [
  // Microsoft Edge (pre-installed on all modern Windows)
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  // Google Chrome
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  `C:\\Users\\${process.env.USERNAME}\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe`,
]

function findBrowser() {
  for (const p of BROWSER_CANDIDATES) {
    if (existsSync(p)) return p
  }
  throw new Error(
    'No browser found. Install Microsoft Edge or Chrome, or set BROWSER_PATH env var.\n' +
    'Checked:\n' + BROWSER_CANDIDATES.join('\n')
  )
}

const BROWSER_PATH = process.env.BROWSER_PATH || findBrowser()
console.log(`Using browser: ${BROWSER_PATH}`)

// Reuse a single browser instance across requests
let browserInstance = null

async function getBrowser() {
  if (!browserInstance || !browserInstance.connected) {
    browserInstance = await puppeteer.launch({
      executablePath: BROWSER_PATH,
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
    })
  }
  return browserInstance
}

/**
 * GET /pdf?url=<SEC_FILING_URL>
 *
 * Navigates headless Chrome to the given SEC URL, waits for the page to fully
 * render (including any server-side XSLT), then returns a PDF.
 */
app.get('/pdf', async (req, res) => {
  const url = req.query.url

  if (!url || typeof url !== 'string') {
    return res.status(400).json({ error: 'Missing required query parameter: url' })
  }

  // Only allow SEC URLs to prevent SSRF
  try {
    const parsed = new URL(url)
    if (!parsed.hostname.endsWith('.sec.gov')) {
      return res.status(400).json({ error: 'Only sec.gov URLs are allowed' })
    }
  } catch {
    return res.status(400).json({ error: 'Invalid URL' })
  }

  let page = null
  try {
    const browser = await getBrowser()
    page = await browser.newPage()

    await page.setUserAgent(
      'SECC Project SEC Filings Downloader (contact=pdf-server)'
    )

    // Navigate to the SEC page and wait until network is mostly idle
    await page.goto(url, { waitUntil: 'networkidle2', timeout: 30_000 })

    // Generate PDF
    const pdfBuffer = await page.pdf({
      format: 'A4',
      printBackground: true,
      margin: { top: '0.5in', right: '0.5in', bottom: '0.5in', left: '0.5in' },
    })

    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': 'attachment',
      'Content-Length': pdfBuffer.length,
    })
    res.send(pdfBuffer)
  } catch (err) {
    console.error('PDF generation failed:', err)
    res.status(500).json({ error: 'PDF generation failed', details: err.message })
  } finally {
    if (page) {
      await page.close().catch(() => {})
    }
  }
})

// Health check
app.get('/health', (_req, res) => {
  res.json({ status: 'ok' })
})

app.listen(PORT, () => {
  console.log(`PDF server listening on http://localhost:${PORT}`)
})

// Graceful shutdown
process.on('SIGINT', async () => {
  if (browserInstance) await browserInstance.close()
  process.exit(0)
})

process.on('SIGTERM', async () => {
  if (browserInstance) await browserInstance.close()
  process.exit(0)
})

# SEC Filings Downloader

A React + Vite web app for searching and downloading SEC EDGAR filings (10-K, 10-Q, 8-K, Form 4, and more) as HTM or PDF.

## Features

- Search companies by ticker symbol or name (full SEC EDGAR directory)
- Filter by filing type (10-K, 10-Q, 8-K, Form 4, DEF 14A, S-1, 20-F, SC 13G/D, …)
- Filter by date range (year + quarter)
- Download individual filings as **HTM** (original SEC document) or **PDF**
- **PDF mode:** checks for a native SEC-hosted PDF first; falls back to headless-browser rendering via a local Puppeteer server
- Download all filtered filings in one click with a progress bar and per-file error log
- All data is fetched live from SEC EDGAR — no database or third-party backend required

## Architecture

```
Browser (React + Vite dev server :5173)
  └── /api/sec*      → proxy → https://www.sec.gov
  └── /api/sec-data* → proxy → https://data.sec.gov
  └── /api/pdf       → proxy → PDF server :3001 (Node + Puppeteer)

PDF server (server/pdf-server.js)
  └── Uses Edge or Chrome already installed on the machine
  └── Renders SEC pages to PDF via headless browser
```

## Prerequisites

- Node.js 18+
- Microsoft Edge or Google Chrome installed (used by the PDF server — nothing extra to download)

## Setup

```bash
npm.cmd install
```

> On Windows, PowerShell may block the `npm` shim. Use `npm.cmd` instead, or run commands from **cmd.exe**.

## Running

### Start everything with one command

```bash
npm.cmd run dev:all
```

This starts both the Vite dev server and the PDF server together using `concurrently`, with color-coded output. Press **Ctrl+C** to stop both.

### Or start them separately

```bash
# Terminal 1 — PDF server
npm.cmd run dev:pdf

# Terminal 2 — Vite frontend
npm.cmd run dev
```

Then open **http://localhost:5173** in your browser.

## SEC Fair Access

The SEC requires identifying automated requests. Set your contact email before starting:

```powershell
$env:SEC_CONTACT_EMAIL = "your@email.com"
npm.cmd run dev:all
```

This is injected into the `User-Agent` header by the Vite proxy server-side.

## Troubleshooting

| Error | Cause | Fix |
|---|---|---|
| `PDF server is not running` | pdf-server not started | Run `npm.cmd run dev:pdf` in a separate terminal |
| `HTTP 403` from SEC | Bot-protection / corporate network | Try setting `SEC_CONTACT_EMAIL` or use a different network |
| `Failed to fetch` | CORS / VPN / proxy blocking SEC | Check network or VPN settings |

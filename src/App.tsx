import { useEffect, useMemo, useState } from 'react'
import './App.css'
type SecCompanyEntry = {
  cik_str: number
  ticker: string
  title: string
}

type SecCompany = {
  cik: string
  ticker: string
  name: string
}

type SecSubmissionResponse = {
  filings?: {
    recent?: {
      accessionNumber?: string[]
      filingDate?: string[]
      form?: string[]
      primaryDocument?: string[]
      primaryDocDescription?: string[]
      reportDate?: string[]
    }
  }
}

type FilingRecord = {
  accessionNumber: string
  filingDate: string
  form: string
  primaryDocument: string
  description: string
  reportDate: string
  filingUrl: string
}

// Requests go through Vite's dev proxy (vite.config.ts) which sets User-Agent server-side.
const TICKER_LOOKUP_URL = '/api/sec/files/company_tickers.json'
const SEC_DATA_URL = '/api/sec-data/submissions'
const SEC_ARCHIVES_URL = 'https://www.sec.gov/Archives/edgar/data'
const CONTACT_EMAIL_STORAGE_KEY = 'sec-downloader-contact-email'
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

function buildSecHeaders(): HeadersInit {
  return { 'Accept': 'application/json' }
}

function describeSecError(context: string, error: unknown) {
  const message = error instanceof Error ? error.message : 'Unknown error'

  if (message.includes('403')) {
    return `${context} The SEC endpoint is rejecting requests from this environment with HTTP 403. This is usually a bot-protection or corporate network policy issue, not a local typing mistake.`
  }

  if (message.includes('Failed to fetch')) {
    return `${context} The browser could not reach the SEC endpoint. This can be caused by proxy restrictions, CORS, VPN filtering, or blocked outbound traffic.`
  }

  return `${context} ${message}`
}

function normalizeCompany(entry: SecCompanyEntry): SecCompany {
  return {
    cik: entry.cik_str.toString().padStart(10, '0'),
    ticker: entry.ticker,
    name: entry.title,
  }
}

function buildFilingUrl(cik: string, accessionNumber: string, primaryDocument: string) {
  return `${SEC_ARCHIVES_URL}/${Number(cik)}/${accessionNumber.replaceAll('-', '')}/${primaryDocument}`
}

/**
 * Download a filing as PDF by sending its SEC URL to the backend Puppeteer
 * service, which opens it in headless Chrome and returns a real PDF.
 */
async function downloadPdfViaBackend(secUrl: string, filename: string): Promise<void> {
  const response = await fetch(`/api/pdf?url=${encodeURIComponent(secUrl)}`)
  if (!response.ok) {
    const body = await response.text().catch(() => '')
    if (response.status === 502 || response.status === 503) {
      throw new Error(`PDF server is not running. Start it with: npm run dev:pdf`)
    }
    throw new Error(`PDF backend returned ${response.status}: ${body}`)
  }
  const blob = new Blob([await response.blob()], { type: 'application/octet-stream' })
  const blobUrl = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = blobUrl
  a.download = filename
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  setTimeout(() => URL.revokeObjectURL(blobUrl), 1000)
}

/**
 * Trigger a browser file-save dialog for an already-fetched blob.
 */
function triggerBlobDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

/**
 * Fetch the SEC filing index JSON and return the URL of any native PDF file
 * already hosted there, or null if none exists.
 *
 * Index URL pattern:
 *   /Archives/edgar/data/{cik}/{accessionNoDashes}/{accessionNoDashes}-index.json
 */
async function findNativePdf(filing: FilingRecord): Promise<string | null> {
  const accessionNoDashes = filing.accessionNumber.replaceAll('-', '')
  const urlObj = new URL(filing.filingUrl)
  // Strip the filename to get the folder path
  const parts = urlObj.pathname.split('/')
  const folderPath = parts.slice(0, -1).join('/')
  try {
    const response = await fetch(`/api/sec${folderPath}/${accessionNoDashes}-index.json`)
    if (!response.ok) return null
    const data = await response.json() as { directory?: { item?: Array<{ name: string }> } }
    const items = data?.directory?.item ?? []
    const pdfFile = items.find((item) => item.name.toLowerCase().endsWith('.pdf'))
    return pdfFile ? `https://www.sec.gov${folderPath}/${pdfFile.name}` : null
  } catch {
    return null
  }
}

/**
 * Download a filing as PDF — checks for a native SEC-hosted PDF first,
 * and only invokes the Puppeteer backend as a fallback.
 */
async function downloadPdfSmart(
  filing: FilingRecord,
  safeName: string,
  onStep: (msg: string) => void,
): Promise<void> {
  const label = `${filing.form} — ${formatDate(filing.filingDate)}`
  onStep(`Checking for native PDF: ${label}`)
  const nativePdfUrl = await findNativePdf(filing)
  if (nativePdfUrl) {
    onStep(`Downloading native PDF: ${label}`)
    const proxyUrl = nativePdfUrl.replace('https://www.sec.gov', '/api/sec')
    const response = await fetch(proxyUrl)
    if (response.ok) {
      triggerBlobDownload(new Blob([await response.blob()], { type: 'application/octet-stream' }), safeName)
      return
    }
  }
  // No native PDF (e.g. Form 4) — render via headless browser
  onStep(`Converting to PDF via browser: ${label}`)
  await downloadPdfViaBackend(filing.filingUrl, safeName)
}

const QUARTERS = [1, 2, 3, 4] as const
type Quarter = typeof QUARTERS[number]

const FILING_TYPE_OPTIONS: { form: string; description: string }[] = [
  { form: '10-K',    description: 'Annual report' },
  { form: '10-K/A',  description: 'Annual report (amendment)' },
  { form: '10-Q',    description: 'Quarterly report' },
  { form: '10-Q/A',  description: 'Quarterly report (amendment)' },
  { form: '8-K',     description: 'Current report' },
  { form: '8-K/A',   description: 'Current report (amendment)' },
  { form: 'DEF 14A', description: 'Proxy statement' },
  { form: 'S-1',     description: 'IPO registration statement' },
  { form: 'S-1/A',   description: 'IPO registration (amendment)' },
  { form: '20-F',    description: 'Annual report (foreign issuer)' },
  { form: '6-K',     description: 'Current report (foreign issuer)' },
  { form: '4',       description: 'Insider ownership changes' },
  { form: 'SC 13G',  description: 'Beneficial ownership (passive)' },
  { form: 'SC 13D',  description: 'Beneficial ownership (active)' },
]

const DEFAULT_FORM_TYPES = new Set(['10-K', '10-Q'])

function quarterStartDate(year: number, quarter: Quarter): Date {
  return new Date(year, (quarter - 1) * 3, 1)
}

function quarterEndDate(year: number, quarter: Quarter): Date {
  // day 0 of the month after the quarter = last day of the quarter
  return new Date(year, quarter * 3, 0)
}

function quarterLabel(q: Quarter) {
  const labels: Record<Quarter, string> = { 1: 'Q1 (Jan–Mar)', 2: 'Q2 (Apr–Jun)', 3: 'Q3 (Jul–Sep)', 4: 'Q4 (Oct–Dec)' }
  return labels[q]
}

function formatDate(date: string) {
  if (!date) {
    return 'Not available'
  }

  return new Intl.DateTimeFormat('en-US', {
    dateStyle: 'medium',
  }).format(new Date(date))
}

function App() {
  const [companies, setCompanies] = useState<SecCompany[]>([])
  const [query, setQuery] = useState('')
  const [contactEmail, setContactEmail] = useState(() => localStorage.getItem(CONTACT_EMAIL_STORAGE_KEY) ?? '')
  const [selectedCompany, setSelectedCompany] = useState<SecCompany | null>(null)
  const [filings, setFilings] = useState<FilingRecord[]>([])
  const [directoryStatus, setDirectoryStatus] = useState('Enter a ticker and click Fetch to search.')
  const [filingsStatus, setFilingsStatus] = useState('Search for a company to load 10-K and 10-Q filings.')
  const [loadingCompanies, setLoadingCompanies] = useState(false)
  const [loadingFilings, setLoadingFilings] = useState(false)
  const [fetchAttempted, setFetchAttempted] = useState(false)
  const [filterStartYear, setFilterStartYear] = useState<number | ''>('')
  const [filterStartQuarter, setFilterStartQuarter] = useState<Quarter | ''>('')
  const [filterEndYear, setFilterEndYear] = useState<number | '' | 'current'>('')
  const [filterEndQuarter, setFilterEndQuarter] = useState<Quarter | ''>('')
  const [downloadProgress, setDownloadProgress] = useState<{ done: number; total: number; errors: number } | null>(null)
  const [downloadStep, setDownloadStep] = useState<string | null>(null)
  const [fileType, setFileType] = useState<'htm' | 'pdf'>('htm')
  const [convertingFilingKey, setConvertingFilingKey] = useState<string | null>(null)
  const [selectedFormTypes, setSelectedFormTypes] = useState<Set<string>>(new Set(DEFAULT_FORM_TYPES))
  const [downloadErrors, setDownloadErrors] = useState<string[]>([])

  function toggleFormType(form: string) {
    setSelectedFormTypes((prev) => {
      const next = new Set(prev)
      if (next.has(form)) {
        next.delete(form)
      } else {
        next.add(form)
      }
      return next
    })
  }
  const trimmedContactEmail = contactEmail.trim()
  const isContactEmailValid = trimmedContactEmail.length === 0 || EMAIL_PATTERN.test(trimmedContactEmail)

  useEffect(() => {
    localStorage.setItem(CONTACT_EMAIL_STORAGE_KEY, contactEmail)
  }, [contactEmail])

  async function fetchCompanies(): Promise<SecCompany[]> {
    if (companies.length > 0) return companies
    setLoadingCompanies(true)
    setFetchAttempted(true)
    setDirectoryStatus('Loading SEC company directory...')
    try {
      const response = await fetch(TICKER_LOOKUP_URL, {
        headers: buildSecHeaders(),
      })
      if (!response.ok) {
        throw new Error(`SEC company directory request failed with ${response.status}`)
      }
      const data = (await response.json()) as Record<string, SecCompanyEntry>
      const normalizedCompanies = Object.values(data)
        .map(normalizeCompany)
        .sort((left, right) => left.ticker.localeCompare(right.ticker))
      setCompanies(normalizedCompanies)
      setDirectoryStatus(`Loaded ${normalizedCompanies.length} SEC-listed companies.`)
      return normalizedCompanies
    } catch (error) {
      setDirectoryStatus(describeSecError('Unable to load the SEC company directory.', error))
      return []
    } finally {
      setLoadingCompanies(false)
    }
  }

  const searchResults = useMemo(() => {
    const trimmedQuery = query.trim().toLowerCase()

    if (!trimmedQuery) {
      return []
    }

    return companies
      .filter((company) => {
        const matchesTicker = company.ticker.toLowerCase().includes(trimmedQuery)
        const matchesName = company.name.toLowerCase().includes(trimmedQuery)

        return matchesTicker || matchesName
      })
      .slice(0, 8)
  }, [companies, query])

  const CURRENT_YEAR = new Date().getFullYear()
  const yearOptions = Array.from({ length: CURRENT_YEAR - 1993 + 1 }, (_, i) => CURRENT_YEAR - i)

  const filteredFilings = useMemo(() => {
    return filings.filter((filing) => {
      if (selectedFormTypes.size > 0 && !selectedFormTypes.has(filing.form)) return false
      const date = new Date(filing.filingDate)
      if (isNaN(date.getTime())) return true
      if (filterStartYear !== '' && filterStartQuarter !== '') {
        if (date < quarterStartDate(filterStartYear, filterStartQuarter)) return false
      }
      if (filterEndYear === 'current') {
        if (date > new Date()) return false
      } else if (filterEndYear !== '' && filterEndQuarter !== '') {
        if (date > quarterEndDate(filterEndYear, filterEndQuarter)) return false
      }
      return true
    })
  }, [filings, selectedFormTypes, filterStartYear, filterStartQuarter, filterEndYear, filterEndQuarter])

  function clearDateFilter() {
    setFilterStartYear('')
    setFilterStartQuarter('')
    setFilterEndYear('')
    setFilterEndQuarter('')
  }

  async function downloadAll() {
    if (filteredFilings.length === 0) return
    setDownloadProgress({ done: 0, total: filteredFilings.length, errors: 0 })
    setDownloadStep(null)
    setDownloadErrors([])
    let errors = 0
    const errorMessages: string[] = []
    for (let i = 0; i < filteredFilings.length; i++) {
      const filing = filteredFilings[i]
      const label = `${filing.form} — ${formatDate(filing.filingDate)}`
      try {
        if (fileType === 'pdf') {
          const safeName = `${filing.form}_${filing.filingDate}_${filing.primaryDocument.replace(/\.[^.]+$/, '.pdf')}`.replace(/[\/\\:*?"<>|]/g, '_')
          await downloadPdfSmart(filing, safeName, setDownloadStep)
        } else {
          setDownloadStep(`Fetching: ${label}`)
          const proxyUrl = filing.filingUrl.replace('https://www.sec.gov', '/api/sec')
          const response = await fetch(proxyUrl)
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          setDownloadStep(`Saving: ${label}`)
          const blob = await response.blob()
          const blobUrl = URL.createObjectURL(blob)
          const safeName = `${filing.form}_${filing.filingDate}_${filing.primaryDocument}`.replace(/[/\\:*?"<>|]/g, '_')
          const a = document.createElement('a')
          a.href = blobUrl
          a.download = safeName
          document.body.appendChild(a)
          a.click()
          document.body.removeChild(a)
          setTimeout(() => URL.revokeObjectURL(blobUrl), 1000)
        }
      } catch (e) {
        errors++
        const reason = e instanceof Error ? e.message : String(e)
        errorMessages.push(`${label}: ${reason}`)
        setDownloadErrors([...errorMessages])
        setDownloadStep(`Failed: ${label}`)
      }
      setDownloadProgress({ done: i + 1, total: filteredFilings.length, errors })
    }
    setDownloadStep(null)
  }

  async function downloadFilingAsPdf(filing: FilingRecord) {
    const key = `${filing.accessionNumber}-${filing.primaryDocument}`
    const label = `${filing.form} — ${formatDate(filing.filingDate)}`
    setConvertingFilingKey(key)
    setDownloadProgress({ done: 0, total: 1, errors: 0 })
    setDownloadErrors([])
    try {
      const safeName = `${filing.form}_${filing.filingDate}_${filing.primaryDocument.replace(/\.[^.]+$/, '.pdf')}`.replace(/[\/\\:*?"<>|]/g, '_')
      await downloadPdfSmart(filing, safeName, setDownloadStep)
      setDownloadProgress({ done: 1, total: 1, errors: 0 })
      setDownloadStep(null)
    } catch (e) {
      console.error('PDF download failed:', e)
      const reason = e instanceof Error ? e.message : String(e)
      setDownloadProgress({ done: 1, total: 1, errors: 1 })
      setDownloadErrors([`${label}: ${reason}`])
      setDownloadStep(`Failed: ${label}`)
    } finally {
      setConvertingFilingKey(null)
    }
  }

  async function handleFetch() {
    const q = query.trim()
    if (!q) return
    const pool = await fetchCompanies()
    if (pool.length === 0) return
    const lower = q.toLowerCase()
    const results = pool
      .filter((c) => c.ticker.toLowerCase().includes(lower) || c.name.toLowerCase().includes(lower))
      .slice(0, 8)
    if (results.length === 0) {
      setFilingsStatus(`No companies found matching "${q}". Try a different ticker or name.`)
      return
    }
    const exact = results.find((c) => c.ticker.toLowerCase() === lower)
    void loadFilings(exact ?? results[0])
  }

  async function loadFilings(company: SecCompany) {
    setSelectedCompany(company)
    setLoadingFilings(true)
    setFilings([])
    setDownloadProgress(null)
    setFilingsStatus(`Loading recent filings for ${company.ticker}...`)

    try {
      const response = await fetch(`${SEC_DATA_URL}/CIK${company.cik}.json`, {
        headers: buildSecHeaders(),
      })

      if (!response.ok) {
        throw new Error(`SEC submissions request failed with ${response.status}`)
      }

      const data = (await response.json()) as SecSubmissionResponse
      const recent = data.filings?.recent

      if (!recent?.accessionNumber || !recent.form || !recent.primaryDocument || !recent.filingDate) {
        setFilingsStatus(`No recent filing data is available for ${company.ticker}.`)
        return
      }

      const recentFilings = recent.form
        .map((form, index) => {
          const accessionNumber = recent.accessionNumber?.[index] ?? ''
          const primaryDocument = recent.primaryDocument?.[index] ?? ''

          return {
            accessionNumber,
            filingDate: recent.filingDate?.[index] ?? '',
            form,
            primaryDocument,
            description: recent.primaryDocDescription?.[index] ?? 'SEC filing document',
            reportDate: recent.reportDate?.[index] ?? '',
            filingUrl: buildFilingUrl(company.cik, accessionNumber, primaryDocument),
          }
        })
        .filter((filing) => filing.accessionNumber && filing.primaryDocument)

      setFilings(recentFilings)
      setFilingsStatus(
        recentFilings.length > 0
          ? `Loaded ${recentFilings.length} filings for ${company.name}.`
          : `No recent filings were found for ${company.name}.`,
      )
    } catch (error) {
      setFilingsStatus(describeSecError(`Unable to load filings for ${company.ticker}.`, error))
    } finally {
      setLoadingFilings(false)
    }
  }

  return (
    <main className="app-shell">
      <section className="hero-panel">
        <p className="eyebrow">SEC EDGAR filing retrieval</p>
        <h1>Find and download SEC EDGAR filings.</h1>
        <p className="hero-copy">
          Search by ticker or company name, choose the filing types you need,
          pull the latest submission feed from the SEC,
          and open or download documents directly from the browser.
        </p>
        <div className="hero-notes">
          <span>Client-side only</span>
          <span>Live SEC data</span>
          <span>No backend required</span>
        </div>
      </section>

      <section className="workspace-panel">
        <div className="search-panel">
          <label className="field-label" htmlFor="contact-email">
            Contact email (for SEC request identification)
          </label>
          <input
            id="contact-email"
            className={`search-input ${!isContactEmailValid ? 'invalid' : ''}`}
            type="email"
            placeholder="name@company.com"
            value={contactEmail}
            onChange={(event) => setContactEmail(event.target.value)}
          />
          <p className="field-help">
            Set <code>SEC_CONTACT_EMAIL</code> in your environment before running <code>npm run dev</code> and the Vite proxy will forward it to SEC servers in the <code>User-Agent</code> header.
          </p>
          {!isContactEmailValid ? (
            <p className="validation-error" role="alert">Enter a valid email address format.</p>
          ) : null}

          <label className="field-label" htmlFor="company-search">
            Company search
          </label>
          <div className="search-input-row">
            <input
              id="company-search"
              className="search-input"
              type="search"
              placeholder="Try AAPL, MSFT, NVIDIA, or a company name"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => { if (event.key === 'Enter') handleFetch() }}
            />
            <button
              type="button"
              className="fetch-btn"
              onClick={handleFetch}
              disabled={loadingFilings || !query.trim()}
            >
              Fetch
            </button>
          </div>
          <p className="status-text">{directoryStatus}</p>

          <label className="field-label">Filing types</label>
          <div className="form-type-grid">
            {FILING_TYPE_OPTIONS.map(({ form, description }) => (
              <label key={form} className={`form-type-chip ${selectedFormTypes.has(form) ? 'checked' : ''}`}>
                <input
                  type="checkbox"
                  checked={selectedFormTypes.has(form)}
                  onChange={() => toggleFormType(form)}
                />
                <span className="chip-text">
                  <span className="chip-form">{form}</span>
                  <span className="chip-desc">{description}</span>
                </span>
              </label>
            ))}
          </div>

          <label className="field-label">Date range filter</label>
          <div className="date-filter">
            <div className="date-filter-group">
              <span className="filter-label">From</span>
              <select
                className="filter-select"
                value={filterStartYear}
                onChange={(e) => setFilterStartYear(e.target.value ? Number(e.target.value) : '')}
              >
                <option value="">Year</option>
                {yearOptions
                  .filter((y) => filterEndYear === '' || filterEndYear === 'current' || y <= filterEndYear)
                  .map((y) => <option key={y} value={y}>{y}</option>)}
              </select>
              <select
                className="filter-select"
                value={filterStartQuarter}
                onChange={(e) => setFilterStartQuarter(e.target.value ? Number(e.target.value) as Quarter : '')}
              >
                <option value="">Quarter</option>
                {QUARTERS.map((q) => <option key={q} value={q}>{quarterLabel(q)}</option>)}
              </select>
            </div>
            <div className="date-filter-group">
              <span className="filter-label">To</span>
              <select
                className="filter-select"
                value={filterEndYear}
                onChange={(e) => {
                  const v = e.target.value
                  if (v === 'current') {
                    setFilterEndYear('current')
                    setFilterEndQuarter('')
                  } else {
                    setFilterEndYear(v ? Number(v) : '')
                  }
                }}
              >
                <option value="">Year</option>
                <option value="current">Current</option>
                {yearOptions
                  .filter((y) => filterStartYear === '' || y >= filterStartYear)
                  .map((y) => <option key={y} value={y}>{y}</option>)}
              </select>
              <select
                className="filter-select"
                value={filterEndQuarter}
                disabled={filterEndYear === 'current'}
                onChange={(e) => setFilterEndQuarter(e.target.value ? Number(e.target.value) as Quarter : '')}
              >
                <option value="">Quarter</option>
                {QUARTERS.map((q) => <option key={q} value={q}>{quarterLabel(q)}</option>)}
              </select>
            </div>
            {(filterStartYear !== '' || filterEndYear !== '' ) ? (
              <button type="button" className="filter-clear-btn" onClick={clearDateFilter}>
                Clear
              </button>
            ) : null}
          </div>

          {fetchAttempted && !loadingCompanies && companies.length === 0 ? (
            <div className="notice-panel">
              <strong>Why search is failing</strong>
              <p>
                Direct calls to SEC endpoints from this machine are being blocked with HTTP 403.
                The issue is upstream of the UI, so the app cannot fetch the company directory from
                the browser in the current network environment.
              </p>
              <p>
                Browser apps cannot reliably control or override the real network User-Agent header,
                so this UI can only include contact info while constructing request headers in
                JavaScript. For dependable SEC compliance and access, route requests through a
                backend proxy that sets headers server-side.
              </p>
            </div>
          ) : null}

          <div className="results-list" aria-live="polite">
            {searchResults.length > 0 ? (
              searchResults.map((company) => (
                <button
                  key={company.cik}
                  className={`result-card ${selectedCompany?.cik === company.cik ? 'selected' : ''}`}
                  onClick={() => {
                    void loadFilings(company)
                  }}
                  type="button"
                >
                  <span className="result-ticker">{company.ticker}</span>
                  <span className="result-name">{company.name}</span>
                  <span className="result-cik">CIK {company.cik}</span>
                </button>
              ))
            ) : (
              <div className="empty-state small">
                {query.trim() ? 'No matching companies found.' : 'Start typing to search the SEC directory.'}
              </div>
            )}
          </div>

        </div>

        <div className="filings-panel">
          <div className="panel-heading">
            <div>
              <p className="section-kicker">Recent filings</p>
              <h2>
                {selectedCompany
                  ? `${selectedCompany.name} (${selectedCompany.ticker})`
                  : 'Select a company'}
              </h2>
            </div>
            {filteredFilings.length > 0 ? (
              <div className="download-all-wrap">
                <div className="file-type-toggle">
                  <button
                    type="button"
                    className={`type-btn ${fileType === 'htm' ? 'active' : ''}`}
                    onClick={() => { setFileType('htm'); setDownloadProgress(null); setDownloadStep(null); setDownloadErrors([]) }}
                  >HTM</button>
                  <button
                    type="button"
                    className={`type-btn ${fileType === 'pdf' ? 'active' : ''}`}
                    onClick={() => { setFileType('pdf'); setDownloadProgress(null); setDownloadStep(null); setDownloadErrors([]) }}
                  >PDF</button>
                </div>
                <button
                  type="button"
                  className="download-all-btn"
                  onClick={() => void downloadAll()}
                  disabled={(downloadProgress !== null && downloadProgress.done < downloadProgress.total)}
                  title=""
                >
                  Download all ({filteredFilings.length})
                </button>
              </div>
            ) : null}
          </div>

          {downloadProgress ? (
            <div className="progress-panel">
              <div className="progress-panel-header">
                <span className="progress-panel-title">
                  {downloadProgress.done < downloadProgress.total
                    ? `Downloading ${downloadProgress.done} of ${downloadProgress.total}…`
                    : downloadProgress.errors > 0
                      ? `Done — ${downloadProgress.errors} file(s) failed`
                      : `\u2713 All ${downloadProgress.total} file(s) downloaded`}
                </span>
                {downloadProgress.done >= downloadProgress.total ? (
                  <button
                    type="button"
                    className="progress-dismiss-btn"
                    onClick={() => { setDownloadProgress(null); setDownloadStep(null); setDownloadErrors([]) }}
                  >
                    Dismiss
                  </button>
                ) : null}
              </div>
              <div className="progress-track">
                <div
                  className="progress-fill"
                  style={{ width: `${Math.round((downloadProgress.done / downloadProgress.total) * 100)}%` }}
                />
              </div>
              {downloadStep ? (
                <p className="progress-step">{downloadStep}</p>
              ) : null}
              {downloadErrors.length > 0 ? (
                <ul className="error-log">
                  {downloadErrors.map((msg, i) => (
                    <li key={i} className="error-log-item">{msg}</li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}

          <>
              <p className="status-text">
                {loadingFilings
                  ? 'Loading filings...'
                  : filings.length > 0
                    ? `Showing ${filteredFilings.length} of ${filings.length} filings for ${selectedCompany?.name}.`
                    : filingsStatus}
              </p>

              {filings.length > 0 ? (
                <div className="filing-grid">
                  {filteredFilings.length > 0 ? filteredFilings.map((filing) => (
                    <article key={`${filing.accessionNumber}-${filing.primaryDocument}`} className="filing-card">
                      <div className="filing-card-header">
                        <span className="filing-form">{filing.form}</span>
                        <span className="filing-date">Filed {formatDate(filing.filingDate)}</span>
                      </div>
                      <h3>{filing.description}</h3>
                      <p>
                        Report period: <strong>{formatDate(filing.reportDate)}</strong>
                      </p>
                      <p className="filing-doc">Document: {filing.primaryDocument}</p>
                      <div className="filing-actions">
                        <a href={filing.filingUrl} target="_blank" rel="noreferrer" className="primary-action">
                          Open filing
                        </a>
                        {fileType === 'pdf' ? (
                          <button
                            type="button"
                            className="secondary-action"
                            onClick={() => void downloadFilingAsPdf(filing)}
                            disabled={convertingFilingKey === `${filing.accessionNumber}-${filing.primaryDocument}`}
                          >
                            {convertingFilingKey === `${filing.accessionNumber}-${filing.primaryDocument}` ? 'Converting…' : 'Download PDF'}
                          </button>
                        ) : (
                          <a href={filing.filingUrl} download className="secondary-action">
                            Download {filing.primaryDocument.toLowerCase().endsWith('.xml') ? 'XML' : 'HTM'}
                          </a>
                        )}
                      </div>
                    </article>
                  )) : (
                    <div className="empty-state">
                      No filings match the selected date range.
                    </div>
                  )}
                </div>
              ) : (
                <div className="empty-state">
                  Filings will appear here after you select a company.
                </div>
              )}
            </>
        </div>
      </section>
    </main>
  )
}

export default App

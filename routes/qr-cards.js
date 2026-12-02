// routes/qr-cards.js — the QR & Cards tab: poster QR codes, QR results, cash voucher cards and
// event passes for MAD (2026-12-01; replaces MAD's own /admin/cards page).
//
// MAD owns the codes: every action here is a call to MAD's admin API (routes/cards.js and
// /api/taster/report in madmusicv2.1), made from THIS server with MAD's admin key in X-Admin-Key.
// The browser never sees the key. Event links are signed by MAD (its AUTH_SECRET) — never here.
//
// Settings (one key per MAD site; a site without a key is listed but can't be used):
//   MAD_TEST_ADMIN_KEY  MAD's ADMIN_SECRET on the test site   (MAD_TEST_URL, default https://madmusic.onrender.com)
//   MAD_LIVE_ADMIN_KEY  MAD's ADMIN_SECRET on the live site   (MAD_LIVE_URL, default https://musicafricadirect.com)
//
//   GET  /api/qr-cards/sites                          → { ok, sites: [{ id, label, url, ready }] }
//   GET  /api/qr-cards/:site/report                   → { ok, rows: [{ name, campaign, land, trial, checkout, sale }] }  (last 30 days)
//   GET  /api/qr-cards/:site/batches                  → MAD's list of card batches
//   GET  /api/qr-cards/:site/batches/:id              → one batch with its codes (for printing)
//   POST /api/qr-cards/:site/batches   { batch, days, count, note, free }   → makes cards (writes to MAD's FileMaker)
//   POST /api/qr-cards/:site/batches/:id/off          → switches off the batch's unused cards
//   POST /api/qr-cards/:site/event-link { e, h, u, m } → MAD's signed event link (url points at the chosen site)
//   GET  /api/qr-cards/:site/event/:id                → passes given so far
import { Router } from 'express'
import { adminAuth } from '../lib/admin-auth.js'

const SITES = {
  test: { label: 'Test site', url: () => process.env.MAD_TEST_URL || 'https://madmusic.onrender.com', key: () => process.env.MAD_TEST_ADMIN_KEY },
  live: { label: 'Live site', url: () => process.env.MAD_LIVE_URL || 'https://musicafricadirect.com', key: () => process.env.MAD_LIVE_ADMIN_KEY },
}
const BATCH_RE = /^[A-Za-z0-9]{1,10}$/
const EVENT_RE = /^[a-z0-9-]{2,30}$/
const WRITE_TIMEOUT_MS = 120_000   // 200 cards is ~50 s of FileMaker writes on MAD's side
const READ_TIMEOUT_MS = 30_000

const router = Router()
const fail = (res, status, error) => res.status(status).json({ ok: false, error })
const siteUrl = (s) => s.url().replace(/\/+$/, '')

/** Calls MAD's admin API. Answers { status, body } — MAD's own JSON, or an error in the same shape. */
async function mad(site, method, path, body) {
  const s = SITES[site]
  try {
    const r = await fetch(siteUrl(s) + path, {
      method,
      headers: { 'X-Admin-Key': s.key().trim(), Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(method === 'GET' ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS),
    })
    const j = await r.json().catch(() => null)
    // A 401 from MAD must not reach the browser as a 401 — the admin page reads that as "signed out of Ingest".
    if (r.status === 401) return { status: 502, body: { ok: false, error: `MAD (${s.label.toLowerCase()}) did not accept the admin key. Check ${site === 'live' ? 'MAD_LIVE_ADMIN_KEY' : 'MAD_TEST_ADMIN_KEY'} matches MAD’s ADMIN_SECRET.` } }
    // A MAD without the cards routes answers 404, or 403 from its listener sign-in gate (path not on its skip-list).
    if ((r.status === 404 && !j?.error) || (r.status === 403 && j?.requiresAccessToken)) return { status: 502, body: { ok: false, error: `MAD (${s.label.toLowerCase()}) doesn’t have QR cards yet.` } }
    if (!j) return { status: 502, body: { ok: false, error: `MAD answered ${r.status} without data.` } }
    return { status: r.status, body: j }
  } catch (err) {
    const timedOut = err?.name === 'TimeoutError'
    console.warn(`[qr-cards] ${method} ${site}${path} failed:`, err?.message || err)
    return { status: 502, body: { ok: false, error: timedOut ? 'MAD took too long to answer. If you were making cards, check “Show batches” before trying again.' : `Could not reach MAD (${s.label.toLowerCase()}).` } }
  }
}
const pass = (res, out) => res.status(out.status).json(out.body)

router.use(adminAuth)
router.use((_req, res, next) => { res.set('Cache-Control', 'private, no-store'); next() })

router.get('/sites', (_req, res) => {
  res.json({ ok: true, sites: Object.entries(SITES).map(([id, s]) => ({ id, label: s.label, url: siteUrl(s), ready: !!s.key()?.trim() })) })
})

router.use('/:site', (req, res, next) => {
  const s = SITES[req.params.site]
  if (!s) return fail(res, 404, 'No such MAD site.')
  if (!s.key()?.trim()) return fail(res, 503, `No MAD admin key for the ${s.label.toLowerCase()} here. Add ${req.params.site === 'live' ? 'MAD_LIVE_ADMIN_KEY' : 'MAD_TEST_ADMIN_KEY'} to GalloIngest’s settings.`)
  next()
})

// QR results: scans / trials / checkouts / sales per poster or event, last 30 days.
// MAD's report holds every taster campaign; only the QR ones (qr, qr-*, event-*) leave here.
router.get('/:site/report', async (req, res) => {
  const out = await mad(req.params.site, 'GET', '/api/taster/report')
  if (out.status !== 200) return pass(res, out)
  const since = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10)
  const by = {}
  for (const [day, camps] of Object.entries(out.body.stats || {})) {
    if (day < since) continue
    for (const [c, b] of Object.entries(camps || {})) {
      if (!/^(qr|event-)/.test(c)) continue
      const o = by[c] || (by[c] = { land: 0, trial: 0, checkout: 0, sale: 0 })
      for (const k of Object.keys(o)) o[k] += Number(b?.[k]) || 0
    }
  }
  const rows = Object.entries(by)
    .map(([c, o]) => ({ campaign: c, name: c === 'qr' ? '(no name)' : c.replace(/^qr-/, ''), ...o }))
    .sort((a, b) => b.land - a.land)
  res.json({ ok: true, since, rows })
})

router.get('/:site/batches', async (req, res) => pass(res, await mad(req.params.site, 'GET', '/api/cards/batches')))

router.get('/:site/batches/:id', async (req, res) => {
  if (!BATCH_RE.test(req.params.id)) return fail(res, 400, 'Batch names are 1–10 letters or digits.')
  pass(res, await mad(req.params.site, 'GET', `/api/cards/batches/${encodeURIComponent(req.params.id)}`))
})

router.post('/:site/batches', async (req, res) => {
  // free = given away, not sold: MAD marks plays on these cards GIVEAWAY, so no royalties are paid on them.
  const { batch, days, count, note, free } = req.body || {}
  pass(res, await mad(req.params.site, 'POST', '/api/cards/batches', { batch: String(batch || '').trim().toUpperCase(), days: Number(days), count: Number(count), note: String(note || '').slice(0, 80), free: free === true }))
})

router.post('/:site/batches/:id/off', async (req, res) => {
  if (!BATCH_RE.test(req.params.id)) return fail(res, 400, 'Batch names are 1–10 letters or digits.')
  // Unused cards only — the tab never switches off cards someone has already scanned.
  pass(res, await mad(req.params.site, 'POST', `/api/cards/batches/${encodeURIComponent(req.params.id)}/off`, {}))
})

router.post('/:site/event-link', async (req, res) => {
  const { e, h, u, m } = req.body || {}
  const out = await mad(req.params.site, 'POST', '/api/cards/event-link', { e: String(e || ''), h: Number(h), u: String(u || ''), m: Number(m) })
  // The QR must open the site the pass was made on, whatever MAD thinks its own address is.
  if (out.status === 200 && out.body.path) out.body.url = siteUrl(SITES[req.params.site]) + out.body.path
  pass(res, out)
})

router.get('/:site/event/:id', async (req, res) => {
  if (!EVENT_RE.test(req.params.id)) return fail(res, 400, 'Event names are 2–30 lower-case letters, digits or dashes.')
  pass(res, await mad(req.params.site, 'GET', `/api/cards/event/${encodeURIComponent(req.params.id)}`))
})

export default router

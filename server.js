import 'dotenv/config'
import express from 'express'
import cors from 'cors'
import path from 'path'
import { fileURLToPath } from 'url'
import ingestRouter from './routes/ingest.js'
import mamHealthRouter from './routes/mam-health.js'
import podcastsRouter from './routes/podcasts.js'
import youtubeRouter from './routes/youtube.js'
import reportsRouter from './routes/reports.js'
import packsRouter from './routes/packs.js'
import fingerprintRouter from './routes/fingerprint.js'
import commentsAdminRouter from './routes/comments-admin.js'
import hqStemsRouter from './routes/hq-stems.js'
import genreFixRouter from './routes/genre-fix.js'
import { CANONICAL_GENRES } from './lib/genre-taxonomy.js'
import visionRouter from './routes/vision.js'
import { startVisionIndexAutoRefresh, startVisionNewAlbumSweep } from './lib/gallo-vision-link.js'
import visionImportRouter from './routes/vision-import.js'
import ccaImportRouter from './routes/cca-import.js'
import visionUploadRouter from './routes/vision-upload.js'
import visionLinkRouter from './routes/vision-link.js'
import mamCacheRouter from './routes/mam-cache.js'
import tagsRouter from './routes/tags.js'
import visionUtilityRouter, { VISION_DELETE_ENABLED, VISION_DELETE_ALLOW } from './routes/vision-utility.js'
import galloAudioRouter from './routes/gallo-audio.js'
import heroBannerRouter from './routes/hero-banner.js'
import coversRouter from './routes/covers.js'
import qrCardsRouter from './routes/qr-cards.js'
import { getValueList } from './lib/fm-gallo.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const app  = express()
const PORT = process.env.PORT || 3001

// The YouTube tab renders 1080p art-tracks with ffmpeg. Those encodes OOM'd
// the old 512 MB hosted plan, so it was local-only from July 2026; the service
// is on the 2 GB standard plan now and it runs hosted too (Ian, 2026-09-17).
// YOUTUBE_ENABLED=false switches it off anywhere.
const YOUTUBE_ENABLED = process.env.YOUTUBE_ENABLED !== 'false'

// The "Generate DDEX" build packages 24-bit WAV masters into an Ingrooves folder
// on the LOCAL disk — a heavy batch job (hundreds of MB, cross-continent pulls
// from Vision) that writes to a real folder you can see. On the hosted plan that
// folder is Render's ephemeral disk (invisible + wiped on deploy) and the pulls
// OOM/crawl on 512MB. So, like YouTube, it's local-only: hosted (NODE_ENV=
// production) → off. Set DDEX_ENABLED=true to force it on. (The lightweight DDEX
// *validator* tab, which only parses uploaded packages, is unaffected.)
const DDEX_ENABLED =
  process.env.DDEX_ENABLED === 'true' ||
  (process.env.DDEX_ENABLED !== 'false' && process.env.NODE_ENV !== 'production')

// Vision Upload copies files from the LOCAL filesystem up to Vision — there is
// no local filesystem worth reading on Render, so it's local-only like DDEX.
const VISION_UPLOAD_ENABLED =
  process.env.VISION_UPLOAD_ENABLED === 'true' ||
  (process.env.VISION_UPLOAD_ENABLED !== 'false' && process.env.NODE_ENV !== 'production')

app.use(cors())
// The app-wide parser keeps express's 100kb default, which is right for every
// JSON body here except a dragged album cover — that arrives Base64Encoded from
// a FileMaker container and runs to several MB. Skip those paths so the route's
// own express.json({ limit: … }) is the one that parses them; a parser mounted
// here would otherwise reject the body before the route is ever reached.
// Bulk cache actions set 2–10 MB on their own routes too (2026-10-02: applying 3,159 Track versions
// from a sheet failed "request entity too large" here, at 100kb, before the route's 10mb was reached).
const BIG_JSON_PATHS = [
  '/api/gallo/artwork-upload',
  '/api/ingest/metadata/rows-bulk', '/api/ingest/metadata/rows-delete', '/api/ingest/metadata/bulk-filename-update',
  '/api/ingest/metadata/db-sync/preview', '/api/ingest/metadata/db-sync/apply',
  '/api/ingest/metadata/ingrooves-sync/apply',
  '/api/ingest/metadata/sheet-update/preview', '/api/ingest/metadata/sheet-update/apply', '/api/ingest/metadata/sheet-update/add',
  '/api/mam/db-fill/apply',
]
app.use((req, res, next) =>
  BIG_JSON_PATHS.includes(req.path) ? next() : express.json()(req, res, next))

// The Submit Tracks form (ingest/index.html) was retired 2026-11-24 — albums
// are added on the admin Album tab, which writes to Music Arena Master. Its
// paths redirect there rather than 404.
app.get('/ingest', (req, res) => res.redirect('/ingest/admin'))
app.get('/ingest/', (req, res) => res.redirect('/ingest/admin'))
app.get(['/ingest/index', '/ingest/index.html'], (req, res) => res.redirect('/ingest/admin'))

// Serve ingest portal static files.
// HTML files are never cached so browsers always pick up code changes.
// Extensionless paths (/ingest/admin) serve the same file as *.html paths.
for (const page of ['admin', 'podcasts']) {
  app.get([`/ingest/${page}`, `/ingest/${page}.html`], (req, res) => {
    res.set('Cache-Control', 'no-store')
    res.sendFile(path.join(__dirname, 'ingest', `${page}.html`))
  })
}
app.use('/ingest', express.static(path.join(__dirname, 'ingest')))

// Genre list — pulled live from FileMaker value list, static fallback if FM unavailable
const GENRES_FALLBACK = [
  "40's","50's","60's","70's","80'","90's","Acapella","Acoustic","Accordian",
  "Adult","Adult Contemporary","Adult Contemporary (Singer/Songwriter)","African",
  "African Dancehall","African Jazz","Afrikaans","Afro Acid Beat","Afro Beat",
  "Afro Dancehall","Afro-Folk","Afro Fusion","Afro Gqom","Afro House","Afro Jazz",
  "Afro Pop","Afro-Pop","Afro Rock","Afro Soul","Afro Tech","Afro Zouk","Alternative",
  "Alternative Rock","Amapiano","Ambient","Animation","Anthem","Basotho Traditional",
  "Big Band","Blues","BoereMusiek","Bubblegum","Children","Childrens Music","Chillout",
  "Choral","Choir","Christian","Christmas","Classic Lounge","Classic Rock","Classical",
  "Club Dance","Comedy","Cool Jazz","Country","Country (Contemporary)",
  "Country (Traditional)","Cultural","Dance","Dancehall","Deep House","Disco","Diwali",
  "Drama","Dub Step","Dubstep","Easy Listening","EDM","Electro","Electro House",
  "Electro Pop","Electro Rock","Electronic","Electronic Dance","Folk",
  "Folk (Singer/Songwriter)","Free Jazz","French Pop","Funk","Fusion","Garage",
  "General","Genetone","Ghetto Zouk","Gospel","Gospel Jazz","Gqom","Halloween",
  "Hard Rock","High Life","Hip Hop","Hip Hop Instrumental","Holiday","House","Hymn",
  "Indie","Indie Dance","Indie Folk","Indie Rock","Inspirational","Instrumental",
  "Islamic","Is'cathamiya","Jazz","Jazz (Contemporary)","Jazz (Traditional)",
  "Jazz Fusion","K Pop","Kalifah AgaNaga","Karahanyuze","Karaoke","Kids","Kizomba",
  "Kuduro","Kwaito","Kwela","Latin","Latin Music","Live","Lounge","Mambo","Marabi",
  "Mancala","Maskandi","Mbaqanga","Meaning Tunes","Mgqashiyo","Modern Classical",
  "Motswako","Music Feature Films","Musicals","MX Funk","Name Tune","New Age",
  "New Age Kwaito","New Wave","Ndebele Traditional","Nujazz","Oldies","Other",
  "Podcast","Pop","Pop (Singer/Songwriter)","Pop Rock","Progressive Punk",
  "Progressive Rock","Psych Rock","Rap","Reggae","Reggaeton","Religious","Rhumba",
  "RnB","Rock","Rockabilly","Salsa","Samba","Sax Jive","Sega","Shangaani",
  "Shangaan Disco","Singer/Songwriter","Soukous","Soul","Soulful House","Soundtrack",
  "Spiritual","Spoken Word","Swing Music","Tango","Tech House","Township Jive",
  "Traditional","Trance","Trap","TrapSoul","Tsonga Disco","Tsonga Traditional",
  "Twist","Urban","Vocal","Volksmusik","World Music","Zouk"
]
// Southern African genre taxonomy (Ian, 2026-07-18) — always merged into the
// genre list so these are selectable even before the FM value list carries
// them. Add new entries here AND to FileMaker's value list when convenient.
const SOUTHERN_AFRICA_GENRES = [
  // South Africa
  'Marabi','Kwela','Mbaqanga','Isicathamiya','Maskandi','Mbube','African Jazz',
  'Bubblegum','Kwaito','Gqom','Amapiano','Bacardi House','Sgija','3-Step',
  'Afro Tech','Afro Soul','Cape Jazz','Cape Malay Ghoema','Langarm',
  'Boeremusiek','Sokkie','Shangaan Electro','Tsonga Disco','Rap Lokal',
  'Motswako','Zulu Gospel',
  // Zimbabwe
  'Chimurenga','Sungura','Jit','Museve','Zimdancehall','Mbira','Tuku Music',
  // Zambia
  'Kalindula','Zamrock','Zed Beats',
  // Mozambique
  'Marrabenta','Pandza','Timbila',
  // Angola
  'Semba','Kizomba','Kuduro','Rebita','Tarraxinha',
  // Malawi
  'Kwasa Kwasa','Manganje',
  // Namibia
  'Damara Punch','Oviritje','Shambo',
  // Botswana
  'Tswana Rap','Botswana House',
]

function mergeGenres(base) {
  const seen = new Set(base.map(g => g.trim().toLowerCase()))
  const merged = [...base]
  for (const g of SOUTHERN_AFRICA_GENRES) {
    if (!seen.has(g.trim().toLowerCase())) { merged.push(g); seen.add(g.trim().toLowerCase()) }
  }
  return merged.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }))
}

const FM_GENRE_LIST = process.env.FM_GENRE_VALUE_LIST || 'Local Genre'
// Serves the agreed Local Genre vocabulary — lib/genre-taxonomy.js, not the FM
// value list and not GENRES_FALLBACK.
//
// Both of those still hold the pre-2026-08 vocabulary ("Afro-Folk", "Afro-Pop",
// "50's", "BoereMusiek"), and mergeGenres() UNIONS them — so a dropdown built
// from either offers spellings that no longer exist in the data, and picking one
// reintroduces it. The taxonomy is the single source of truth for Local Genre
// everywhere else (the sync guard, the Gallo Genre tab, the cleanup scripts);
// this makes the dropdown agree.
//
// NOTE: this is the LOCAL GENRE list. It is deliberately NOT the vocabulary for
// the `Genre` field, which carries Ingrooves' controlled values ("afro-folk")
// and must never be normalised. If a future caller needs Ingrooves genres, that
// is a separate endpoint, not a widening of this one.
app.get('/api/genres', async (req, res) => {
  res.json({ genres: [...CANONICAL_GENRES], source: 'taxonomy' })
})

// API routes
app.use('/api/ingest/mam-health', mamHealthRouter)   // mounted BEFORE ingest so its paths win
app.use('/api/ingest', ingestRouter)
app.use('/api/podcasts', podcastsRouter)
app.use('/api/genre-fix', genreFixRouter)
app.use('/api/hero', heroBannerRouter)
app.use('/api/covers', coversRouter)   // Make Cover tab: generated covers through the cover pipeline
app.use('/api/vision', visionRouter)
app.use('/api/vision-import', visionImportRouter)
app.use('/api/cca-import', ccaImportRouter)
if (VISION_UPLOAD_ENABLED) app.use('/api/vision-upload', visionUploadRouter) // local-only — see VISION_UPLOAD_ENABLED above
// Album search + MAM audio linking share that base path but NOT the flag: they
// read Vision and write MAM, touching no local filesystem, so they work hosted.
app.use('/api/vision-upload', visionLinkRouter)
app.use('/api/mam', mamCacheRouter)
app.use('/api/tags', tagsRouter)
app.use('/api/vision-util', visionUtilityRouter)  // browser-based file ops — works hosted too, unlike vision-upload
app.use('/api/gallo', galloAudioRouter)
app.use('/api/reports', reportsRouter)
app.use('/api/packs', packsRouter)
app.use('/api/qr-cards', qrCardsRouter)   // QR & Cards tab: MAD poster QRs, voucher cards, event passes (via MAD's admin API)
app.use('/api/comments-admin', commentsAdminRouter)   // moderate MAD's timed comments (hide/show, block authors)
app.use('/api/fingerprint', fingerprintRouter)   // Check Audio: Gallo recordings in any audio (works on the Mac with the Bandlab index)
app.use('/api/hq-stems', hqStemsRouter)   // Mad Mixer HQ stems: Vision → S3 hqstems/ + MADMixer HQ_Stems   // Mad Mixer loop packs → S3 packs/ + MADMixer (browser-read folders, works hosted)
if (YOUTUBE_ENABLED) app.use('/api/youtube', youtubeRouter)   // local-only — see YOUTUBE_ENABLED above

// Health check — youtubeEnabled lets the admin UI hide the tab on hosted
app.get('/health', (req, res) => res.json({ ok: true, service: 'gallo-ingest', youtubeEnabled: YOUTUBE_ENABLED, ddexEnabled: DDEX_ENABLED, visionUploadEnabled: VISION_UPLOAD_ENABLED, visionDeleteEnabled: VISION_DELETE_ENABLED, visionDeleteAllow: VISION_DELETE_ENABLED ? [] : VISION_DELETE_ALLOW }))

// Root + shorthand redirects
app.get('/', (req, res) => res.redirect('/ingest/admin'))
app.get(['/admin', '/admin.html'], (req, res) => res.redirect('/ingest/admin'))
app.get(['/podcasts', '/podcasts.html'], (req, res) => res.redirect('/ingest/podcasts'))

// Silence favicon requests
app.get('/favicon.ico', (req, res) => res.status(204).end())

// Global error handler — ensures every unhandled error returns JSON, never HTML
// Must be registered after all routes so Express routes errors here last
app.use((err, req, res, _next) => {
  const status = err.status || err.statusCode || 500
  console.error(`[${req.method} ${req.path}]`, err.message)
  res.status(status).json({ error: err.message || 'Internal server error' })
})

app.listen(PORT, () => {
  console.log(`Gallo Ingest running on http://localhost:${PORT}`)
  console.log(`  Admin:  http://localhost:${PORT}/ingest/admin`)
  // Keep the Vision index current without anyone pressing Reindex: each tick
  // picks up folders that have appeared and refreshes the stalest known ones
  // within a small budget. Set VISION_INDEX_AUTO_MS=0 to switch it off.
  const visionIndexCache = path.join(process.cwd(), 'tmp', 'vision-index.json')
  startVisionIndexAutoRefresh({ cacheFile: visionIndexCache })
  // Catch albums added outside the app (Cyberduck): a cheap delimiter walk of
  // the album roots that splices in any folder the index does not yet hold, so
  // an external upload becomes searchable in Add Album within a sweep or two.
  // Set VISION_DETECT_MS=0 to switch it off. See lib/gallo-vision-link.js.
  startVisionNewAlbumSweep({ cacheFile: visionIndexCache })
})

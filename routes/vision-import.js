// routes/vision-import.js — the Add Album tab: build a complete MAM
// Catalogue album (one Tape Files Master record + one song record per track)
// from one or more Vision folders (vinyl A/B sides may live in separate
// folders) plus the metadata cache (Gallo_Metadata_Extract),
// writing Audio_URL so playback works immediately, exactly like the CYL 1054 /
// TJL 13000 pilot records.
//
// Two endpoints, one shared planner:
//   POST /preview — dry run. Lists the folder's audio, looks up the catalogue's
//                   tracks in the metadata cache, matches rows ↔ files by
//                   normalised title, and reports what WOULD be created.
//                   Blocked (409-shaped payload) if the catalogue already has
//                   MAM records — this tab never appends to an existing album.
//   POST /create  — re-runs the same plan server-side (never trusts a stale
//                   browser payload), then writes: Tape Files Master first,
//                   then each song record sequentially. createMamSong's
//                   read-back verify covers Audio_URL.
import { Router } from 'express'
import express from 'express'
import { adminAuth } from '../lib/admin-auth.js'
import { visionStatus, visionList } from '../lib/vision-drive.js'
import { loadMetadata, lookupAlbumTracks, getStatus } from '../lib/metadata-cache.js'
import { normTitle } from '../lib/gallo-vision-link.js'
import { fuzzyScore } from '../lib/fuzzy-match.js'
// MAM is the canonical catalogue and the only write target: Gallo Catalogue
// was reachable with target:'gallo' until 2026-11-24, and is read-only now.
import { mamSession, makeIdAllocator, freeAlbumId, findMamAlbum, createMamAlbum, createMamSong } from '../lib/fm-mam-write.js'
import { findMamRecordsByCatalogue } from '../lib/fm-mam.js'
import { languageParts } from '../lib/language-codes.js'
import { readVisionWavInfo, buildSoundInfoBlock, computeVisionMd5 } from '../lib/wav-info.js'
import { songLengthSeconds, songLengthToFmTime } from '../lib/song-length.js'

const router = Router()
const AUDIO_RE = /\.(wav|flac|aif|aiff|mp3|m4a)$/i
// The formats that count as a master. m4a is an MP4 container — lossy — and
// must never be ingested as the master when a WAV exists.
const LOSSLESS_RE = /\.(wav|flac|aif|aiff)$/i

const yearOf = (s) => {
  const m = String(s || '').match(/(\d{4})/)
  return m ? m[1] : null
}

// Minimum similarity for a fuzzy claim. Measured on real titles: typos score
// 0.93+ ("Kuzwe"/"Kuzwa" 0.94, "Umbhulo"/"Umbulo" 0.93), a leading track number
// 0.89, accent differences 1.00, while genuinely different titles sit under 0.2.
// 0.72 sits in that gap with room either side. Extra-word cases ("Zahlangana
// Ngami" vs "Zahlangana Ngami Izangoma", 0.65) score low on raw edit distance
// but the containment pass has already claimed those, so they never reach here.
const FUZZY_MIN = 0.72

/**
 * Match cache rows to the folders' audio files by normalised title.
 *
 * Three passes, narrowing from certain to plausible:
 *   1. exact — so "I Wanna See The Sun" can't steal
 *      "I Wanna See the Sun (Instrumental).wav"
 *   2. containment, longest filename first
 *   3. fuzzy (Levenshtein), for typos and transcription drift between the
 *      metadata and whoever named the WAV
 *
 * The fuzzy pass assigns GLOBALLY BEST-FIRST rather than per row in order:
 * scoring every remaining pair and taking the strongest first stops track 1
 * claiming a file that is a far better match for track 5. Row order should not
 * decide the outcome.
 *
 * Files carry their source folder (A/B sides live in separate folders), so
 * claims are keyed on the full path — same-named files on both sides stay
 * individually claimable.
 *
 * Returns per-row `methods` and `scores` so the preview can show HOW each match
 * was made. A fuzzy match is a guess and the operator should be able to see it.
 */
// "Track 1", "track_02", "Trk 3", "01 Foo", "1. Foo", "01" -> 1, 2, 3, 1, 1, 1.
// Returns null when the name carries no leading position.
function trackNumFromName(name) {
  const base = String(name || '').replace(AUDIO_RE, '').trim()
  let m = base.match(/^(?:track|trk|tr)\s*[._-]?\s*(\d{1,3})$/i)
  if (m) return parseInt(m[1], 10)
  m = base.match(/^(\d{1,3})(?:\b|[._\s-])/)
  if (m) return parseInt(m[1], 10)
  return null
}

function matchTracksToFiles(rows, files) {
  const fileKey  = (f) => `${f.folder}/${f.name}`
  // Drop a leading track number ("01 Beautiful Me" -> "Beautiful Me") for TITLE
  // comparison only. Without it, a plain-numbered file never matches exactly, so
  // a short title that is a substring of a longer track's name grabs the longer
  // file under the longest-first containment tiebreak: BCCDJV 005 "Beautiful Me"
  // stole "05 There's a Beautiful Me in Everyon.wav" and orphaned track 5 (Ian,
  // 2026-09-11). Only 1–2 digits followed by a separator AND a title are peeled,
  // so "1999" or "7" alone are left intact. The raw name still feeds the
  // track-number pass below, so numbered-only files keep matching by position.
  const stripLeadNum = (s) => String(s).replace(/^\s*\d{1,2}[\s._-]+(?=\S)/, '')
  const fileNorm = (f) => normTitle(stripLeadNum(f.matchName || f.name)) // matchName = title segment in flat folders
  // Space-insensitive form for containment. A WAV named "I-SURPRISE" normalises
  // to "i surprise" while the title "iSurprise" normalises to "isurprise" — the
  // lone space defeats a literal substring test, so a track that only differs in
  // hyphenation/spacing from its file went unmatched (Ian, 2026-09-04, CDIZI 130
  // "iSurprise"). Collapsing both to alphanumerics-only repairs that whole class.
  // Only ADDS matches over the plain form (a token-substring is still a substring
  // once spaces are dropped), and a length floor keeps a 1–2 char title from
  // matching everything.
  const squash = (s) => s.replace(/[^a-z0-9]/g, '')
  const contains = (want, f) => {
    const w = squash(want), nf = squash(fileNorm(f))
    return w.length >= 3 && (nf.includes(w) || w.includes(nf))
  }
  const claimed = new Map() // folder/name → row index
  const matches = new Array(rows.length).fill(null)
  const methods = new Array(rows.length).fill(null)
  const scores  = new Array(rows.length).fill(null)

  rows.forEach((row, i) => {
    const want = normTitle(row.track_name)
    if (!want) return
    const hit = files.find(f => !claimed.has(fileKey(f)) && fileNorm(f) === want)
    if (hit) { claimed.set(fileKey(hit), i); matches[i] = hit; methods[i] = 'exact'; scores[i] = 1 }
  })

  rows.forEach((row, i) => {
    if (matches[i]) return
    const want = normTitle(row.track_name)
    if (!want) return
    const candidates = files
      .filter(f => !claimed.has(fileKey(f)))
      .filter(f => contains(want, f))
      .sort((a, b) => fileNorm(b).length - fileNorm(a).length)
    if (candidates.length) {
      claimed.set(fileKey(candidates[0]), i); matches[i] = candidates[0]
      methods[i] = 'contains'; scores[i] = fuzzyScore(want, fileNorm(candidates[0]))
    }
  })

  // Pass 4 — track number. When files are named "Track 1", "01", "Trk 3" and
  // the like, the filename carries NO title signal at all and position is the
  // only thing linking a row to a file. Mirrors the FM Submit tab's pass 3,
  // which falls back to a number when name matching fails — though its
  // extractor is parseInt(filename), so it reads "01 Foo.wav" and not
  // "Track 1.wav". This handles both.
  //
  // Runs BEFORE fuzzy on purpose: "Track 1" against a real title scores near
  // zero, so fuzzy cannot rescue these, and a generic name must never be
  // fuzzy-matched to a title it merely resembles.
  const numbered = rows.some((r, i) => !matches[i]) &&
                   files.some(f => !claimed.has(fileKey(f)) && trackNumFromName(f.matchName || f.name) != null)
  if (numbered) {
    rows.forEach((row, i) => {
      if (matches[i]) return
      const want = Number(row.seq)
      if (!Number.isFinite(want)) return
      const hit = files.find(f => {
        if (claimed.has(fileKey(f))) return false
        const n = trackNumFromName(f.matchName || f.name)
        // Bounded by the tracklist: a title like "7 Seconds.wav" yields 7 and
        // could otherwise steal seq 7, while "1999.wav" yields 1999 and is
        // harmlessly out of range.
        return n != null && n === want && n <= rows.length
      })
      if (hit) { claimed.set(fileKey(hit), i); matches[i] = hit; methods[i] = 'track #'; scores[i] = null }
    })
  }

  const pairs = []
  rows.forEach((row, i) => {
    if (matches[i]) return
    const want = normTitle(row.track_name)
    if (!want) return
    for (const f of files) {
      if (claimed.has(fileKey(f))) continue
      const s = fuzzyScore(want, fileNorm(f))
      if (s >= FUZZY_MIN) pairs.push({ i, f, s })
    }
  })
  pairs.sort((a, b) => b.s - a.s)
  for (const p of pairs) {
    if (matches[p.i] || claimed.has(fileKey(p.f))) continue
    claimed.set(fileKey(p.f), p.i); matches[p.i] = p.f
    methods[p.i] = 'fuzzy'; scores[p.i] = p.s
  }

  return { matches, methods, scores, unmatchedFiles: files.filter(f => !claimed.has(fileKey(f))) }
}

/** Build the full import plan. Throws {status, message} on bad input. */
async function buildPlan({ folder, folders, catalogue, artist, album, target = 'mam' }) {
  target = 'mam'   // Gallo Catalogue is read-only (2026-11-24)
  const fail = (status, message) => { throw Object.assign(new Error(message), { status }) }

  // One or several folders (vinyl A/B sides often live in separate folders,
  // e.g. …_ML 4090A and …_ML 4090B). Accept `folders` (array) or `folder`.
  const folderList = [...new Set(
    (Array.isArray(folders) ? folders : [folder])
      .map(f => String(f || '').trim().replace(/\/+$/, ''))
      .filter(Boolean)
      .map(f => f.startsWith('/') ? f : '/' + f)
  )]
  catalogue = String(catalogue || '').trim()
  artist    = String(artist    || '').trim()
  album     = String(album     || '').trim()
  if (!folderList.length) fail(400, 'At least one Vision folder path is required')
  if (!catalogue) fail(400, 'Catalogue number is required')
  // A slash means a folder path landed in the wrong field — catch it here
  // rather than letting it fail as "catalogue not found in the cache".
  if (catalogue.includes('/')) fail(400, `"${catalogue}" looks like a folder path, not a catalogue number — check the fields`)
  if (!artist)    fail(400, 'Artist name is required')
  if (!album)     fail(400, 'Album title is required')
  if (!visionStatus().configured) fail(503, 'Vision drive is not configured')

  // 1. The folders' audio files, each tagged with its source folder.
  //
  // Two Vision layouts exist. Rendered Files is folder-per-album (plain track
  // filenames); the GalloImports folders are FLAT — thousands of files from
  // many albums named Artist_Album_CAT_Track.wav. When any filename in a
  // folder carries the entered catalogue number, we treat the folder as flat:
  // only those files take part, and title matching runs on the track segment
  // AFTER the catalogue (the Artist_Album_CAT prefix would otherwise cause
  // cross-album title collisions).
  const squashKey = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '')
  const normCat = squashKey(catalogue)
  const normAlb = squashKey(album)
  // Pull the TITLE out of an underscore-structured filename by taking the
  // segments after a known anchor — the catalogue OR the album. The GalloImports
  // dumps name files Artist_Album_CAT_Track.wav; the CCA-MAD submissions name
  // them Artist_Album_Title.wav (no catalogue in the WAV — only the sleeve .jpg
  // carries it, e.g. GMJVEP 90215). In BOTH the Artist_Album_ prefix must be
  // stripped, or the album name — which sits in every filename — collides with
  // any track titled after the album. GMJVEP 90215 "Shona Man" grabbed the
  // longest "…Shona Man…" file (the Todii (Live) master) and orphaned Todii
  // (Ian, 2026-09-10). Anchoring on the album (present as a segment in every
  // file) fixes it; the whole name is kept when neither anchor is a segment, so
  // folder-per-album layouts with plain track filenames are untouched.
  const afterAnchor = (name, key) => {
    if (!key) return null
    const segs = name.replace(AUDIO_RE, '').split('_')
    const i = segs.findIndex(s => squashKey(s) === key)
    return i >= 0 && i < segs.length - 1 ? segs.slice(i + 1).join('_') : null
  }
  const titlePartAfterCat = (name) => afterAnchor(name, normCat) ?? afterAnchor(name, normAlb) ?? name
  const files = []
  const folderCounts = []
  for (const dirGiven of folderList) {
    let dir = dirGiven
    let { entries } = await visionList(dir).catch(e => fail(502, `Vision folder list failed for ${dir}: ${e.message}`))
    let audio = (entries || []).filter(e => e.type === 'file' && AUDIO_RE.test(e.name))

    // Prefer the masters. Some albums keep lossy copies in the album-named
    // folder and the WAVs in a subfolder beside them — e.g.
    //   izingane zamakhuze/amathambo/  8 x .m4a
    //   izingane zamakhuze/WAV/        8 x .wav
    // Pointing at the album folder would otherwise ingest the m4a as if it were
    // the master. If this folder has no lossless audio but a subfolder does,
    // switch to it. One level only, and only when the current folder offers
    // nothing lossless — an album that already has WAVs is left alone.
    // Bounded: the lookaside below issues extra Vision LISTs, and an unbounded
    // one can stall the whole preview. Skipped entirely for flat folders (the
    // GalloImports dumps hold thousands of files and their parent more still),
    // capped at a handful of candidates, and every call is raced against a
    // timeout so a slow LIST degrades to "no master found" instead of hanging.
    const FLAT_FOLDER = (entries || []).length > 200
    const LOOKASIDE_MS = 4000
    const listQuick = (path) => Promise.race([
      visionList(path).catch(() => ({ entries: [] })),
      new Promise(r => setTimeout(() => r({ entries: [], timedOut: true }), LOOKASIDE_MS)),
    ])

    if (!FLAT_FOLDER && audio.length && !audio.some(f => LOSSLESS_RE.test(f.name))) {
      const subs = (entries || []).filter(e => e.type === 'dir')
      // A folder actually called WAV wins over any other candidate.
      subs.sort((a, b) => (/^wavs?$/i.test(b.name) ? 1 : 0) - (/^wavs?$/i.test(a.name) ? 1 : 0))
      const candidates = subs.map(s => ({ name: s.name, path: `${dir.replace(/\/+$/, '')}/${s.name}` }))

      // …and beside them. The real layout puts the masters in a SIBLING:
      //   izingane zamakhuze/amathambo/  8 x .m4a   <- the album folder
      //   izingane zamakhuze/WAV/        8 x .wav   <- the masters
      // Only a sibling explicitly named WAV/WAVS is considered. Any other
      // sibling is a different album, and guessing across albums would be far
      // worse than importing nothing.
      const parent = dir.replace(/\/+$/, '').split('/').slice(0, -1).join('/')
      if (parent) {
        const pr = await listQuick(parent)
        if (pr.timedOut) console.warn(`[vision-import] parent listing timed out for ${dirGiven} — skipping the WAV lookaside`)
        for (const e of (pr.entries || [])) {
          if (e.type === 'dir' && /^wavs?$/i.test(e.name)) candidates.push({ name: e.name, path: `${parent}/${e.name}`, sibling: true })
        }
      }

      for (const c of candidates.slice(0, 8)) {
        const r = await listQuick(c.path)
        const subAudio = (r.entries || []).filter(e => e.type === 'file' && AUDIO_RE.test(e.name))
        if (subAudio.some(f => LOSSLESS_RE.test(f.name))) {
          console.log(`[vision-import] ${dirGiven}: no lossless audio here, using ${c.sibling ? 'sibling ' : ''}${c.name}/ (${subAudio.length} file(s))`)
          dir = c.path; entries = r.entries; audio = subAudio
          break
        }
      }
    }

    // Same track delivered twice — keep the lossless copy, drop the lossy one.
    const byBase = new Map()
    for (const f of audio) {
      const base = f.name.replace(AUDIO_RE, '').toLowerCase()
      const prev = byBase.get(base)
      if (!prev || (LOSSLESS_RE.test(f.name) && !LOSSLESS_RE.test(prev.name))) byBase.set(base, f)
    }
    if (byBase.size < audio.length) {
      console.log(`[vision-import] ${dir}: ${audio.length - byBase.size} lossy duplicate(s) ignored in favour of the lossless copy`)
      audio = [...byBase.values()]
    }
    const catFiles = normCat
      ? audio.filter(f => f.name.toLowerCase().replace(/[^a-z0-9]+/g, '').includes(normCat))
      : []
    const use = catFiles.length ? catFiles : audio
    folderCounts.push({ folder: dir, audioFiles: use.length, totalAudio: audio.length, filteredByCatalogue: !!catFiles.length })
    // Always resolve the title segment — titlePartAfterCat keeps the whole name
    // when neither the catalogue nor the album is an underscore segment, so
    // plain track filenames (folder-per-album) are unchanged, while
    // Artist_Album_Title submissions get their prefix stripped.
    for (const f of use) files.push({ name: f.name, size: f.size, folder: dir, matchName: titlePartAfterCat(f.name) })
  }
  if (!files.length) fail(404, `No audio files found in ${folderList.join(' + ')}`)

  // 2. The catalogue's track rows from the metadata cache. The cache loads at
  // boot (routes/ingest.js); only trigger a load when that hasn't finished —
  // reloading per-request would re-pull the whole extract from S3 every click.
  if (!getStatus().loaded) await loadMetadata()
  const rows = lookupAlbumTracks(catalogue)
  if (!rows.length) fail(404, `Catalogue "${catalogue}" not found in the metadata cache — add it via the Cache Viewer first`)

  // 3. Duplicate guard — this tab only creates brand-new albums. Ask the
  // database we are about to WRITE to: checking a different one while creating
  // would happily import everything twice.
  const existing = await (findMamRecordsByCatalogue(catalogue)
  ).catch(e => fail(502, `FM duplicate check failed: ${e.message}`))
  if (existing.length) {
    return {
      blocked: true,
      target,
      existingCount: existing.length,
      existing: existing.slice(0, 30).map(r => ({
        fm_record_id: r.fm_record_id, title: r.title, isrc: r.isrc, sequence_no: r.sequence_no,
      })),
    }
  }

  // 4. Match rows ↔ files and shape the per-track create metadata.
  const { matches, methods, scores, unmatchedFiles } = matchTracksToFiles(rows, files)
  const first = rows[0]
  const tracks = rows.map((row, i) => {
    const file = matches[i]
    return {
      seq:        row.seq ?? null,
      title:      row.track_name,
      isrc:       row.isrc,
      duration:   row.duration,
      wav:        file ? file.name : null,
      wav_folder: file ? file.folder : null,
      match_method: methods[i],
      match_score:  scores[i] == null ? null : Math.round(scores[i] * 100) / 100,
      size:       file ? file.size : null,
      audio_url:  file ? `${file.folder}/${file.name}`.normalize('NFC') : null,
      metadata: {
        title:                 row.track_name,
        artist:                row.track_artist || artist,
        album_artist:          row.album_artist || artist,
        featured_artist:       row.featured_artist,
        album:                 album,
        catalogue_no:          catalogue,
        isrc:                  row.isrc,
        barcode:               row.barcode,
        sequence_no:           row.seq,
        duration:              row.duration,
        genre:                 row.genre,
        language:              row.audio_language || row.language,
        composers:             row.composer,
        producers:             row.producer,
        publishers:            row.publisher,
        label:                 row.label,
        p_line:                row.p_line,
        c_line:                row.c_line,
        release_date:          row.release_date,
        original_release_date: row.original_release_date,
        parental:              row.parental,
        rights_territories:    row.rights_territories,
        year:                  yearOf(row.release_date || row.original_release_date),
        audio_url:             file ? `${file.folder}/${file.name}`.normalize('NFC') : null,
        // Deliberately NO wav_filename: the FM 'Filename' field must stay
        // empty on Add Album records (Ian, 2026-07-24) — Audio_URL is the
        // audio reference. audio_hash_md5 is computed at create time.
      },
    }
  })

  const tapeMeta = {
    album_artist:          first.album_artist || artist,
    album:                 album,
    catalogue_no:          catalogue,
    barcode:               first.barcode,
    year:                  yearOf(first.release_date || first.original_release_date),
    release_date:          first.release_date,
    original_release_date: first.original_release_date,
    genre:                 first.genre,
    language:              first.audio_language || first.language,
    rights_territories:    first.rights_territories,
    parental:              first.parental,
    label:                 first.label,
    p_line:                first.p_line,
    c_line:                first.c_line,
    publishers:            first.publisher,
  }

  return {
    blocked: false,
    target,
    folders: folderList, folderCounts, catalogue, artist, album,
    tapeMeta, tracks,
    matchedCount:   tracks.filter(t => t.wav).length,
    unmatchedRows:  tracks.filter(t => !t.wav).length,
    unmatchedFiles: unmatchedFiles.map(f => ({ name: f.name, size: f.size, folder: f.folder })),
  }
}

const publicTrack = ({ metadata, ...t }) => t // strip the FM payload from responses

router.post('/preview', adminAuth, express.json(), async (req, res) => {
  const t0 = Date.now()
  try {
    const plan = await buildPlan(req.body || {})
    console.log(`[vision-import] preview ${req.body?.catalogue}: ok in ${Date.now() - t0}ms${plan.blocked ? ' (blocked)' : ''}`)
    if (plan.blocked) return res.json({ ok: true, blocked: true, existingCount: plan.existingCount, existing: plan.existing })
    res.json({
      ok: true, blocked: false,
      folders: plan.folders, folderCounts: plan.folderCounts, catalogue: plan.catalogue,
      matchedCount: plan.matchedCount, unmatchedRows: plan.unmatchedRows,
      tracks: plan.tracks.map(publicTrack),
      unmatchedFiles: plan.unmatchedFiles,
    })
  } catch (e) {
    console.error(`[vision-import] preview ${req.body?.catalogue} FAILED after ${Date.now() - t0}ms:`, e.message)
    res.status(e.status || 500).json({ error: e.message })
  }
})

router.post('/create', adminAuth, express.json(), async (req, res) => {
  const includeUnmatched = req.body?.includeUnmatched !== false
  try {
    const plan = await buildPlan(req.body || {})
    if (plan.blocked) {
      const where = 'Music Arena Master'
      return res.status(409).json({ error: `Catalogue "${req.body?.catalogue}" already has ${plan.existingCount} record(s) in ${where} — refusing to create duplicates`, existing: plan.existing })
    }

    const toCreate = plan.tracks.filter(t => t.wav || includeUnmatched)
    if (!toCreate.length) return res.status(400).json({ error: 'Nothing to create — no cache rows matched the folder\'s audio' })

    const target = plan.target
    console.log(`[vision-import] CREATE (${target}) ${plan.catalogue} — "${plan.album}" by ${plan.artist}: ${toCreate.length} song record(s) (${plan.matchedCount} with audio), folder(s) ${plan.folders.join(' + ')}`)

    let mam = null, ids = null, albumID = null, tapeRecordId = null
    if (target === 'mam') {
      mam = await mamSession()
      // Belt and braces over the plan's check, which looked for SONGS: an album
      // shell with no songs would otherwise be duplicated.
      if (await findMamAlbum(mam, plan.catalogue)) {
        await mam.logout()
        return res.status(409).json({ error: `Catalogue "${plan.catalogue}" already has an album in Music Arena Master — refusing to create a duplicate` })
      }
      // One id allocation for the whole run; re-reading the max per record
      // would race itself into duplicate MasterIDs.
      ids = await makeIdAllocator(mam)
      albumID = await freeAlbumId(mam, plan.catalogue)
      const cat = String(plan.catalogue).trim()
      tapeRecordId = await createMamAlbum(mam, {
        ...plan.tapeMeta, catalogue_no: cat, track_count: toCreate.length,
        language: languageParts(plan.tapeMeta.language).name,
      })
      console.log(`[vision-import] MAM album created: ${albumID} (record ${tapeRecordId}), ids from MAST${ids.startedAt.master}`)
    } else {
      // Unreachable: target is pinned to 'mam'. Left as a loud failure so a
      // future change cannot quietly start writing to Gallo again.
      throw new Error('Gallo Catalogue is read-only — Vision imports land in Music Arena Master')
    }

    // Song records sequentially — keeps FM Data API load sane and the log readable.
    const results = []
    for (const t of toCreate) {
      try {
        // Fill "Audio details" (the Media_GetSoundInfo block, from the WAV
        // header) and AudioHashSum (MD5, streamed over the whole file). A
        // read failure never blocks the create — that field just stays empty.
        if (t.audio_url) {
          // The header is read for Gallo's "Audio details" block (MAM has no
          // such field) and, on either target, to fill Duration from the WAV
          // when the metadata cache has no usable length for the track.
          const needDuration = songLengthSeconds(t.metadata.duration) == null
          if (target === 'gallo' || needDuration) {
            try {
              const read = await readVisionWavInfo(t.audio_url)
              if (read && target === 'gallo') t.metadata.audio_details = buildSoundInfoBlock(read.info, { modified: read.modified })
              const sec = read?.info?.durationSec
              if (needDuration && sec > 0) {
                t.metadata.duration = songLengthToFmTime(Math.round(sec))
                t.duration_source = 'wav'
                console.log(`[vision-import] duration ${t.title}: ${t.metadata.duration} (from WAV header — none in cache)`)
              }
            } catch (e) {
              console.warn(`[vision-import] WAV header read failed for ${t.title}: ${e.message}`)
            }
          }
          try {
            const tHash = Date.now()
            t.metadata.audio_hash_md5 = await computeVisionMd5(t.audio_url)
            console.log(`[vision-import] md5 ${t.title}: ${t.metadata.audio_hash_md5} (${Date.now() - tHash}ms)`)
          } catch (e) {
            console.warn(`[vision-import] md5 failed for ${t.title}: ${e.message}`)
          }
        }
        let fmRecordId
        if (target === 'mam') {
          const lang = languageParts(t.metadata.language)
          fmRecordId = await createMamSong(mam, {
            ...t.metadata,
            catalogue_no: String(plan.catalogue).trim(),
            album_id: albumID,
            master_id: ids.nextMaster(),
            recording_id: ids.nextRecording(),
            sources: 'vision',
            match_method: t.match_method || 'title',
            language: lang.name, language_code: lang.code,
          })
        } else {
          throw new Error('Gallo Catalogue is read-only')
        }
        results.push({ ...publicTrack(t), fmRecordId, ok: true, audioDetails: !!t.metadata.audio_details, audioHash: t.metadata.audio_hash_md5 || null })
      } catch (e) {
        console.warn(`[vision-import] ✗ ${t.title}: ${e.message}`)
        results.push({ ...publicTrack(t), ok: false, error: e.message })
      }
    }

    const created = results.filter(r => r.ok).length
    const failed  = results.length - created
    if (mam) await mam.logout()
    console.log(`[vision-import] DONE ${plan.catalogue}: ${target === 'mam' ? 'album ' + albumID : 'tape ' + tapeRecordId}, ${created} song(s) created${failed ? `, ${failed} FAILED` : ''}`)
    res.json({ ok: failed === 0, target, albumID, tapeRecordId, created, failed, results })
  } catch (e) {
    console.error('[vision-import] create failed:', e.message)
    res.status(e.status || 500).json({ error: e.message })
  }
})

export default router

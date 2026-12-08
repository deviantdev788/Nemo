import {
  registerInferenceWorker,
  runScheduledInference
} from '../media/inferenceScheduler.js'

export const OCR_INDEX_VERSION = 1
const OCR_BATCH_SIZE = 1
const MAX_BLOB_OCR_BYTES = 25 * 1024 * 1024

const VIDEO_EXT_RE = /\.(mp4|m4v|mov|webm|mkv|3gp|avi|mpeg|mpg)$/i

export function isImageForOcr(item) {
  if (!item) return false
  const kind = String(item.kind || '').toLowerCase()
  const type = String(item.type || item.mimeType || item.mime_type || '').toLowerCase()
  const name = String(item.name || '').toLowerCase()

  if (kind === 'video' || type.startsWith('video/') || VIDEO_EXT_RE.test(name)) {
    return false
  }
  if (kind === 'image' || type.startsWith('image/')) {
    return true
  }
  return /\.(jpe?g|png|webp|bmp|gif|heic|heif|avif)$/i.test(name)
}

export function normalizeOcrText(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
}

export function buildOcrFingerprint(item) {
  if (!item) return ''
  const size = Number(item.size) || Number(item.file?.size) || 0
  const modified = Number(item.modifiedAt) || Number(item.file?.lastModified) || Number(item.createdAt) || 0
  return `${size}:${modified}`
}

export function needsOcrIndexing(item, existingRecord) {
  if (!isImageForOcr(item)) return false
  if (!existingRecord) return true
  if (existingRecord.ocrVersion !== OCR_INDEX_VERSION) return true
  if (existingRecord.fingerprint !== buildOcrFingerprint(item)) return true
  return false
}

export function selectPendingOcrItems(mediaList, ocrRecordMap) {
  if (!Array.isArray(mediaList)) return []
  return mediaList
    .filter((item) => item && (item.source === 'android' || item.file))
    .filter((item) => needsOcrIndexing(item, ocrRecordMap?.get(item.id)))
    .sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0))
}

export function matchesMediaSearch(item, normalizedQuery, options = {}) {
  if (!normalizedQuery) return true
  const nameMatch = String(item?.name || '').toLowerCase().includes(normalizedQuery)
  if (nameMatch) return true

  const { ocrSearchEnabled = true, ocrTextById } = options
  if (!ocrSearchEnabled || !ocrTextById || !isImageForOcr(item)) {
    return false
  }

  const normalizedText = ocrTextById.get(item.id)
  return Boolean(normalizedText && normalizedText.includes(normalizedQuery))
}

function readBlobAsBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result || ''))
    reader.onerror = () => reject(reader.error || new Error('Could not read image blob.'))
    reader.readAsDataURL(blob)
  })
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export async function runIncrementalOcrIndex({
  mediaList,
  existingRecordsMap,
  plugin,
  isNative,
  persistRecords,
  onBatchComplete,
  onStatusChange,
  shouldStop = () => false,
  shouldPause = () => false,
  enabled = true
}) {
  const imageItems = (mediaList || []).filter(isImageForOcr)
  const pending = selectPendingOcrItems(imageItems, existingRecordsMap)

  const countDone = () => {
    let indexed = 0
    let failed = 0
    for (const item of imageItems) {
      const rec = existingRecordsMap.get(item.id)
      if (!rec) continue
      if (rec.status === 'error' || rec.status === 'unreadable' || rec.status === 'unsupported') {
        failed += 1
      } else if (rec.status === 'done' || rec.status === 'empty') {
        indexed += 1
      }
    }
    return { indexed, failed }
  }

  const initialCounts = countDone()
  const initialPhase = pending.length === 0
    ? 'completed'
    : !enabled
      ? 'disabled'
      : 'pending'
  onStatusChange?.({
    running: false,
    phase: initialPhase,
    totalImages: imageItems.length,
    indexedCount: initialCounts.indexed,
    failedCount: initialCounts.failed,
    pendingCount: pending.length
  })

  if (!isNative || !plugin || !enabled || pending.length === 0) {
    return {
      phase: initialPhase,
      pendingCount: pending.length
    }
  }

  const isPaused = () => shouldPause()
    || (typeof document !== 'undefined' && document.visibilityState === 'hidden')
  let processedCount = 0
  const schedulerWorker = registerInferenceWorker('ocr')

  try {
  for (let i = 0; i < pending.length; i += OCR_BATCH_SIZE) {
    if (shouldStop()) break

    const batch = pending.slice(i, i + OCR_BATCH_SIZE)
    const androidBatch = batch.filter((item) => item.source === 'android' && item.uri)
    const blobBatch = batch.filter((item) => item.source !== 'android' && item.file)
    const itemById = new Map(batch.map((item) => [String(item.id), item]))
    const newRecords = []

    let pauseReported = false
    while (isPaused() && !shouldStop()) {
      schedulerWorker.setEligible(false)
      if (!pauseReported) {
        const counts = countDone()
        onStatusChange?.({
          running: false,
          phase: 'paused',
          totalImages: imageItems.length,
          indexedCount: counts.indexed,
          failedCount: counts.failed,
          pendingCount: pending.length - processedCount
        })
        pauseReported = true
      }
      await delay(250)
    }
    if (shouldStop()) break

    const beforeBatchCounts = countDone()
    onStatusChange?.({
      running: false,
      phase: 'pending',
      totalImages: imageItems.length,
      indexedCount: beforeBatchCounts.indexed,
      failedCount: beforeBatchCounts.failed,
      pendingCount: pending.length - processedCount
    })

    if (androidBatch.length > 0) {
      try {
        const response = await runScheduledInference(
          schedulerWorker,
          () => plugin.recognizeImageText({
            items: androidBatch.map((item) => ({
              id: String(item.id),
              uri: item.uri,
              mimeType: item.type || ''
            }))
          }),
          {
            shouldStop,
            shouldPause: isPaused,
            onWaiting: () => onStatusChange?.({
              running: false,
              phase: 'pending',
              totalImages: imageItems.length,
              indexedCount: countDone().indexed,
              failedCount: countDone().failed,
              pendingCount: pending.length - processedCount
            }),
            onProcessing: () => onStatusChange?.({
              running: true,
              phase: 'processing',
              totalImages: imageItems.length,
              indexedCount: countDone().indexed,
              failedCount: countDone().failed,
              pendingCount: pending.length - processedCount
            }),
            onPaused: () => onStatusChange?.({
              running: false,
              phase: 'paused',
              totalImages: imageItems.length,
              indexedCount: countDone().indexed,
              failedCount: countDone().failed,
              pendingCount: pending.length - processedCount
            })
          }
        )
        if (shouldStop()) break
        if (!response) throw new Error('OCR inference returned no result.')

        const results = Array.isArray(response?.results) ? response.results : []
        for (const res of results) {
          const item = itemById.get(String(res.id))
          if (!item) continue
          const rawText = String(res.text || '').trim()
          newRecords.push({
            id: item.id,
            text: rawText,
            normalizedText: normalizeOcrText(rawText),
            status: res.status || (rawText ? 'done' : 'empty'),
            fingerprint: buildOcrFingerprint(item),
            ocrVersion: OCR_INDEX_VERSION,
            updatedAt: Date.now(),
            error: res.error || null
          })
        }
      } catch (error) {
        if (shouldStop()) break
        for (const item of androidBatch) {
          newRecords.push({
            id: item.id,
            text: '',
            normalizedText: '',
            status: 'error',
            fingerprint: buildOcrFingerprint(item),
            ocrVersion: OCR_INDEX_VERSION,
            updatedAt: Date.now(),
            error: error?.message || 'OCR batch failed'
          })
        }
      }
    }

    for (const item of blobBatch) {
      if (shouldStop()) break
      if (item.file.size > MAX_BLOB_OCR_BYTES) {
        newRecords.push({
          id: item.id,
          text: '',
          normalizedText: '',
          status: 'unsupported',
          fingerprint: buildOcrFingerprint(item),
          ocrVersion: OCR_INDEX_VERSION,
          updatedAt: Date.now(),
          error: 'Image exceeds OCR size limit.'
        })
        continue
      }

      try {
        const base64 = await readBlobAsBase64(item.file)
        if (shouldStop()) break
        const res = await runScheduledInference(
          schedulerWorker,
          () => plugin.recognizeImageData({
            id: String(item.id),
            base64
          }),
          {
            shouldStop,
            shouldPause: isPaused,
            onWaiting: () => onStatusChange?.({
              running: false,
              phase: 'pending',
              totalImages: imageItems.length,
              indexedCount: countDone().indexed,
              failedCount: countDone().failed,
              pendingCount: pending.length - processedCount
            }),
            onProcessing: () => onStatusChange?.({
              running: true,
              phase: 'processing',
              totalImages: imageItems.length,
              indexedCount: countDone().indexed,
              failedCount: countDone().failed,
              pendingCount: pending.length - processedCount
            }),
            onPaused: () => onStatusChange?.({
              running: false,
              phase: 'paused',
              totalImages: imageItems.length,
              indexedCount: countDone().indexed,
              failedCount: countDone().failed,
              pendingCount: pending.length - processedCount
            })
          }
        )
        if (shouldStop()) break
        if (!res) throw new Error('OCR inference returned no result.')
        const rawText = String(res?.text || '').trim()
        newRecords.push({
          id: item.id,
          text: rawText,
          normalizedText: normalizeOcrText(rawText),
          status: res?.status || (rawText ? 'done' : 'empty'),
          fingerprint: buildOcrFingerprint(item),
          ocrVersion: OCR_INDEX_VERSION,
          updatedAt: Date.now(),
          error: res?.error || null
        })
      } catch (error) {
        if (shouldStop()) break
        newRecords.push({
          id: item.id,
          text: '',
          normalizedText: '',
          status: 'error',
          fingerprint: buildOcrFingerprint(item),
          ocrVersion: OCR_INDEX_VERSION,
          updatedAt: Date.now(),
          error: error?.message || 'OCR failed'
        })
      }
    }

    if (newRecords.length > 0) {
      for (const record of newRecords) {
        existingRecordsMap.set(record.id, record)
      }
      await persistRecords(newRecords)
    }

    processedCount += batch.length
    if (newRecords.length > 0) {
      onBatchComplete?.(newRecords)
    }

    if (shouldStop()) break
    const counts = countDone()
    const remaining = Math.max(0, pending.length - processedCount)
    onStatusChange?.({
      running: false,
      phase: remaining > 0 ? 'pending' : 'completed',
      totalImages: imageItems.length,
      indexedCount: counts.indexed,
      failedCount: counts.failed,
      pendingCount: remaining
    })

    if (remaining > 0) await delay(0)
  }

  const finalCounts = countDone()
  const remaining = Math.max(0, pending.length - processedCount)
  const finalPhase = remaining > 0
    ? (shouldStop() || isPaused() ? 'paused' : 'pending')
    : 'completed'
  onStatusChange?.({
    running: false,
    phase: finalPhase,
    totalImages: imageItems.length,
    indexedCount: finalCounts.indexed,
    failedCount: finalCounts.failed,
    pendingCount: remaining
  })
  return { phase: finalPhase, pendingCount: remaining }
  } finally {
    schedulerWorker.unregister()
  }
}

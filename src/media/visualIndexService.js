import {
  buildVisualIndexSourceFingerprint,
  getVisualIndexRecordsBySource,
  isVisualIndexRecordReusable,
  putVisualIndexRecord,
  TINYCLIP_IMAGE_MODEL_FINGERPRINT,
  TINYCLIP_IMAGE_PREPROCESSING_VERSION,
  updateVisualIndexMeta
} from '../storage.js'
import {
  registerInferenceWorker,
  runScheduledInference
} from './inferenceScheduler.js'

function isVideo(item) {
  const type = String(item?.mimeType || item?.type || '').toLowerCase()
  const name = String(item?.name || '').toLowerCase()
  return item?.kind === 'video'
    || type.startsWith('video/')
    || /\.(mp4|m4v|mov|webm|mkv|3gp|avi|mpeg|mpg)$/i.test(name)
}

function sourceOf(item) {
  return item?.source || (item?.file ? 'browser' : item?.uri ? 'android' : '')
}

function isImage(item) {
  const type = String(
    item?.mimeType || item?.type || item?.file?.type || ''
  ).toLowerCase()
  return type.startsWith('image/') || item?.kind === 'image'
}

function createRecordBase(item, source) {
  return {
    id: item.id ?? item.uri,
    uri: item.uri,
    source,
    kind: item.kind,
    name: item.name,
    type: item.type || item.file?.type,
    mimeType: item.mimeType,
    size: Number(item.size ?? item.file?.size) || 0,
    modifiedAt: Number(item.modifiedAt ?? item.file?.lastModified) || 0,
    generationModified: item.generationModified
  }
}

function progressFor(statusById, total, running, paused = false) {
  const counts = {
    totalImages: total,
    indexedCount: 0,
    failedCount: 0,
    inaccessibleCount: 0,
    unsupportedCount: 0,
    pendingCount: 0,
    running,
    paused
  }

  for (const status of statusById.values()) {
    if (status === 'indexed') counts.indexedCount += 1
    else if (status === 'failed') counts.failedCount += 1
    else if (status === 'inaccessible') counts.inaccessibleCount += 1
    else if (status === 'unsupported') counts.unsupportedCount += 1
    else counts.pendingCount += 1
  }

  return counts
}

function normalizeEmbedding(value) {
  if (!Array.isArray(value) && !(value instanceof Float32Array)) return null
  if (value.length !== 512) return null

  const embedding = new Float32Array(value)
  let squaredNorm = 0
  for (const component of embedding) {
    if (!Number.isFinite(component)) return null
    squaredNorm += component * component
  }

  const norm = Math.sqrt(squaredNorm)
  if (!Number.isFinite(norm) || Math.abs(norm - 1) > 1e-3) return null
  return embedding
}

function errorMessage(result, error) {
  if (error) return error instanceof Error ? error.message : String(error)
  return result?.preprocessingError
    || result?.inferenceError
    || 'TinyCLIP image encoding failed.'
}

function failureStatus(message) {
  return /permission|securityexception|access denied|not found|no longer available|inaccessible/i
    .test(message)
    ? 'inaccessible'
    : 'failed'
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

export async function runIncrementalVisualIndex({
  mediaItems,
  encodeImage,
  shouldStop = () => false,
  shouldPause = () => false,
  onProgress = () => {},
  batchSize = 2,
  yieldToMain = () => delay(0),
  scanScope = 'full'
}) {
  const candidates = (Array.isArray(mediaItems) ? mediaItems : [])
    .filter((item) => item && !isVideo(item) && sourceOf(item))
    .filter((item) => item.id !== undefined || item.uri !== undefined)
  const schedulerWorker = registerInferenceWorker('visual')
  try {
  const existingRecords = await getVisualIndexRecordsBySource('android')
  const existingById = new Map(
    existingRecords.map((record) => [record.id, record])
  )
  const reusableIds = new Set()
  for (const item of candidates) {
    const id = item.id ?? item.uri
    const record = existingById.get(id)
    if (sourceOf(item) === 'android' && isVisualIndexRecordReusable(record, item)) {
      reusableIds.add(id)
    }
  }
  existingById.clear()
  existingRecords.length = 0
  schedulerWorker.setEligible(candidates.some((item) => (
    sourceOf(item) === 'android'
    && Boolean(item.uri)
    && isImage(item)
    && !reusableIds.has(item.id ?? item.uri)
  )))

  const statuses = new Map()

  for (const item of candidates) {
    statuses.set(
      item.id ?? item.uri,
      reusableIds.has(item.id ?? item.uri) ? 'indexed' : 'pending'
    )
  }

  const emitProgress = (running, paused = false, phase) => {
    const progress = progressFor(statuses, candidates.length, running, paused)
    onProgress({
      ...progress,
      phase: phase || (paused
        ? 'paused'
        : progress.pendingCount > 0
          ? 'pending'
          : 'completed'),
      scanScope
    })
  }

  const persistProgress = async (running) => {
    const counts = progressFor(statuses, candidates.length, running)
    const progress = {
      ...counts,
      phase: counts.pendingCount === 0
        ? 'completed'
        : running
          ? 'pending'
          : shouldStop()
            ? 'paused'
            : 'pending',
      scanScope
    }
    await updateVisualIndexMeta({
      modelFingerprint: TINYCLIP_IMAGE_MODEL_FINGERPRINT,
      preprocessingVersion: TINYCLIP_IMAGE_PREPROCESSING_VERSION,
      progress
    })
  }

  emitProgress(true)
  await persistProgress(true)
  let processedInBatch = 0

  const waitUntilResumed = async () => {
    if (!shouldPause()) return !shouldStop()
    schedulerWorker.setEligible(false)
    emitProgress(true, true, 'paused')
    while (shouldPause() && !shouldStop()) await delay(250)
    emitProgress(true, false, 'pending')
    return !shouldStop()
  }

  try {
    for (const item of candidates) {
      if (shouldStop()) break
      if (!await waitUntilResumed()) break
      emitProgress(true)

      const id = item.id ?? item.uri
      const source = sourceOf(item)
      const base = createRecordBase(item, source)
      if (reusableIds.has(id)) {
        statuses.set(id, 'indexed')
      } else if (source !== 'android' || !item.uri || !isImage(item)) {
        const reason = source !== 'android' || !item.uri
          ? 'TinyCLIP indexing requires an accessible Android gallery image.'
          : 'This media item is not a supported image.'
        await putVisualIndexRecord({
          ...base,
          status: 'unsupported',
          error: reason
        })
        statuses.set(id, 'unsupported')
      } else {
        await putVisualIndexRecord({
          ...base,
          status: 'pending',
          error: ''
        })

        let result
        let encodingError = null
        try {
          result = await runScheduledInference(
            schedulerWorker,
            () => encodeImage(item.uri),
            {
              shouldStop,
              shouldPause,
              onWaiting: () => emitProgress(true, false, 'pending'),
              onProcessing: () => emitProgress(true, false, 'processing'),
              onPaused: () => emitProgress(true, true, 'paused'),
              onResumed: () => emitProgress(true, false, 'pending')
            }
          )
        } catch (error) {
          encodingError = error
        }

        if (shouldStop()) break

        const embedding = result?.inferenceSucceeded === true
          ? normalizeEmbedding(result.embedding)
          : null
        if (embedding) {
          await putVisualIndexRecord({
            ...base,
            status: 'indexed',
            embedding,
            error: '',
            sourceFingerprint: buildVisualIndexSourceFingerprint(base),
            modelFingerprint: TINYCLIP_IMAGE_MODEL_FINGERPRINT,
            preprocessingVersion: TINYCLIP_IMAGE_PREPROCESSING_VERSION
          })
          statuses.set(id, 'indexed')
        } else {
          const message = errorMessage(result, encodingError)
          const status = failureStatus(message)
          await putVisualIndexRecord({
            ...base,
            status,
            error: message
          })
          statuses.set(id, status)
        }
      }

      emitProgress(true)
      await persistProgress(true)
      processedInBatch += 1
      if (processedInBatch >= Math.max(1, batchSize)) {
        processedInBatch = 0
        await yieldToMain()
      }
    }

    return {
      ...progressFor(statuses, candidates.length, false),
      scanScope
    }
  } finally {
    const hasPending = [...statuses.values()].some((status) => status === 'pending')
    emitProgress(false, false, hasPending
      ? shouldStop() ? 'paused' : 'pending'
      : 'completed')
    await persistProgress(false)
  }
  } finally {
    schedulerWorker.unregister()
  }
}

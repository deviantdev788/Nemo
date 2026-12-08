
const DB_NAME = 'nemo'
const DB_VERSION = 5
const STORE_NAME = 'media'
const ALBUM_STORE = 'albums'
const METADATA_STORE = 'metadata'
const OCR_STORE = 'ocr_index'
const VISUAL_INDEX_STORE = 'visual_index'
const VISUAL_INDEX_META_STORE = 'visual_index_meta'
const VISUAL_INDEX_META_KEY = 'global'
const VISUAL_INDEX_STATUSES = [
  'pending',
  'indexed',
  'failed',
  'inaccessible',
  'unsupported'
]
const VISUAL_INDEX_SOURCES = ['android', 'browser']
const VISUAL_EMBEDDING_SIZE = 512
export const TINYCLIP_IMAGE_MODEL_FINGERPRINT =
  'sha256:d2e3b26e5d490147dfbcdc6dc2546a895fb000a0282c8b3016a5e0ef14e5148b'
export const TINYCLIP_IMAGE_PREPROCESSING_VERSION = 1

function fingerprintNumber(value) {
  if (value === undefined || value === null || value === '') return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

export function buildVisualIndexSourceFingerprint(mediaItem) {
  if (!mediaItem || typeof mediaItem !== 'object') return ''

  const mediaId = mediaItem.id ?? mediaItem.uri
  if (mediaId === undefined || mediaId === null || String(mediaId) === '') {
    return ''
  }

  const source = mediaItem.source
    || (mediaItem.file ? 'browser' : mediaItem.uri ? 'android' : '')
  if (!VISUAL_INDEX_SOURCES.includes(source)) return ''

  const size = fingerprintNumber(mediaItem.size ?? mediaItem.file?.size)
  const modifiedAt = fingerprintNumber(
    mediaItem.modifiedAt ?? mediaItem.file?.lastModified
  )
  const generationModified = fingerprintNumber(mediaItem.generationModified)
  const mimeType = [
    mediaItem.mimeType,
    mediaItem.type,
    mediaItem.file?.type
  ].find((value) => typeof value === 'string' && value.trim())
    ?.trim()
    .toLowerCase() || ''

  if (size === null || modifiedAt === null || !mimeType) return ''

  return JSON.stringify([
    source,
    String(mediaId),
    size,
    modifiedAt,
    generationModified,
    mimeType
  ])
}

function isNormalizedVisualEmbedding(embedding) {
  if (!(embedding instanceof Float32Array)
    || embedding.length !== VISUAL_EMBEDDING_SIZE) {
    return false
  }

  let squaredNorm = 0
  for (const value of embedding) {
    if (!Number.isFinite(value)) return false
    squaredNorm += value * value
  }
  const norm = Math.sqrt(squaredNorm)
  return Number.isFinite(norm) && Math.abs(norm - 1) <= 1e-3
}

export function isVisualIndexRecordReusable(
  record,
  mediaItem,
  {
    modelFingerprint = TINYCLIP_IMAGE_MODEL_FINGERPRINT,
    preprocessingVersion = TINYCLIP_IMAGE_PREPROCESSING_VERSION
  } = {}
) {
  const sourceFingerprint = buildVisualIndexSourceFingerprint(mediaItem)
  const mediaId = mediaItem?.id ?? mediaItem?.uri
  return Boolean(
    record
    && record.status === 'indexed'
    && mediaId !== undefined
    && mediaId !== null
    && record.id === mediaId
    && sourceFingerprint
    && record.sourceFingerprint === sourceFingerprint
    && record.modelFingerprint === modelFingerprint
    && record.preprocessingVersion === preprocessingVersion
    && isNormalizedVisualEmbedding(record.embedding)
  )
}

function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION)
    let settled = false

    request.onupgradeneeded = () => {
      const db = request.result

      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, {
          keyPath: 'id',
          autoIncrement: true
        })
      }

      if (!db.objectStoreNames.contains(ALBUM_STORE)) {
        db.createObjectStore(ALBUM_STORE, {
          keyPath: 'id',
          autoIncrement: true
        })
      }

      if (!db.objectStoreNames.contains(METADATA_STORE)) {
        db.createObjectStore(METADATA_STORE, {
          keyPath: 'id'
        })
      }

      if (!db.objectStoreNames.contains(OCR_STORE)) {
        db.createObjectStore(OCR_STORE, {
          keyPath: 'id'
        })
      }

      let visualIndexStore
      if (!db.objectStoreNames.contains(VISUAL_INDEX_STORE)) {
        visualIndexStore = db.createObjectStore(VISUAL_INDEX_STORE, {
          keyPath: 'id'
        })
      } else {
        visualIndexStore = request.transaction.objectStore(VISUAL_INDEX_STORE)
      }

      if (!visualIndexStore.indexNames.contains('byStatus')) {
        visualIndexStore.createIndex('byStatus', 'status', { unique: false })
      }
      if (!visualIndexStore.indexNames.contains('bySource')) {
        visualIndexStore.createIndex('bySource', 'source', { unique: false })
      }

      if (!db.objectStoreNames.contains(VISUAL_INDEX_META_STORE)) {
        db.createObjectStore(VISUAL_INDEX_META_STORE, {
          keyPath: 'key'
        })
      }
    }

    request.onblocked = () => {
      if (settled) return
      settled = true
      reject(new Error(
        'The Nemo database upgrade is blocked by another open connection. '
        + 'Close or refresh other Nemo tabs and retry.'
      ))
    }

    request.onsuccess = () => {
      const db = request.result
      db.onversionchange = () => db.close()

      if (settled) {
        db.close()
        return
      }

      settled = true
      resolve(db)
    }

    request.onerror = () => {
      if (settled) return
      settled = true
      reject(request.error || new Error('Could not open the Nemo database.'))
    }
  })
}

function trackTransaction(db, transaction, getResult = () => undefined) {
  return new Promise((resolve, reject) => {
    const fail = () => {
      const error = transaction.error || new Error('IndexedDB transaction failed.')
      db.close()
      reject(error)
    }

    transaction.oncomplete = () => {
      let result
      try {
        result = getResult()
      } catch (error) {
        db.close()
        reject(error)
        return
      }
      db.close()
      resolve(result)
    }
    transaction.onerror = fail
    transaction.onabort = fail
  })
}

function validateVisualIndexRecord(record) {
  if (!record || typeof record !== 'object') {
    throw new TypeError('A visual-index record is required.')
  }
  if (record.id === undefined || record.id === null) {
    throw new TypeError('A visual-index record must have a media ID.')
  }
  if (!VISUAL_INDEX_SOURCES.includes(record.source)) {
    throw new TypeError('Visual-index source must be android or browser.')
  }
  if (!VISUAL_INDEX_STATUSES.includes(record.status)) {
    throw new TypeError('Visual-index status is invalid.')
  }

  const hasEmbedding = record.embedding !== undefined
  if (record.status === 'indexed' || hasEmbedding) {
    if (!(record.embedding instanceof Float32Array)
      || record.embedding.length !== VISUAL_EMBEDDING_SIZE) {
      throw new TypeError(
        'Indexed records must contain a 512-value Float32Array embedding.'
      )
    }
  }

  if (record.status === 'indexed') {
    const sourceFingerprint = buildVisualIndexSourceFingerprint(record)
    if (!sourceFingerprint
      || record.sourceFingerprint !== sourceFingerprint
      || typeof record.modelFingerprint !== 'string'
      || !record.modelFingerprint
      || !Number.isInteger(record.preprocessingVersion)
      || record.preprocessingVersion < 1) {
      throw new TypeError(
        'Indexed records must include matching source, model, and preprocessing fingerprints.'
      )
    }
    if (!isNormalizedVisualEmbedding(record.embedding)) {
      throw new TypeError('Indexed embeddings must be L2-normalized.')
    }
  }
}

function updateRecord(storeName, id, changes) {
  return openDatabase().then((db) => new Promise((resolve, reject) => {
    const transaction = db.transaction(storeName, 'readwrite')
    const store = transaction.objectStore(storeName)
    const request = store.get(id)

    request.onsuccess = () => {
      const item = request.result

      if (!item) {
        reject(new Error('Record not found'))
        return
      }

      store.put({
        ...item,
        ...changes,
        id
      })
    }

    request.onerror = () => reject(request.error)
    transaction.oncomplete = () => resolve()
    transaction.onerror = () => reject(transaction.error)
    transaction.onabort = () => reject(transaction.error)
  }))
}

export async function getAllMedia() {
  const db = await openDatabase()

  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, 'readonly')
    const request = transaction.objectStore(STORE_NAME).getAll()

    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

export async function addMedia(file) {
  const db = await openDatabase()

  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, 'readwrite')
    const store = transaction.objectStore(STORE_NAME)

    const request = store.add({
      name: file.name,
      type: file.type,
      file,
      favorite: false,
      albumId: null,
      createdAt: Date.now()
    })

    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

export async function updateFavorite(id, favorite) {
  if (typeof id === 'number') {
    return updateRecord(STORE_NAME, id, { favorite })
  }

  return updateMediaMetadata(id, { favorite })
}

export async function updateMediaName(id, name) {
  if (typeof id === 'number') {
    return updateRecord(STORE_NAME, id, { name })
  }

  return updateMediaMetadata(id, { name })
}

export async function getAllMediaMetadata() {
  const db = await openDatabase()

  return new Promise((resolve, reject) => {
    const transaction = db.transaction(METADATA_STORE, 'readonly')
    const request = transaction.objectStore(METADATA_STORE).getAll()

    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

export async function updateMediaMetadata(id, changes) {
  const db = await openDatabase()

  return new Promise((resolve, reject) => {
    const transaction = db.transaction(METADATA_STORE, 'readwrite')
    const store = transaction.objectStore(METADATA_STORE)
    const request = store.get(id)

    request.onsuccess = () => {
      store.put({
        ...(request.result || {}),
        ...changes,
        id
      })
    }

    request.onerror = () => reject(request.error)
    transaction.oncomplete = () => resolve()
    transaction.onerror = () => reject(transaction.error)
    transaction.onabort = () => reject(transaction.error)
  })
}

export async function updateMediaAlbum(id, albumId) {
  return updateRecord(STORE_NAME, id, { albumId })
}

export async function deleteMedia(id) {
  const db = await openDatabase()

  return new Promise((resolve, reject) => {
    const transaction = db.transaction(
      [STORE_NAME, METADATA_STORE, OCR_STORE],
      'readwrite'
    )

    transaction.objectStore(STORE_NAME).delete(id)
    transaction.objectStore(METADATA_STORE).delete(id)
    transaction.objectStore(OCR_STORE).delete(id)

    transaction.oncomplete = () => resolve()
    transaction.onerror = () => reject(transaction.error)
    transaction.onabort = () => reject(transaction.error)
  })
}

export async function deleteMediaMetadata(ids) {
  const list = Array.isArray(ids) ? ids : [ids]
  if (list.length === 0) return

  const db = await openDatabase()
  return new Promise((resolve, reject) => {
    const transaction = db.transaction([METADATA_STORE, OCR_STORE], 'readwrite')
    const metaStore = transaction.objectStore(METADATA_STORE)
    const ocrStore = transaction.objectStore(OCR_STORE)

    for (const id of list) {
      if (id !== undefined && id !== null) {
        metaStore.delete(id)
        ocrStore.delete(id)
      }
    }

    transaction.oncomplete = () => resolve()
    transaction.onerror = () => reject(transaction.error)
    transaction.onabort = () => reject(transaction.error)
  })
}

export async function getAllOcrRecords() {
  const db = await openDatabase()

  return new Promise((resolve, reject) => {
    const transaction = db.transaction(OCR_STORE, 'readonly')
    const request = transaction.objectStore(OCR_STORE).getAll()

    request.onsuccess = () => resolve(request.result || [])
    request.onerror = () => reject(request.error)
  })
}

export async function putOcrRecords(records) {
  if (!Array.isArray(records) || records.length === 0) return
  const db = await openDatabase()

  return new Promise((resolve, reject) => {
    const transaction = db.transaction(OCR_STORE, 'readwrite')
    const store = transaction.objectStore(OCR_STORE)

    for (const record of records) {
      if (record?.id !== undefined && record?.id !== null) {
        store.put(record)
      }
    }

    transaction.oncomplete = () => resolve()
    transaction.onerror = () => reject(transaction.error)
    transaction.onabort = () => reject(transaction.error)
  })
}

export async function getVisualIndexRecord(id) {
  const db = await openDatabase()
  const transaction = db.transaction(VISUAL_INDEX_STORE, 'readonly')
  const request = transaction.objectStore(VISUAL_INDEX_STORE).get(id)
  let record = null

  request.onsuccess = () => {
    record = request.result ?? null
  }

  return trackTransaction(db, transaction, () => record)
}

export async function putVisualIndexRecord(record) {
  const storedRecord = {
    ...record,
    sourceFingerprint: record?.sourceFingerprint
      || buildVisualIndexSourceFingerprint(record),
    modelFingerprint: record?.modelFingerprint
      ?? TINYCLIP_IMAGE_MODEL_FINGERPRINT,
    preprocessingVersion: record?.preprocessingVersion
      ?? TINYCLIP_IMAGE_PREPROCESSING_VERSION,
    updatedAt: Date.now()
  }
  if (storedRecord.status === 'indexed' && storedRecord.indexedAt == null) {
    storedRecord.indexedAt = storedRecord.updatedAt
  }
  validateVisualIndexRecord(storedRecord)

  const db = await openDatabase()
  const transaction = db.transaction(VISUAL_INDEX_STORE, 'readwrite')
  transaction.objectStore(VISUAL_INDEX_STORE).put(storedRecord)
  return trackTransaction(db, transaction)
}

export async function deleteVisualIndexRecord(id) {
  const db = await openDatabase()
  const transaction = db.transaction(VISUAL_INDEX_STORE, 'readwrite')
  transaction.objectStore(VISUAL_INDEX_STORE).delete(id)
  return trackTransaction(db, transaction)
}

export async function getVisualIndexRecordsByStatus(status) {
  if (!VISUAL_INDEX_STATUSES.includes(status)) {
    throw new TypeError('Visual-index status is invalid.')
  }

  const db = await openDatabase()
  const transaction = db.transaction(VISUAL_INDEX_STORE, 'readonly')
  const request = transaction
    .objectStore(VISUAL_INDEX_STORE)
    .index('byStatus')
    .getAll(status)
  let records = []

  request.onsuccess = () => {
    records = request.result || []
  }

  return trackTransaction(db, transaction, () => records)
}

export async function getVisualIndexRecordsBySource(source) {
  if (!VISUAL_INDEX_SOURCES.includes(source)) {
    throw new TypeError('Visual-index source must be android or browser.')
  }

  const db = await openDatabase()
  const transaction = db.transaction(VISUAL_INDEX_STORE, 'readonly')
  const request = transaction
    .objectStore(VISUAL_INDEX_STORE)
    .index('bySource')
    .getAll(source)
  let records = []

  request.onsuccess = () => {
    records = request.result || []
  }

  return trackTransaction(db, transaction, () => records)
}

export async function getVisualIndexMeta() {
  const db = await openDatabase()
  const transaction = db.transaction(VISUAL_INDEX_META_STORE, 'readonly')
  const request = transaction
    .objectStore(VISUAL_INDEX_META_STORE)
    .get(VISUAL_INDEX_META_KEY)
  let metadata = null

  request.onsuccess = () => {
    metadata = request.result ?? null
  }

  return trackTransaction(db, transaction, () => metadata)
}

export async function updateVisualIndexMeta(changes) {
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) {
    throw new TypeError('Visual-index metadata changes must be an object.')
  }

  const db = await openDatabase()
  const transaction = db.transaction(VISUAL_INDEX_META_STORE, 'readwrite')
  const store = transaction.objectStore(VISUAL_INDEX_META_STORE)
  const request = store.get(VISUAL_INDEX_META_KEY)

  request.onsuccess = () => {
    store.put({
      ...(request.result || {}),
      ...changes,
      key: VISUAL_INDEX_META_KEY,
      updatedAt: Date.now()
    })
  }

  return trackTransaction(db, transaction)
}

export async function getVisualIndexStats() {
  const db = await openDatabase()
  const transaction = db.transaction(VISUAL_INDEX_STORE, 'readonly')
  const store = transaction.objectStore(VISUAL_INDEX_STORE)
  const stats = {
    total: 0,
    byStatus: {
      pending: 0,
      indexed: 0,
      failed: 0,
      inaccessible: 0,
      unsupported: 0
    },
    bySource: {
      android: 0,
      browser: 0
    }
  }

  const requests = [
    [store.count(), (count) => { stats.total = count }]
  ]
  for (const status of VISUAL_INDEX_STATUSES) {
    requests.push([
      store.index('byStatus').count(status),
      (count) => { stats.byStatus[status] = count }
    ])
  }
  for (const source of VISUAL_INDEX_SOURCES) {
    requests.push([
      store.index('bySource').count(source),
      (count) => { stats.bySource[source] = count }
    ])
  }

  for (const [request, assign] of requests) {
    request.onsuccess = () => assign(request.result)
  }

  return trackTransaction(db, transaction, () => stats)
}

export async function clearOcrRecords() {
  const db = await openDatabase()

  return new Promise((resolve, reject) => {
    const transaction = db.transaction(OCR_STORE, 'readwrite')
    transaction.objectStore(OCR_STORE).clear()

    transaction.oncomplete = () => resolve()
    transaction.onerror = () => reject(transaction.error)
    transaction.onabort = () => reject(transaction.error)
  })
}

export async function migrateMediaMetadataAndOcr(idMappings) {
  if (!Array.isArray(idMappings) || idMappings.length === 0) return
  const db = await openDatabase()

  return new Promise((resolve, reject) => {
    const transaction = db.transaction([METADATA_STORE, OCR_STORE], 'readwrite')
    const metaStore = transaction.objectStore(METADATA_STORE)
    const ocrStore = transaction.objectStore(OCR_STORE)

    for (const { oldId, newId, newName } of idMappings) {
      if (!oldId || !newId || oldId === newId) continue

      const metaReq = metaStore.get(oldId)
      metaReq.onsuccess = () => {
        if (metaReq.result) {
          const updatedMeta = { ...metaReq.result, id: newId }
          if (newName) updatedMeta.name = newName
          metaStore.put(updatedMeta)
          metaStore.delete(oldId)
        }
      }

      const ocrReq = ocrStore.get(oldId)
      ocrReq.onsuccess = () => {
        if (ocrReq.result) {
          ocrStore.put({ ...ocrReq.result, id: newId })
          ocrStore.delete(oldId)
        }
      }
    }

    transaction.oncomplete = () => resolve()
    transaction.onerror = () => reject(transaction.error)
    transaction.onabort = () => reject(transaction.error)
  })
}

export async function getAllAlbums() {
  const db = await openDatabase()

  return new Promise((resolve, reject) => {
    const transaction = db.transaction(ALBUM_STORE, 'readonly')
    const request = transaction.objectStore(ALBUM_STORE).getAll()

    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

export async function addAlbum(name) {
  const db = await openDatabase()

  return new Promise((resolve, reject) => {
    const transaction = db.transaction(ALBUM_STORE, 'readwrite')
    const store = transaction.objectStore(ALBUM_STORE)

    const request = store.add({
      name,
      createdAt: Date.now()
    })

    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

export async function updateAlbum(id, name) {
  return updateRecord(ALBUM_STORE, id, { name })
}

export async function deleteAlbum(id) {
  const db = await openDatabase()

  return new Promise((resolve, reject) => {
    const transaction = db.transaction(
      [ALBUM_STORE, STORE_NAME],
      'readwrite'
    )

    const albumStore = transaction.objectStore(ALBUM_STORE)
    const mediaStore = transaction.objectStore(STORE_NAME)

    albumStore.delete(id)

    const request = mediaStore.getAll()

    request.onsuccess = () => {
      request.result.forEach((item) => {
        if (item.albumId === id) {
          item.albumId = null
          mediaStore.put(item)
        }
      })
    }

    request.onerror = () => reject(request.error)
    transaction.oncomplete = () => resolve()
    transaction.onerror = () => reject(transaction.error)
    transaction.onabort = () => reject(transaction.error)
  })
}

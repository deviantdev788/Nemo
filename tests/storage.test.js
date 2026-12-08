import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { IDBFactory } from 'fake-indexeddb'
import * as storage from '../src/storage.js'

const DB_NAME = 'nemo'
const EXPECTED_STORES = [
  'albums',
  'media',
  'metadata',
  'ocr_index',
  'visual_index',
  'visual_index_meta'
]

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory()
})

function openDatabase(version) {
  return new Promise((resolve, reject) => {
    const request = version === undefined
      ? indexedDB.open(DB_NAME)
      : indexedDB.open(DB_NAME, version)

    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

function createVersionFourDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 4)

    request.onupgradeneeded = () => {
      const db = request.result
      const mediaStore = db.createObjectStore('media', {
        keyPath: 'id',
        autoIncrement: true
      })
      const albumStore = db.createObjectStore('albums', {
        keyPath: 'id',
        autoIncrement: true
      })
      const metadataStore = db.createObjectStore('metadata', {
        keyPath: 'id'
      })
      const ocrStore = db.createObjectStore('ocr_index', {
        keyPath: 'id'
      })

      mediaStore.put({ id: 17, name: 'legacy.jpg', type: 'image/jpeg' })
      albumStore.put({ id: 4, name: 'Favorites' })
      metadataStore.put({
        id: 'content://media/legacy',
        favorite: true
      })
      ocrStore.put({
        id: 'content://media/legacy',
        normalizedText: 'legacy text'
      })
    }

    request.onsuccess = () => {
      request.result.close()
      resolve()
    }
    request.onerror = () => reject(request.error)
  })
}

function makeEmbedding() {
  const embedding = new Float32Array(512)
  embedding[0] = 1
  return embedding
}

function makeMediaItem(overrides = {}) {
  return {
    id: 'content://media/1',
    uri: 'content://media/1',
    source: 'android',
    size: 1024,
    modifiedAt: 1234,
    mimeType: 'image/jpeg',
    ...overrides
  }
}

function makeIndexedRecord(mediaItem, overrides = {}) {
  return {
    ...mediaItem,
    sourceFingerprint: storage.buildVisualIndexSourceFingerprint(mediaItem),
    modelFingerprint: storage.TINYCLIP_IMAGE_MODEL_FINGERPRINT,
    preprocessingVersion: storage.TINYCLIP_IMAGE_PREPROCESSING_VERSION,
    status: 'indexed',
    embedding: makeEmbedding(),
    ...overrides
  }
}

test('creates the v5 stores and status/source indexes in a fresh database', async () => {
  assert.deepEqual(await storage.getAllMedia(), [])
  assert.deepEqual(await storage.getAllAlbums(), [])
  assert.equal(await storage.getVisualIndexMeta(), null)
  assert.deepEqual(await storage.getVisualIndexStats(), {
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
  })

  const db = await openDatabase()
  assert.equal(db.version, 5)
  assert.deepEqual(Array.from(db.objectStoreNames).sort(), EXPECTED_STORES)

  const visualIndex = db
    .transaction('visual_index', 'readonly')
    .objectStore('visual_index')
  assert.equal(visualIndex.keyPath, 'id')
  assert.equal(visualIndex.indexNames.contains('byStatus'), true)
  assert.equal(visualIndex.indexNames.contains('bySource'), true)

  const visualMeta = db
    .transaction('visual_index_meta', 'readonly')
    .objectStore('visual_index_meta')
  assert.equal(visualMeta.keyPath, 'key')
  db.close()
})

test('migrates v4 without changing or dropping existing records', async () => {
  await createVersionFourDatabase()

  assert.deepEqual(await storage.getAllMedia(), [
    { id: 17, name: 'legacy.jpg', type: 'image/jpeg' }
  ])
  assert.deepEqual(await storage.getAllAlbums(), [
    { id: 4, name: 'Favorites' }
  ])
  assert.deepEqual(await storage.getAllMediaMetadata(), [
    { id: 'content://media/legacy', favorite: true }
  ])
  assert.deepEqual(await storage.getAllOcrRecords(), [
    { id: 'content://media/legacy', normalizedText: 'legacy text' }
  ])

  const db = await openDatabase()
  assert.equal(db.version, 5)
  assert.deepEqual(Array.from(db.objectStoreNames).sort(), EXPECTED_STORES)
  db.close()
})

test('persists indexed embeddings as normalized Float32Array values', async () => {
  const embedding = makeEmbedding()
  await storage.putVisualIndexRecord({
    ...makeIndexedRecord(makeMediaItem()),
    embedding
  })

  const record = await storage.getVisualIndexRecord('content://media/1')
  assert.ok(record.embedding instanceof Float32Array)
  assert.notEqual(record.embedding, embedding)
  assert.equal(record.embedding.length, 512)
  assert.deepEqual(record.embedding, embedding)
  assert.equal(record.status, 'indexed')
  assert.equal(typeof record.indexedAt, 'number')
  assert.equal(typeof record.updatedAt, 'number')
})

test('rejects JSON, base64, or non-normalized indexed embeddings', async () => {
  const record = makeIndexedRecord(makeMediaItem({
    id: 'content://media/invalid'
  }))

  await assert.rejects(
    storage.putVisualIndexRecord({
      ...record,
      embedding: new Array(512).fill(0)
    }),
    /Float32Array/
  )
  await assert.rejects(
    storage.putVisualIndexRecord({
      ...record,
      embedding: 'AAAA'
    }),
    /Float32Array/
  )
  await assert.rejects(
    storage.putVisualIndexRecord({
      ...record,
      embedding: new Float32Array(511)
    }),
    /Float32Array/
  )
  await assert.rejects(
    storage.putVisualIndexRecord({
      ...record,
      embedding: new Float32Array(512)
    }),
    /L2-normalized/
  )
})

test('upserts and deletes visual-index records by media ID', async () => {
  await storage.putVisualIndexRecord({
    id: 8,
    source: 'browser',
    status: 'pending'
  })
  await storage.putVisualIndexRecord({
    ...makeIndexedRecord(makeMediaItem({
      id: 8,
      uri: undefined,
      source: 'browser',
      type: 'image/jpeg'
    }))
  })

  assert.equal((await storage.getVisualIndexRecord(8)).status, 'indexed')

  await storage.deleteVisualIndexRecord(8)
  assert.equal(await storage.getVisualIndexRecord(8), null)
})

test('queries records by status and source and reports indexing statistics', async () => {
  await storage.putVisualIndexRecord({
    id: 'android-pending',
    source: 'android',
    status: 'pending'
  })
  await storage.putVisualIndexRecord({
    id: 'browser-failed',
    source: 'browser',
    status: 'failed',
    error: 'decode failed'
  })
  await storage.putVisualIndexRecord({
    ...makeIndexedRecord(makeMediaItem({
      id: 'android-indexed',
      uri: 'content://media/indexed'
    }))
  })

  assert.deepEqual(
    (await storage.getVisualIndexRecordsByStatus('pending')).map(({ id }) => id),
    ['android-pending']
  )
  assert.deepEqual(
    (await storage.getVisualIndexRecordsBySource('android'))
      .map(({ id }) => id)
      .sort(),
    ['android-indexed', 'android-pending']
  )
  assert.deepEqual(await storage.getVisualIndexStats(), {
    total: 3,
    byStatus: {
      pending: 1,
      indexed: 1,
      failed: 1,
      inaccessible: 0,
      unsupported: 0
    },
    bySource: {
      android: 2,
      browser: 1
    }
  })
})

test('gets and merges global visual-index metadata', async () => {
  await storage.updateVisualIndexMeta({
    modelFingerprint: 'image-model-v1',
    preprocessingVersion: 1,
    progress: { total: 20, indexed: 3 }
  })
  await storage.updateVisualIndexMeta({
    progress: { total: 20, indexed: 4 }
  })

  const metadata = await storage.getVisualIndexMeta()
  assert.equal(metadata.key, 'global')
  assert.equal(metadata.modelFingerprint, 'image-model-v1')
  assert.equal(metadata.preprocessingVersion, 1)
  assert.deepEqual(metadata.progress, { total: 20, indexed: 4 })
  assert.equal(typeof metadata.updatedAt, 'number')
})

test('builds a stable source fingerprint from media identity and metadata', () => {
  const mediaItem = makeMediaItem()
  const fingerprint = storage.buildVisualIndexSourceFingerprint(mediaItem)

  assert.equal(
    fingerprint,
    storage.buildVisualIndexSourceFingerprint({ ...mediaItem })
  )
  assert.equal(
    storage.buildVisualIndexSourceFingerprint({
      ...mediaItem,
      mimeType: ' IMAGE/JPEG '
    }),
    fingerprint
  )
  assert.equal(
    storage.buildVisualIndexSourceFingerprint({
      ...mediaItem,
      generationModified: 9
    }),
    JSON.stringify([
      'android',
      'content://media/1',
      1024,
      1234,
      9,
      'image/jpeg'
    ])
  )
})

test('reuses an embedding only when source, model, and preprocessing versions match', () => {
  const mediaItem = makeMediaItem()
  const record = makeIndexedRecord(mediaItem)

  assert.equal(
    storage.isVisualIndexRecordReusable(record, mediaItem),
    true
  )
  assert.equal(
    storage.isVisualIndexRecordReusable({ ...record, id: 'different-id' }, mediaItem),
    false
  )
  assert.equal(
    storage.isVisualIndexRecordReusable(record, {
      ...mediaItem,
      size: mediaItem.size + 1
    }),
    false
  )
  assert.equal(
    storage.isVisualIndexRecordReusable(record, {
      ...mediaItem,
      modifiedAt: mediaItem.modifiedAt + 1
    }),
    false
  )
  assert.equal(
    storage.isVisualIndexRecordReusable(record, {
      ...mediaItem,
      mimeType: 'image/png'
    }),
    false
  )
  assert.equal(
    storage.isVisualIndexRecordReusable(
      { ...record, modelFingerprint: 'sha256:changed' },
      mediaItem
    ),
    false
  )
  assert.equal(
    storage.isVisualIndexRecordReusable(
      { ...record, preprocessingVersion: storage.TINYCLIP_IMAGE_PREPROCESSING_VERSION + 1 },
      mediaItem
    ),
    false
  )
})

test('rejects a blocked database upgrade with an actionable error', async () => {
  const blocker = await openDatabase(4)
  const openPromise = storage.getVisualIndexMeta()

  await assert.rejects(openPromise, /upgrade is blocked/i)
  blocker.close()
})

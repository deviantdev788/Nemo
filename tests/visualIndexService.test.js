import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { IDBFactory } from 'fake-indexeddb'
import * as storage from '../src/storage.js'
import { runIncrementalVisualIndex } from '../src/media/visualIndexService.js'

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory()
})

function makeEmbedding() {
  const embedding = new Array(512).fill(0)
  embedding[0] = 1
  return embedding
}

function androidImage(id, overrides = {}) {
  return {
    id: `content://media/${id}`,
    uri: `content://media/${id}`,
    source: 'android',
    kind: 'image',
    name: `${id}.jpg`,
    type: 'image/jpeg',
    size: 1024,
    modifiedAt: 1234,
    ...overrides
  }
}

function indexedRecord(item) {
  return {
    ...item,
    status: 'indexed',
    embedding: new Float32Array(makeEmbedding()),
    sourceFingerprint: storage.buildVisualIndexSourceFingerprint(item),
    modelFingerprint: storage.TINYCLIP_IMAGE_MODEL_FINGERPRINT,
    preprocessingVersion: storage.TINYCLIP_IMAGE_PREPROCESSING_VERSION
  }
}

test('resumes by reusing valid embeddings, excludes videos, and keeps unseen rows', async () => {
  const reusable = androidImage('reusable')
  const gif = androidImage('gif', {
    type: 'image/gif',
    name: 'animation.gif'
  })
  const staleRecord = {
    id: 'content://media/not-in-this-scan',
    source: 'android',
    status: 'pending'
  }
  await storage.putVisualIndexRecord(indexedRecord(reusable))
  await storage.putVisualIndexRecord(staleRecord)
  const encodedUris = []

  const progress = await runIncrementalVisualIndex({
    mediaItems: [
      reusable,
      gif,
      {
        id: 'video-1',
        uri: 'content://media/video',
        source: 'android',
        kind: 'video',
        type: 'video/mp4'
      }
    ],
    encodeImage: async (uri) => {
      encodedUris.push(uri)
      return { inferenceSucceeded: true, embedding: makeEmbedding() }
    },
    batchSize: 1
  })

  assert.deepEqual(encodedUris, [gif.uri])
  assert.equal(progress.totalImages, 2)
  assert.equal(progress.indexedCount, 2)
  assert.equal(progress.scanScope, 'full')
  assert.equal((await storage.getVisualIndexRecord(gif.id)).status, 'indexed')
  assert.equal(
    (await storage.getVisualIndexRecord(staleRecord.id)).status,
    'pending'
  )
})

test('resumes interrupted work without encoding already indexed images again', async () => {
  const first = androidImage('first')
  const second = androidImage('second')
  let stop = false
  const firstPassUris = []

  const interruptedProgress = await runIncrementalVisualIndex({
    mediaItems: [first, second],
    encodeImage: async (uri) => {
      firstPassUris.push(uri)
      return { inferenceSucceeded: true, embedding: makeEmbedding() }
    },
    shouldStop: () => stop,
    batchSize: 1,
    yieldToMain: async () => {
      stop = true
    },
    scanScope: 'partial'
  })

  assert.deepEqual(firstPassUris, [first.uri])
  assert.equal(interruptedProgress.indexedCount, 1)
  assert.equal(interruptedProgress.pendingCount, 1)

  const resumedUris = []
  const resumedProgress = await runIncrementalVisualIndex({
    mediaItems: [first, second],
    encodeImage: async (uri) => {
      resumedUris.push(uri)
      return { inferenceSucceeded: true, embedding: makeEmbedding() }
    },
    batchSize: 1
  })

  assert.deepEqual(resumedUris, [second.uri])
  assert.equal(resumedProgress.indexedCount, 2)
})

test('records inaccessible Android images and unsupported local files', async () => {
  const inaccessible = androidImage('locked')
  const localFile = {
    id: 'browser-photo',
    source: 'browser',
    name: 'local.png',
    type: 'image/png',
    size: 256,
    modifiedAt: 55
  }

  const progress = await runIncrementalVisualIndex({
    mediaItems: [inaccessible, localFile],
    encodeImage: async () => {
      throw new Error('Permission denied reading image')
    },
    batchSize: 1
  })

  assert.equal((await storage.getVisualIndexRecord(inaccessible.id)).status, 'inaccessible')
  assert.equal((await storage.getVisualIndexRecord(localFile.id)).status, 'unsupported')
  assert.equal(progress.inaccessibleCount, 1)
  assert.equal(progress.unsupportedCount, 1)
})

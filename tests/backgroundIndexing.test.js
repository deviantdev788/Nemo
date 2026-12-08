import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { IDBFactory } from 'fake-indexeddb'
import {
  matchesMediaSearch,
  runIncrementalOcrIndex
} from '../src/ocr/ocrService.js'
import {
  registerInferenceWorker,
  runScheduledInference
} from '../src/media/inferenceScheduler.js'
import { runIncrementalVisualIndex } from '../src/media/visualIndexService.js'

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory()
})

function androidImage(id) {
  return {
    id: `content://media/${id}`,
    uri: `content://media/${id}`,
    source: 'android',
    kind: 'image',
    type: 'image/jpeg',
    name: `${id}.jpg`,
    size: 1024,
    modifiedAt: 1234
  }
}

function makeEmbedding() {
  const embedding = new Array(512).fill(0)
  embedding[0] = 1
  return embedding
}

function wait(milliseconds = 2) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

function consecutiveRunLimit(sequence) {
  let longest = 0
  let current = ''
  let count = 0

  for (const owner of sequence) {
    if (owner === current) count += 1
    else {
      current = owner
      count = 1
    }
    longest = Math.max(longest, count)
  }

  return longest
}

test('OCR and TinyCLIP both progress through pending queues without overlap or starvation', async () => {
  const ocrItems = [1, 2, 3, 4].map((id) => androidImage(`ocr-${id}`))
  const visualItems = [1, 2, 3, 4].map((id) => androidImage(`clip-${id}`))
  const ocrRecords = new Map()
  const inferenceOrder = []
  let activeInferences = 0
  let maximumConcurrentInferences = 0

  const recordInference = async (owner, id) => {
    activeInferences += 1
    maximumConcurrentInferences = Math.max(
      maximumConcurrentInferences,
      activeInferences
    )
    inferenceOrder.push(owner)
    await wait()
    activeInferences -= 1
    return id
  }

  const [ocrResult, visualResult] = await Promise.all([
    runIncrementalOcrIndex({
      mediaList: ocrItems,
      existingRecordsMap: ocrRecords,
      plugin: {
        recognizeImageText: async ({ items }) => {
          const item = items[0]
          await recordInference('ocr', item.id)
          return {
            results: [{ id: item.id, text: `Text ${item.id}`, status: 'done' }]
          }
        }
      },
      isNative: true,
      enabled: true,
      persistRecords: async () => wait(0),
      onBatchComplete: () => {},
      shouldStop: () => false,
      shouldPause: () => false
    }),
    runIncrementalVisualIndex({
      mediaItems: visualItems,
      encodeImage: async (uri) => {
        await recordInference('visual', uri)
        return { inferenceSucceeded: true, embedding: makeEmbedding() }
      },
      batchSize: 1
    })
  ])

  assert.equal(ocrResult.phase, 'completed')
  assert.equal(ocrResult.pendingCount, 0)
  assert.equal(visualResult.indexedCount, visualItems.length)
  assert.equal(maximumConcurrentInferences, 1)
  assert.ok(inferenceOrder.includes('ocr'))
  assert.ok(inferenceOrder.includes('visual'))
  assert.ok(inferenceOrder.indexOf('visual') < ocrItems.length)
  assert.ok(inferenceOrder.indexOf('ocr') < visualItems.length)
  assert.ok(consecutiveRunLimit(inferenceOrder) <= 2)
})

test('disabling OCR preserves its pending queue and does not block TinyCLIP', async () => {
  const pendingOcr = androidImage('ocr-pending')
  const ocrRecords = new Map()
  let ocrCalls = 0
  let visualCalls = 0
  let ocrStatus

  const [ocrResult, visualResult] = await Promise.all([
    runIncrementalOcrIndex({
      mediaList: [pendingOcr],
      existingRecordsMap: ocrRecords,
      plugin: {
        recognizeImageText: async () => {
          ocrCalls += 1
          return { results: [] }
        }
      },
      isNative: true,
      enabled: false,
      persistRecords: async () => {},
      onBatchComplete: () => {},
      onStatusChange: (status) => { ocrStatus = status }
    }),
    runIncrementalVisualIndex({
      mediaItems: [androidImage('clip-only')],
      encodeImage: async () => {
        visualCalls += 1
        return { inferenceSucceeded: true, embedding: makeEmbedding() }
      },
      batchSize: 1
    })
  ])

  assert.equal(ocrCalls, 0)
  assert.equal(ocrRecords.size, 0)
  assert.equal(ocrResult.phase, 'disabled')
  assert.equal(ocrResult.pendingCount, 1)
  assert.equal(ocrStatus.phase, 'disabled')
  assert.equal(visualCalls, 1)
  assert.equal(visualResult.indexedCount, 1)
})

test('search preference does not disable background OCR work', async () => {
  const item = androidImage('search-independent')
  const records = new Map()
  const textById = new Map([[item.id, 'recognized text']])
  let calls = 0

  await runIncrementalOcrIndex({
    mediaList: [item],
    existingRecordsMap: records,
    plugin: {
      recognizeImageText: async ({ items }) => {
        calls += 1
        return {
          results: [{ id: items[0].id, text: 'Recognized Text', status: 'done' }]
        }
      }
    },
    isNative: true,
    enabled: true,
    persistRecords: async () => {},
    onBatchComplete: () => {}
  })

  assert.equal(calls, 1)
  assert.equal(records.get(item.id).normalizedText, 'recognized text')
  assert.equal(
    matchesMediaSearch(item, 'recognized', {
      ocrSearchEnabled: false,
      ocrTextById: textById
    }),
    false
  )
})

test('inactive state pauses both inference workers and resumes them safely', async () => {
  let inactive = true
  let pausedCount = 0
  let resolvePaused
  const bothPaused = new Promise((resolve) => { resolvePaused = resolve })
  const calls = []

  const makeOptions = () => ({
    shouldPause: () => inactive,
    onPaused: () => {
      pausedCount += 1
      if (pausedCount === 2) resolvePaused()
    }
  })
  const workers = ['ocr', 'visual'].map((owner) => {
    const worker = registerInferenceWorker(owner)
    return runScheduledInference(worker, async () => {
      calls.push(owner)
    }, makeOptions()).finally(() => worker.unregister())
  })

  await Promise.race([
    bothPaused,
    wait(1000).then(() => { throw new Error('Workers did not pause.') })
  ])
  assert.deepEqual(calls, [])

  inactive = false
  await Promise.all(workers)
  assert.deepEqual(calls.sort(), ['ocr', 'visual'])
})

test('interrupted OCR resumes with the unprocessed items', async () => {
  const first = androidImage('ocr-first')
  const second = androidImage('ocr-second')
  const records = new Map()
  let stop = false
  const firstPass = []
  const run = (items, onBatchComplete) => runIncrementalOcrIndex({
    mediaList: items,
    existingRecordsMap: records,
    plugin: {
      recognizeImageText: async ({ items: batch }) => {
        firstPass.push(batch[0].uri)
        return {
          results: [{ id: batch[0].id, text: 'found text', status: 'done' }]
        }
      }
    },
    isNative: true,
    enabled: true,
    persistRecords: async () => {},
    onBatchComplete,
    shouldStop: () => stop,
    shouldPause: () => false
  })

  const interrupted = await run([first, second], () => { stop = true })
  assert.equal(interrupted.phase, 'paused')
  assert.equal(interrupted.pendingCount, 1)
  assert.deepEqual(firstPass, [first.uri])

  stop = false
  const resumedCalls = []
  const resumed = await runIncrementalOcrIndex({
    mediaList: [first, second],
    existingRecordsMap: records,
    plugin: {
      recognizeImageText: async ({ items }) => {
        resumedCalls.push(items[0].uri)
        return {
          results: [{ id: items[0].id, text: 'found text', status: 'done' }]
        }
      }
    },
    isNative: true,
    enabled: true,
    persistRecords: async () => {},
    onBatchComplete: () => {},
    shouldStop: () => false,
    shouldPause: () => false
  })

  assert.deepEqual(resumedCalls, [second.uri])
  assert.equal(resumed.phase, 'completed')
  assert.equal(resumed.pendingCount, 0)
  assert.equal(records.size, 2)
})

test('shared inference slot is FIFO and bounded to one expensive operation', async () => {
  const order = []
  let active = 0
  let maxActive = 0

  const worker = (name) => (async () => {
    const schedulerWorker = registerInferenceWorker(name)
    try {
      for (let index = 0; index < 5; index += 1) {
        await runScheduledInference(schedulerWorker, async () => {
          active += 1
          maxActive = Math.max(maxActive, active)
          order.push(name)
          await wait()
          active -= 1
        })
      }
    } finally {
      schedulerWorker.unregister()
    }
  })()

  await Promise.all([worker('ocr'), worker('visual')])
  assert.equal(maxActive, 1)
  assert.ok(consecutiveRunLimit(order) <= 1)
})

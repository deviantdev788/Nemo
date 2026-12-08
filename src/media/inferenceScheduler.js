const waiters = []
const workers = []
let occupied = false
let turnOwner = null

function nextEligibleWorker(current) {
  if (workers.length === 0) return null
  const start = workers.indexOf(current)
  for (let offset = 1; offset <= workers.length; offset += 1) {
    const index = (Math.max(start, -1) + offset) % workers.length
    const candidate = workers[index]
    if (candidate?.active && candidate.eligible) return candidate
  }
  return null
}

function chooseTurn() {
  if (turnOwner?.active && turnOwner.eligible) return turnOwner
  turnOwner = workers.find((worker) => worker.active && worker.eligible) || null
  return turnOwner
}

function createRelease(worker) {
  let released = false
  return () => {
    if (released) return
    released = true

    occupied = false
    turnOwner = nextEligibleWorker(worker)
    dispatch()
  }
}

function dispatch() {
  if (occupied) return
  const turn = chooseTurn()
  if (!turn) return
  const index = waiters.findIndex((waiter) => waiter.worker === turn)
  if (index < 0) return

  const [waiter] = waiters.splice(index, 1)
  clearInterval(waiter.timer)
  if (!waiter.worker.active || !waiter.worker.eligible) {
    waiter.resolve(null)
    dispatch()
    return
  }

  occupied = true
  waiter.resolve(createRelease(waiter.worker))
}

function removeWaiter(waiter) {
  const index = waiters.indexOf(waiter)
  if (index >= 0) waiters.splice(index, 1)
  clearInterval(waiter.timer)
}

function acquireSlot(worker, { shouldStop, shouldPause }, onWaiting) {
  if (!worker.active || shouldStop()) return Promise.resolve(null)
  if (shouldPause()) {
    worker.setEligible(false)
    return Promise.resolve(null)
  }

  worker.setEligible(true)
  if (!occupied && chooseTurn() === worker) {
    occupied = true
    return Promise.resolve(createRelease(worker))
  }

  onWaiting()
  return new Promise((resolve) => {
    const waiter = {
      worker,
      resolve,
      timer: null
    }
    waiter.timer = setInterval(() => {
      if (!worker.active || shouldStop() || shouldPause()) {
        if (shouldPause()) worker.setEligible(false)
        removeWaiter(waiter)
        resolve(null)
        dispatch()
      }
    }, 100)
    waiters.push(waiter)
    dispatch()
  })
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

export function registerInferenceWorker(name) {
  const worker = {
    name,
    active: true,
    eligible: true,
    setEligible(eligible) {
      worker.eligible = Boolean(eligible)
      if (!worker.eligible && turnOwner === worker) {
        turnOwner = nextEligibleWorker(worker)
      } else if (worker.eligible && !turnOwner) {
        turnOwner = worker
      }
      dispatch()
    },
    unregister() {
      if (!worker.active) return
      const next = nextEligibleWorker(worker)
      worker.active = false
      const index = workers.indexOf(worker)
      if (index >= 0) workers.splice(index, 1)
      if (turnOwner === worker) turnOwner = next?.active ? next : null
      for (const waiter of [...waiters]) {
        if (waiter.worker === worker) {
          removeWaiter(waiter)
          waiter.resolve(null)
        }
      }
      dispatch()
    }
  }

  workers.push(worker)
  if (!turnOwner) turnOwner = worker
  dispatch()
  return worker
}

export async function runScheduledInference(
  worker,
  operation,
  {
    shouldStop = () => false,
    shouldPause = () => false,
    onWaiting = () => {},
    onProcessing = () => {},
    onPaused = () => {},
    onResumed = () => {}
  } = {}
) {
  let paused = false

  while (!shouldStop()) {
    if (shouldPause()) {
      worker.setEligible(false)
      if (!paused) onPaused()
      paused = true
      await delay(250)
      continue
    }

    if (paused) {
      paused = false
      onResumed()
    }

    worker.setEligible(true)
    const release = await acquireSlot(
      worker,
      { shouldStop, shouldPause },
      onWaiting
    )
    if (!release) {
      if (!shouldStop()) continue
      return undefined
    }
    if (shouldStop()) {
      release()
      return undefined
    }
    if (shouldPause()) {
      release()
      worker.setEligible(false)
      continue
    }

    try {
      onProcessing()
      return await operation()
    } finally {
      release()
    }
  }

  return undefined
}

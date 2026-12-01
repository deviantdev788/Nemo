
const DB_NAME = 'nemo'
const DB_VERSION = 3
const STORE_NAME = 'media'
const ALBUM_STORE = 'albums'
const METADATA_STORE = 'metadata'

function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION)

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
    }

    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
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
      [STORE_NAME, METADATA_STORE],
      'readwrite'
    )

    transaction.objectStore(STORE_NAME).delete(id)
    transaction.objectStore(METADATA_STORE).delete(id)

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

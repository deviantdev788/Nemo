const DB_NAME = 'nemo'
const DB_VERSION = 2
const STORE_NAME = 'media'
const ALBUM_STORE = 'albums'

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
    }

    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

export async function getAllMedia() {
  const db = await openDatabase()

  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, 'readonly')
    const store = transaction.objectStore(STORE_NAME)
    const request = store.getAll()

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
      file: file,
      favorite: false,
      albumId: null,
      createdAt: Date.now()
    })

    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

export async function updateFavorite(id, favorite) {
  const db = await openDatabase()

  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, 'readwrite')
    const store = transaction.objectStore(STORE_NAME)
    const request = store.get(id)

    request.onsuccess = () => {
      const item = request.result

      if (!item) {
        reject(new Error('Media not found'))
        return
      }

      item.favorite = favorite
      store.put(item)
      resolve()
    }

    request.onerror = () => reject(request.error)
  })
}

export async function updateMediaAlbum(id, albumId) {
  const db = await openDatabase()

  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, 'readwrite')
    const store = transaction.objectStore(STORE_NAME)
    const request = store.get(id)

    request.onsuccess = () => {
      const item = request.result

      if (!item) {
        reject(new Error('Media not found'))
        return
      }

      item.albumId = albumId
      store.put(item)
      resolve()
    }

    request.onerror = () => reject(request.error)
  })
}

export async function deleteMedia(id) {
  const db = await openDatabase()

  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, 'readwrite')
    const store = transaction.objectStore(STORE_NAME)
    const request = store.delete(id)

    request.onsuccess = () => resolve()
    request.onerror = () => reject(request.error)
  })
}

export async function getAllAlbums() {
  const db = await openDatabase()

  return new Promise((resolve, reject) => {
    const transaction = db.transaction(ALBUM_STORE, 'readonly')
    const store = transaction.objectStore(ALBUM_STORE)
    const request = store.getAll()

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
  const db = await openDatabase()

  return new Promise((resolve, reject) => {
    const transaction = db.transaction(ALBUM_STORE, 'readwrite')
    const store = transaction.objectStore(ALBUM_STORE)
    const request = store.get(id)

    request.onsuccess = () => {
      const album = request.result

      if (!album) {
        reject(new Error('Album not found'))
        return
      }

      album.name = name
      store.put(album)
      resolve()
    }

    request.onerror = () => reject(request.error)
  })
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

      resolve()
    }

    request.onerror = () => reject(request.error)
  })
}
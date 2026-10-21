import { useEffect, useState, useRef } from 'react'
import { registerPlugin } from '@capacitor/core'
import './App.css'
import {
addAlbum,
addMedia,
deleteAlbum,
deleteMedia,
getAllAlbums,
getAllMedia,
updateAlbum,
  updateFavorite,
  updateMediaAlbum
} from './storage'

//B. Generate album names from Android paths

import {
  chooseMediaFolder,
  scanExistingFolder
} from './media/browserMedia'

import {
  getFolderSettings,
  saveFolderSettings,
  clearFolderSettings
} from './media/folderStorage'

function formatFileSize(bytes) {
  if (bytes < 1024) {
    return `${bytes} B`
  }

  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`
  }

  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  }

  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`
}

function getMediaDimensions(file) {
  if (!file) {
    return Promise.resolve('Dimensions unavailable')
  }

  return new Promise((resolve) => {
    const url = URL.createObjectURL(file)

    if (file.type.startsWith('image/')) {
      const image = new Image()

      image.onload = () => {
        resolve(`${image.width} × ${image.height}`)
        URL.revokeObjectURL(url)
      }

      image.onerror = () => {
        resolve('Unknown dimensions')
        URL.revokeObjectURL(url)
      }

      image.src = url
      return
    }

    if (file.type.startsWith('video/')) {
      const video = document.createElement('video')

      video.onloadedmetadata = () => {
        resolve(`${video.videoWidth} × ${video.videoHeight}`)
        URL.revokeObjectURL(url)
      }

      video.onerror = () => {
        resolve('Unknown dimensions')
        URL.revokeObjectURL(url)
      }

      video.src = url
      return
    }

    resolve('Unknown dimensions')
    URL.revokeObjectURL(url)
  })
}

function App() {
  const [media, setMedia] = useState([])
  const [folders, setFolders] = useState([])
  const [currentFolder, setCurrentFolder] = useState(null)
  const [search, setSearch] = useState('')
  const [scannedFolder, setScannedFolder] = useState(null)
  const [selected, setSelected] = useState(null)
  const [loading, setLoading] = useState(true)
  const [filter, setFilter] = useState('all')
  const [sort, setSort] = useState('newest')
  const [albums, setAlbums] = useState([])
  const [selectedAlbum, setSelectedAlbum] = useState(null)
  const [selectedAndroidFolder, setSelectedAndroidFolder] = useState(null)
  const [selectMode, setSelectMode] = useState(false)
  const [selectedItems, setSelectedItems] = useState([])
  const [dimensions, setDimensions] = useState(null)
  const [viewMode, setViewMode] = useState('grid')
  const androidScanRunning = useRef(false)

  const [diagnosticLogs, setDiagnosticLogs] = useState(() => {
  try {
    return JSON.parse(localStorage.getItem('nemoDiagnosticLogs') || '[]')
  } catch {
    return []
  }
})

const NemoGallery = registerPlugin('NemoGallery')

const logDiagnostic = (message, details = '') => {
  const entry = {
    time: new Date().toLocaleString(),
    message,
    details: details
      ? typeof details === 'string'
        ? details
        : JSON.stringify(details, Object.getOwnPropertyNames(details))
      : ''
  }

  setDiagnosticLogs((current) => {
    const updated = [...current, entry].slice(-200)

    try {
      localStorage.setItem('nemoDiagnosticLogs', JSON.stringify(updated))
    } catch (error) {
      console.error('Nemo could not save diagnostic log:', error)
    }

    return updated
  })

  console.log(`[Nemo ${entry.time}] ${message}`, details)
}
  

useEffect(() => {
  logDiagnostic('App mounted; starting startup tasks')

  loadStoredMedia()
  loadAlbums()
  restoreScannedFolder()
  testAndroidMedia()
}, [])



const testAndroidMedia = async () => {
  if (androidScanRunning.current) {
    logDiagnostic('Android scan skipped: already running')
    return
  }

  androidScanRunning.current = true
  logDiagnostic('Automatic Android gallery scan started')

  try {
    logDiagnostic('Requesting Android media permissions')

    const permission = await Promise.race([
      NemoGallery.requestMediaPermissions(),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('Permission request timed out after 15 seconds')), 15000)
      )
    ])

    logDiagnostic('Permission request completed', permission)

    if (!permission?.granted) {
      logDiagnostic('Media access denied or not granted', permission)
      return
    }

    logDiagnostic('Starting Android MediaStore scan')

    const result = await Promise.race([
      NemoGallery.getMedia(),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('Media scan timed out after 30 seconds')), 30000)
      )
    ])

    const items = Array.isArray(result?.items) ? result.items : []

    logDiagnostic(`MediaStore returned ${items.length} items`, {
      sdkInt: result?.sdkInt,
      sample: items.slice(0, 3)
    })

    const androidItems = items.map((item) => ({
      ...item,
      id: item.uri || item.id,
      source: 'android',
      file: null,
      favorite: false,
      albumId: null,
      url: '',
      thumbnailWidth: null,
      thumbnailHeight: null,
      path: (item.path || '').replace(/^\/+|\/+$/g, ''),
      createdAt: Number(item.createdAt) || Date.now(),
      size: Number(item.size) || 0
    }))

    setMedia((current) => [
      ...current.filter((item) => item.source !== 'android'),
      ...androidItems
    ])

    if (androidItems.length === 0) {
      logDiagnostic('No accessible Android media found')
      return
    }

    let nextIndex = 0
    let loadedCount = 0
    let failedCount = 0
    const thumbnailUpdates = new Map()
    const workerCount = Math.min(3, androidItems.length)

    const flushThumbnails = () => {
      if (thumbnailUpdates.size === 0) return

      const updates = new Map(thumbnailUpdates)
      thumbnailUpdates.clear()

      setMedia((current) =>
        current.map((item) => {
          const thumbnail = updates.get(item.id)
          return thumbnail ? { ...item, ...thumbnail } : item
        })
      )
    }

    const loadThumbnails = async () => {
      while (nextIndex < androidItems.length) {
        const index = nextIndex++
        const item = androidItems[index]

        try {
          const thumbnail = await NemoGallery.getThumbnail({
            uri: item.uri,
            kind: item.kind
          })

          if (!thumbnail?.dataUrl) {
            throw new Error('No thumbnail data returned')
          }

          thumbnailUpdates.set(item.id, {
            url: thumbnail.dataUrl,
            thumbnailWidth: thumbnail.width,
            thumbnailHeight: thumbnail.height
          })

          loadedCount++

          if (thumbnailUpdates.size >= 12) {
            flushThumbnails()
          }
        } catch (error) {
          failedCount++
          logDiagnostic(`Thumbnail failed: ${item.name || item.id}`, String(error))
        }
      }
    }

    logDiagnostic(`Generating thumbnails with ${workerCount} workers`)

    await Promise.all(
      Array.from({ length: workerCount }, () => loadThumbnails())
    )

    flushThumbnails()

    logDiagnostic('Android gallery loading finished', {
      found: androidItems.length,
      thumbnailsLoaded: loadedCount,
      thumbnailsFailed: failedCount
    })
  } catch (error) {
    logDiagnostic('ERROR during Android gallery scan', String(error))
  } finally {
    androidScanRunning.current = false
  }
}


const loadStoredMedia = async () => {
  logDiagnostic('loadStoredMedia: entered')

  try {
    logDiagnostic('loadStoredMedia: reading IndexedDB')
    const storedMedia = await getAllMedia()
    logDiagnostic(`loadStoredMedia: IndexedDB returned ${storedMedia.length} item(s)`)

    const loadedMedia = storedMedia.map((item) => ({
      ...item,
      favorite: item.favorite ?? false,
      albumId: item.albumId ?? null,
      url: URL.createObjectURL(item.file)
    }))

setMedia((current) => [
  ...loadedMedia,
  ...current.filter((item) => item.source === 'android')
])
    logDiagnostic('loadStoredMedia: gallery state updated')
  } catch (error) {
    logDiagnostic('loadStoredMedia: ERROR', error)
  } finally {
    setLoading(false)
    logDiagnostic('loadStoredMedia: finished; loading disabled')
  }
}

  const loadAlbums = async () => {
    try {
      const storedAlbums = await getAllAlbums()
      setAlbums(storedAlbums)
    } catch (error) {
      console.error('Failed to load albums:', error)
    }
  }

const restoreScannedFolder = async () => {
  try {
    const settings = await getFolderSettings()
    const handle = settings.directoryHandle

    if (!handle) {
      return
    }

    const permission = await handle.queryPermission({
      mode: 'read'
    })

    if (permission !== 'granted') {
      console.warn('Nemo needs folder permission again. Use Scan Folder to select it.')
      return
    }

    const folder = await scanExistingFolder(
      handle,
      settings.excludedPaths || []
    )

    setScannedFolder(folder)
    setCurrentFolder(null)
  } catch (error) {
    console.error('Failed to restore scanned folder:', error)
  }
}

const displayedFolders = currentFolder
  ? currentFolder.folders
  : scannedFolder
    ? []
    : folders

const displayedFolderMedia = currentFolder
  ? currentFolder.media
  : scannedFolder && selectedAndroidFolder === null
    ? []
    : media


const handleMediaFolder = async () => {
  try {
    const settings = await getFolderSettings()
    const result = await chooseMediaFolder()

    let folder = result.folder
    let excludedPaths = []

    if (
      settings.directoryHandle &&
      typeof result.directoryHandle.isSameEntry === 'function' &&
      await result.directoryHandle.isSameEntry(
        settings.directoryHandle
      )
    ) {
      excludedPaths = settings.excludedPaths || []

      folder = await scanExistingFolder(
        result.directoryHandle,
        excludedPaths
      )
    }

    await saveFolderSettings({
      directoryHandle: result.directoryHandle,
      excludedPaths
    })

    setScannedFolder(folder)
    setCurrentFolder(null)
    setSelectedItems([])
  } catch (error) {
    if (error.name !== 'AbortError') {
      console.error('Nemo folder scan error:', error)
    }
  }
}


  const handleFiles = async (event) => {
    const files = Array.from(event.target.files)

    const validFiles = files.filter(
      (file) =>
        file.type.startsWith('image/') ||
        file.type.startsWith('video/')
    )

    for (const file of validFiles) {
      try {
        const id = await addMedia(file)

        setMedia((currentMedia) => [
          ...currentMedia,
          {
            id,
            name: file.name,
            type: file.type,
            file,
            favorite: false,
            albumId: null,
            createdAt: Date.now(),
            url: URL.createObjectURL(file)
          }
        ])
      } catch (error) {
        console.error('Failed to save media:', error)
      }
    }

    event.target.value = ''
  }

  const removeMedia = async (index) => {
    const item = media[index]

    try {
      if (item.source !== 'android') {
        await deleteMedia(item.id)
        if (item.url) URL.revokeObjectURL(item.url)
      }

      setMedia((currentMedia) =>
        currentMedia.filter((mediaItem) => mediaItem.id !== item.id)
      )

      setSelected(null)
    } catch (error) {
      console.error('Failed to delete media:', error)
    }
  }

  const createAlbum = async () => {
    const name = window.prompt('Enter album name')

    if (!name || !name.trim()) {
      return
    }

    try {
      const id = await addAlbum(name.trim())

      setAlbums((currentAlbums) => [
        ...currentAlbums,
        {
          id,
          name: name.trim(),
          createdAt: Date.now()
        }
      ])
    } catch (error) {
      console.error('Failed to create album:', error)
    }
  }

  const manageAlbum = async (album) => {
  const action = window.prompt(
    `Album: ${album.name}\n\nType "rename" or "delete"`
  )

  if (!action) {
    return
  }

  if (action.toLowerCase() === 'rename') {
    const newName = window.prompt(
      'Enter the new album name',
      album.name
    )

    if (!newName || !newName.trim()) {
      return
    }

    try {
      await updateAlbum(album.id, newName.trim())

      setAlbums((currentAlbums) =>
        currentAlbums.map((item) =>
          item.id === album.id
            ? { ...item, name: newName.trim() }
            : item
        )
      )
    } catch (error) {
      console.error('Failed to rename album:', error)
    }

    return
  }

  if (action.toLowerCase() === 'delete') {
    const confirmed = window.confirm(
      `Delete album "${album.name}"?\n\nThe media inside it will not be deleted.`
    )

    if (!confirmed) {
      return
    }

    try {
      await deleteAlbum(album.id)

      setAlbums((currentAlbums) =>
        currentAlbums.filter((item) => item.id !== album.id)
      )

      setMedia((currentMedia) =>
        currentMedia.map((item) =>
          item.albumId === album.id
            ? { ...item, albumId: null }
            : item
        )
      )

      if (selectedAlbum === album.id) {
        setSelectedAlbum(null)
      }
    } catch (error) {
      console.error('Failed to delete album:', error)
    }
  }
}

 const toggleFavorite = async (index) => {
  const item = media[index]
  const newFavorite = !item.favorite

  try {
    if (item.source !== 'android') {
      await updateFavorite(item.id, newFavorite)
    }

    setMedia((currentMedia) =>
      currentMedia.map((mediaItem) =>
        mediaItem.id === item.id
          ? { ...mediaItem, favorite: newFavorite }
          : mediaItem
      )
    )
  } catch (error) {
    console.error('Failed to update favorite:', error)
  }
}

const toggleSelection = (id) => {
  setSelectedItems((current) =>
    current.includes(id)
      ? current.filter((itemId) => itemId !== id)
      : [...current, id]
  )
}

const toggleSelectAll = () => {
  if (selectedItems.length === selectableItems.length) {
    setSelectedItems([])
  } else {
    setSelectedItems(
      selectableItems.map((item) => item.id)
    )
  }
}


const deleteSelected = async () => {
  if (selectedItems.length === 0) {
    return
  }

  try {
    if (scannedFolder) {
      const settings = await getFolderSettings()
      const selectedIds = new Set(selectedItems)

      const releaseFolderMedia = (folder) => {
        folder.media.forEach((item) => {
          if (item.url) {
            URL.revokeObjectURL(item.url)
          }
        })

        folder.folders.forEach(releaseFolderMedia)
      }

      if (selectedIds.has('root')) {
        releaseFolderMedia(scannedFolder)
        await clearFolderSettings()
        setScannedFolder(null)
        setCurrentFolder(null)
        setSelectedItems([])
        setSelectMode(false)
        return
      }

      const excludedPaths = new Set(
        settings.excludedPaths || []
      )

      const collectDeletedPaths = (folder) => {
        if (selectedIds.has(folder.id)) {
          if (folder.path) {
            excludedPaths.add(folder.path)
          }
          return
        }

        folder.media.forEach((item) => {
          if (selectedIds.has(item.id) && item.path) {
            excludedPaths.add(item.path)
          }
        })

        folder.folders.forEach(collectDeletedPaths)
      }

      collectDeletedPaths(scannedFolder)

      const removeSelectedFromFolder = (folder) => {
        if (selectedIds.has(folder.id)) {
          releaseFolderMedia(folder)
          return null
        }

        const remainingMedia = folder.media.filter((item) => {
          if (selectedIds.has(item.id)) {
            if (item.url) {
              URL.revokeObjectURL(item.url)
            }
            return false
          }

          return true
        })

        const remainingFolders = folder.folders
          .map(removeSelectedFromFolder)
          .filter(Boolean)
          .filter((child) =>
            child.media.length > 0 ||
            child.folders.length > 0
          )

        return {
          ...folder,
          media: remainingMedia,
          folders: remainingFolders
        }
      }

      const updatedFolder =
        removeSelectedFromFolder(scannedFolder)

      await saveFolderSettings({
        directoryHandle: settings.directoryHandle,
        excludedPaths: [...excludedPaths]
      })

      if (updatedFolder) {
        setScannedFolder(updatedFolder)

        if (currentFolder) {
          const findFolder = (folder, id) => {
            if (folder.id === id) {
              return folder
            }

            for (const child of folder.folders) {
              const found = findFolder(child, id)

              if (found) {
                return found
              }
            }

            return null
          }

          setCurrentFolder(
            findFolder(updatedFolder, currentFolder.id)
          )
        }
      } else {
        setCurrentFolder(null)
      }
    } else {
      for (const id of selectedItems) {
        const item = media.find(
          (mediaItem) => mediaItem.id === id
        )

        if (item) {
          if (item.source !== 'android') {
            await deleteMedia(id)
            if (item.url) URL.revokeObjectURL(item.url)
          }
        }
      }

      setMedia((currentMedia) =>
        currentMedia.filter(
          (item) => !selectedItems.includes(item.id)
        )
      )
    }

    setSelectedItems([])
    setSelectMode(false)
  } catch (error) {
    console.error('Failed to delete selected items:', error)
  }
}


const assignSelectedAlbum = async (albumId) => {
  const value = albumId === '' ? null : Number(albumId)

  try {
    for (const id of selectedItems) {
      const item = media.find((mediaItem) => mediaItem.id === id)
      if (item && item.source !== 'android') {
        await updateMediaAlbum(id, value)
      }
    }

    setMedia((currentMedia) =>
      currentMedia.map((item) =>
        selectedItems.includes(item.id)
          ? { ...item, albumId: value }
          : item
      )
    )

    setSelectedItems([])
    setSelectMode(false)
  } catch (error) {
    console.error('Failed to assign selected album:', error)
  }
}

const changeAlbum = async (index, albumId) => {
  const item = media[index]

  const value = albumId === '' ? null : Number(albumId)

  try {
    if (item.source !== 'android') {
      await updateMediaAlbum(item.id, value)
    }

    setMedia((currentMedia) =>
      currentMedia.map((mediaItem) =>
        mediaItem.id === item.id
          ? { ...mediaItem, albumId: value }
          : mediaItem
      )
    )
  } catch (error) {
    console.error('Failed to update album:', error)
  }
}


const androidFolders = Array.from(
  new Map(
    media
      .filter((item) => item.source === 'android')
      .map((item) => {
        const path = (item.path || '').replace(/^\/+|\/+$/g, '')
        const parts = path.split('/').filter(Boolean)

        return [
          path || 'Unsorted',
          {
            path: path || 'Unsorted',
            name: parts[parts.length - 1] || 'Unsorted'
          }
        ]
      })
  ).values()
).sort((a, b) => a.path.localeCompare(b.path))


const filteredMedia = displayedFolderMedia
    .filter((item) => {
      const matchesSearch = item.name
        .toLowerCase()
        .includes(search.toLowerCase())

      const matchesFilter =
        filter === 'all' || item.favorite

const matchesAlbum =
  selectedAlbum === null || item.albumId === selectedAlbum

const matchesAndroidFolder =
  selectedAndroidFolder === null ||
  (item.source === 'android' && (item.path || 'Unsorted').replace(/^\/+|\/+$/g, '') === selectedAndroidFolder)

return matchesSearch && matchesFilter && matchesAlbum && matchesAndroidFolder
    })
    .sort((a, b) => {
      if (sort === 'newest') {
        return b.createdAt - a.createdAt
      }

      if (sort === 'oldest') {
        return a.createdAt - b.createdAt
      }

      if (sort === 'name-asc') {
        return a.name.localeCompare(b.name)
      }

      if (sort === 'name-desc') {
        return b.name.localeCompare(a.name)
      }

      return 0
    })

    const selectableItems = [
  ...displayedFolders,
  ...filteredMedia
]

const selectedMedia =
  selected !== null ? filteredMedia[selected] : null

const selectedMediaIndex = selectedMedia
  ? displayedFolderMedia.findIndex(
      (item) => item.id === selectedMedia.id
    )
  : -1

const openViewer = async (item) => {
  const index = filteredMedia.findIndex(
    (mediaItem) => mediaItem.id === item.id
  )

  setSelected(index)
  setDimensions(null)

  const value = item.source === 'android' && item.thumbnailWidth && item.thumbnailHeight
    ? `${item.thumbnailWidth} × ${item.thumbnailHeight}`
    : await getMediaDimensions(item.file)
  setDimensions(value)
}

  const closeViewer = () => {
    setSelected(null)
  }

const nextMedia = async () => {
  if (selected === null || filteredMedia.length === 0) {
    return
  }

  const nextIndex = (selected + 1) % filteredMedia.length
  const item = filteredMedia[nextIndex]

  setSelected(nextIndex)
  setDimensions(null)

  const value = item.source === 'android' && item.thumbnailWidth && item.thumbnailHeight
    ? `${item.thumbnailWidth} × ${item.thumbnailHeight}`
    : await getMediaDimensions(item.file)
  setDimensions(value)
}

const previousMedia = async () => {
  if (selected === null || filteredMedia.length === 0) {
    return
  }

  const previousIndex =
    (selected - 1 + filteredMedia.length) % filteredMedia.length

  const item = filteredMedia[previousIndex]

  setSelected(previousIndex)
  setDimensions(null)

  const value = item.source === 'android' && item.thumbnailWidth && item.thumbnailHeight
    ? `${item.thumbnailWidth} × ${item.thumbnailHeight}`
    : await getMediaDimensions(item.file)
  setDimensions(value)
}

  useEffect(() => {
    const handleKeyboard = (event) => {
      if (selected === null) {
        return
      }

      if (event.key === 'Escape') {
        closeViewer()
      }

      if (event.key === 'ArrowRight') {
        nextMedia()
      }

      if (event.key === 'ArrowLeft') {
        previousMedia()
      }
    }

    window.addEventListener('keydown', handleKeyboard)

    return () => {
      window.removeEventListener('keydown', handleKeyboard)
    }
  })

  useEffect(() => {
    return () => {
      media.forEach((item) => {
        URL.revokeObjectURL(item.url)
      })
    }
  }, [])

  return (
    <div className="app">
<header className="header">
  <h1>Nemo</h1>

  <div className="header-actions">
    <button
  className="select-button"
  onClick={testAndroidMedia}
>
  Refresh Gallery
</button>
    <button
      className={
        selectMode
          ? 'select-button active'
          : 'select-button'
      }
      onClick={() => {
        setSelectMode((current) => !current)
        setSelectedItems([])
      }}
    >
      {selectMode ? 'Cancel' : 'Select'}
    </button>

    <label className="add-button">
      + Add
      <input
        type="file"
        accept="image/*,video/*"
        multiple
        onChange={handleFiles}
      />
    </label>
  </div>
</header>
<section
  style={{
    margin: '12px',
    padding: '12px',
    background: '#101820',
    color: '#d5f5e3',
    border: '1px solid #456',
    borderRadius: '8px',
    fontFamily: 'monospace',
    fontSize: '12px'
  }}
>
  <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px' }}>
    <strong>Nemo Diagnostic Log ({diagnosticLogs.length})</strong>
    <button
      className="select-button"
      onClick={() => {
        const text = diagnosticLogs
          .map((entry) => `[${entry.time}] ${entry.message}${entry.details ? ` | ${entry.details}` : ''}`)
          .join('\n')

        if (navigator.clipboard?.writeText) {
          navigator.clipboard.writeText(text).then(
            () => logDiagnostic('Diagnostic log copied'),
            (error) => logDiagnostic('Could not copy diagnostic log', error)
          )
        } else {
          logDiagnostic('Clipboard API unavailable')
        }
      }}
    >
      Copy Log
    </button>
  </div>

  <pre
    style={{
      whiteSpace: 'pre-wrap',
      overflowWrap: 'anywhere',
      maxHeight: '260px',
      overflowY: 'auto',
      margin: '10px 0 0'
    }}
  >
    {diagnosticLogs.length
      ? diagnosticLogs.map((entry, index) =>
          `[${entry.time}] ${entry.message}${entry.details ? `\n${entry.details}` : ''}`
        ).join('\n\n')
      : 'Waiting for diagnostic events...'}
  </pre>
</section>
      <div className="albums-bar">

<button
  className={selectedAndroidFolder === null && selectedAlbum === null ? 'album-button active' : 'album-button'}
  onClick={() => {
    setSelectedAndroidFolder(null)
    setSelectedAlbum(null)
    setCurrentFolder(null)
    setSelectedItems([])
  }}
>
  All Media
</button>

{androidFolders.map((folder) => (
  <button
    className={
      selectedAndroidFolder === folder.path
        ? 'album-button active'
        : 'album-button'
    }
    key={folder.path}
    title={folder.path}
    onClick={() => {
      setSelectedAndroidFolder(folder.path)
      setSelectedAlbum(null)
      setCurrentFolder(null)
      setSelectedItems([])
    }}
  >
    📁 {folder.name}
  </button>
))}


{albums.map((album) => (
  <div className="album-item" key={album.id}>
    <button
      className={
        selectedAlbum === album.id
          ? 'album-button active'
          : 'album-button'
      }
onClick={() => {
  setSelectedAlbum(album.id)
  setSelectedAndroidFolder(null)
  setCurrentFolder(null)
}}    >
      📁 {album.name}
    </button>

    <button
      className="album-manage-button"
      onClick={() => manageAlbum(album)}
      title="Manage album"
    >
      ⋮
    </button>
  </div>
))}

        <button
          className="album-create-button"
          onClick={createAlbum}
        >
          + Album
        </button>
      </div>

      <div className="toolbar">
        <input
          className="search"
          type="text"
          placeholder="Search your media..."
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />

        <div className="filter-buttons">
          <button
            className={
              filter === 'all'
                ? 'filter-button active'
                : 'filter-button'
            }
            onClick={() => setFilter('all')}
          >
            All
          </button>

          <button
            className={
              filter === 'favorites'
                ? 'filter-button active'
                : 'filter-button'
            }
            onClick={() => setFilter('favorites')}
          >
            ★ Favorites
          </button>
        </div>

        <select
          className="sort-select"
          value={sort}
          onChange={(event) => setSort(event.target.value)}
        >
          <option value="newest">Newest</option>
          <option value="oldest">Oldest</option>
          <option value="name-asc">Name A–Z</option>
          <option value="name-desc">Name Z–A</option>
        </select>

<div className="view-buttons">
  <button
    className={
      viewMode === 'grid'
        ? 'view-button active'
        : 'view-button'
    }
    onClick={() => setViewMode('grid')}
  >
    ▦ Grid
  </button>

  <button
    className={
      viewMode === 'list'
        ? 'view-button active'
        : 'view-button'
    }
    onClick={() => setViewMode('list')}
  >
    ☰ List
  </button>
  <button
  className="select-button"
  onClick={handleMediaFolder}
>
  Scan Folder
</button>
</div>

<span className="count">
  {filteredMedia.length} item
  {filteredMedia.length !== 1 ? 's' : ''}
</span>
      </div>

{selectMode && (
  <div className="selection-bar">
    <span>
      {selectedItems.length} selected
    </span>

    <div className="selection-actions">
      <select
  className="selection-album"
  value=""
  onChange={(event) => {
    if (event.target.value !== '') {
      assignSelectedAlbum(event.target.value)
    }
  }}
  disabled={selectedItems.length === 0}
>
  <option value="">Add to Album</option>

  {albums.map((album) => (
    <option key={album.id} value={album.id}>
      📁 {album.name}
    </option>
  ))}
</select>
      <button
        className="select-all-button"
        onClick={toggleSelectAll}
      >
{selectedItems.length === selectableItems.length
  ? 'Deselect All'
  : 'Select All'}
      </button>

      <button
        className="selection-delete"
        onClick={deleteSelected}
        disabled={selectedItems.length === 0}
      >
        Delete Selected
      </button>
    </div>
  </div>
)}
<main className={`gallery ${viewMode}-view`}>
{currentFolder && (
  <button
    className="folder-back"
    onClick={() => {
      if (currentFolder.id === scannedFolder?.id) {
        setCurrentFolder(null)
        return
      }

      if (currentFolder.path.includes('/')) {
        const parentPath = currentFolder.path
          .split('/')
          .slice(0, -1)
          .join('/')

        const findFolder = (folderList, path) => {
          for (const folder of folderList) {
            if (folder.path === path) {
              return folder
            }

            const found = findFolder(folder.folders, path)

            if (found) {
              return found
            }
          }

          return null
        }

        setCurrentFolder(
          findFolder(scannedFolder.folders, parentPath) || scannedFolder
        )

        return
      }

      setCurrentFolder(scannedFolder)
    }}
  >
    ← Back
  </button>
)}
{!loading && !currentFolder && scannedFolder && (
  <button
    className={`media-item folder-item ${
      selectMode && selectedItems.includes(scannedFolder.id)
        ? 'selected'
        : ''
    }`}
    key={scannedFolder.id}
    onClick={() => {
      if (selectMode) {
        toggleSelection(scannedFolder.id)
      } else {
        setCurrentFolder(scannedFolder)
      }
    }}
  >
    {selectMode && selectedItems.includes(scannedFolder.id) && (
      <span className="selection-check">✓</span>
    )}

    <span className="folder-icon">📁</span>

    <span className="media-name">
      {scannedFolder.name}
    </span>
  </button>
)}
{!loading && displayedFolders.map((folder) => (
  <button
    className={`media-item folder-item ${
      selectMode && selectedItems.includes(folder.id)
        ? 'selected'
        : ''
    }`}
    key={folder.id}
    onClick={() => {
      if (selectMode) {
        toggleSelection(folder.id)
      } else {
        setCurrentFolder(folder)
      }
    }}
  >
    {selectMode && selectedItems.includes(folder.id) && (
      <span className="selection-check">✓</span>
    )}

    <span className="folder-icon">📁</span>

    <span className="media-name">
      {folder.name}
    </span>
  </button>
))}
          {loading ? (
          <div className="empty">
            <div className="empty-icon">⏳</div>
            <h2>Loading Nemo...</h2>
          </div>
) : filteredMedia.length === 0 &&
  displayedFolders.length === 0 &&
  (!scannedFolder || currentFolder) ? (
                <div className="empty">
            <div className="empty-icon">🖼️</div>

            <h2>
              {media.length === 0 ? 'No media yet' : 'No results'}
            </h2>

            <p>
              {media.length === 0
                ? 'Add some images or videos to start building your gallery.'
                : 'Try searching for a different filename.'}
            </p>
          </div>
        ) : (
filteredMedia
  .filter((item) => item && item.name && (item.file || item.source === 'android'))
  .map((item) => (<button
  className="media-item"
  key={item.id}
  data-date={new Date(item.createdAt).toLocaleDateString('en-US', {
    month: '2-digit',
    day: '2-digit',
    year: '2-digit'
  })}
onClick={() =>
  selectMode
    ? toggleSelection(item.id)
    : openViewer(item)
}  >
  {selectMode && selectedItems.includes(item.id) && (
  <span className="selection-check">✓</span>
)}
    {item.source === 'android' ? (
      <>
        {item.url ? <img src={item.url} alt={item.name} /> : <span className="empty-icon">⏳</span>}
        {item.kind === 'video' && <span className="video-badge">▶</span>}
      </>
    ) : item.type.startsWith('video/') ? (
      <>
        <video src={item.url} muted />
        <span className="video-badge">▶</span>
      </>
    ) : (
      <img src={item.url} alt={item.name} />
    )}

    {item.favorite && (
      <span className="thumbnail-favorite">★</span>
    )}

    <span className="media-name">
      {item.name}
    </span>
  </button>
))
)}
      </main>

{selected !== null && filteredMedia[selected] && (
          <div className="viewer" onClick={closeViewer}>
          <button
            className="close-button"
            onClick={closeViewer}
          >
            ✕
          </button>

          <button
            className="previous-button"
            onClick={(event) => {
              event.stopPropagation()
              previousMedia()
            }}
          >
            ‹
          </button>

          <div
            className="viewer-content"
            onClick={(event) => event.stopPropagation()}
          >
            {filteredMedia[selected].source === 'android' ? (
              <img
                src={filteredMedia[selected].url}
                alt={filteredMedia[selected].name}
              />
            ) : filteredMedia[selected].type.startsWith('video/') ? (
              <video
                src={filteredMedia[selected].url}
                controls
                autoPlay
              />
            ) : (
              <img
                src={filteredMedia[selected].url}
                alt={filteredMedia[selected].name}
              />
            )}

<div className="viewer-info">
<div className="viewer-details">
  <span className="viewer-filename">
    {filteredMedia[selected].name}
  </span>

  <div className="media-details">
    <span>
      {filteredMedia[selected].type.startsWith('video/')
        ? 'Video'
        : 'Image'}
    </span>

    <span>
      {formatFileSize(filteredMedia[selected].file?.size ?? filteredMedia[selected].size ?? 0)}
    </span>

{dimensions && (
  <span>
    {dimensions}
  </span>
)}

    <span>
      {new Date(filteredMedia[selected].createdAt).toLocaleDateString()}
    </span>
  </div>

  <select
      className="album-select"
      value={filteredMedia[selected].albumId ?? ''}
    onChange={(event) =>
  changeAlbum(selectedMediaIndex, event.target.value)
}
    >
      <option value="">No Album</option>

      {albums.map((album) => (
        <option key={album.id} value={album.id}>
          {album.name}
        </option>
      ))}
    </select>
  </div>

  <div className="viewer-actions">
                <button
                  className="favorite-button"
                onClick={() => toggleFavorite(selectedMediaIndex)}
                >
                  {filteredMedia[selected].favorite
                    ? '★ Favorited'
                    : '☆ Favorite'}
                </button>

                <button
                  className="delete-button"
onClick={() => removeMedia(selectedMediaIndex)}                >
                  Delete
                </button>
              </div>
            </div>
          </div>

          <button
            className="next-button"
            onClick={(event) => {
              event.stopPropagation()
              nextMedia()
            }}
          >
            ›
          </button>
        </div>
      )}
    </div>
  )
}

export default App
import { useEffect, useState, useRef } from 'react'
import { Capacitor, registerPlugin } from '@capacitor/core'
import { App as CapacitorApp } from '@capacitor/app'
import { ScreenOrientation } from '@capacitor/screen-orientation'
import './App.css'
import './AppTwo.css'
import {
  addAlbum,
  addMedia,
  deleteAlbum,
  deleteMedia,
  getAllAlbums,
  getAllMedia,
  getAllMediaMetadata,
  updateAlbum,
  updateFavorite,
  updateMediaAlbum,
  updateMediaMetadata,
  updateMediaName
} from './storage'
import {
  chooseMediaFolder,
  scanExistingFolder
} from './media/browserMedia'
import {
  getFolderSettings,
  saveFolderSettings,
  clearFolderSettings
} from './media/folderStorage'

const NemoGallery = registerPlugin('NemoGallery')
const thumbnailCache = new Map()
const thumbnailRequests = new Map()
const androidMediaFileCache = new Map()
const androidMediaFileRequests = new Map()
const decodedImageCache = new Map()
const decodedImageRequests = new Map()
 
async function getAndroidMediaFile(item) {
  const key = item.uri

  if (androidMediaFileCache.has(key)) {
    return androidMediaFileCache.get(key)
  }

  if (androidMediaFileRequests.has(key)) {
    return androidMediaFileRequests.get(key)
  }

  const request = NemoGallery.getImageFile({
    uri: item.uri,
    name: item.name
  })
    .then((result) => {
      if (result?.path) {
        androidMediaFileCache.set(key, result)

        if (androidMediaFileCache.size > 50) {
          const oldestKey = androidMediaFileCache.keys().next().value
          androidMediaFileCache.delete(oldestKey)
        }
      }

      return result
    })
    .finally(() => {
      androidMediaFileRequests.delete(key)
    })

  androidMediaFileRequests.set(key, request)

  return request
}

function isVideoMedia(item) {
  if (!item) return false

  const kind = String(item.kind || '').toLowerCase()
  const type = String(
    item.type || item.mimeType || item.mime_type || ''
  ).toLowerCase()
  const name = String(item.name || '').toLowerCase()

  return (
    kind === 'video' ||
    type.startsWith('video/') ||
    /\.(mp4|m4v|mov|webm|mkv|3gp|avi|mpeg|mpg)$/i.test(name)
  )
}

function decodeImageUrl(url) {
  if (!url) return Promise.resolve(null)

  if (decodedImageCache.has(url)) {
    return Promise.resolve(decodedImageCache.get(url))
  }

  if (decodedImageRequests.has(url)) {
    return decodedImageRequests.get(url)
  }

  const image = new Image()
  image.src = url

  const request = (async () => {
    if (typeof image.decode === 'function') {
      await image.decode()
    } else if (!image.complete || image.naturalWidth === 0) {
      await new Promise((resolve, reject) => {
        image.onload = resolve
        image.onerror = () => reject(
          new Error('Image decoding failed.')
        )
      })
    }

    decodedImageCache.set(url, image)

    while (decodedImageCache.size > 3) {
      const oldestUrl = decodedImageCache.keys().next().value
      decodedImageCache.delete(oldestUrl)
    }

    return image
  })().finally(() => {
    decodedImageRequests.delete(url)
  })

  decodedImageRequests.set(url, request)

  return request
}

async function preloadMediaImage(item) {
  if (!item || isVideoMedia(item)) return null

  let imageUrl = item.url || ''

  if (item.source === 'android') {
    if (!item.uri) return null

    const result = await getAndroidMediaFile(item)

    if (!result?.path) return null

    imageUrl = Capacitor.convertFileSrc(result.path)
  }

  if (!imageUrl) return null

  return decodeImageUrl(imageUrl)
}

function AndroidThumbnail({ item }) {
  const [src, setSrc] = useState(
    item.url || thumbnailCache.get(item.id) || ''
  )

  const [failed, setFailed] = useState(false)
  const imageRef = useRef(null)

  useEffect(() => {
    const cached = thumbnailCache.get(item.id)

    if (cached) {
      setSrc(cached)
      return
    }

    if (!item.uri) return
    let cancelled = false
    let observer

    const loadThumbnail = async () => {
      if (thumbnailCache.has(item.id)) {
        setSrc(thumbnailCache.get(item.id))
        return
      }

      try {
        let request = thumbnailRequests.get(item.id)

        if (!request) {
request = NemoGallery.getThumbnail({
  uri: item.uri,
  kind: isVideoMedia(item) ? 'video' : 'image'
})

          thumbnailRequests.set(item.id, request)
        }

        const result = await request
        thumbnailRequests.delete(item.id)

        if (result?.dataUrl) {
          thumbnailCache.set(item.id, result.dataUrl)
          if (!cancelled) {
            setSrc(result.dataUrl)
          }
        } else if (!cancelled) {
          setFailed(true)
        }
      } catch (error) {
        thumbnailRequests.delete(item.id)

        if (!cancelled) {
          setFailed(true)
        }
        console.warn('Nemo thumbnail error:', error)
      }
    }

    if ('IntersectionObserver' in window) {
      observer = new IntersectionObserver(
        (entries) => {
          if (entries[0]?.isIntersecting) {
            observer.disconnect()
            loadThumbnail()
          }
        },
        { rootMargin: '500px' }
      )

      if (imageRef.current) {
        observer.observe(imageRef.current)
      }
    } else {
      loadThumbnail()
    }
    return () => {
      cancelled = true
      observer?.disconnect()
    }
  }, [item.id, item.uri, item.kind])

  if (src) {
    return <img src={src} alt={item.name || ''} loading="lazy" />
  }
  return (
    <span ref={imageRef} className="empty-icon">
      {failed ? '⚠️' : '⏳'}
    </span>
  )
}

function formatFileSize(bytes) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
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
  const longPressTimer = useRef(null)
  const longPressTriggered = useRef(false)
  const longPressStart = useRef(null)

  useEffect(() => {
    return () => {
      if (longPressTimer.current) {
        clearTimeout(longPressTimer.current)
      }
    }
  }, [])

  const [media, setMedia] = useState([])
  const [folders, setFolders] = useState([])
  const [currentFolder, setCurrentFolder] = useState(null)
  const [search, setSearch] = useState('')
  const [ocrSearchEnabled, setOcrSearchEnabled] = useState(true)
  const [scannedFolder, setScannedFolder] = useState(null)
  const [selected, setSelected] = useState(null)
  const [loading, setLoading] = useState(true)
  const [androidMediaScanStatus, setAndroidMediaScanStatus] = useState('loading')
  const [filter, setFilter] = useState('all')
  const [sort, setSort] = useState('newest')
  const [albums, setAlbums] = useState([])
  const [selectedAlbum, setSelectedAlbum] = useState(null)
  const [selectedAndroidFolder, setSelectedAndroidFolder] = useState(null)
  const [selectMode, setSelectMode] = useState(false)
  const [selectedItems, setSelectedItems] = useState([])
  const [destinationPickerOpen, setDestinationPickerOpen] = useState(false)
  const [destinationOperation, setDestinationOperation] = useState(null)
  const [destinationFolders, setDestinationFolders] = useState([])
  const [destinationSelectedFolder, setDestinationSelectedFolder] = useState(null)
  const [destinationProcessing, setDestinationProcessing] = useState(false)
  const [destinationProcessingMessage, setDestinationProcessingMessage] = useState('')
  const [lastSafDestination, setLastSafDestination] = useState(() => {
    try { return JSON.parse(localStorage.getItem('nemo_last_saf_destination') || 'null') } catch { return null }
  })
  const [dimensions, setDimensions] = useState(null)
  const [viewMode, setViewMode] = useState('grid')
  const [showFolderOverview, setShowFolderOverview] = useState(true)
  const [visibleMediaCount, setVisibleMediaCount] = useState(120)
  const [androidVideoUrl, setAndroidVideoUrl] = useState('')
  const [androidImageUrl, setAndroidImageUrl] = useState('')
  const [viewerDirection, setViewerDirection] = useState('')
  const [viewerClosing, setViewerClosing] = useState(false)
  const [showViewerInfo, setShowViewerInfo] = useState(false)
  const [videoSpeed, setVideoSpeed] = useState(1)
  const [showSettings, setShowSettings] = useState(false)
  const cameraInputRef = useRef(null)

const [videoFitMode, setVideoFitMode] = useState('fit')
const [videoControlsVisible, setVideoControlsVisible] = useState(true)
const [videoLandscape, setVideoLandscape] = useState(false)
const [videoCurrentTime, setVideoCurrentTime] = useState(0)
const [videoDuration, setVideoDuration] = useState(0)
const [videoIsPlaying, setVideoIsPlaying] = useState(false)
const videoRef = useRef(null)
const videoControlsTimer = useRef(null)
const touchStart = useRef(null)
const viewerCloseTimer = useRef(null)
const androidScanRunning = useRef(false)
const lastAutomaticScan = useRef(0)
const [zoomScale, setZoomScale] = useState(1)
const [panOffset, setPanOffset] = useState({ x: 0, y: 0 })

const pinchStart = useRef(null)
const panStart = useRef(null)
const viewerImageRef = useRef(null)
const lastViewerTap = useRef(null)

const viewerGesture = useRef({
  scale: 1,
  x: 0,
  y: 0
})

const applyViewerTransform = (scale, x, y) => {
  viewerGesture.current = { scale, x, y }

  const image = viewerImageRef.current

  if (image) {
    image.style.transition = 'none'
    image.style.transform =
      `translate3d(${x}px, ${y}px, 0) scale(${scale})`
  }
}


const finishViewerGesture = () => {
  const { scale, x, y } = viewerGesture.current

  setZoomScale(scale)
  setPanOffset({ x, y })

  if (viewerImageRef.current) {
    viewerImageRef.current.style.transition =
      'transform 180ms cubic-bezier(0.2, 0.8, 0.2, 1)'
  }
}

const resetViewerZoom = () => {
  viewerGesture.current = {
    scale: 1,
    x: 0,
    y: 0
  }

  setZoomScale(1)
  setPanOffset({ x: 0, y: 0 })

  pinchStart.current = null
  panStart.current = null
  touchStart.current = null

  if (viewerImageRef.current) {
    viewerImageRef.current.style.transition =
      'transform 180ms cubic-bezier(0.2, 0.8, 0.2, 1)'

    viewerImageRef.current.style.transform =
      'translate3d(0px, 0px, 0) scale(1)'
  }
}

  const logDiagnostic = (message, details = '') => {
    console.log(`[Nemo ${new Date().toLocaleString()}] ${message}`, details)
  }

  const loadStoredMedia = async () => {
    logDiagnostic('loadStoredMedia: entered')

    try {
      const storedMedia = await getAllMedia()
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

      logDiagnostic(
        `loadStoredMedia: IndexedDB returned ${storedMedia.length} item(s)`
      )
    } catch (error) {
      logDiagnostic('loadStoredMedia: ERROR', error)
    } finally {
      setLoading(false)
      logDiagnostic('loadStoredMedia: finished')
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
      if (!handle) return
      const permission = await handle.queryPermission({ mode: 'read' })
      if (permission !== 'granted') {
        console.warn('Nemo needs folder permission again.')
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

  const testAndroidMedia = async () => {
    if (androidScanRunning.current) {
      logDiagnostic('Android scan skipped: already running')
      return
    }

    androidScanRunning.current = true
    lastAutomaticScan.current = Date.now()
    logDiagnostic('Automatic Android gallery scan started')

    try {
      logDiagnostic('Requesting Android media permissions')
      const permission = await Promise.race([
        NemoGallery.requestMediaPermissions(),
        new Promise((_, reject) =>

          setTimeout(
            () => reject(new Error('Permission request timed out after 15 seconds')),
            15000
          )
        )
      ])

      logDiagnostic('Permission request completed', permission)
if (!permission?.granted) {
  logDiagnostic('Media access denied or not granted', permission)
  setAndroidMediaScanStatus('unavailable')
  return
}
      logDiagnostic('Starting Android MediaStore scan')

      const result = await Promise.race([
        NemoGallery.getMedia(),
        new Promise((_, reject) =>
          setTimeout(
            () => reject(new Error('Media scan timed out after 30 seconds')),
            30000
          )
        )
      ])

      const items = Array.isArray(result?.items) ? result.items : []
      logDiagnostic(`MediaStore returned ${items.length} items`, {
        sdkInt: result?.sdkInt,
        sample: items.slice(0, 3)
      })

const savedMetadata = await getAllMediaMetadata()
const metadataById = new Map(
  savedMetadata.map((item) => [item.id, item])
)

const androidItems = items.map((item) => {
  const id = item.uri || item.id
  const saved = metadataById.get(id)

  return {
    ...item,
    id,
    name: saved?.name || item.name,
    source: 'android',
    file: null,
    favorite: saved?.favorite ?? false,
    albumId: saved?.albumId ?? null,
    url: '',
    thumbnailWidth: null,
    thumbnailHeight: null,
    path: (item.path || '').replace(/^\/+|\/+$/g, ''),
    createdAt: Number(item.createdAt) || Date.now(),
    size: Number(item.size) || 0
  }
})

      setAndroidMediaScanStatus('ready')

      setMedia((current) => {
        const previousAndroid = new Map(
          current
            .filter((item) => item.source === 'android')
            .map((item) => [item.id, item])
        )
const updatedAndroid = androidItems.map((item) => {
  const previous = previousAndroid.get(item.id)

  return {
    ...item,
    favorite: item.favorite ?? previous?.favorite ?? false,
    albumId: item.albumId ?? previous?.albumId ?? null,
    url: previous?.url || ''
  }
})

        return [
          ...current.filter((item) => item.source !== 'android'),
          ...updatedAndroid
        ]
      })

      logDiagnostic(
        'Android metadata loaded; thumbnails will load when visible',
        { found: androidItems.length }
      )
} catch (error) {
  logDiagnostic('ERROR during Android gallery scan', String(error))
  setAndroidMediaScanStatus('unavailable')
} finally {
      androidScanRunning.current = false
    }
  }

  useEffect(() => {
    logDiagnostic('App mounted; starting startup tasks')
    loadStoredMedia()
    loadAlbums()
    restoreScannedFolder()
    testAndroidMedia()
  }, [])

  useEffect(() => {
    const refreshGallery = () => {
      if (
        document.visibilityState === 'visible' &&
        Date.now() - lastAutomaticScan.current > 5000
      ) {
        logDiagnostic('App resumed; automatically checking Android gallery')
        testAndroidMedia()
      }
    }

    document.addEventListener('visibilitychange', refreshGallery)
    window.addEventListener('focus', refreshGallery)
    window.addEventListener('pageshow', refreshGallery)
    return () => {
      document.removeEventListener('visibilitychange', refreshGallery)
      window.removeEventListener('focus', refreshGallery)
      window.removeEventListener('pageshow', refreshGallery)
    }
  }, [])

  useEffect(() => {
    setVisibleMediaCount(120)
  }, [
    search,
    filter,
    sort,
    selectedAlbum,
    selectedAndroidFolder,
    currentFolder
  ])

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
        await result.directoryHandle.isSameEntry(settings.directoryHandle)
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
  if (!item) return

  try {
    if (item.source === 'android') {
      const result = await NemoGallery.deleteMedia({
        uris: [item.uri]
      })

      if (result?.cancelled || result?.success === false) return
    } else {
      if (!window.confirm(`Delete "${item.name}" from Nemo?`)) return

      await deleteMedia(item.id)

      if (item.url) {
        URL.revokeObjectURL(item.url)
      }
    }

    thumbnailCache.delete(item.id)

    setMedia((currentMedia) =>
      currentMedia.filter(
        (mediaItem) => mediaItem.id !== item.id
      )
    )

    setSelected(null)
  } catch (error) {
    console.error('Failed to delete media:', error)
    window.alert('Could not delete this file.')
  }
}

  const createAlbum = async () => {
    const name = window.prompt('Enter album name')
    if (!name || !name.trim()) return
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

    if (!action) return
    if (action.toLowerCase() === 'rename') {
      const newName = window.prompt(
        'Enter the new album name',
        album.name
      )
      if (!newName || !newName.trim()) return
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

      if (!confirmed) return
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
  if (!item) return

  const newFavorite = !item.favorite

  try {
    if (item.source === 'android') {
      await updateMediaMetadata(item.id, {
        favorite: newFavorite
      })
    } else {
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

  const exitSelectMode = () => {
    if (longPressTimer.current) {
      clearTimeout(longPressTimer.current)
      longPressTimer.current = null
    }

    longPressTriggered.current = false
    setSelectedItems([])
    setSelectMode(false)
  }

const renameMediaItem = async (item) => {
  if (!item) return

  const oldName = item.name || ''
  const newNameInput = window.prompt(
    'Enter the new filename',
    oldName
  )

  if (!newNameInput || !newNameInput.trim()) return

  let newName = newNameInput.trim()
  const oldExtension = oldName.includes('.')
    ? oldName.slice(oldName.lastIndexOf('.'))
    : ''

  if (!newName.includes('.') && oldExtension) {
    newName += oldExtension
  }

  try {
    if (item.source === 'android') {
      const result = await NemoGallery.renameMedia({
        items: [{
          uri: item.uri,
          name: newName
        }]
      })

      if (result?.cancelled || result?.success === false) return

      await updateMediaMetadata(item.id, {
        name: newName
      })
    } else {
      await updateMediaName(item.id, newName)
    }

    setMedia((currentMedia) =>
      currentMedia.map((mediaItem) =>
        mediaItem.id === item.id
          ? { ...mediaItem, name: newName }
          : mediaItem
      )
    )
  } catch (error) {
    console.error('Failed to rename media:', error)
    window.alert('Could not rename this file.')
  }
}

const renameSelected = async () => {
  const selectedMediaItems = media.filter((item) =>
    selectedItems.includes(item.id)
  )

  if (selectedMediaItems.length === 0) return

  const baseName = window.prompt(
    `Enter a base filename for ${selectedMediaItems.length} selected files`
  )

  if (!baseName || !baseName.trim()) return

  const cleanBaseName = baseName.trim()
  const renamedItems = selectedMediaItems.map((item, index) => {
    const extension = item.name?.includes('.')
      ? item.name.slice(item.name.lastIndexOf('.'))
      : ''

    return {
      item,
      name: `${cleanBaseName}_${String(index + 1).padStart(3, '0')}${extension}`
    }
  })

  try {
    const androidItems = renamedItems.filter(
      ({ item }) => item.source === 'android'
    )

    if (androidItems.length > 0) {
      const result = await NemoGallery.renameMedia({
        items: androidItems.map(({ item, name }) => ({
          uri: item.uri,
          name
        }))
      })

      if (result?.cancelled || result?.success === false) return
    }

    for (const { item, name } of renamedItems) {
      if (item.source === 'android') {
        await updateMediaMetadata(item.id, { name })
      } else {
        await updateMediaName(item.id, name)
      }
    }

    const renamedById = new Map(
      renamedItems.map(({ item, name }) => [item.id, name])
    )

    setMedia((currentMedia) =>
      currentMedia.map((item) =>
        renamedById.has(item.id)
          ? { ...item, name: renamedById.get(item.id) }
          : item
      )
    )

    setSelectedItems([])
    setSelectMode(false)
  } catch (error) {
    console.error('Failed to rename selected media:', error)
    window.alert('Could not rename the selected files.')
  }
}

const openDestinationPicker = async (operation) => {
  if (selectedItems.length === 0) return

  const selectedMediaItems = media.filter((item) =>
    selectedItems.includes(item.id)
  )

  if (selectedMediaItems.length === 0) return

  if (selectedMediaItems.some((item) => item.source !== 'android')) {
    window.alert(
      'Move to and Copy to currently work with Android gallery media only.'
    )
    return
  }

  setDestinationOperation(operation)
  setDestinationSelectedFolder(null)
  const allAndroidMedia = media.filter((item) => item.source === 'android')
  const folderPaths = new Set()

  allAndroidMedia.forEach((item) => {
    const parts = String(item.path || '').replace(/^\/+|\/+$/g, '').split('/').filter(Boolean)
    for (let i = 1; i <= parts.length; i++) {
      folderPaths.add(parts.slice(0, i).join('/'))
    }
  })

  const destinationOptions = Array.from(folderPaths).map((path) => {
    const folderItems = allAndroidMedia.filter((item) => {
      const itemPath = String(item.path || '').replace(/^\/+|\/+$/g, '')
      return itemPath === path || itemPath.startsWith(`${path}/`)
    })
    const parts = path.split('/').filter(Boolean)
    return {
      path,
      name: parts[parts.length - 1] || path,
      parentLabel: parts.slice(0, -1).join('  ›  '),
      items: folderItems
    }
  }).sort((a, b) => a.path.localeCompare(b.path))

  setDestinationFolders(destinationOptions)
  setDestinationPickerOpen(true)
}

const navigateDestinationFolder = (folder) => {
  setDestinationSelectedFolder({ ...folder, isSaf: false })
}

const goBackDestinationFolder = () => {
  setDestinationSelectedFolder(null)
}


const confirmDestination = async () => {
  if (!destinationOperation || !destinationSelectedFolder || selectedItems.length === 0 || destinationProcessing) return

  const selectedMediaItems = media.filter((item) => selectedItems.includes(item.id))
  let destinationLabel = destinationSelectedFolder.name || 'Selected folder'
  // Folder destinations listed by Nemo come from MediaStore RELATIVE_PATH.
  // Moves use MediaStore for every listed folder (no SAF copy/delete fallback).
  const isSafDestination = Boolean(destinationSelectedFolder.isSaf)
  const rawPath = String(destinationSelectedFolder.path || '').replace(/^\/+|\/+$/g, '')

  // Move is MediaStore-only. SAF destinations are offered only for Copy.
  if (destinationOperation === 'move' && isSafDestination) {
    window.alert('Move requires a MediaStore folder destination. Please select a folder from Nemo’s gallery folder list.')
    return
  }

  const itemsToProcess = destinationOperation === 'move'
    ? selectedMediaItems.filter((item) =>
        (item.path || '').replace(/^\/+|\/+$/g, '') !== rawPath
      )
    : selectedMediaItems

  if (destinationOperation === 'move' && itemsToProcess.length === 0) {
    window.alert('The selected media is already in this folder.')
    return
  }

  const operationName = destinationOperation === 'move' ? 'Move' : 'Copy'
  const confirmed = window.confirm(
    `${operationName} ${itemsToProcess.length} item(s) to ${destinationLabel}?\n\n` +
    (destinationOperation === 'copy' && !isSafDestination
      ? 'Android will open its folder picker so you can grant Nemo access to this destination. Choose the same folder to continue.\n\n'
      : '') +
    'Continue?'
  )
  if (!confirmed) return

  setDestinationProcessing(true)
  setDestinationProcessingMessage('Preparing operation…')
  try {
    let destinationForNative = destinationSelectedFolder.path
    if (destinationOperation === 'copy') {
        const validateSafGrant = async (uri) => {
        try {
          const check = await NemoGallery.validateDeviceFolder({ uri })
          return Boolean(check?.valid)
        } catch (validationError) {
          console.warn('Could not validate saved SAF folder access:', validationError)
          return false
        }
      }
      const pickAndSaveSafDestination = async (mapKey = null, existingMap = {}) => {
        setDestinationProcessingMessage('Choose the destination folder and grant Nemo access…')
        const picked = await NemoGallery.chooseDeviceFolder()
        if (picked?.cancelled || !picked?.uri) return null
        const validGrant = await validateSafGrant(picked.uri)
        if (!validGrant) throw new Error('Android did not retain write access to the selected folder. Please select the folder again.')
        destinationForNative = picked.uri
        destinationLabel = picked.name || destinationLabel
        const saved = { uri: picked.uri, name: destinationLabel, savedAt: Date.now() }
        if (mapKey) {
          existingMap[mapKey] = saved
          try { localStorage.setItem('nemo_saf_destination_map', JSON.stringify(existingMap)) } catch (storageError) { console.warn('Could not save SAF destination', storageError) }
        }
        setLastSafDestination({ uri: picked.uri, name: destinationLabel })
        try { localStorage.setItem('nemo_last_saf_destination', JSON.stringify({ uri: picked.uri, name: destinationLabel })) } catch (storageError) { console.warn('Could not save recent SAF folder', storageError) }
        return picked
      }
  
      // SAF folder grants are used only by Copy. Move uses the selected MediaStore path directly.
      if (isSafDestination) {
        const validGrant = await validateSafGrant(destinationForNative)
        if (!validGrant) {
          setDestinationProcessingMessage('Saved folder access expired. Please grant it again…')
          const picked = await pickAndSaveSafDestination()
          if (!picked) {
            window.alert('Folder selection cancelled. No media was changed.')
            return
          }
        }
      } else {
        // Copy destinations outside the supported MediaStore path use a persisted SAF grant.
        let safMap = {}
        try { safMap = JSON.parse(localStorage.getItem('nemo_saf_destination_map') || '{}') || {} } catch {}
        const cachedDestination = safMap[rawPath]
        if (cachedDestination?.uri && await validateSafGrant(cachedDestination.uri)) {
          destinationForNative = cachedDestination.uri
          destinationLabel = cachedDestination.name || destinationLabel
          setDestinationProcessingMessage(`Using saved folder access to ${destinationLabel}…`)
        } else {
          if (cachedDestination) {
            delete safMap[rawPath]
            try { localStorage.setItem('nemo_saf_destination_map', JSON.stringify(safMap)) } catch {}
          }
          const picked = await pickAndSaveSafDestination(rawPath, safMap)
          if (!picked) {
            window.alert('Folder selection cancelled. No media was changed.')
            return
          }
        }
      }
    }
    setDestinationProcessingMessage(destinationOperation === 'move'
      ? 'Moving files in place with MediaStore. Android may ask once to approve access…'
      : 'Copying files to the selected folder…')
    const uris = itemsToProcess.map((item) => item.uri)
    const result = destinationOperation === 'move'
      ? await NemoGallery.moveMedia({ uris, destination: destinationForNative })
      : await NemoGallery.copyMedia({ uris, destination: destinationForNative })

    if (result?.cancelled || result?.success === false) {
      window.alert(destinationOperation === 'move'
        ? 'Move cancelled. Your original files were kept.'
        : 'Copy cancelled. No operation was completed.')
      return
    }

    setDestinationPickerOpen(false)
    setDestinationOperation(null)
    setDestinationSelectedFolder(null)
    exitSelectMode()

    if (destinationOperation === 'move') {
      await closeViewer()
    }
    setCurrentFolder(null)
    await testAndroidMedia()

    window.alert(`${operationName} completed successfully.\n\n${itemsToProcess.length} item(s) ${destinationOperation === 'move' ? 'moved' : 'copied'} to ${destinationLabel}.`)
  } catch (error) {
    console.error(`Failed to ${destinationOperation} selected media:`, error)
    window.alert(
      `Could not ${destinationOperation} the selected media.\n\n${error.message || ''}`
    )
  } finally {
    setDestinationProcessing(false)
    setDestinationProcessingMessage('')
  }
}


const startMediaLongPress = (id, event) => {
  if (selectMode || event.button !== 0) return

  cancelMediaLongPress()
  longPressTriggered.current = false

  longPressStart.current = {
    pointerId: event.pointerId,
    x: event.clientX,
    y: event.clientY
  }

  longPressTimer.current = setTimeout(() => {
    longPressTimer.current = null
    longPressTriggered.current = true

    setSelectMode(true)
    setSelectedItems([id])
  }, 450)
}

const handleMediaPointerMove = (event) => {
  const start = longPressStart.current

  if (!start || start.pointerId !== event.pointerId) return

  const dx = event.clientX - start.x
  const dy = event.clientY - start.y

  if (Math.hypot(dx, dy) > 12) {
    cancelMediaLongPress()
  }
}

const cancelMediaLongPress = () => {
  if (longPressTimer.current) {
    clearTimeout(longPressTimer.current)
    longPressTimer.current = null
  }

  longPressStart.current = null
}

  const androidFolders = (() => {
    const grouped = new Map()
    media.forEach((item) => {
      if (item.source !== 'android') return
      const path =
        (item.path || '').replace(/^\/+|\/+$/g, '') || 'Unsorted'
      if (!grouped.has(path)) {
        const parts = path.split('/').filter(Boolean)
        grouped.set(path, {
          path,
          name: parts[parts.length - 1] || 'Unsorted',
          items: []
        })
      }
      grouped.get(path).items.push(item)
    })

    return Array.from(grouped.values()).sort((a, b) =>
      a.name.localeCompare(b.name)
    )
  })()

const visibleAndroidFolders = (
  filter === 'favorites'
    ? androidFolders
        .map((folder) => ({
          ...folder,
          items: folder.items.filter((item) => item.favorite)
        }))
        .filter((folder) => folder.items.length > 0)
    : androidFolders
).sort((a, b) => {
  if (sort === 'name-asc') {
    return a.name.localeCompare(b.name)
  }

  if (sort === 'name-desc') {
    return b.name.localeCompare(a.name)
  }

  const getFolderDate = (folder) => {
    const dates = folder.items
      .map((item) => Number(item.createdAt))
      .filter((date) => Number.isFinite(date) && date > 0)

    if (dates.length === 0) return 0

    return sort === 'newest'
      ? Math.max(...dates)
      : Math.min(...dates)
  }

  const dateA = getFolderDate(a)
  const dateB = getFolderDate(b)

  if (sort === 'newest') return dateB - dateA
  if (sort === 'oldest') return dateA - dateB

  return a.name.localeCompare(b.name)
})

  const normalizedSearch = search.trim().toLowerCase()

  const filteredDisplayedFolders = displayedFolders.filter((folder) => {
    const folderName = String(folder.name || '').toLowerCase()
    const folderPath = String(folder.path || '').toLowerCase()
    return (
      !normalizedSearch ||
      folderName.includes(normalizedSearch) ||
      folderPath.includes(normalizedSearch)
    )
  })

  const filteredVisibleAndroidFolders = visibleAndroidFolders.filter((folder) => {
    const folderName = String(folder.name || '').toLowerCase()
    const folderPath = String(folder.path || '').toLowerCase()
    return (
      !normalizedSearch ||
      folderName.includes(normalizedSearch) ||
      folderPath.includes(normalizedSearch)
    )
  })

  const filteredMedia = displayedFolderMedia
    .filter((item) => {
      const matchesSearch = (item.name || '')
        .toLowerCase()
        .includes(normalizedSearch)
      const matchesFilter =
        filter === 'all' || item.favorite
      const matchesAlbum =
        selectedAlbum === null || item.albumId === selectedAlbum
      const matchesAndroidFolder =
        selectedAndroidFolder === null ||
        (
          item.source === 'android' &&
          ((item.path || 'Unsorted').replace(/^\/+|\/+$/g, '') || 'Unsorted') ===
            selectedAndroidFolder
        )
      return (
        matchesSearch &&
        matchesFilter &&
        matchesAlbum &&
        matchesAndroidFolder
      )
    })

    .sort((a, b) => {
      if (sort === 'newest') return b.createdAt - a.createdAt
      if (sort === 'oldest') return a.createdAt - b.createdAt
      if (sort === 'name-asc') return a.name.localeCompare(b.name)
      if (sort === 'name-desc') return b.name.localeCompare(a.name)
      return 0
    })

 const isFolderOverview =
  showFolderOverview &&
  !currentFolder &&
  !scannedFolder &&
  selectedAlbum === null &&
  selectedAndroidFolder === null &&
  (filter === 'favorites' || androidFolders.length > 0)

  const selectableItems = [
    ...filteredDisplayedFolders,
    ...filteredMedia
  ]

  const selectedMedia =
    selected !== null ? filteredMedia[selected] : null
    const isSelectedVideo = isVideoMedia(selectedMedia)

  const selectedMediaIndex = selectedMedia
    ? media.findIndex((item) => item.id === selectedMedia.id)
    : -1

  const openViewer = async (item) => {
      setZoomScale(1)
      setPanOffset({ x: 0, y: 0 })
    const index = filteredMedia.findIndex(
      (mediaItem) => mediaItem.id === item.id
    )
  setViewerDirection('')
  setShowViewerInfo(false)
  setSelected(index)
  setDimensions(null)

    const value =
      item.source === 'android' && item.thumbnailWidth && item.thumbnailHeight
        ? `${item.thumbnailWidth} × ${item.thumbnailHeight}`
        : await getMediaDimensions(item.file)
    setDimensions(value)
  }

const clearVideoControlsTimer = () => {
  if (videoControlsTimer.current) {
    clearTimeout(videoControlsTimer.current)
    videoControlsTimer.current = null
  }
}

const showVideoControls = () => {
  setVideoControlsVisible(true)
  clearVideoControlsTimer()

  if (videoRef.current && !videoRef.current.paused) {
    videoControlsTimer.current = setTimeout(() => {
      setVideoControlsVisible(false)
    }, 3000)
  }
}

const toggleVideoControls = () => {
  if (videoControlsVisible) {
    setVideoControlsVisible(false)
    clearVideoControlsTimer()
  } else {
    showVideoControls()
  }
}

const changeVideoSpeed = (speed) => {
  setVideoSpeed(speed)

  if (videoRef.current) {
    videoRef.current.playbackRate = speed
  }

  showVideoControls()
}

const toggleVideoFitMode = () => {
  setVideoFitMode((current) =>
    current === 'fit' ? 'stretch' : 'fit'
  )

  showVideoControls()
}

const toggleVideoLandscape = async () => {
  try {
    const nextLandscape = !videoLandscape

    await ScreenOrientation.lock({
      orientation: nextLandscape ? 'landscape' : 'portrait'
    })

    setVideoLandscape(nextLandscape)
    showVideoControls()
  } catch (error) {
    console.error('Could not change screen orientation:', error)
  }
}

const formatVideoTime = (time) => {
  if (!Number.isFinite(time)) return '0:00'

  const minutes = Math.floor(time / 60)
  const seconds = Math.floor(time % 60)

  return `${minutes}:${String(seconds).padStart(2, '0')}`
}

const handleVideoPlay = () => {
  setVideoIsPlaying(true)
  showVideoControls()
}

const handleVideoPause = () => {
  setVideoIsPlaying(false)
  setVideoControlsVisible(true)
  clearVideoControlsTimer()
}

const toggleVideoPlayback = () => {
  const video = videoRef.current
  if (!video) return

  if (video.paused) {
    video.play().catch((error) => {
      console.error('Could not play video:', error)
    })
  } else {
    video.pause()
  }

  showVideoControls()
}

const seekVideo = (value) => {
  const video = videoRef.current
  if (!video) return

  video.currentTime = Number(value)
  setVideoCurrentTime(Number(value))
  showVideoControls()
}

const closeViewer = async () => {
  clearVideoControlsTimer()

  if (videoLandscape) {
    try {
      await ScreenOrientation.lock({
        orientation: 'portrait'
      })
    } catch (error) {
      console.error('Could not restore portrait orientation:', error)
    }
  }

  setVideoLandscape(false)
  setVideoControlsVisible(true)
  setVideoSpeed(1)
  setVideoFitMode('fit')
  setVideoCurrentTime(0)
  setVideoDuration(0)
  setVideoIsPlaying(false)

  setSelected(null)
  setZoomScale(1)
  setPanOffset({ x: 0, y: 0 })
}

const nextMedia = async () => {
if (selected === null || viewerClosing || filteredMedia.length === 0) return 
  const nextIndex = (selected + 1) % filteredMedia.length
  const item = filteredMedia[nextIndex]

  setViewerDirection('next')
  setSelected(nextIndex)
  setDimensions(null)
    setZoomScale(1)
    setPanOffset({ x: 0, y: 0 })

  const value =
    item.source === 'android' && item.thumbnailWidth && item.thumbnailHeight
      ? `${item.thumbnailWidth} × ${item.thumbnailHeight}`
      : await getMediaDimensions(item.file)

  setDimensions(value)
}

const previousMedia = async () => {
if (selected === null || viewerClosing || filteredMedia.length === 0) return

  const previousIndex =
    (selected - 1 + filteredMedia.length) % filteredMedia.length

  const item = filteredMedia[previousIndex]

  setViewerDirection('previous')
  setSelected(previousIndex)
  setDimensions(null)
  setZoomScale(1)
  setPanOffset({ x: 0, y: 0 })


  const value =
    item.source === 'android' && item.thumbnailWidth && item.thumbnailHeight
      ? `${item.thumbnailWidth} × ${item.thumbnailHeight}`
      : await getMediaDimensions(item.file)

  setDimensions(value)
}

  useEffect(() => {
const handleKeyboard = (event) => {
  if (event.key === 'Escape' && destinationPickerOpen) {
    if (destinationSelectedFolder) {
      goBackDestinationFolder()
    } else {
      setDestinationPickerOpen(false)
      setDestinationOperation(null)
    }
    return
  }

  if (event.key === 'Escape' && selectMode) {
    exitSelectMode()
    return
  }

  if (selected === null) return
  if (event.key === 'Escape') closeViewer()
  if (event.key === 'ArrowRight') nextMedia()
  if (event.key === 'ArrowLeft') previousMedia()
}
    window.addEventListener('keydown', handleKeyboard)
    return () => {
      window.removeEventListener('keydown', handleKeyboard)
    }
  })

  const toggleSelectAll = () => {
    if (selectedItems.length === selectableItems.length) {
      setSelectedItems([])
    } else {
      setSelectedItems(selectableItems.map((item) => item.id))
    }
  }

  const deleteSelected = async () => {
    if (selectedItems.length === 0) return

    try {
      if (scannedFolder) {
        const settings = await getFolderSettings()
        const selectedIds = new Set(selectedItems)

        const releaseFolderMedia = (folder) => {
          folder.media.forEach((item) => {
            if (item.url) URL.revokeObjectURL(item.url)
          })
          folder.folders.forEach(releaseFolderMedia)
        }

        if (selectedIds.has('root')) {
          releaseFolderMedia(scannedFolder)
          await clearFolderSettings()
          setScannedFolder(null)
          setCurrentFolder(null)
          exitSelectMode()
          return
        }

        const excludedPaths = new Set(settings.excludedPaths || [])

        const collectDeletedPaths = (folder) => {
          if (selectedIds.has(folder.id)) {
            if (folder.path) excludedPaths.add(folder.path)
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
              if (item.url) URL.revokeObjectURL(item.url)
              return false
            }
            return true
          })

          const remainingFolders = folder.folders
            .map(removeSelectedFromFolder)
            .filter(Boolean)
            .filter((child) =>
              child.media.length > 0 || child.folders.length > 0
            )

          return {
            ...folder,
            media: remainingMedia,
            folders: remainingFolders
          }
        }

        const updatedFolder = removeSelectedFromFolder(scannedFolder)

        await saveFolderSettings({
          directoryHandle: settings.directoryHandle,
          excludedPaths: [...excludedPaths]
        })

        setScannedFolder(updatedFolder)

        if (currentFolder && updatedFolder) {
          const findFolder = (folder, id) => {
            if (folder.id === id) return folder

            for (const child of folder.folders) {
              const found = findFolder(child, id)
              if (found) return found
            }

            return null
          }

          setCurrentFolder(findFolder(updatedFolder, currentFolder.id))
        } else if (!updatedFolder) {
          setCurrentFolder(null)
        }

        exitSelectMode()
        return
      }

      const selectedMediaItems = media.filter((item) =>
        selectedItems.includes(item.id)
      )

      if (selectedMediaItems.length === 0) return

      const androidItems = selectedMediaItems.filter(
        (item) => item.source === 'android'
      )

      const localItems = selectedMediaItems.filter(
        (item) => item.source !== 'android'
      )

      if (
        localItems.length > 0 &&
        !window.confirm(
          `Delete ${selectedMediaItems.length} selected media item(s)?`
        )
      ) {
        return
      }

      if (androidItems.length > 0) {
        const result = await NemoGallery.deleteMedia({
          uris: androidItems.map((item) => item.uri)
        })

        if (result?.cancelled || result?.success === false) {
      window.alert(destinationOperation === 'move'
        ? 'Move cancelled. Your original files were kept.'
        : 'Copy cancelled. No operation was completed.')
      return
    }
      }

      for (const item of localItems) {
        await deleteMedia(item.id)

        if (item.url) {
          URL.revokeObjectURL(item.url)
        }
      }

      for (const item of selectedMediaItems) {
        thumbnailCache.delete(item.id)
        thumbnailRequests.delete(item.id)
        if (item.uri) {
          androidMediaFileCache.delete(item.uri)
          androidMediaFileRequests.delete(item.uri)
        }
      }

      const deletedIds = new Set(selectedMediaItems.map((item) => item.id))

      setMedia((currentMedia) =>
        currentMedia.filter((item) => !deletedIds.has(item.id))
      )

      exitSelectMode()
    } catch (error) {
      console.error('Failed to delete selected items:', error)
      window.alert('Could not delete the selected files.')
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
    if (!item) return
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

  const openFolder = (folder) => {
    setSelectedAndroidFolder(folder.path)
    setShowFolderOverview(false)
    setCurrentFolder(null)
    setSelectedAlbum(null)
    setSelectedItems([])
    setSearch('')
  }


useEffect(() => {
  clearVideoControlsTimer()

  if (videoRef.current) {
    videoRef.current.pause()
    videoRef.current.currentTime = 0
  }

  setVideoIsPlaying(false)
  setVideoCurrentTime(0)
  setVideoControlsVisible(true)
}, [selectedMedia?.id])

useEffect(() => {
  const item = selectedMedia

  if (
    item?.source !== 'android' ||
    isVideoMedia(item) ||
    !item.uri
  ) {
    setAndroidImageUrl('')
    return
  }

  let cancelled = false

  setAndroidImageUrl('')

getAndroidMediaFile(item)
    .then(async (result) => {
      console.log('Nemo Android image result:', result)

if (!cancelled && result?.path) {
  const imageUrl = Capacitor.convertFileSrc(result.path)

  console.log('Nemo converted image URL:', imageUrl)

  await decodeImageUrl(imageUrl)

  if (!cancelled) {
    setAndroidImageUrl(imageUrl)
  }
      } else if (!cancelled) {
        console.error('Android image result has no path:', result)
      }
    })
    .catch((error) => {
      console.error('Could not load original Android image:', error)
    })

  return () => {
    cancelled = true
  }
}, [selectedMedia?.id])

useEffect(() => {
  const item = selectedMedia

  if (
    item?.source !== 'android' ||
    !isVideoMedia(item) ||
    !item.uri
  ) {
    setAndroidVideoUrl('')
    return
  }

  let cancelled = false

  setAndroidVideoUrl('')

getAndroidMediaFile(item)
    .then((result) => {
      console.log('Nemo Android video result:', result)

      if (!cancelled && result?.path) {
        const videoUrl = Capacitor.convertFileSrc(result.path)
        console.log('Nemo converted video URL:', videoUrl)
        setAndroidVideoUrl(videoUrl)
      } else if (!cancelled) {
        console.error('Android video result has no path:', result)
      }
    })
    .catch((error) => {
      console.error('Could not load Android video:', error)
    })

  return () => {
    cancelled = true
  }
}, [selectedMedia?.id])

useEffect(() => {
  if (selected === null || !selectedMedia || filteredMedia.length === 0) {
    return
  }

  preloadMediaImage(selectedMedia).catch((error) => {
    console.warn('Could not pre-decode selected image:', error)
  })

  const nextItem = filteredMedia[
    (selected + 1) % filteredMedia.length
  ]

  const previousItem = filteredMedia[
    (selected - 1 + filteredMedia.length) % filteredMedia.length
  ]

  ;[nextItem, previousItem].forEach((item) => {
    if (!item || isVideoMedia(item)) return

    preloadMediaImage(item).catch((error) => {
      console.warn('Could not preload nearby image:', error)
    })
  })
}, [selected, selectedMedia?.id, filteredMedia.length])

  const goBackFromFolder = () => {
    if (!currentFolder) return false

    if (currentFolder.id === scannedFolder?.id) {
      setCurrentFolder(null)
      return true
    }

    if (currentFolder.path.includes('/')) {
      const parentPath = currentFolder.path.split('/').slice(0, -1).join('/')
      const findFolder = (folderList, path) => {
        for (const folder of folderList) {
          if (folder.path === path) return folder
          const found = findFolder(folder.folders || [], path)
          if (found) return found
        }
        return null
      }

      setCurrentFolder(
        findFolder(scannedFolder?.folders || [], parentPath) || scannedFolder
      )
      return true
    }

    setCurrentFolder(scannedFolder)
    return true
  }

  useEffect(() => {
    let backListener
    let active = true

    const registerBackButton = async () => {
      backListener = await CapacitorApp.addListener('backButton', () => {
                if (destinationPickerOpen) {
          if (destinationSelectedFolder) {
            goBackDestinationFolder()
          } else {
            setDestinationPickerOpen(false)
            setDestinationOperation(null)
          }
          return
        }
        if (selectMode) {
          exitSelectMode()
          return
        }
        if (selected !== null) {
          closeViewer()
          return
        }

        if (currentFolder) {
          goBackFromFolder()
          return
        }

        if (selectedAndroidFolder !== null) {
          setSelectedAndroidFolder(null)
          setShowFolderOverview(true)
          setSelectedItems([])
          return
        }

        if (selectedAlbum !== null) {
          setSelectedAlbum(null)
          setShowFolderOverview(false)
          return
        }

        if (!showFolderOverview) {
          setShowFolderOverview(true)
          setSelectedAndroidFolder(null)
          setCurrentFolder(null)
          return
        }

        CapacitorApp.exitApp()
      })

      if (!active && backListener) backListener.remove()
    }

    registerBackButton()

    return () => {
      active = false
      if (backListener) backListener.remove()
    }
  }, [
    selected,
    currentFolder,
    scannedFolder,
    selectedAndroidFolder,
    selectedAlbum,
    showFolderOverview,
    selectMode,
    destinationPickerOpen,
    destinationSelectedFolder
  ])

  const destinationMoveDisabled = !destinationSelectedFolder || (
    destinationOperation === 'move' &&
    selectedItems.length > 0 &&
    media
      .filter((item) => selectedItems.includes(item.id))
      .every((item) =>
        (item.path || '').replace(/^\/+|\/+$/g, '') ===
        String(destinationSelectedFolder?.path || '').replace(/^\/+|\/+$/g, '')
      )
  )

  return (
    <div className="app">
      <header className="nemo-header">
        <div className="nemo-header-top">
          <h1>Nemo</h1>

          <div className="nemo-header-actions">
            <button
              className="nemo-icon-button"
              onClick={() => cameraInputRef.current?.click()}
              aria-label="Open camera"
              title="Camera"
            >
              <svg viewBox="0 0 24 24">
                <path d="M4 7h3l1.5-2h7L17 7h3a1 1 0 0 1 1 1v11H3V8a1 1 0 0 1 1-1Z" />
                <circle cx="12" cy="13" r="4" />
              </svg>
            </button>

            <button
              className={`nemo-icon-button ${
                showFolderOverview ? 'active' : ''
              }`}
              onClick={() => {
                setShowFolderOverview((current) => !current)
                setSelectedAndroidFolder(null)
                setSelectedAlbum(null)
                setCurrentFolder(null)
                setSelectedItems([])
                setSearch('')
              }}
              aria-label="Toggle folders and media"
              title={showFolderOverview ? 'Show media' : 'Show folders'}
            >
              <svg viewBox="0 0 24 24">
                <rect x="3" y="5" width="18" height="15" rx="2" />
                <path d="M7 3h10M7 15l3-3 2 2 3-4 3 5" />
              </svg>
            </button>

            <button
              className={`nemo-icon-button ${
                showSettings ? 'active' : ''
              }`}
              onClick={() => setShowSettings((current) => !current)}
              aria-label="Settings"
              title="Settings"
            >
<svg
  viewBox="0 0 24 24"
  fill="none"
  xmlns="http://www.w3.org/2000/svg"
>
  <path
    d="M4 6H20M4 12H20M4 18H20"
    stroke="white"
    strokeWidth="2"
    strokeLinecap="round"
  />
</svg>
            </button>
          </div>
        </div>

        <input
          ref={cameraInputRef}
          type="file"
          accept="image/*"
          capture="environment"
          onChange={handleFiles}
          className="nemo-camera-input"
        />

        <div className="nemo-search-bar">
          <svg viewBox="0 0 24 24">
            <circle cx="10.8" cy="10.8" r="7.2" />
            <path d="m16 16 5 5" />
          </svg>

          <input
            type="text"
            placeholder="Search media and folders..."
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />

          <button
            type="button"
            className="nemo-ocr-toggle"
            onClick={() => setOcrSearchEnabled((enabled) => !enabled)}
            aria-label={`OCR search ${ocrSearchEnabled ? 'on' : 'off'}`}
            aria-pressed={ocrSearchEnabled}
            title={`OCR search ${ocrSearchEnabled ? 'on' : 'off'}`}
            style={{
              color: ocrSearchEnabled ? '#ffffff' : '#858b98',
              opacity: ocrSearchEnabled ? 1 : 0.65,
              background: 'transparent',
              border: 0,
              padding: '8px',
              minWidth: '42px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              cursor: 'pointer',
              flexShrink: 0
            }}
          >
            <svg
              viewBox="0 0 32 32"
              aria-hidden="true"
              style={{ width: 25, height: 25, display: 'block' }}
            >
              <rect x="3.5" y="5" width="25" height="22" rx="4" fill="none" stroke="currentColor" strokeWidth="2" />
              <path d="M8 11V9h3M21 9h3v2M8 21v2h3M21 23h3v-2" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
              <path d="M10 17h12" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
              <text x="16" y="15.5" textAnchor="middle" fontSize="7" fontWeight="700" fill="currentColor">OCR</text>
            </svg>
          </button>

          {search && (
            <button
              className="nemo-search-clear"
              onClick={() => setSearch('')}
              aria-label="Clear search"
            >
              ×
            </button>
          )}
        </div>

        <div className="nemo-control-row">
          <div className="nemo-view-buttons">
            <button
              className={`nemo-view-button ${
                viewMode === 'grid' ? 'active' : ''
              }`}
              onClick={() => setViewMode('grid')}
              aria-label="Grid view"
              title="Grid view"
            >
              <svg viewBox="0 0 24 24">
                <rect x="3" y="3" width="7" height="7" rx="1" />
                <rect x="14" y="3" width="7" height="7" rx="1" />
                <rect x="3" y="14" width="7" height="7" rx="1" />
                <rect x="14" y="14" width="7" height="7" rx="1" />
              </svg>
            </button>

            <button
              className={`nemo-view-button ${
                viewMode === 'list' ? 'active' : ''
              }`}
              onClick={() => setViewMode('list')}
              aria-label="List view"
              title="List view"
            >
              <svg viewBox="0 0 24 24">
                <path d="M4 5h2M9 5h11M4 12h2M9 12h11M4 19h2M9 19h11" />
              </svg>
            </button>
          </div>

          <div className="nemo-control-label">
            {showFolderOverview ? 'Folders' : 'Media'}
          </div>

          <span className="nemo-media-count">
            {filteredMedia.length}
          </span>
        </div>

        {showSettings && (
          <div className="nemo-settings-panel">
            <div className="nemo-settings-heading">Gallery settings</div>

            <label className="nemo-settings-option">
              <span>Sort by</span>
              <select
                value={sort}
                onChange={(event) => setSort(event.target.value)}
              >
                <option value="newest">Newest</option>
                <option value="oldest">Oldest</option>
                <option value="name-asc">Name A–Z</option>
                <option value="name-desc">Name Z–A</option>
              </select>
            </label>

            <label className="nemo-settings-option">
              <span>Filter</span>
              <select
                value={filter}
                onChange={(event) => {
                  setFilter(event.target.value)
                  if (event.target.value === 'favorites') {
                    setShowFolderOverview(true)
                    setSelectedAndroidFolder(null)
                    setSelectedAlbum(null)
                    setCurrentFolder(null)
                  }
                }}
              >
                <option value="all">All media</option>
                <option value="favorites">Favorites</option>
              </select>
            </label>

            <button
              className="nemo-settings-action"
              onClick={() => {
                setShowFolderOverview(true)
                setSelectedAndroidFolder(null)
                setSelectedAlbum(null)
                setCurrentFolder(null)
                setSelectedItems([])
                setSearch('')
                setShowSettings(false)
              }}
            >
              Browse folders
            </button>

            <button
              className="nemo-settings-action"
              onClick={() => {
                setShowFolderOverview(false)
                setSelectedAndroidFolder(null)
                setSelectedAlbum(null)
                setCurrentFolder(null)
                setSelectedItems([])
                setSearch('')
                setShowSettings(false)
              }}
            >
              Browse all media
            </button>

            <button
              className="nemo-settings-action"
              onClick={() => {
                createAlbum()
                setShowSettings(false)
              }}
            >
              Create album
            </button>

            <button
              className="nemo-settings-action"
              onClick={() => {
                handleMediaFolder()
                setShowSettings(false)
              }}
            >
              Choose source folder
            </button>
          </div>
        )}
      </header>

      <div className="albums-bar nemo-albums-bar">
        <button
          className={
            !showFolderOverview &&
            selectedAndroidFolder === null &&
            selectedAlbum === null
              ? 'album-button active'
              : 'album-button'
          }
          onClick={() => {
            setShowFolderOverview(false)
            setSelectedAndroidFolder(null)
            setSelectedAlbum(null)
            setCurrentFolder(null)
            setSelectedItems([])
          }}
        >
          All Media
        </button>

        <button
          className={
            showFolderOverview ? 'album-button active' : 'album-button'
          }
          onClick={() => {
            setShowFolderOverview(true)
            setSelectedAndroidFolder(null)
            setSelectedAlbum(null)
            setCurrentFolder(null)
            setSelectedItems([])
            setSearch('')
          }}
        >
          Folders
        </button>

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
                setShowFolderOverview(false)
              }}
            >
              {album.name}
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
      </div>

      {selectMode && (
        <div className="selection-bar" role="toolbar" aria-label="Selection actions">
          <span className="selection-count">{selectedItems.length} selected</span>

          <div className="selection-actions">
            <label className="selection-album-wrap">
              <span className="selection-action-icon" aria-hidden="true">
                <svg viewBox="0 0 24 24">
                  <path d="M3 6.5h7l2 2H21v10H3z" />
                  <path d="M12 11v6M9 14h6" />
                </svg>
              </span>
              <select
                className="selection-album"
                value=""
                onChange={(event) => {
                  if (event.target.value !== '') {
                    assignSelectedAlbum(event.target.value)
                  }
                }}
                disabled={selectedItems.length === 0}
                aria-label="Add selected items to album"
                title="Add to album"
              >
                <option value="">Album</option>
                {albums.map((album) => (
                  <option key={album.id} value={album.id}>
                    {album.name}
                  </option>
                ))}
              </select>
            </label>
<button
  className="select-all-button"
  onClick={() => openDestinationPicker('move')}
  disabled={selectedItems.length === 0}
  title="Move selected items to another folder"
  aria-label="Move selected items"
>
  <svg viewBox="0 0 24 24" aria-hidden="true">
    <path d="M3 6.5h7l2 2H21v10H3z" />
    <path d="M12 11v6M9 14h6" />
  </svg>
</button>

<button
  className="select-all-button"
  onClick={() => openDestinationPicker('copy')}
  disabled={selectedItems.length === 0}
  title="Copy selected items to another folder"
  aria-label="Copy selected items"
>
  <svg viewBox="0 0 24 24" aria-hidden="true">
    <rect x="8" y="8" width="12" height="12" rx="2" />
    <path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3" />
  </svg>
</button>
            <button
              className="select-all-button selection-icon-button"
              onClick={toggleSelectAll}
              title={selectedItems.length === selectableItems.length ? 'Deselect all' : 'Select all'}
              aria-label={selectedItems.length === selectableItems.length ? 'Deselect all' : 'Select all'}
            >
              {selectedItems.length === selectableItems.length ? (
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M4 7h16M7 12h10M10 17h4" />
                </svg>
              ) : (
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z" />
                </svg>
              )}
            </button>

            <button
              className="select-all-button selection-icon-button"
              onClick={renameSelected}
              disabled={selectedItems.length === 0}
              title="Rename selected"
              aria-label="Rename selected"
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="m14 5 5 5M4 20l4.5-1 11-11a2.1 2.1 0 0 0-3-3l-11 11L4 20Z" />
              </svg>
            </button>

            <button
              className="selection-delete selection-icon-button"
              onClick={deleteSelected}
              disabled={selectedItems.length === 0}
              title="Delete selected"
              aria-label="Delete selected"
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M4 7h16M10 11v6M14 11v6M5.5 7l1 14h11l1-14M9 7V4h6v3" />
              </svg>
            </button>

            <button
              className="selection-close-button selection-icon-button"
              onClick={exitSelectMode}
              title="Cancel selection"
              aria-label="Cancel selection"
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="m6 6 12 12M18 6 6 18" />
              </svg>
            </button>
          </div>
        </div>
      )}
      {destinationPickerOpen && (
        <div className="destination-picker-overlay">
          <div className="destination-picker destination-picker-gui">
            <div className="destination-picker-header">
              <button
                className="destination-picker-back"
                onClick={goBackDestinationFolder}
                disabled={!destinationSelectedFolder}
                aria-label="Clear selected folder"
              >
                ←
              </button>

              <div className="destination-picker-title">
                <h2>{destinationOperation === 'move' ? 'Move media' : 'Copy media'}</h2>
                <span>Choose a destination folder</span>
              </div>

              <button
                className="destination-picker-close"
                onClick={() => {
                  setDestinationPickerOpen(false)
                  setDestinationOperation(null)
                  setDestinationSelectedFolder(null)
                }}
                aria-label="Close folder picker"
              >
                ×
              </button>
            </div>

            <div className="destination-picker-list destination-folder-grid">
              {destinationOperation === 'copy' && <>
              <button
                type="button"
                className="destination-folder-card destination-browse-device"
                onClick={async () => {
                  try {
                    const picked = await NemoGallery.chooseDeviceFolder()
                    if (picked?.cancelled || !picked?.uri) return
                    const safDestination = {
                      uri: picked.uri,
                      name: picked.name || 'Selected device folder'
                    }
                    setLastSafDestination(safDestination)
                    try { localStorage.setItem('nemo_last_saf_destination', JSON.stringify(safDestination)) } catch {}
                    setDestinationSelectedFolder({
                      path: picked.uri,
                      name: safDestination.name,
                      parentLabel: 'Device storage',
                      items: [],
                      isSaf: true
                    })
                  } catch (error) {
                    console.error('Could not choose device folder:', error)
                    window.alert(`Could not open device folder picker.\n\n${error.message || ''}`)
                  }
                }}
              >
                <span className="destination-folder-preview"><span className="destination-folder-emoji">📂</span></span>
                <span className="destination-folder-card-name">Choose other folder…</span>
                <span className="destination-folder-card-parent">Open Android folder picker</span>
              </button>
              {lastSafDestination?.uri && (
                <button
                  type="button"
                  className={`destination-folder-card destination-browse-device ${destinationSelectedFolder?.path === lastSafDestination.uri ? 'selected' : ''}`}
                  onClick={() => setDestinationSelectedFolder({
                    path: lastSafDestination.uri,
                    name: lastSafDestination.name || 'Recent device folder',
                    parentLabel: 'Previously granted folder access',
                    items: [],
                    isSaf: true
                  })}
                >
                  <span className="destination-folder-preview"><span className="destination-folder-emoji">🗂️</span></span>
                  <span className="destination-folder-card-name">Use recent: {lastSafDestination.name}</span>
                  <span className="destination-folder-card-parent">Previously granted — no picker needed</span>
                </button>
              )}
              </>}
              {destinationFolders.length === 0 ? (
                <div className="destination-picker-empty">No folders found in the gallery.</div>
              ) : (
                destinationFolders.map((folder) => {
                  const isSelected = destinationSelectedFolder?.path === folder.path
                  const isSameFolderForAll = selectedItems.length > 0 &&
                    media.filter((item) => selectedItems.includes(item.id)).every((item) =>
                      (item.path || '').replace(/^\/+|\/+$/g, '') ===
                      String(folder.path || '').replace(/^\/+|\/+$/g, '')
                    )

                  return (
                    <button
                      key={folder.path}
                      className={`destination-folder-card ${isSelected ? 'selected' : ''}`}
                      onClick={() => navigateDestinationFolder(folder)}
                      aria-pressed={isSelected}
                    >
                      <span className="destination-folder-preview">
                        {folder.items?.[0] ? (
                          <AndroidThumbnail item={folder.items[0]} />
                        ) : (
                          <span className="destination-folder-emoji">📁</span>
                        )}
                        <span className="destination-folder-count">{folder.items?.length || 0}</span>
                      </span>
                      <span className="destination-folder-card-name">{folder.name}</span>
                      {folder.parentLabel && (
                        <span className="destination-folder-card-parent">{folder.parentLabel}</span>
                      )}
                      {isSameFolderForAll && destinationOperation === 'move' && (
                        <span className="destination-same-folder-note">Current folder</span>
                      )}
                      {isSelected && <span className="destination-folder-selected-mark">✓</span>}
                    </button>
                  )
                })
              )}
            </div>

            <div className="destination-picker-footer">
              <div className="destination-selected-folder-label">
                {destinationSelectedFolder
                  ? `Selected: ${destinationSelectedFolder.name}`
                  : 'Select a folder to continue'}
              </div>
              <button
                className={`destination-confirm-button ${destinationOperation === 'move' ? 'move-action' : 'copy-action'}`}
                onClick={confirmDestination}
                disabled={destinationMoveDisabled || destinationProcessing}
              >
                {destinationProcessing ? 'Processing…' : destinationOperation === 'move' ? 'Move here' : 'Copy here'}
              </button>
            </div>
          </div>
        </div>
      )}
      {destinationProcessing && (
        <div className="destination-processing-overlay" role="status" aria-live="polite" style={{ position: 'fixed', inset: 0, zIndex: 9999, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'rgba(0,0,0,0.42)', padding: 24 }}>
          <div style={{ background: 'var(--surface, #fff)', color: 'var(--text, #222)', borderRadius: 16, padding: 24, maxWidth: 340, width: '100%', textAlign: 'center', boxShadow: '0 8px 32px rgba(0,0,0,0.2)' }}>
            <div style={{ fontSize: 18, fontWeight: 600, marginBottom: 10 }}>{destinationOperation === 'move' ? 'Moving media' : 'Copying media'}</div>
            <div>{destinationProcessingMessage || 'Please wait…'}</div>
            <div style={{ fontSize: 13, opacity: 0.72, marginTop: 10 }}>Keep Nemo open until the operation finishes.</div>
          </div>
        </div>
      )}

      <main
        className={`gallery ${viewMode}-view ${isFolderOverview ? 'folder-overview' : ''} ${selectMode ? 'selection-mode-active' : ''}`}
      >
{isFolderOverview &&
  filteredVisibleAndroidFolders.map((folder) => (
    <button
      className={`media-item ${viewMode === 'grid' ? 'android-folder-tile' : ''}`}
      key={folder.path}
      onClick={() => openFolder(folder)}
    >
      {folder.items[0] ? (
        <AndroidThumbnail item={folder.items[0]} />
      ) : (
        <span className="android-folder-placeholder">📁</span>
      )}

      {viewMode === 'grid' ? (
        <span className="folder-caption">
          <span className="folder-title">{folder.name}</span>
          <span className="folder-count">
            {folder.items.length}
          </span>
        </span>
      ) : (
        <span className="media-name">
          {folder.name}
          <br />
          {folder.items.length}
        </span>
      )}
    </button>
  ))}

        {currentFolder && (
          <button
            className="folder-back"
            onClick={goBackFromFolder}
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
            <span className="media-name">{scannedFolder.name}</span>
          </button>
        )}

        {!loading &&
          filteredDisplayedFolders.map((folder) => (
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
              <span className="media-name">{folder.name}</span>
            </button>
          ))}

      {loading || androidMediaScanStatus === 'loading' ? (
  <div className="empty">
    <div className="empty-icon">⏳</div>
    <h2>Loading, please wait...</h2>
  </div>
) : isFolderOverview ? (
  filteredVisibleAndroidFolders.length === 0 ? (
    <div className="empty">
      <div className="empty-icon">★</div>
      <h2>No bookmarked folders</h2>
      <p>Folders will appear here when they contain at least one favorite item.</p>
    </div>
  ) : null
) : filteredMedia.length === 0 && filteredDisplayedFolders.length === 0 &&
  (!scannedFolder || currentFolder) ? (
  <div className="empty">
    <div className="empty-icon">
      {androidMediaScanStatus === 'unavailable' ? '⚠️' : '🖼️'}
    </div>
    <h2>
      {androidMediaScanStatus === 'unavailable'
        ? 'Unable to check device media'
        : media.length === 0
          ? 'No media yet'
          : 'No results'}
    </h2>
    <p>
      {androidMediaScanStatus === 'unavailable'
        ? 'Nemo could not access your device media. Please check media permissions and try again.'
        : media.length === 0
          ? 'Add some images or videos to start building your gallery.'
          : 'Try searching for a different filename.'}
    </p>
  </div>
) : (
  filteredMedia
    .filter(
      (item) =>
        item &&
        item.name &&
        (item.file || item.source === 'android')
    )
    .slice(0, visibleMediaCount)
    .map((item) => (
<div
  className={`media-item ${selectMode && selectedItems.includes(item.id) ? 'selection-active' : ''}`}
  role="button"
  tabIndex={0}
  key={item.id}
onPointerDown={(event) => {
  startMediaLongPress(item.id, event)
}}
onPointerMove={handleMediaPointerMove}
onPointerUp={cancelMediaLongPress}
onPointerLeave={cancelMediaLongPress}
onPointerCancel={cancelMediaLongPress}
onContextMenu={(event) => event.preventDefault()}
onClick={() => {
  if (longPressTriggered.current) {
    longPressTriggered.current = false
    return
  }

  if (selectMode) {
    toggleSelection(item.id)
  } else {
    openViewer(item)
  }
}}
onKeyDown={(event) => {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault()
    if (selectMode) {
      toggleSelection(item.id)
    } else {
      openViewer(item)
    }
  }
}}
      >
        {selectMode && selectedItems.includes(item.id) && (
          <span className="selection-check">✓</span>
        )}

        {item.source === 'android' ? (
          <>
            <AndroidThumbnail item={item} />
            {isVideoMedia(item) && (
              <span className="video-badge">▶</span>
            )}
          </>
        ) : item.type.startsWith('video/') ? (
          <>
            <video src={item.url} muted />
            <span className="video-badge">▶</span>
          </>
        ) : (
          <img src={item.url} alt={item.name} loading="lazy" />
        )}

        {item.favorite && (
          <span className="thumbnail-favorite">★</span>
        )}
        <span className="media-name">{item.name}</span>
      </div>
    ))
)}

        {!loading &&
          !isFolderOverview &&
          visibleMediaCount < filteredMedia.length && (

            <button
              className="select-button"
              onClick={() =>
                setVisibleMediaCount((current) =>
                  Math.min(current + 120, filteredMedia.length)
                )
              }
            >
              Load More ({filteredMedia.length - visibleMediaCount} remaining)
            </button>
          )}
      </main>

{selected !== null && filteredMedia[selected] && (
  <div className={`viewer ${viewerClosing ? 'viewer-closing' : 'viewer-opening'}`}>
    <div className="viewer-content">
{!isSelectedVideo && (
  <div className="viewer-topbar">
    <button
      className="viewer-icon-button viewer-back-button"
      onClick={closeViewer}
      aria-label="Close viewer"
    >
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M19 12H5M12 19l-7-7 7-7" />
      </svg>
    </button>

    <span className="viewer-top-filename">
      {filteredMedia[selected].name}
    </span>

    <button
      className={`viewer-icon-button ${showViewerInfo ? 'active' : ''}`}
      onClick={() => setShowViewerInfo((current) => !current)}
      aria-label="Show media information"
    >
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="12" cy="12" r="9" />
        <path d="M12 11v5M12 8h.01" />
      </svg>
    </button>
  </div>
)}

<div className="viewer-stage"
onTouchStart={(event) => {
  const target = event.target

if (target.closest('video, button, select, input, .nemo-video-player')) {
      touchStart.current = null
    pinchStart.current = null
    panStart.current = null
    return
  }

  if (event.touches.length === 2) {
    touchStart.current = null
    panStart.current = null

    const first = event.touches[0]
    const second = event.touches[1]

    const dx = first.clientX - second.clientX
    const dy = first.clientY - second.clientY

    const midpointX = (first.clientX + second.clientX) / 2
    const midpointY = (first.clientY + second.clientY) / 2

    pinchStart.current = {
      distance: Math.hypot(dx, dy),
      scale: zoomScale,
      midpointX,
      midpointY,
      offsetX: panOffset.x,
      offsetY: panOffset.y
    }

    viewerGesture.current = {
      scale: zoomScale,
      x: panOffset.x,
      y: panOffset.y
    }

} else if (event.touches.length === 1) {
  const touch = event.touches[0]

  if (zoomScale > 1) {
    const now = Date.now()
    const previousTap = lastViewerTap.current

    if (
      previousTap &&
      now - previousTap.time < 350 &&
      Math.hypot(
        touch.clientX - previousTap.x,
        touch.clientY - previousTap.y
      ) < 40
    ) {
      lastViewerTap.current = null
      resetViewerZoom()
      event.preventDefault()
      return
    }

    lastViewerTap.current = {
      time: now,
      x: touch.clientX,
      y: touch.clientY
    }

    panStart.current = {
      x: touch.clientX,
      y: touch.clientY,
      offsetX: panOffset.x,
      offsetY: panOffset.y
    }
  } else {
    lastViewerTap.current = null
    touchStart.current = touch.clientX
  }
}
}}

onTouchMove={(event) => {
  if (event.touches.length === 2 && pinchStart.current) {
    const first = event.touches[0]
    const second = event.touches[1]

    const dx = first.clientX - second.clientX
    const dy = first.clientY - second.clientY

    const distance = Math.hypot(dx, dy)

    const midpointX = (first.clientX + second.clientX) / 2
    const midpointY = (first.clientY + second.clientY) / 2

    const scale = Math.min(
      4,
      Math.max(
        1,
        pinchStart.current.scale *
          (distance / pinchStart.current.distance)
      )
    )

    let x =
      pinchStart.current.offsetX +
      midpointX - pinchStart.current.midpointX

    let y =
      pinchStart.current.offsetY +
      midpointY - pinchStart.current.midpointY

    if (scale <= 1.01) {
      x = 0
      y = 0
    }

    applyViewerTransform(scale, x, y)
    return
  }

if (
  event.touches.length === 1 &&
  panStart.current &&
  zoomScale > 1
) {
    const touch = event.touches[0]
if (
  Math.hypot(
    touch.clientX - panStart.current.x,
    touch.clientY - panStart.current.y
  ) > 10
) {
  lastViewerTap.current = null
}
    const x =
      panStart.current.offsetX +
      touch.clientX - panStart.current.x

    const y =
      panStart.current.offsetY +
      touch.clientY - panStart.current.y

    applyViewerTransform(zoomScale, x, y)
  }
}}

onTouchEnd={(event) => {
  if (pinchStart.current) {
    pinchStart.current = null
    touchStart.current = null
    panStart.current = null

    finishViewerGesture()
    return
  }

  if (panStart.current) {
    panStart.current = null

    finishViewerGesture()
    return
  }

  if (touchStart.current === null) return

  if (zoomScale > 1.01) {
    touchStart.current = null
    return
  }

  const difference =
    event.changedTouches[0].clientX - touchStart.current

  touchStart.current = null

  if (Math.abs(difference) < 60) return

  if (difference < 0) nextMedia()
  else previousMedia()
}}

onTouchCancel={() => {
  touchStart.current = null
  pinchStart.current = null
  panStart.current = null

  finishViewerGesture()
}}
      >
        <div
          key={filteredMedia[selected].id}
          className={
            viewerDirection === 'next'
              ? 'viewer-media-slide slide-from-right'
              : viewerDirection === 'previous'
                ? 'viewer-media-slide slide-from-left'
                : 'viewer-media-slide'
          }
        >
     {(
 isSelectedVideo
) ? (
  (() => {
    const isAndroidVideo = filteredMedia[selected].source === 'android'
    const videoSource = isAndroidVideo
      ? androidVideoUrl
      : filteredMedia[selected].url

    return videoSource ? (
      <div
        className="nemo-video-player"
        onClick={toggleVideoControls}
      >
        <video
          ref={videoRef}
          key={filteredMedia[selected].id}
          src={videoSource}
          preload="metadata"
          playsInline
          className={videoFitMode === 'stretch' ? 'video-stretch' : 'video-fit'}
          onLoadedMetadata={(event) => {
            const video = event.currentTarget
            setVideoDuration(video.duration || 0)
            video.playbackRate = videoSpeed
          }}
          onTimeUpdate={(event) => {
            setVideoCurrentTime(event.currentTarget.currentTime)
          }}
          onPlay={handleVideoPlay}
          onPause={handleVideoPause}
          onEnded={() => {
            setVideoIsPlaying(false)
            setVideoControlsVisible(true)
            clearVideoControlsTimer()
          }}
        />

<div
  className={`nemo-video-controls ${videoControlsVisible ? 'visible' : 'hidden'}`}
  onClick={(event) => event.stopPropagation()}
>
            <div className="nemo-video-top-controls">
              <button
                className="nemo-video-button"
                onClick={closeViewer}
                aria-label="Close video"
              >
                ‹
              </button>

              <span className="nemo-video-filename">
                {filteredMedia[selected].name}
              </span>
            </div>

            <button
              className="nemo-video-center-play"
              onClick={toggleVideoPlayback}
              aria-label={videoIsPlaying ? 'Pause video' : 'Play video'}
            >
              {videoIsPlaying ? 'Ⅱ' : '▶'}
            </button>

            <div className="nemo-video-bottom-controls">
              <input
                className="nemo-video-seek"
                type="range"
                min="0"
                max={videoDuration || 0}
                step="0.1"
                value={Math.min(videoCurrentTime, videoDuration || 0)}
                onChange={(event) => seekVideo(event.target.value)}
                aria-label="Video position"
              />

              <div className="nemo-video-control-row">
                <button
                  className="nemo-video-button"
                  onClick={toggleVideoPlayback}
                  aria-label={videoIsPlaying ? 'Pause video' : 'Play video'}
                >
                  {videoIsPlaying ? 'Ⅱ' : '▶'}
                </button>

                <span className="nemo-video-time">
                  {formatVideoTime(videoCurrentTime)} / {formatVideoTime(videoDuration)}
                </span>

                <select
                  className="nemo-video-speed"
                  value={videoSpeed}
                  onChange={(event) => changeVideoSpeed(Number(event.target.value))}
                  aria-label="Playback speed"
                >
                  <option value="1">1×</option>
                  <option value="1.25">1.25×</option>
                  <option value="1.5">1.5×</option>
                  <option value="1.75">1.75×</option>
                  <option value="2">2×</option>
                </select>

                <button
                  className="nemo-video-button"
                  onClick={toggleVideoFitMode}
                  aria-label="Change video display mode"
                >
                  {videoFitMode === 'fit' ? 'Fit in' : 'Stretch'}
                </button>

                <button
                  className={`nemo-video-button ${videoLandscape ? 'active' : ''}`}
                  onClick={toggleVideoLandscape}
                  aria-label="Toggle landscape orientation"
                >
                  ⛶
                </button>
              </div>
            </div>
          </div>
      </div>
    ) : (
<div className="nemo-media-loading">
  <span className="nemo-loading-spinner" />
</div>
    )
  })()
) : filteredMedia[selected].source === 'android' ? (
  androidImageUrl ? (
    <img
      ref={viewerImageRef}
      key={filteredMedia[selected].id}
      src={androidImageUrl}
      alt={filteredMedia[selected].name}
      style={{
        transform: `translate3d(${panOffset.x}px, ${panOffset.y}px, 0) scale(${zoomScale})`,
        transformOrigin: 'center center',
        touchAction: 'none',
        transition: 'transform 180ms cubic-bezier(0.2, 0.8, 0.2, 1)',
      }}
    />
  ) : (
<div className="nemo-media-loading">
  <span className="nemo-loading-spinner" />
</div>  )
) : (
  <img
    ref={viewerImageRef}
    src={filteredMedia[selected].url}
    alt={filteredMedia[selected].name}
    style={{
      transform: `translate3d(${panOffset.x}px, ${panOffset.y}px, 0) scale(${zoomScale})`,
      transformOrigin: 'center center',
      touchAction: 'none',
      transition: 'transform 180ms cubic-bezier(0.2, 0.8, 0.2, 1)',
    }}
  />
)}
        </div>
      </div>

{showViewerInfo &&
  !isSelectedVideo && (        <div className="viewer-info-panel">
          <div className="viewer-info-title">
            {filteredMedia[selected].name}
          </div>

          <div className="viewer-info-details">
            <span>
              {filteredMedia[selected].kind === 'video' ||
              filteredMedia[selected].type?.startsWith('video/')
                ? 'Video'
                : 'Image'}
            </span>

            <span>
              {formatFileSize(
                filteredMedia[selected].file?.size ??
                filteredMedia[selected].size ??
                0
              )}
            </span>

            {dimensions && <span>{dimensions}</span>}

            <span>
              {new Date(
                filteredMedia[selected].createdAt
              ).toLocaleDateString()}
            </span>
          </div>
        </div>
      )}
{!isSelectedVideo && (
      <div className="viewer-bottom-bar">
        <button
  className="viewer-icon-button"
  onClick={() =>
    setZoomScale((current) => Math.max(1, current - 0.5))
  }
  disabled={zoomScale <= 1}
  aria-label="Zoom out"
>
  <svg viewBox="0 0 24 24" aria-hidden="true">
    <circle cx="10.5" cy="10.5" r="6.5" />
    <path d="m15.5 15.5 5 5M7.5 10.5h6" />
  </svg>
</button>

<button
  className="viewer-icon-button"
  onClick={() =>
    setZoomScale((current) => Math.min(4, current + 0.5))
  }
  disabled={zoomScale >= 4}
  aria-label="Zoom in"
>
  <svg viewBox="0 0 24 24" aria-hidden="true">
    <circle cx="10.5" cy="10.5" r="6.5" />
    <path d="m15.5 15.5 5 5M10.5 7.5v6M7.5 10.5h6" />
  </svg>
</button>

<button
  className="viewer-icon-button"
  onClick={() => {
    setZoomScale(1)
    setPanOffset({ x: 0, y: 0 })
  }}
  disabled={zoomScale === 1 && panOffset.x === 0 && panOffset.y === 0}
  aria-label="Reset zoom"
>
  <svg viewBox="0 0 24 24" aria-hidden="true">
    <path d="M4 10a8 8 0 1 1 2.3 6M4 4v6h6" />
  </svg>
</button>
        <button
          className={`viewer-icon-button viewer-favorite-icon ${
            filteredMedia[selected].favorite ? 'favorited' : ''
          }`}
          onClick={() => toggleFavorite(selectedMediaIndex)}
          aria-label="Toggle favorite"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3l-5.6 2.9 1.1-6.2L3 9.6l6.2-.9L12 3Z" />
          </svg>
        </button>

        <button
          className="viewer-icon-button viewer-delete-icon"
          onClick={() => removeMedia(selectedMediaIndex)}
          aria-label="Delete media"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M4 7h16M10 11v6M14 11v6M5.5 7l1 14h11l1-14M9 7V4h6v3" />
          </svg>
        </button>
      </div>)}
    </div>
  </div>
)}
    </div>
  )
}

export default App

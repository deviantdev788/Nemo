
const IMAGE_TYPES = [
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'image/bmp',
  'image/avif'
]

const VIDEO_TYPES = [
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'video/x-matroska',
  'video/avi'
]

function isMediaFile(file) {
  return IMAGE_TYPES.includes(file.type) ||
    VIDEO_TYPES.includes(file.type)
}

async function scanDirectory(directoryHandle, parentPath = '', excludedPaths = []) {
  const folders = []
  const media = []

  for await (const entry of directoryHandle.values()) {
    const path = parentPath
      ? `${parentPath}/${entry.name}`
      : entry.name

    if (excludedPaths.includes(path)) {
      continue
    }

    if (entry.kind === 'file') {
      const file = await entry.getFile()

      if (isMediaFile(file)) {
        media.push({
          id: `browser-${path}`,
          path,
          name: file.name,
          type: file.type,
          file,
          url: URL.createObjectURL(file),
          favorite: false,
          albumId: null,
          createdAt: file.lastModified
        })
      }
    }

    if (entry.kind === 'directory') {
      const contents = await scanDirectory(
        entry,
        path,
        excludedPaths
      )

      if (
        contents.media.length > 0 ||
        contents.folders.length > 0
      ) {
        folders.push({
          id: `folder-${path}`,
          name: entry.name,
          path,
          media: contents.media,
          folders: contents.folders
        })
      }
    }
  }

  return { media, folders }
}

export async function scanExistingFolder(directoryHandle, excludedPaths = []) {
  const contents = await scanDirectory(
    directoryHandle,
    '',
    excludedPaths
  )

  return {
    id: 'root',
    name: directoryHandle.name,
    path: '',
    media: contents.media,
    folders: contents.folders
  }
}

export async function chooseMediaFolder(excludedPaths = []) {
  if (!window.showDirectoryPicker) {
    throw new Error('Folder access is not supported by this browser')
  }

  const directoryHandle = await window.showDirectoryPicker()

  const folder = await scanExistingFolder(
    directoryHandle,
    excludedPaths
  )

  return {
    directoryHandle,
    folder
  }
}

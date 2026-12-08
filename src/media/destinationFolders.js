export function normalizeRelPath(path) {
  return String(path || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
}

export function isAndroidProtectedFolder(path) {
  const clean = normalizeRelPath(path)
  return (
    clean === 'Android/data' ||
    clean.startsWith('Android/data/') ||
    clean === 'Android/obb' ||
    clean.startsWith('Android/obb/')
  )
}

export function canUseDirectMediaStore(path, { hasImages = true, hasVideos = false } = {}) {
  const clean = normalizeRelPath(path)
  if (!clean) return false

  const isImageAllowed =
    clean === 'DCIM' ||
    clean.startsWith('DCIM/') ||
    clean === 'Pictures' ||
    clean.startsWith('Pictures/')

  if (hasImages) {
    return isImageAllowed
  }

  if (hasVideos) {
    return (
      isImageAllowed ||
      clean === 'Movies' ||
      clean.startsWith('Movies/')
    )
  }

  return isImageAllowed
}

export function findMatchingSafGrant(targetPath, safFolders = []) {
  const cleanTarget = normalizeRelPath(targetPath)
  if (!cleanTarget || !Array.isArray(safFolders) || safFolders.length === 0) {
    return null
  }

  let bestMatch = null
  for (const saf of safFolders) {
    if (!saf?.uri || saf.canWrite === false) continue
    const grantPath = normalizeRelPath(saf.displayPath || '')
    if (!grantPath) continue

    if (cleanTarget === grantPath) {
      return {
        safUri: saf.uri,
        subpath: '',
        grant: saf
      }
    }

    if (cleanTarget.startsWith(`${grantPath}/`)) {
      const subpath = cleanTarget.slice(grantPath.length + 1)
      if (!bestMatch || grantPath.length > bestMatch.grantPathLength) {
        bestMatch = {
          safUri: saf.uri,
          subpath,
          grant: saf,
          grantPathLength: grantPath.length
        }
      }
    }
  }

  return bestMatch
    ? { safUri: bestMatch.safUri, subpath: bestMatch.subpath, grant: bestMatch.grant }
    : null
}

export function buildDestinationFolderIndex(nativeFolders = [], mediaItems = []) {
  const byPath = new Map()

  const ensureNode = (rawPath, extra = {}) => {
    const clean = normalizeRelPath(rawPath)
    if (!clean) return
    const parts = clean.split('/').filter(Boolean)
    for (let i = 1; i <= parts.length; i++) {
      const ancestor = parts.slice(0, i).join('/')
      if (!byPath.has(ancestor)) {
        byPath.set(ancestor, {
          path: ancestor,
          name: parts[i - 1],
          parentPath: parts.slice(0, i - 1).join('/'),
          items: [],
          androidProtected: isAndroidProtectedFolder(ancestor)
        })
      }
    }
    const node = byPath.get(clean)
    if (extra.androidProtected) {
      node.androidProtected = true
    }
  }

  for (const folder of nativeFolders || []) {
    if (folder?.path) {
      ensureNode(folder.path, { androidProtected: Boolean(folder.androidProtected) })
    }
  }

  for (const item of mediaItems || []) {
    if (item?.source !== 'android') continue
    const itemPath = normalizeRelPath(item.path)
    if (!itemPath) continue
    ensureNode(itemPath)
    const parts = itemPath.split('/').filter(Boolean)
    for (let i = 1; i <= parts.length; i++) {
      const ancestor = parts.slice(0, i).join('/')
      byPath.get(ancestor)?.items.push(item)
    }
  }

  return byPath
}

export function getChildDestinationFolders(folderIndex, currentPath = '') {
  const cleanParent = normalizeRelPath(currentPath)
  const children = []
  for (const node of folderIndex.values()) {
    if (node.parentPath === cleanParent) {
      children.push(node)
    }
  }
  return children.sort((a, b) => a.name.localeCompare(b.name))
}

export function encodeSafDestination(safUri, subpath = '') {
  const base = String(safUri || '').trim()
  const cleanSubpath = normalizeRelPath(subpath)
  return cleanSubpath ? `${base}::${cleanSubpath}` : base
}

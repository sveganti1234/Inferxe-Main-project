/**
 * Workspace Storage — upload, organize, download and delete customer-isolated workspace files.
 * Uses only the Workspace Files API (/api/customer/storage/*); unrelated to Persistent Volume Sync.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type FormEvent } from 'react'
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  ChevronRight,
  Database,
  Download,
  FileCode,
  FileText,
  FileUp,
  Files,
  Folder,
  FolderOpen,
  FolderPlus,
  HardDrive,
  Loader2,
  PieChart,
  RefreshCw,
  Search,
  Trash2,
  UploadCloud,
  X,
} from 'lucide-react'
import { usePageMeta } from '../../../lib/hooks'
import { CustomerApiError } from '../data/http'
import {
  DIRECT_UPLOAD_MAX_BYTES,
  createStorageFolder,
  deleteStorageItem,
  fetchStorageFiles,
  getStorageFileDownloadUrl,
  uploadStorageFile,
  uploadStorageFileViaSignedUrl,
} from '../data/serviceClients'
import type { StorageUsage, WorkspaceFile } from '../data/types'
import { getSection } from '../navigation'
import { Field, TextInput } from '../ui/controls'
import { ConfirmDialog, Dialog } from '../ui/Dialog'
import { Button, Notice, PageHeader } from '../ui/primitives'
import { ErrorState, Skeleton } from '../ui/states'
import {
  FILE_FILTERS,
  breadcrumbsFor,
  categoryOf,
  formatBytes,
  formatModified,
  matchesFilter,
  sortFiles,
  typeLabel,
  type FileCategory,
  type SortDir,
  type SortKey,
} from './storageBrowser'
import '../styles/storage.css'

// Used only until the server reports its limit (usage.max_upload_bytes: 50 MB in development, 500 MB in production);
// the server enforces the limit either way.
const FALLBACK_MAX_UPLOAD_BYTES = 500 * 1024 * 1024
const SEARCH_DEBOUNCE_MS = 300
const DOWNLOAD_URL_CACHE_TTL_MS = 240_000 // Backend issues 300s signed URLs; cache safely under that TTL

/** Encode small files (<= 8 KB) to base64 without FileReader event-loop overhead when arrayBuffer is available. */
async function readFileAsBase64Fast(file: File, onProgress?: (percent: number) => void): Promise<string> {
  if (typeof file.arrayBuffer === 'function') {
    const bytes = new Uint8Array(await file.arrayBuffer())
    let binary = ''
    for (let i = 0; i < bytes.length; i += 0x2000) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 0x2000))
    }
    onProgress?.(100)
    return btoa(binary)
  }
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onprogress = (ev) => {
      if (ev.lengthComputable && ev.total > 0) onProgress?.(Math.round((ev.loaded / ev.total) * 100))
    }
    reader.onload = () => resolve(String(reader.result).split(',')[1] || '')
    reader.onerror = () => reject(new Error('Failed to read file contents.'))
    reader.readAsDataURL(file)
  })
}

type UploadPhase = 'idle' | 'reading' | 'uploading' | 'done' | 'error'

function FileIcon({ file }: { file: WorkspaceFile }) {
  const kind = categoryOf(file)
  const Icon =
    kind === 'folders' ? Folder : kind === 'python' ? FileCode : kind === 'datasets' ? Database : kind === 'models' ? HardDrive : FileText
  return (
    <span className="cx-storage__file-icon" data-kind={kind} aria-hidden="true">
      <Icon size={16} />
    </span>
  )
}

function uploadErrorMessage(err: unknown): string {
  if (err instanceof CustomerApiError) {
    if (err.status === 413) return 'The storage service rejected this file as too large for a single upload. Try a smaller file.'
    return err.message
  }
  return err instanceof Error ? err.message : 'Upload failed. Please try again.'
}

export default function StoragePage() {
  const section = getSection('storage')
  usePageMeta('Workspace Storage · Inferxe', section.description)

  // Navigation & browsing
  const [currentFolder, setCurrentFolder] = useState('/')
  const [searchInput, setSearchInput] = useState('')
  const [searchQuery, setSearchQuery] = useState('')
  const [filter, setFilter] = useState<FileCategory>('all')
  const [sortKey, setSortKey] = useState<SortKey>('name')
  const [sortDir, setSortDir] = useState<SortDir>('asc')

  // Data
  const [files, setFiles] = useState<WorkspaceFile[]>([])
  const [usage, setUsage] = useState<StorageUsage | null>(null)
  const maxUploadBytes = usage?.max_upload_bytes ?? FALLBACK_MAX_UPLOAD_BYTES
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<CustomerApiError | null>(null)
  const requestRef = useRef<AbortController | null>(null)

  const [feedback, setFeedback] = useState<{ tone: 'success' | 'error'; text: string } | null>(null)

  // Create folder dialog
  const [createFolderOpen, setCreateFolderOpen] = useState(false)
  const [newFolderName, setNewFolderName] = useState('')
  const [creatingFolder, setCreatingFolder] = useState(false)
  const [folderError, setFolderError] = useState<string | null>(null)

  // Upload dialog
  const [uploadOpen, setUploadOpen] = useState(false)
  const [selectedFile, setSelectedFile] = useState<File | null>(null)
  const [uploadPhase, setUploadPhase] = useState<UploadPhase>('idle')
  const [readPercent, setReadPercent] = useState(0)
  const [uploadError, setUploadError] = useState<string | null>(null)
  const [zoneDragging, setZoneDragging] = useState(false)
  const [browserDragging, setBrowserDragging] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const uploading = uploadPhase === 'reading' || uploadPhase === 'uploading'

  // Delete / download
  const [deleteTarget, setDeleteTarget] = useState<WorkspaceFile | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [downloadingId, setDownloadingId] = useState<string | null>(null)
  const downloadCacheRef = useRef(new Map<string, { url: string; name: string; expiresAt: number }>())
  const downloadInFlightRef = useRef(new Map<string, Promise<{ download_url: string; name: string }>>())

  const loadFiles = useCallback(async (folder: string, search?: string, options?: { silent?: boolean }) => {
    const silent = Boolean(options?.silent)
    if (!silent) {
      requestRef.current?.abort()
    }
    const controller = new AbortController()
    requestRef.current = controller
    if (!silent) {
      setLoading(true)
      setError(null)
    }
    try {
      const res = await fetchStorageFiles(folder, search, controller.signal)
      if (controller.signal.aborted) return
      setFiles(res.items)
      setUsage(res.usage)
    } catch (err) {
      if (controller.signal.aborted || silent) return
      setError(err instanceof CustomerApiError ? err : new CustomerApiError('server', 'Failed to load storage files.'))
    } finally {
      if (!silent && requestRef.current === controller) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadFiles(currentFolder, searchQuery)
  }, [currentFolder, searchQuery, loadFiles])

  useEffect(() => () => requestRef.current?.abort(), [])

  // Debounce search so each keystroke does not hit the API.
  useEffect(() => {
    const timer = setTimeout(() => setSearchQuery(searchInput.trim()), SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [searchInput])

  useEffect(() => {
    if (!feedback) return
    const timer = setTimeout(() => setFeedback(null), 5000)
    return () => clearTimeout(timer)
  }, [feedback])

  const reload = () => void loadFiles(currentFolder, searchQuery)

  const navigateTo = (path: string) => {
    setCurrentFolder(path)
    setSearchInput('')
    setSearchQuery('')
  }

  const breadcrumbs = useMemo(() => breadcrumbsFor(currentFolder), [currentFolder])

  const filterCounts = useMemo(() => {
    const counts: Record<FileCategory, number> = { all: files.length, folders: 0, documents: 0, datasets: 0, python: 0, models: 0 }
    for (const f of files) {
      const c = categoryOf(f)
      if (c !== 'other') counts[c] += 1
    }
    return counts
  }, [files])

  const visibleFiles = useMemo(
    () => sortFiles(files.filter((f) => matchesFilter(f, filter)), sortKey, sortDir),
    [files, filter, sortKey, sortDir],
  )

  // ── Folder creation ──
  const openCreateFolder = () => {
    setNewFolderName('')
    setFolderError(null)
    setCreateFolderOpen(true)
  }

  const handleCreateFolder = async (e: FormEvent) => {
    e.preventDefault()
    setFolderError(null)
    const name = newFolderName.trim()
    if (!name) {
      setFolderError('Folder name is required.')
      return
    }
    if (name.includes('/') || name.includes('\\') || name.includes('..')) {
      setFolderError('Folder name cannot contain slashes or relative segments.')
      return
    }
    setCreatingFolder(true)
    try {
      await createStorageFolder(currentFolder, name)
      setCreateFolderOpen(false)
      setNewFolderName('')
      setFeedback({ tone: 'success', text: `Folder "${name}" created successfully.` })
      await loadFiles(currentFolder, searchQuery)
    } catch (err) {
      setFolderError(err instanceof CustomerApiError ? err.message : 'Failed to create folder.')
    } finally {
      setCreatingFolder(false)
    }
  }

  // ── Upload ──
  const validateFile = (file: File): string | null => {
    if (file.size > maxUploadBytes) return `File exceeds the ${formatBytes(maxUploadBytes)} upload limit.`
    if (usage && usage.available_bytes < file.size) return 'Not enough available storage quota for this file.'
    return null
  }

  const chooseFile = (file: File | undefined) => {
    if (!file) return
    setSelectedFile(file)
    setUploadPhase('idle')
    setReadPercent(0)
    setUploadError(validateFile(file))
  }

  const resetUpload = () => {
    setSelectedFile(null)
    setUploadPhase('idle')
    setReadPercent(0)
    setUploadError(null)
    if (fileInputRef.current) fileInputRef.current.value = ''
  }

  const openUpload = (file?: File) => {
    resetUpload()
    setUploadOpen(true)
    chooseFile(file)
  }

  const closeUpload = () => {
    if (uploading) return
    setUploadOpen(false)
    resetUpload()
  }

  const handleUpload = async (e: FormEvent) => {
    e.preventDefault()
    if (!selectedFile) {
      setUploadError('Please select a file to upload.')
      return
    }
    const invalid = validateFile(selectedFile)
    if (invalid) {
      setUploadError(invalid)
      return
    }
    const file = selectedFile
    setUploadError(null)
    try {
      let uploadedItem: WorkspaceFile
      if (file.size > DIRECT_UPLOAD_MAX_BYTES) {
        // Over the 16 KB customer API body limit: the file goes straight to Storage through a signed URL and is
        // registered with the size Storage measured.
        setUploadPhase('uploading')
        setReadPercent(0)
        uploadedItem = await uploadStorageFileViaSignedUrl(currentFolder, file, {
          onProgress: (pct) => setReadPercent(pct),
        })
      } else {
        setUploadPhase('reading')
        setReadPercent(0)
        const base64Data = await readFileAsBase64Fast(file, (pct) => setReadPercent(pct))
        setReadPercent(100)
        setUploadPhase('uploading')
        uploadedItem = await uploadStorageFile(currentFolder, file.name, base64Data, file.type || 'application/octet-stream')
      }

      // Invalidate any cached download link for replaced file ID and update table/quota immediately.
      downloadCacheRef.current.delete(uploadedItem.id)
      const previousExisting = files.find(
        (f) => !f.is_folder && (f.id === uploadedItem.id || (f.folder_path === uploadedItem.folder_path && f.name === uploadedItem.name)),
      )
      if (!searchQuery || uploadedItem.name.toLowerCase().includes(searchQuery.toLowerCase())) {
        if (searchQuery || uploadedItem.folder_path === currentFolder) {
          setFiles((prev) => {
            const idx = prev.findIndex(
              (f) => f.id === uploadedItem.id || (!f.is_folder && f.folder_path === uploadedItem.folder_path && f.name === uploadedItem.name),
            )
            if (idx >= 0) {
              const next = [...prev]
              next[idx] = uploadedItem
              return next
            }
            return [uploadedItem, ...prev]
          })
        }
      }
      setUsage((prev) => {
        if (!prev) return prev
        const deltaBytes = uploadedItem.size_bytes - (previousExisting?.size_bytes ?? 0)
        const nextUsed = Math.max(0, prev.used_bytes + deltaBytes)
        const nextFiles = previousExisting ? prev.total_files : prev.total_files + 1
        return {
          ...prev,
          used_bytes: nextUsed,
          available_bytes: Math.max(0, prev.total_bytes - nextUsed),
          total_files: nextFiles,
          quota_percent: prev.total_bytes > 0 ? Math.min(100, Math.round((nextUsed / prev.total_bytes) * 10000) / 100) : 0,
        }
      })

      setUploadPhase('done')
      setFeedback({ tone: 'success', text: `File "${file.name}" uploaded successfully.` })
      // Reconcile full workspace quota silently in the background without blocking or flickering the table.
      void loadFiles(currentFolder, searchQuery, { silent: true })
    } catch (err) {
      setUploadPhase('error')
      setUploadError(uploadErrorMessage(err))
    }
  }

  const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer.types).includes('Files')

  const zoneDragProps = {
    onDragOver: (e: DragEvent) => {
      if (!hasFiles(e) || uploading) return
      e.preventDefault()
      setZoneDragging(true)
    },
    onDragLeave: () => setZoneDragging(false),
    onDrop: (e: DragEvent) => {
      e.preventDefault()
      setZoneDragging(false)
      if (!uploading) chooseFile(e.dataTransfer.files[0])
    },
  }

  const browserDragProps = {
    onDragOver: (e: DragEvent) => {
      if (!hasFiles(e)) return
      e.preventDefault()
      setBrowserDragging(true)
    },
    onDragLeave: (e: DragEvent) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setBrowserDragging(false)
    },
    onDrop: (e: DragEvent) => {
      if (!hasFiles(e)) return
      e.preventDefault()
      setBrowserDragging(false)
      openUpload(e.dataTransfer.files[0])
    },
  }

  // ── Download / delete ──
  const resolveDownloadUrl = useCallback(async (file: WorkspaceFile) => {
    const now = Date.now()
    const cached = downloadCacheRef.current.get(file.id)
    if (cached && cached.expiresAt > now) {
      return { download_url: cached.url, name: cached.name }
    }
    const existing = downloadInFlightRef.current.get(file.id)
    if (existing) return existing

    const req = getStorageFileDownloadUrl(file.id)
      .then((res) => {
        downloadCacheRef.current.set(file.id, {
          url: res.download_url,
          name: res.name || file.name,
          expiresAt: Date.now() + DOWNLOAD_URL_CACHE_TTL_MS,
        })
        return res
      })
      .finally(() => {
        downloadInFlightRef.current.delete(file.id)
      })
    downloadInFlightRef.current.set(file.id, req)
    return req
  }, [])

  const prefetchDownloadUrl = useCallback(
    (file: WorkspaceFile) => {
      if (file.is_folder) return
      void resolveDownloadUrl(file).catch(() => {
        // Silent best-effort prefetch; any real error is surfaced if the user clicks Download.
      })
    },
    [resolveDownloadUrl],
  )

  const handleDownload = async (file: WorkspaceFile) => {
    if (file.is_folder) return
    const cached = downloadCacheRef.current.get(file.id)
    const triggerBrowserDownload = (url: string, name: string) => {
      const a = document.createElement('a')
      a.href = url
      a.download = name
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
    }

    if (cached && cached.expiresAt > Date.now()) {
      triggerBrowserDownload(cached.url, file.name)
      return
    }

    setDownloadingId(file.id)
    try {
      const { download_url } = await resolveDownloadUrl(file)
      triggerBrowserDownload(download_url, file.name)
    } catch (err) {
      setFeedback({ tone: 'error', text: err instanceof CustomerApiError ? err.message : 'Failed to generate download link.' })
    } finally {
      setDownloadingId(null)
    }
  }

  const handleDeleteConfirm = async () => {
    if (!deleteTarget) return
    const target = deleteTarget
    setDeleting(true)
    try {
      await deleteStorageItem(target.id)
      downloadCacheRef.current.delete(target.id)
      setFiles((prev) => prev.filter((f) => f.id !== target.id && (!target.is_folder || !f.path.startsWith(`${target.path}/`))))
      if (!target.is_folder) {
        setUsage((prev) => {
          if (!prev) return prev
          const nextUsed = Math.max(0, prev.used_bytes - target.size_bytes)
          const nextFiles = Math.max(0, prev.total_files - 1)
          return {
            ...prev,
            used_bytes: nextUsed,
            available_bytes: Math.max(0, prev.total_bytes - nextUsed),
            total_files: nextFiles,
            quota_percent: prev.total_bytes > 0 ? Math.min(100, Math.round((nextUsed / prev.total_bytes) * 10000) / 100) : 0,
          }
        })
      }
      setFeedback({ tone: 'success', text: `${target.is_folder ? 'Folder' : 'File'} "${target.name}" deleted.` })
      setDeleteTarget(null)
      void loadFiles(currentFolder, searchQuery, { silent: true })
    } catch (err) {
      setFeedback({ tone: 'error', text: err instanceof CustomerApiError ? err.message : 'Failed to delete item.' })
    } finally {
      setDeleting(false)
    }
  }

  // ── Usage (only values reported by the API; unknown renders as an em dash) ──
  const quotaPercent = usage && Number.isFinite(usage.quota_percent) ? Math.max(0, usage.quota_percent) : null
  const level = quotaPercent === null ? 'ok' : quotaPercent >= 90 ? 'danger' : quotaPercent >= 70 ? 'warn' : 'ok'
  const percentText = quotaPercent === null ? '—' : `${quotaPercent < 1 && quotaPercent > 0 ? '<1' : Math.round(quotaPercent)}%`

  const kpis = [
    {
      icon: <PieChart size={18} />,
      label: 'Storage Used',
      value: formatBytes(usage?.used_bytes),
      hint: quotaPercent === null ? 'Usage not reported' : `${percentText} of allocated quota`,
    },
    {
      icon: <Files size={18} />,
      label: 'Total Files',
      value: usage && Number.isFinite(usage.total_files) ? usage.total_files.toLocaleString() : '—',
      hint: 'Across all folders, excluding folders',
    },
    {
      icon: <HardDrive size={18} />,
      label: 'Available Space',
      value: formatBytes(usage?.available_bytes),
      hint: usage ? `of ${formatBytes(usage.total_bytes)} allocated` : 'Quota not reported',
    },
  ]

  const isFiltered = Boolean(searchQuery) || filter !== 'all'
  const showSkeleton = loading && files.length === 0

  return (
    <div className="cx-page cx-storage">
      <div>
        <nav className="cx-storage__crumbs" aria-label="Breadcrumb">
          <span>Workspace</span>
          <ChevronRight size={12} aria-hidden="true" />
          <span aria-current="page">Storage</span>
        </nav>
        <PageHeader
          title="Workspace Storage"
          description="Datasets, model weights, scripts and artifacts for your workspace."
          actions={
            <>
              <Button variant="ghost" onClick={reload} disabled={loading} title="Refresh storage" aria-label="Refresh storage">
                <RefreshCw size={16} className={loading ? 'cx-spin' : undefined} />
              </Button>
              <Button variant="secondary" onClick={openCreateFolder}>
                <FolderPlus size={16} />
                <span>New Folder</span>
              </Button>
              <Button variant="primary" onClick={() => openUpload()}>
                <FileUp size={16} />
                <span>Upload File</span>
              </Button>
            </>
          }
        />
      </div>

      {feedback && (
        <Notice
          icon={feedback.tone === 'success' ? <CheckCircle2 size={16} /> : <AlertCircle size={16} />}
          tone={feedback.tone === 'success' ? 'info' : 'warning'}
        >
          {feedback.text}
        </Notice>
      )}

      {/* Overview */}
      <section className="cx-storage__kpis" aria-label="Storage overview">
        {kpis.map((kpi) => (
          <div key={kpi.label} className="cx-storage__kpi">
            <span className="cx-storage__kpi-icon" aria-hidden="true">
              {kpi.icon}
            </span>
            <div className="cx-storage__kpi-text">
              <span className="cx-storage__kpi-label">{kpi.label}</span>
              <span className="cx-storage__kpi-value">{usage || !loading ? kpi.value : <Skeleton width={90} height={20} />}</span>
              <span className="cx-storage__kpi-hint">{kpi.hint}</span>
            </div>
          </div>
        ))}
      </section>

      <section className="cx-storage__panel cx-storage__allocation" aria-label="Storage allocation">
        <div className="cx-storage__allocation-head">
          <strong>Storage allocation</strong>
          <span>
            {formatBytes(usage?.used_bytes)} of {formatBytes(usage?.total_bytes)} · {percentText}
          </span>
        </div>
        <div
          className="cx-storage__bar"
          role="progressbar"
          aria-label="Allocated quota used"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={quotaPercent === null ? undefined : Math.min(100, quotaPercent)}
        >
          <div className="cx-storage__bar-fill" data-level={level} style={{ width: `${Math.min(100, quotaPercent ?? 0)}%` }} />
        </div>
        <div className="cx-storage__allocation-meta">
          <span>
            Allocated quota: <b>{formatBytes(usage?.total_bytes)}</b>
          </span>
          <span>
            Provider capacity: <b>not reported by the storage service</b>
          </span>
        </div>
      </section>

      {/* File browser */}
      <section className="cx-storage__panel cx-storage__browser" aria-label="Files" {...browserDragProps}>
        <div className="cx-storage__toolbar">
          <div className="cx-storage__toolbar-row">
            <nav className="cx-storage__path" aria-label="Folder path">
              {searchQuery ? (
                <span className="cx-storage__path-label">
                  Search results for “{searchQuery}” in all folders
                </span>
              ) : (
                breadcrumbs.map((crumb, idx) => {
                  const last = idx === breadcrumbs.length - 1
                  return (
                    <span key={crumb.path} style={{ display: 'contents' }}>
                      {idx > 0 && <ChevronRight size={14} className="cx-storage__path-sep" aria-hidden="true" />}
                      <button
                        type="button"
                        className="cx-storage__path-btn"
                        aria-current={last ? 'page' : undefined}
                        onClick={() => !last && navigateTo(crumb.path)}
                        title={crumb.path}
                      >
                        {crumb.name}
                      </button>
                    </span>
                  )
                })
              )}
            </nav>
            <div className="cx-storage__search" role="search">
              <Search size={15} aria-hidden="true" />
              <label className="cx-sr-only" htmlFor="cx-storage-search">
                Search files
              </label>
              <input
                id="cx-storage-search"
                type="search"
                placeholder="Search files by name…"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
              />
              {searchInput && (
                <button
                  type="button"
                  className="cx-storage__search-clear"
                  onClick={() => {
                    setSearchInput('')
                    setSearchQuery('')
                  }}
                  aria-label="Clear search"
                >
                  <X size={14} />
                </button>
              )}
            </div>
          </div>
          <div className="cx-storage__toolbar-row">
            <div className="cx-storage__filters" role="group" aria-label="Filter by type">
              {FILE_FILTERS.map((f) => (
                <button
                  key={f.id}
                  type="button"
                  className="cx-storage__chip"
                  aria-pressed={filter === f.id}
                  onClick={() => setFilter(f.id)}
                >
                  {f.label}
                  {!loading && <span className="cx-storage__chip-count">{filterCounts[f.id]}</span>}
                </button>
              ))}
            </div>
            <div className="cx-storage__sort">
              <label htmlFor="cx-storage-sort">Sort by</label>
              <select id="cx-storage-sort" value={sortKey} onChange={(e) => setSortKey(e.target.value as SortKey)}>
                <option value="name">Name</option>
                <option value="size">Size</option>
                <option value="modified">Modified date</option>
              </select>
              <button
                type="button"
                className="cx-storage__icon-btn"
                onClick={() => setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'))}
                aria-label={sortDir === 'asc' ? 'Sorted ascending, switch to descending' : 'Sorted descending, switch to ascending'}
                title={sortDir === 'asc' ? 'Ascending' : 'Descending'}
              >
                {sortDir === 'asc' ? <ArrowUp size={14} /> : <ArrowDown size={14} />}
              </button>
            </div>
          </div>
        </div>

        {error ? (
          <div className="cx-storage__state">
            <ErrorState error={error} what="workspace storage" onRetry={reload} />
          </div>
        ) : !showSkeleton && visibleFiles.length === 0 ? (
          <div className="cx-storage__empty">
            <span className="cx-storage__empty-art" aria-hidden="true">
              {isFiltered ? <Search size={30} /> : <FolderOpen size={32} />}
            </span>
            <h3>{isFiltered ? 'No matching files found' : 'This folder is empty'}</h3>
            <p>
              {searchQuery
                ? `No files or folders matched “${searchQuery}”.`
                : filter !== 'all'
                  ? 'Nothing in this folder matches the selected filter.'
                  : 'Drag and drop a file here, or upload datasets, scripts and model weights to get started.'}
            </p>
            <div className="cx-storage__empty-actions">
              {isFiltered ? (
                <Button
                  variant="secondary"
                  onClick={() => {
                    setSearchInput('')
                    setSearchQuery('')
                    setFilter('all')
                  }}
                >
                  Clear search and filters
                </Button>
              ) : (
                <>
                  <Button variant="secondary" onClick={openCreateFolder}>
                    <FolderPlus size={16} /> New Folder
                  </Button>
                  <Button variant="primary" onClick={() => openUpload()}>
                    <FileUp size={16} /> Upload File
                  </Button>
                </>
              )}
            </div>
          </div>
        ) : (
          <div className="cx-storage__table-wrap">
            <table className="cx-storage__table" aria-busy={loading}>
              <thead>
                <tr>
                  <th scope="col">Name</th>
                  <th scope="col" className="cx-storage__col--type">
                    Type
                  </th>
                  <th scope="col" className="is-num cx-storage__col--size">
                    Size
                  </th>
                  <th scope="col" className="cx-storage__col--modified">
                    Modified
                  </th>
                  <th scope="col" className="is-actions">
                    <span className="cx-sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {showSkeleton
                  ? Array.from({ length: 4 }, (_, i) => (
                      <tr key={i} className="cx-storage__skeleton-row">
                        <td>
                          <Skeleton width="60%" />
                        </td>
                        <td className="cx-storage__col--type">
                          <Skeleton width={70} />
                        </td>
                        <td className="cx-storage__col--size">
                          <Skeleton width={50} />
                        </td>
                        <td className="cx-storage__col--modified">
                          <Skeleton width={110} />
                        </td>
                        <td />
                      </tr>
                    ))
                  : visibleFiles.map((file) => {
                      const size = file.is_folder ? '—' : formatBytes(file.size_bytes)
                      const modified = formatModified(file.updated_at || file.created_at)
                      return (
                        <tr key={file.id}>
                          <td>
                            <div className="cx-storage__name">
                              <FileIcon file={file} />
                              <div className="cx-storage__name-text">
                                {file.is_folder ? (
                                  <button
                                    type="button"
                                    className="cx-storage__name-btn"
                                    onClick={() => navigateTo(file.path)}
                                    title={`Open ${file.path}`}
                                  >
                                    {file.name}
                                  </button>
                                ) : (
                                  <span className="cx-storage__name-label" title={file.name}>
                                    {file.name}
                                  </span>
                                )}
                                {searchQuery && <span className="cx-storage__name-sub">in {file.folder_path || '/'}</span>}
                                <span className="cx-storage__name-sub cx-storage__name-sub--mobile">
                                  {file.is_folder ? 'Folder' : size} · {modified}
                                </span>
                              </div>
                            </div>
                          </td>
                          <td className="cx-storage__col--type">
                            <span className="cx-storage__type">{typeLabel(file)}</span>
                          </td>
                          <td className="is-num cx-storage__col--size">{size}</td>
                          <td className="cx-storage__col--modified">{modified}</td>
                          <td className="is-actions">
                            <div className="cx-storage__actions">
                              {!file.is_folder && (
                                <button
                                  type="button"
                                  className="cx-storage__icon-btn"
                                  onMouseEnter={() => prefetchDownloadUrl(file)}
                                  onFocus={() => prefetchDownloadUrl(file)}
                                  onClick={() => void handleDownload(file)}
                                  disabled={downloadingId === file.id}
                                  aria-label={`Download ${file.name}`}
                                  title="Download"
                                >
                                  {downloadingId === file.id ? <Loader2 size={14} className="cx-spin" /> : <Download size={14} />}
                                </button>
                              )}
                              <button
                                type="button"
                                className="cx-storage__icon-btn cx-storage__icon-btn--danger"
                                onClick={() => setDeleteTarget(file)}
                                aria-label={`Delete ${file.is_folder ? 'folder' : 'file'} ${file.name}`}
                                title="Delete"
                              >
                                <Trash2 size={14} />
                              </button>
                            </div>
                          </td>
                        </tr>
                      )
                    })}
              </tbody>
            </table>
          </div>
        )}

        {!error && !showSkeleton && visibleFiles.length > 0 && (
          <div className="cx-storage__footer">
            {visibleFiles.length === files.length
              ? `${files.length} item${files.length === 1 ? '' : 's'}`
              : `Showing ${visibleFiles.length} of ${files.length} items`}
          </div>
        )}

        {browserDragging && (
          <div className="cx-storage__drop-overlay" aria-hidden="true">
            <span>
              <UploadCloud size={28} />
            </span>
            Drop to upload to {currentFolder}
          </div>
        )}
      </section>

      {/* Create folder */}
      <Dialog
        open={createFolderOpen}
        onClose={() => !creatingFolder && setCreateFolderOpen(false)}
        title="Create New Folder"
        description={`Creates a subfolder in ${currentFolder}`}
      >
        <form onSubmit={handleCreateFolder} className="cx-storage-upload">
          <Field label="Folder Name" error={folderError || undefined}>
            {({ inputId, invalid }) => (
              <TextInput
                id={inputId}
                aria-invalid={invalid}
                value={newFolderName}
                onChange={(e) => {
                  setNewFolderName(e.target.value)
                  setFolderError(null)
                }}
                placeholder="e.g. datasets, weights, scripts"
                autoFocus
              />
            )}
          </Field>
          <div className="cx-storage-upload__buttons">
            <Button variant="secondary" onClick={() => setCreateFolderOpen(false)} disabled={creatingFolder}>
              Cancel
            </Button>
            <Button variant="primary" type="submit" disabled={creatingFolder}>
              {creatingFolder ? 'Creating...' : 'Create Folder'}
            </Button>
          </div>
        </form>
      </Dialog>

      {/* Upload */}
      <Dialog open={uploadOpen} onClose={closeUpload} dismissible={!uploading} title="Upload File" description={`Destination: ${currentFolder}`}>
        <form onSubmit={handleUpload} className="cx-storage-upload">
          {uploadPhase === 'done' && selectedFile ? (
            <div className="cx-storage-upload__result" data-tone="success" role="status">
              <CheckCircle2 size={18} />
              <div>
                <strong>Upload complete</strong>
                <p>
                  “{selectedFile.name}” ({formatBytes(selectedFile.size)}) was saved to {currentFolder}.
                </p>
              </div>
            </div>
          ) : (
            <>
              <div
                className="cx-storage-upload__zone"
                data-dragging={zoneDragging}
                role="button"
                tabIndex={uploading ? -1 : 0}
                aria-disabled={uploading}
                aria-label="Choose a file to upload, or drop it here"
                onClick={() => !uploading && fileInputRef.current?.click()}
                onKeyDown={(e) => {
                  if (!uploading && (e.key === 'Enter' || e.key === ' ')) {
                    e.preventDefault()
                    fileInputRef.current?.click()
                  }
                }}
                {...zoneDragProps}
              >
                <input
                  ref={fileInputRef}
                  type="file"
                  hidden
                  onChange={(e) => {
                    chooseFile(e.target.files?.[0])
                    e.target.value = ''
                  }}
                />
                <span className="cx-storage-upload__zone-icon" aria-hidden="true">
                  <UploadCloud size={22} />
                </span>
                <strong>{zoneDragging ? 'Drop file to select it' : 'Drag and drop a file, or click to browse'}</strong>
                <small>
                  Up to {formatBytes(maxUploadBytes)} per file{usage ? ` · ${formatBytes(usage.available_bytes)} available` : ''}
                </small>
              </div>

              {selectedFile && (
                <div className="cx-storage-upload__file">
                  <FileText size={18} aria-hidden="true" />
                  <div className="cx-storage-upload__file-name">
                    <strong title={selectedFile.name}>{selectedFile.name}</strong>
                    <small>{formatBytes(selectedFile.size)}</small>
                  </div>
                  {!uploading && (
                    <button type="button" className="cx-storage__icon-btn" onClick={resetUpload} aria-label="Remove selected file">
                      <X size={14} />
                    </button>
                  )}
                </div>
              )}

              {uploading && (
                <div className="cx-storage-upload__progress" role="status" aria-live="polite">
                  <div className="cx-storage-upload__progress-row">
                    <span>{uploadPhase === 'reading' ? 'Preparing file…' : 'Uploading to workspace storage…'}</span>
                    {(uploadPhase === 'reading' || readPercent > 0) && <span>{readPercent}%</span>}
                  </div>
                  <div className="cx-storage-upload__bar" data-indeterminate={uploadPhase === 'uploading' && readPercent === 0}>
                    <span style={{ width: `${readPercent}%` }} />
                  </div>
                </div>
              )}

              {uploadError && (
                <div className="cx-storage-upload__result" data-tone="error" role="alert">
                  <AlertCircle size={18} />
                  <div>
                    <strong>{uploadPhase === 'error' ? 'Upload failed' : 'Cannot upload this file'}</strong>
                    <p>{uploadError}</p>
                  </div>
                </div>
              )}
            </>
          )}

          <div className="cx-storage-upload__buttons">
            {uploadPhase === 'done' ? (
              <>
                <Button variant="secondary" onClick={resetUpload}>
                  Upload another
                </Button>
                <Button variant="primary" onClick={closeUpload}>
                  Done
                </Button>
              </>
            ) : (
              <>
                <Button variant="secondary" onClick={closeUpload} disabled={uploading}>
                  Cancel
                </Button>
                <Button
                  variant="primary"
                  type="submit"
                  disabled={uploading || !selectedFile || (Boolean(uploadError) && uploadPhase !== 'error')}
                >
                  {uploading ? <Loader2 size={16} className="cx-spin" /> : <FileUp size={16} />}
                  {uploading ? 'Uploading…' : uploadPhase === 'error' ? 'Retry upload' : 'Upload'}
                </Button>
              </>
            )}
          </div>
        </form>
      </Dialog>

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={handleDeleteConfirm}
        title={`Delete ${deleteTarget?.is_folder ? 'Folder' : 'File'}`}
        confirmLabel="Delete Permanently"
        danger
        busy={deleting}
        description={
          deleteTarget?.is_folder
            ? `Are you sure you want to delete folder "${deleteTarget?.name}"? All files and nested subfolders inside it will be permanently removed.`
            : `Are you sure you want to delete file "${deleteTarget?.name}"? This action cannot be undone.`
        }
      />
    </div>
  )
}

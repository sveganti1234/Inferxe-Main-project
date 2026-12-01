/**
 * Pure helpers for the Workspace Storage browser: file categories, type labels, client-side filtering and sorting
 * of the listing the API returned, and display formatting. No data is created here.
 */
import type { WorkspaceFile } from '../data/types'

export type FileCategory = 'all' | 'folders' | 'documents' | 'datasets' | 'python' | 'models'
export type SortKey = 'name' | 'size' | 'modified'
export type SortDir = 'asc' | 'desc'

export const FILE_FILTERS: { id: FileCategory; label: string }[] = [
  { id: 'all', label: 'All files' },
  { id: 'folders', label: 'Folders' },
  { id: 'documents', label: 'Documents' },
  { id: 'datasets', label: 'Datasets' },
  { id: 'python', label: 'Python scripts' },
  { id: 'models', label: 'Model files' },
]

const EXTENSIONS: Record<Exclude<FileCategory, 'all' | 'folders'>, string[]> = {
  documents: ['pdf', 'txt', 'md', 'rtf', 'doc', 'docx', 'odt', 'html', 'htm', 'tex', 'ppt', 'pptx', 'log'],
  datasets: ['csv', 'tsv', 'parquet', 'arrow', 'feather', 'json', 'jsonl', 'ndjson', 'xlsx', 'xls', 'npy', 'npz',
    'tfrecord', 'avro', 'orc', 'xml'],
  python: ['py', 'pyi', 'ipynb'],
  models: ['pt', 'pth', 'bin', 'safetensors', 'onnx', 'ckpt', 'h5', 'gguf', 'ggml', 'pkl', 'joblib', 'tflite', 'pb',
    'keras', 'mlmodel'],
}

const TYPE_LABELS: Record<string, string> = {
  py: 'Python script', pyi: 'Python stub', ipynb: 'Jupyter notebook', js: 'JavaScript', ts: 'TypeScript',
  sh: 'Shell script', json: 'JSON data', jsonl: 'JSON Lines', yaml: 'YAML', yml: 'YAML', csv: 'CSV dataset',
  tsv: 'TSV dataset', parquet: 'Parquet dataset', arrow: 'Arrow dataset', xlsx: 'Excel workbook',
  pt: 'PyTorch weights', pth: 'PyTorch weights', safetensors: 'SafeTensors weights', bin: 'Binary model',
  onnx: 'ONNX model', ckpt: 'Checkpoint', h5: 'HDF5 model', gguf: 'GGUF model', pkl: 'Pickle',
  zip: 'ZIP archive', tar: 'TAR archive', gz: 'GZip archive', txt: 'Text document', md: 'Markdown',
  pdf: 'PDF document', png: 'PNG image', jpg: 'JPEG image', jpeg: 'JPEG image', svg: 'SVG image',
}

export function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
}

export function categoryOf(file: WorkspaceFile): Exclude<FileCategory, 'all'> | 'other' {
  if (file.is_folder) return 'folders'
  const ext = extensionOf(file.name)
  for (const [category, list] of Object.entries(EXTENSIONS)) {
    if (list.includes(ext)) return category as Exclude<FileCategory, 'all' | 'folders'>
  }
  return 'other'
}

export function typeLabel(file: WorkspaceFile): string {
  if (file.is_folder) return 'Folder'
  const label = TYPE_LABELS[extensionOf(file.name)]
  if (label) return label
  const subtype = file.mime_type?.split('/')[1]
  return subtype ? subtype.toUpperCase() : 'File'
}

export function matchesFilter(file: WorkspaceFile, filter: FileCategory): boolean {
  return filter === 'all' || categoryOf(file) === filter
}

function modifiedTime(file: WorkspaceFile): number {
  const t = Date.parse(file.updated_at || file.created_at)
  return Number.isNaN(t) ? 0 : t
}

/** Folders always first; then the chosen key, with name as a stable tie-breaker. */
export function sortFiles(files: WorkspaceFile[], key: SortKey, dir: SortDir): WorkspaceFile[] {
  const sign = dir === 'asc' ? 1 : -1
  const byName = (a: WorkspaceFile, b: WorkspaceFile) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
  return [...files].sort((a, b) => {
    if (a.is_folder !== b.is_folder) return a.is_folder ? -1 : 1
    let diff = 0
    if (key === 'size') diff = (a.is_folder ? 0 : a.size_bytes) - (b.is_folder ? 0 : b.size_bytes)
    else if (key === 'modified') diff = modifiedTime(a) - modifiedTime(b)
    else diff = byName(a, b)
    return diff !== 0 ? diff * sign : byName(a, b)
  })
}

/** Human-readable size. Unknown values are shown as an em dash, never as zero. */
export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes / 1024
  let i = 0
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024
    i += 1
  }
  const text = value >= 100 ? value.toFixed(0) : value >= 10 ? value.toFixed(1) : value.toFixed(2)
  return `${text.replace(/\.0+$|(\.\d*[1-9])0+$/, '$1')} ${units[i]}`
}

export function formatModified(iso: string | null | undefined): string {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '—'
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' })
}

export function breadcrumbsFor(folder: string): { name: string; path: string }[] {
  const crumbs = [{ name: 'All files', path: '/' }]
  let accumulated = ''
  for (const part of folder.split('/').filter(Boolean)) {
    accumulated += `/${part}`
    crumbs.push({ name: part, path: accumulated })
  }
  return crumbs
}

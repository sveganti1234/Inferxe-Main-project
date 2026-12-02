import { describe, expect, it } from 'vitest'
import { breadcrumbsFor, categoryOf, formatBytes, matchesFilter, sortFiles } from '../../features/customer/pages/storageBrowser'
import type { WorkspaceFile } from '../../features/customer/data/types'

const f = (name: string, extra: Partial<WorkspaceFile> = {}): WorkspaceFile => ({
  id: name, user_id: 'u', name, path: `/${name}`, folder_path: '/', is_folder: false, size_bytes: 10,
  mime_type: null, storage_bucket: 'b', storage_path: null, created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z', ...extra,
} as WorkspaceFile)

describe('storageBrowser helpers', () => {
  it('categorises by extension and filters', () => {
    expect(categoryOf(f('train.py'))).toBe('python')
    expect(categoryOf(f('data.parquet'))).toBe('datasets')
    expect(categoryOf(f('model.safetensors'))).toBe('models')
    expect(categoryOf(f('README.md'))).toBe('documents')
    expect(categoryOf(f('dir', { is_folder: true }))).toBe('folders')
    expect(categoryOf(f('blob'))).toBe('other')
    expect(matchesFilter(f('blob'), 'all')).toBe(true)
    expect(matchesFilter(f('blob'), 'documents')).toBe(false)
  })

  it('keeps folders first and sorts by size in both directions', () => {
    const items = [f('b', { size_bytes: 5 }), f('z', { is_folder: true }), f('a', { size_bytes: 50 })]
    expect(sortFiles(items, 'size', 'desc').map((x) => x.name)).toEqual(['z', 'a', 'b'])
    expect(sortFiles(items, 'size', 'asc').map((x) => x.name)).toEqual(['z', 'b', 'a'])
  })

  it('never invents sizes and builds breadcrumbs', () => {
    expect(formatBytes(undefined)).toBe('—')
    expect(formatBytes(Number.NaN)).toBe('—')
    expect(formatBytes(0)).toBe('0 B')
    expect(formatBytes(1048576)).toBe('1 MB')
    expect(formatBytes(1536)).toBe('1.5 KB')
    expect(breadcrumbsFor('/a/b').map((c) => c.path)).toEqual(['/', '/a', '/a/b'])
  })
})

// @ts-nocheck
import './support/networkGuard.mjs' // test isolation guard: must stay the first import
import assert from 'node:assert/strict'
import test from 'node:test'
import { handleCustomerApi } from '../api/supabaseApi.js'

// Workspace storage quota: sizes come from the server (bytes received, or Supabase Storage's own object metadata via
// migration 016's customer_storage_used_bytes), never from the client; quota checks are serialized per customer.

const GB = 1024 ** 3
const MB = 1024 ** 2
const QUOTA = 10 * GB

function fakeSupabase({ rows = [], objects = {}, rpc = 'objects', infoDelayMs = 0 } = {}) {
  const tables = { customer_workspace_files: [...rows], profiles: [{ user_id: 'cust-a', role: 'customer', status: 'active' }] }
  const calls = { removed: [], signed: [] }
  const usedFromObjects = (sub) => Object.entries(objects)
    .filter(([key]) => key.split(':')[1].startsWith(`${sub}/`)).reduce((sum, [, size]) => sum + size, 0)

  function from(table) {
    tables[table] ||= []
    const filters = []
    const q = {
      select() { return q },
      eq(field, value) { filters.push([field, value]); return q },
      order() { return q },
      or() { return q },
      ilike() { return q },
      rows() { return tables[table].filter((r) => filters.every(([f, v]) => (v && v.in ? v.in.includes(r[f]) : r[f] === v))) },
      maybeSingle: async () => ({ data: q.rows()[0] ?? null, error: null }),
      single: async () => ({ data: q.rows()[0] ?? null, error: null }),
      then(resolve, reject) {
        const matched = q.rows()
        if (q.deleting) tables[table] = tables[table].filter((r) => !matched.includes(r))
        return Promise.resolve({ data: q.deleting ? null : matched, error: null }).then(resolve, reject)
      },
      in(field, values) { filters.push([field, { in: values }]); return q },
      delete() { q.deleting = true; return q },
      upsert(row) {
        const list = tables[table]
        const i = list.findIndex((r) => r.user_id === row.user_id && r.folder_path === row.folder_path && r.name === row.name)
        const record = i >= 0 ? { ...list[i], ...row } : { id: `f${list.length + 1}`, ...row }
        if (i >= 0) list[i] = record
        else list.push(record)
        return { select: () => ({ single: async () => ({ data: record, error: null }) }) }
      },
    }
    return q
  }

  return {
    tables, objects, calls, from,
    async rpc(name, args) {
      assert.equal(name, 'customer_storage_used_bytes')
      if (rpc === 'missing') return { data: null, error: { code: 'PGRST202', message: 'function not found' } }
      return { data: usedFromObjects(args.p_user_id), error: null }
    },
    storage: {
      from(bucket) {
        return {
          async upload(path, buffer) {
            await new Promise((r) => setTimeout(r, infoDelayMs))
            objects[`${bucket}:${path}`] = buffer.length
            return { data: { path }, error: null }
          },
          async info(path) {
            await new Promise((r) => setTimeout(r, infoDelayMs))
            const size = objects[`${bucket}:${path}`]
            return size === undefined ? { data: null, error: { message: 'Object not found' } } : { data: { size }, error: null }
          },
          async remove(paths) {
            for (const p of paths) { calls.removed.push(`${bucket}:${p}`); delete objects[`${bucket}:${p}`] }
            return { data: paths, error: null }
          },
          async createSignedUploadUrl(path) {
            calls.signed.push(`${bucket}:${path}`)
            return { data: { signedUrl: `https://storage.example/upload/${path}`, token: 't', path }, error: null }
          },
          async createSignedUrl(path) { return { data: { signedUrl: `https://storage.example/d/${path}`, path }, error: null } },
        }
      },
    },
  }
}

async function call(supabase, path, body, sub = 'cust-a') {
  const req = {
    method: 'POST', url: path, headers: { authorization: 'Bearer x', 'content-type': 'application/json' },
    async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)) },
  }
  const res = { statusCode: 200, body: null, setHeader() {}, end(c) { this.body = c ? JSON.parse(String(c)) : null } }
  const errors = console.error
  console.error = () => {}
  try {
    await handleCustomerApi(req, res, path, { authenticate: async () => ({ sub }), supabase })
  } finally { console.error = errors }
  return { status: res.statusCode, body: res.body }
}

const register = (supabase, extra = {}) => call(supabase, '/api/customer/storage/register-file',
  { folder_path: '/', name: 'big.bin', storage_path: 'cust-a/big.bin', ...extra })

test('register-file records the size Storage reports and ignores the client size_bytes', async () => {
  const supabase = fakeSupabase({ objects: { 'workspace-files:cust-a/big.bin': 123 * MB } })
  for (const size_bytes of [0, -1e12, 1, 'NaN']) {
    const r = await register(supabase, { size_bytes })
    assert.equal(r.status, 201, JSON.stringify(r.body))
    assert.equal(r.body.item.size_bytes, 123 * MB)
  }
  assert.equal(supabase.tables.customer_workspace_files.length, 1)
})

test('register-file refuses objects that are missing, too large or over the quota, and deletes the oversize ones', async () => {
  const missing = fakeSupabase()
  assert.equal((await register(missing)).status, 404)
  assert.equal(missing.tables.customer_workspace_files.length, 0)

  const huge = fakeSupabase({ objects: { 'workspace-files:cust-a/big.bin': 501 * MB } })
  assert.equal((await register(huge)).status, 413)
  assert.deepEqual(huge.calls.removed, ['workspace-files:cust-a/big.bin'])
  assert.equal(huge.tables.customer_workspace_files.length, 0)

  // Already at 9.9 GB through objects that were uploaded but never registered: they still count.
  const full = fakeSupabase({ objects: { 'notebook-files:cust-a/unregistered.bin': QUOTA - 50 * MB, 'workspace-files:cust-a/big.bin': 100 * MB } })
  const r = await register(full)
  assert.equal(r.status, 400)
  assert.match(r.body.error, /quota/i)
  assert.deepEqual(full.calls.removed, ['workspace-files:cust-a/big.bin'])
})

test('register-file and signed uploads fail closed (503) when Storage usage cannot be measured', async () => {
  const supabase = fakeSupabase({ rpc: 'missing', objects: { 'workspace-files:cust-a/big.bin': MB } })
  assert.equal((await register(supabase)).status, 503)
  assert.equal(supabase.tables.customer_workspace_files.length, 0)
  const signed = await call(supabase, '/api/customer/storage/signed-url', { bucket: 'workspace-files', path: 'cust-a/x.bin', action: 'upload', size_bytes: MB })
  assert.equal(signed.status, 503)
  assert.deepEqual(supabase.calls.signed, [])
})

test('register-file cannot claim another customer\'s object', async () => {
  const supabase = fakeSupabase({ objects: { 'workspace-files:cust-b/big.bin': MB } })
  assert.equal((await register(supabase, { storage_path: 'cust-b/big.bin' })).status, 403)
})

test('signed upload URLs need a declared size within the per-file limit and the trusted quota', async () => {
  const supabase = fakeSupabase({ objects: { 'workspace-files:cust-a/old.bin': QUOTA - 10 * MB } })
  const ask = (extra) => call(supabase, '/api/customer/storage/signed-url', { bucket: 'workspace-files', path: 'cust-a/new.bin', action: 'upload', ...extra })
  for (const size_bytes of [undefined, 0, -5, 1.5, 'abc']) assert.equal((await ask({ size_bytes })).status, 400, String(size_bytes))
  assert.equal((await ask({ size_bytes: 501 * MB })).status, 413)
  assert.equal((await ask({ size_bytes: 11 * MB })).status, 400)
  assert.deepEqual(supabase.calls.signed, [])
  const ok = await ask({ size_bytes: 10 * MB })
  assert.equal(ok.status, 200)
  assert.deepEqual(supabase.calls.signed, ['workspace-files:cust-a/new.bin'])
  // Downloads need no size.
  const down = await call(supabase, '/api/customer/storage/signed-url', { bucket: 'workspace-files', path: 'cust-a/old.bin', action: 'download' })
  assert.equal(down.status, 200)
})

test('direct upload: replacing a file does not count it twice', async () => {
  const supabase = fakeSupabase({
    rows: [{ id: 'f1', user_id: 'cust-a', folder_path: '/', name: 'a.txt', path: '/a.txt', is_folder: false, size_bytes: QUOTA - 10 }],
  })
  const r = await call(supabase, '/api/customer/storage/upload', { folder_path: '/', name: 'a.txt', content: 'x'.repeat(20) })
  assert.equal(r.status, 201, JSON.stringify(r.body))
  assert.equal(supabase.tables.customer_workspace_files[0].size_bytes, 20)
})

test('direct upload: parallel uploads cannot each pass the same quota check', async () => {
  const supabase = fakeSupabase({
    infoDelayMs: 15,
    rows: [{ id: 'f0', user_id: 'cust-a', folder_path: '/', name: 'base.bin', path: '/base.bin', is_folder: false, size_bytes: QUOTA - 1000 }],
  })
  const results = await Promise.all(Array.from({ length: 5 }, (_, i) =>
    call(supabase, '/api/customer/storage/upload', { folder_path: '/', name: `p${i}.txt`, content: 'y'.repeat(600) })))
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 400, 400, 400, 400])
  const used = supabase.tables.customer_workspace_files.reduce((sum, r) => sum + r.size_bytes, 0)
  assert.ok(used <= QUOTA, `stored ${used} bytes, quota ${QUOTA}`)
})

test('workspace signed upload: the server builds the object path under the caller\'s own prefix', async () => {
  const supabase = fakeSupabase()
  const ask = (extra) => call(supabase, '/api/customer/storage/signed-url', { bucket: 'workspace-files', action: 'upload', size_bytes: MB, ...extra })
  const ok = await ask({ folder_path: '/datasets', name: 'train.csv' })
  assert.equal(ok.status, 200, JSON.stringify(ok.body))
  assert.equal(ok.body.path, 'cust-a/datasets/train.csv')
  assert.equal((await ask({ folder_path: '/', name: 'root.bin' })).body.path, 'cust-a/root.bin')
  for (const bad of [{ name: '../escape' }, { name: 'a/b' }, { folder_path: '/../cust-b', name: 'x' }, {}]) {
    assert.equal((await ask(bad)).status, 400, JSON.stringify(bad))
  }
  // a caller cannot aim the server-built path at someone else: the prefix always comes from the verified token
  supabase.tables.profiles.push({ user_id: 'cust-b', role: 'customer', status: 'active' })
  const other = await call(supabase, '/api/customer/storage/signed-url', { bucket: 'workspace-files', action: 'upload', size_bytes: MB, folder_path: '/', name: 'x' }, 'cust-b')
  assert.equal(other.body.path, 'cust-b/x')
  assert.deepEqual(supabase.calls.signed, ['workspace-files:cust-a/datasets/train.csv', 'workspace-files:cust-a/root.bin', 'workspace-files:cust-b/x'])
})

test('deleting a folder removes exactly its own subtree (LIKE wildcards and commas in names are literal)', async () => {
  const row = (id, path, is_folder, user_id = 'cust-a') => ({ id, user_id, path, name: path.split('/').pop(), folder_path: path.slice(0, path.lastIndexOf('/')) || '/',
    is_folder, size_bytes: is_folder ? 0 : 10, storage_bucket: 'workspace-files', storage_path: is_folder ? null : `${user_id}${path}` })
  const supabase = fakeSupabase({ rows: [
    row('d1', '/a_b', true), row('f1', '/a_b/x.txt', false), row('f2', '/a_b/deep/y.txt', false),
    row('d2', '/axb', true), row('f3', '/axb/keep.txt', false), row('f4', '/a_bc.txt', false),
    row('d3', '/p,path.neq.z', true), row('f5', '/other/keep2.txt', false), row('f6', '/a_b/x.txt', false, 'cust-b'),
  ] })
  const del = async (id) => {
    const req = { method: 'DELETE', url: `/api/customer/storage/files/${id}`, headers: { authorization: 'Bearer x' }, async *[Symbol.asyncIterator]() {} }
    const res = { statusCode: 200, body: null, setHeader() {}, end(c) { this.body = c ? JSON.parse(String(c)) : null } }
    await handleCustomerApi(req, res, `/api/customer/storage/files/${id}`, { authenticate: async () => ({ sub: 'cust-a' }), supabase })
    return res
  }
  assert.equal((await del('d1')).statusCode, 200)
  assert.deepEqual(supabase.tables.customer_workspace_files.map((r) => r.id).sort(), ['d2', 'd3', 'f3', 'f4', 'f5', 'f6'])
  assert.equal((await del('d3')).statusCode, 200)
  assert.deepEqual(supabase.tables.customer_workspace_files.map((r) => r.id).sort(), ['d2', 'f3', 'f4', 'f5', 'f6'])
})

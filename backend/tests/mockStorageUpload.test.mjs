import './support/networkGuard.mjs'  // test isolation guard: must stay the first import (tests/testSafety.test.mjs checks)
import assert from 'node:assert/strict'
import http from 'node:http'
import test from 'node:test'
import { createClient } from '@supabase/supabase-js'

// The local Supabase mock must support the whole signed-upload flow (URL, PUT, register-file) with the real client:
// register-file reads the object's size from Storage and answers 503 when it cannot.
process.env.INFERXE_LOCAL_MOCK_SUPABASE = '1'
const { createMockSupabaseMiddleware } = await import('../dev/mockSupabaseRest.js')
const { createSupabaseApiMiddleware } = await import('../api/supabaseApi.js')

async function startServer(t) {
  const mock = createMockSupabaseMiddleware()
  let api
  const server = http.createServer((req, res) => mock(req, res, () => api(req, res, () => { res.statusCode = 404; res.end('{}') })))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  const base = `http://127.0.0.1:${server.address().port}`
  const supabase = createClient(base, 'local-mock-service-key', { auth: { persistSession: false, autoRefreshToken: false } })
  const profile = await supabase.from('profiles')
    .upsert({ user_id: 'sub-mock-upload', email: 'upload@example.test', status: 'active', role: 'customer' }, { onConflict: 'user_id' })
  assert.equal(profile.error, null)
  api = createSupabaseApiMiddleware({ authenticate: async () => ({ sub: 'sub-mock-upload' }), supabase })
  const post = async (path, body) => {
    const res = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { authorization: 'Bearer x', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    return { status: res.status, body: await res.json() }
  }
  return { base, supabase, post }
}

test('a file over the direct-upload limit uploads through a signed URL and registers with its real size', async (t) => {
  const { base, post } = await startServer(t)
  const size = 20_000
  const name = 'my data.bin'

  const signed = await post('/api/customer/storage/signed-url', { bucket: 'workspace-files', action: 'upload', folder_path: '/', name, size_bytes: size })
  assert.equal(signed.status, 200, JSON.stringify(signed.body))
  assert.ok(signed.body.signed_url.startsWith(`${base}/storage/v1/object/upload/sign/`), signed.body.signed_url)

  const form = new FormData() // as uploadStorageFileViaSignedUrl sends it
  form.append('cacheControl', '3600')
  form.append('', new File([new Uint8Array(size).fill(255)], name))
  const put = await fetch(signed.body.signed_url, { method: 'PUT', body: form })
  assert.equal(put.status, 200)
  await put.text()

  const registered = await post('/api/customer/storage/register-file', { folder_path: '/', name, storage_path: signed.body.path, mime_type: 'application/octet-stream' })
  assert.equal(registered.status, 201, JSON.stringify(registered.body))
  assert.equal(registered.body.item.size_bytes, size, 'the file size, not the multipart form size')
})

test('an object that was never uploaded is reported missing', async (t) => {
  const { supabase } = await startServer(t)
  const info = await supabase.storage.from('workspace-files').info('sub-mock-upload/never.bin')
  assert.ok(info.error)
  assert.equal(info.data, null)
})

import './support/networkGuard.mjs'  // test isolation guard: must stay the first import (tests/testSafety.test.mjs checks)
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

// Several processes (parallel test files, dev servers) open the same customer SQLite file at once. busy_timeout
// used to be set after the WAL switch, so a second opener failed at once with "database is locked"; and the
// check-then-insert migrations and seeds raced (UNIQUE failures) until they ran under BEGIN IMMEDIATE.
const moduleUrl = pathToFileURL(path.resolve(import.meta.dirname, '../database/customerDatabase.js')).href

function openInChild(dbPath) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(moduleUrl)}); console.log('opened')`], {
      env: { ...process.env, CUSTOMER_DB_PATH: dbPath },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { out += d })
    child.on('close', (code) => resolve({ code, out }))
  })
}

test('the customer database opens cleanly from many processes at once', { timeout: 120000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inferxe-sqlite-race-'))
  try {
    for (let round = 0; round < 6; round++) {
      const dbPath = path.join(dir, `customers-${round}.db`) // fresh file each round: the WAL switch is where it raced
      const results = await Promise.all(Array.from({ length: 8 }, () => openInChild(dbPath)))
      for (const r of results) {
        assert.doesNotMatch(r.out, /database is locked|UNIQUE constraint failed/)
        assert.equal(r.code, 0, r.out.slice(-300))
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

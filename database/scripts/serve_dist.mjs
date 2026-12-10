// Serves the built frontend (frontend/dist) and forwards /api to a gateway, so a browser test sees one origin, as
// production does (Vercel rewrites /api to Render). Test use only: binds 127.0.0.1.
// Usage: node serve_dist.mjs <dist dir> <port> <gateway port>
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'

const [distArg, port, gatewayPort] = process.argv.slice(2)
const distDir = path.resolve(distArg) // absolute, so the path-safety check below compares like with like
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.json': 'application/json', '.woff2': 'font/woff2', '.ico': 'image/x-icon', '.webp': 'image/webp' }

http.createServer((req, res) => {
  const pathname = decodeURIComponent((req.url || '/').split('?')[0])
  if (pathname.startsWith('/api/')) {
    const upstream = http.request({ host: '127.0.0.1', port: gatewayPort, method: req.method, path: req.url,
      headers: { ...req.headers, host: `127.0.0.1:${gatewayPort}` } }, (up) => {
      res.writeHead(up.statusCode, up.headers)
      up.pipe(res)
    })
    upstream.on('error', () => { res.statusCode = 502; res.end() })
    req.pipe(upstream)
    return
  }
  const file = path.join(distDir, pathname)
  const safe = file.startsWith(path.resolve(distDir)) && fs.existsSync(file) && fs.statSync(file).isFile()
  const target = safe ? file : path.join(distDir, 'index.html') // SPA fallback
  res.setHeader('Content-Type', TYPES[path.extname(target)] || 'application/octet-stream')
  fs.createReadStream(target).pipe(res)
}).listen(Number(port), '127.0.0.1')

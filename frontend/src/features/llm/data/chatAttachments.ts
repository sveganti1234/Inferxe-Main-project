import type { ChatContentPart } from './chatClient'
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'

export const CHAT_MAX_ATTACHMENTS = 4
export const CHAT_MAX_IMAGE_BYTES = 4 * 1024 * 1024
export const CHAT_MAX_TOTAL_IMAGE_BYTES = 8 * 1024 * 1024
export const CHAT_MAX_DOCUMENT_BYTES = 10 * 1024 * 1024
export const CHAT_MAX_EXTRACTED_TEXT_CHARS = 20_000
export const CHAT_MAX_PDF_PAGES = 25

export interface ChatAttachment {
  id: string
  name: string
  size: number
  kind: 'image' | 'document'
  imageUrl?: string
  text?: string
}

const IMAGE_TYPES: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
}
const DOCUMENT_EXTENSIONS = new Set(['.pdf', '.docx', '.txt', '.md', '.csv'])

function extension(name: string): string {
  return name.slice(name.lastIndexOf('.')).toLowerCase()
}

function assertFileSize(file: File, maxBytes: number) {
  if (!file.size) throw new Error(`${file.name} is empty.`)
  if (file.size > maxBytes) throw new Error(`${file.name} exceeds the ${Math.floor(maxBytes / 1024 / 1024)} MB limit.`)
}

function readDataUrl(file: Blob, fileName: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      if (typeof reader.result === 'string') resolve(reader.result)
      else reject(new Error(`Could not read ${fileName}.`))
    }
    reader.onerror = () => reject(new Error(`Could not read ${fileName}.`))
    reader.readAsDataURL(file)
  })
}

async function validateImageSignature(file: File, mime: string) {
  const bytes = new Uint8Array(await file.slice(0, 12).arrayBuffer())
  const matches =
    mime === 'image/png'
      ? bytes.length >= 8 && [137, 80, 78, 71, 13, 10, 26, 10].every((value, index) => bytes[index] === value)
      : mime === 'image/jpeg'
        ? bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
        : bytes.length >= 12 &&
          String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF' &&
          String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP'
  if (!matches) throw new Error(`${file.name} does not contain a valid ${mime.split('/')[1].toUpperCase()} image.`)
}

function limitText(text: string): string {
  const clean = text.replace(/\u0000/g, '').trim()
  if (!clean) throw new Error('No readable text was found in the document.')
  return clean.length > CHAT_MAX_EXTRACTED_TEXT_CHARS
    ? `${clean.slice(0, CHAT_MAX_EXTRACTED_TEXT_CHARS)}\n[Document text truncated.]`
    : clean
}

async function extractPdf(file: File): Promise<string> {
  const pdfjs = await import('pdfjs-dist')
  pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl
  const task = pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) })
  const document = await task.promise
  try {
    if (document.numPages > CHAT_MAX_PDF_PAGES) {
      throw new Error(`${file.name} has more than ${CHAT_MAX_PDF_PAGES} pages.`)
    }
    const pages: string[] = []
    for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber++) {
      const page = await document.getPage(pageNumber)
      const content = await page.getTextContent()
      pages.push(content.items.map((item) => ('str' in item ? item.str : '')).join(' '))
    }
    const rawText = pages.join('\n')
    if (!rawText.trim()) throw new Error(`${file.name} contains no selectable text. Scanned PDFs are not supported yet.`)
    return limitText(rawText)
  } finally {
    await task.destroy()
  }
}

async function extractDocx(file: File): Promise<string> {
  const mammoth = await import('mammoth')
  const result = await mammoth.extractRawText({ arrayBuffer: await file.arrayBuffer() })
  return limitText(result.value)
}

export async function processChatAttachment(file: File): Promise<ChatAttachment> {
  const ext = extension(file.name)
  const id = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`
  const imageType = IMAGE_TYPES[ext]

  if (imageType) {
    assertFileSize(file, CHAT_MAX_IMAGE_BYTES)
    if (file.type && file.type !== imageType && file.type !== 'application/octet-stream') {
      throw new Error(`${file.name} does not match its image file extension.`)
    }
    await validateImageSignature(file, imageType)
    const imageUrl = await readDataUrl(file.slice(0, file.size, imageType), file.name)
    return { id, name: file.name, size: file.size, kind: 'image', imageUrl }
  }

  if (!DOCUMENT_EXTENSIONS.has(ext)) {
    throw new Error(`${file.name} is not supported. Choose an image, PDF, DOCX, TXT, MD, or CSV file.`)
  }
  assertFileSize(file, CHAT_MAX_DOCUMENT_BYTES)

  let text: string
  if (ext === '.pdf') {
    if (file.type && file.type !== 'application/pdf' && file.type !== 'application/octet-stream') {
      throw new Error(`${file.name} does not match its PDF file extension.`)
    }
    text = await extractPdf(file)
  } else if (ext === '.docx') {
    text = await extractDocx(file)
  } else {
    text = limitText(await file.text())
  }

  return { id, name: file.name, size: file.size, kind: 'document', text }
}

export function attachmentContentParts(attachments: ChatAttachment[]): ChatContentPart[] {
  return attachments
    .filter((attachment): attachment is ChatAttachment & { imageUrl: string } => attachment.kind === 'image' && !!attachment.imageUrl)
    .map((attachment) => ({
      type: 'image_url',
      image_url: { url: attachment.imageUrl, detail: 'auto' },
    }))
}

export function attachmentPromptText(attachments: ChatAttachment[]): string {
  return attachments
    .filter((attachment): attachment is ChatAttachment & { text: string } => attachment.kind === 'document' && !!attachment.text)
    .map((attachment) => `Attached document "${attachment.name}":\n${attachment.text}`)
    .join('\n\n')
}

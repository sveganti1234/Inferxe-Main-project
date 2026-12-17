import { describe, expect, it, vi } from 'vitest'
import {
  attachmentContentParts,
  attachmentPromptText,
  processChatAttachment,
} from '../../features/llm/data/chatAttachments'

vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  getDocument: () => ({
    promise: Promise.resolve({
      numPages: 1,
      getPage: async () => ({ getTextContent: async () => ({ items: [{ str: 'PDF text' }] }) }),
    }),
    destroy: vi.fn(),
  }),
}))

vi.mock('mammoth', () => ({
  extractRawText: async () => ({ value: 'Word text' }),
}))

describe('chat attachments', () => {
  it('converts an image to an inline OpenAI image part', async () => {
    const png = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10])
    const attachment = await processChatAttachment(new File([png], 'photo.png', { type: 'image/png' }))

    expect(attachment.kind).toBe('image')
    expect(attachment.imageUrl).toMatch(/^data:image\/png;base64,/)
    expect(attachmentContentParts([attachment])).toEqual([
      { type: 'image_url', image_url: { url: attachment.imageUrl, detail: 'auto' } },
    ])
  })

  it('extracts readable text from PDF and DOCX attachments', async () => {
    const pdf = await processChatAttachment(new File(['pdf'], 'report.pdf', { type: 'application/pdf' }))
    const docx = await processChatAttachment(new File(['docx'], 'notes.docx'))

    expect(pdf.text).toBe('PDF text')
    expect(docx.text).toBe('Word text')
    expect(attachmentPromptText([pdf, docx])).toContain('Attached document "report.pdf":\nPDF text')
    expect(attachmentPromptText([pdf, docx])).toContain('Attached document "notes.docx":\nWord text')
  })

  it('reads supported plain-text documents', async () => {
    const csv = await processChatAttachment(new File(['name,value\nGPU,1'], 'inventory.csv', { type: 'text/csv' }))
    expect(csv.text).toBe('name,value\nGPU,1')
  })

  it('rejects unsupported file types', async () => {
    await expect(processChatAttachment(new File(['x'], 'program.exe'))).rejects.toThrow('is not supported')
  })
})

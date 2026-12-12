import { access, mkdir, open, unlink, writeFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { HTTPException } from 'hono/http-exception'
import { CATALOGUE_MEDIA_TYPES, MAX_CATALOGUE_MEDIA_BYTES } from '../../src/lib/types.ts'

type Extension = keyof typeof CATALOGUE_MEDIA_TYPES
const validKey = (key: string) => /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}\.(jpg|png|webp|mp4|webm)$/.test(key)

/** Detect allowed inert media formats from bytes, never from a client filename or Content-Type. SVG/HTML are excluded. */
function extension(bytes: Buffer): Extension {
  if (bytes.length >= 12) {
    if (bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'jpg'
    if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'png'
    if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'webp'
    if (bytes.toString('ascii', 4, 8) === 'ftyp' && ['isom', 'iso2', 'mp41', 'mp42', 'avc1', 'M4V '].includes(bytes.toString('ascii', 8, 12))) return 'mp4'
    // WebM must identify its EBML document type, not just contain an EBML header.
    if (bytes.readUInt32BE(0) === 0x1a45dfa3 && bytes.subarray(4, 4096).includes(Buffer.from([0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d]))) return 'webm'
  }
  throw new HTTPException(415, { message: 'Choose a JPEG, PNG, WebP, MP4 or WebM file.' })
}

/** One immutable file per revision. Only a committed stretch.mediaKey makes a file reachable through the API. */
export async function openMediaStore(directory: string) {
  const root = resolve(directory)
  await mkdir(root, { recursive: true })
  await access(root, constants.R_OK | constants.W_OK)
  return {
    async put(bytes: Buffer) {
      if (bytes.length > MAX_CATALOGUE_MEDIA_BYTES) throw new HTTPException(413, { message: 'Media must be 25 MiB or smaller.' })
      const key = `${crypto.randomUUID()}.${extension(bytes)}`
      try {
        await writeFile(join(root, key), bytes, { flag: 'wx', mode: 0o600 })
      } catch (error) {
        await unlink(join(root, key)).catch(() => {})
        throw error
      }
      return key
    },
    async remove(key: string) {
      if (!validKey(key)) return
      await unlink(join(root, key)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error
      })
    },
    async response(key: string, method: string, range?: string) {
      if (!validKey(key)) throw new HTTPException(404)
      const file = await open(join(root, key), 'r').catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') throw new HTTPException(404, { message: 'Media file not found' })
        throw error
      })
      try {
        const { size } = await file.stat()
        const headers = new Headers({
          'Content-Type': CATALOGUE_MEDIA_TYPES[key.split('.').at(-1) as Extension],
          'Content-Disposition': 'inline',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; sandbox",
          'Cross-Origin-Resource-Policy': 'same-origin',
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'no-store',
        })
        let start = 0
        let end = size - 1
        if (range) {
          const parts = /^bytes=(\d*)-(\d*)$/.exec(range)
          if (parts && (parts[1] || parts[2])) {
            start = parts[1] ? Number(parts[1]) : Math.max(0, size - Number(parts[2]))
            end = parts[1] && parts[2] ? Math.min(Number(parts[2]), size - 1) : size - 1
          }
          if (!parts || (!parts[1] && !parts[2]) || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= size || end < start || (!parts[1] && Number(parts[2]) === 0)) {
            headers.set('Content-Range', `bytes */${size}`)
            await file.close()
            return new Response(null, { status: 416, headers })
          }
          headers.set('Content-Range', `bytes ${start}-${end}/${size}`)
        }
        headers.set('Content-Length', String(end - start + 1))
        if (method === 'HEAD') {
          await file.close()
          return new Response(null, { status: range ? 206 : 200, headers })
        }
        const stream = file.createReadStream({ start, end, autoClose: true })
        return new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>, { status: range ? 206 : 200, headers })
      } catch (error) {
        await file.close()
        throw error
      }
    },
  }
}

export type MediaStore = Awaited<ReturnType<typeof openMediaStore>>

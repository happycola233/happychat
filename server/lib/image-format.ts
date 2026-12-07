export const RASTER_IMAGE_FORMATS = {
  png: { mime: 'image/png', extension: '.png' },
  jpeg: { mime: 'image/jpeg', extension: '.jpg' },
  gif: { mime: 'image/gif', extension: '.gif' },
  webp: { mime: 'image/webp', extension: '.webp' },
} as const

const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex')

/** 根据文件签名识别聊天支持的位图格式。 */
export function detectRasterImageFormat(buffer: Buffer) {
  if (buffer.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
    return RASTER_IMAGE_FORMATS.png
  }
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return RASTER_IMAGE_FORMATS.jpeg
  }
  const gifSignature = buffer.toString('latin1', 0, 6)
  if (gifSignature === 'GIF87a' || gifSignature === 'GIF89a') return RASTER_IMAGE_FORMATS.gif
  if (buffer.toString('latin1', 0, 4) === 'RIFF' && buffer.toString('latin1', 8, 14) === 'WEBPVP') {
    return RASTER_IMAGE_FORMATS.webp
  }
  return null
}

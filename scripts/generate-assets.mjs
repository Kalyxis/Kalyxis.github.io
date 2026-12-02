import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'

const root = fileURLToPath(new URL('..', import.meta.url))
const SOURCE = `${root}public/app-icon-source.jpg`
const BG = '#08090c'

// Crops from app-icon-source.jpg (tile is 100..1154 px, corners are rounded).
const FULL = { left: 160, top: 160, width: 934, height: 934 } // square, corners safely inside the tile
const TILE = { left: 100, top: 100, width: 1054, height: 1054 } // whole tile, gets rounded corners

const full = (size, file) => sharp(SOURCE).extract(FULL).resize(size, size).png({ compressionLevel: 9 }).toFile(`${root}public/${file}`)
const tileBuffer = async (size) => sharp(SOURCE)
  .extract(TILE)
  .resize(size, size)
  .ensureAlpha()
  .composite([{ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}"><rect width="${size}" height="${size}" rx="${Math.round(size * 0.225)}" fill="#fff"/></svg>`), blend: 'dest-in' }])
  .png({ compressionLevel: 9 })
  .toBuffer()
const tile = async (size, file) => writeFile(`${root}public/${file}`, await tileBuffer(size))

await mkdir(`${root}public/splash`, { recursive: true })
await tile(384, 'logo.png')
await tile(64, 'favicon.png')
await tile(192, 'icon-192.png')
await tile(512, 'icon-512.png')
await full(512, 'icon-maskable-512.png')
await full(180, 'apple-touch-icon.png')

// [css width, css height, pixel ratio]
const devices = [
  [440, 956, 3], [402, 874, 3], [430, 932, 3], [393, 852, 3], [428, 926, 3], [390, 844, 3],
  [375, 812, 3], [414, 896, 3], [414, 896, 2], [414, 736, 3], [375, 667, 2],
  [820, 1180, 2], [1024, 1366, 2], [834, 1194, 2], [810, 1080, 2],
]
const links = []
for (const [w, h, r] of devices) {
  const pw = w * r
  const ph = h * r
  const file = `splash/${pw}x${ph}.png`
  await sharp({ create: { width: pw, height: ph, channels: 3, background: BG } })
    .composite([{ input: await tileBuffer(Math.round(Math.min(pw, ph) * 0.3)), gravity: 'center' }])
    .png({ compressionLevel: 9 })
    .toFile(`${root}public/${file}`)
  links.push(`    <link rel="apple-touch-startup-image" media="(device-width: ${w}px) and (device-height: ${h}px) and (-webkit-device-pixel-ratio: ${r}) and (orientation: portrait)" href="${file}" />`)
}

const htmlPath = `${root}index.html`
const html = await readFile(htmlPath, 'utf8')
const next = html.replace(/(<!-- splash:start -->)[\s\S]*?(<!-- splash:end -->)/, `$1\n${links.join('\n')}\n    $2`)
await writeFile(htmlPath, next)
console.log(`Generated image icons and ${devices.length} splash screens.`)


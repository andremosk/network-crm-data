// Run with sharp installed, or set NODE_PATH to the bundled workspace modules.
const fs = require('node:fs');
const path = require('node:path');
const sharp = require('sharp');
const root = path.resolve(__dirname, '..');

async function main() {
  const source = fs.readFileSync(path.join(root, 'icons/connected-n.svg'), 'utf8');
  // iOS supplies its own corner mask; touch icons must have opaque square edges.
  const square = source.replace(' rx="52"', '');
  for (const [name, size, artwork] of [
    ['icons/favicon-16.png', 16, source], ['icons/favicon-32.png', 32, source],
    ['apple-touch-icon.png', 180, square],
    ['icons/app-192.png', 192, square], ['icons/app-512.png', 512, square]
  ]) {
    await sharp(Buffer.from(artwork), {density: 384}).resize(size, size).png().toFile(path.join(root, name));
  }
  const frames = [16, 32].map(size => fs.readFileSync(path.join(root, `icons/favicon-${size}.png`)));
  const header = Buffer.alloc(6 + 16 * frames.length);
  header.writeUInt16LE(1, 2); header.writeUInt16LE(frames.length, 4);
  let offset = header.length;
  frames.forEach((frame, i) => {
    const at = 6 + 16 * i, size = [16,32][i];
    header[at] = size; header[at+1] = size;
    header.writeUInt16LE(1, at+4); header.writeUInt16LE(32, at+6);
    header.writeUInt32LE(frame.length, at+8); header.writeUInt32LE(offset, at+12);
    offset += frame.length;
  });
  fs.writeFileSync(path.join(root, 'favicon.ico'), Buffer.concat([header, ...frames]));
  console.log('Built Connected N browser, iPhone, and app icons.');
}
main().catch(error => {console.error(error.message); process.exitCode = 1;});

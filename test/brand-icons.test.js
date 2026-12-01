const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

test('all CRM entry points declare the same browser and iPhone identity', () => {
  for (const file of ['index.html','index2.html','demo/index.html']) {
    const html = fs.readFileSync(file,'utf8');
    assert.match(html, /rel="icon" href="\/icons\/connected-n.svg"/);
    assert.match(html, /rel="apple-touch-icon" href="\/apple-touch-icon.png\?v=connected-n"/);
    assert.match(html, /class="brand-icon" src="\/icons\/connected-n.svg"/);
  }
  assert.doesNotMatch(fs.readFileSync('demo/index.html','utf8'), /rel="manifest"/);
});

test('generated PNGs have correct dimensions and ICO contains both tiny sizes', () => {
  for (const [file,size] of [['apple-touch-icon.png',180],['icons/app-192.png',192],['icons/app-512.png',512],['icons/favicon-16.png',16],['icons/favicon-32.png',32]]) {
    const png = fs.readFileSync(file);
    assert.equal(png.subarray(1,4).toString(),'PNG');
    assert.equal(png.readUInt32BE(16),size);assert.equal(png.readUInt32BE(20),size);
  }
  const ico = fs.readFileSync('favicon.ico');
  assert.equal(ico.readUInt16LE(2),1);assert.equal(ico.readUInt16LE(4),2);
  assert.equal(ico[6],16);assert.equal(ico[22],32);
});

test('manifest installs the real CRM and the source mark contains a complete four-node N', () => {
  const manifest = JSON.parse(fs.readFileSync('site.webmanifest','utf8'));
  assert.equal(manifest.start_url,'/');assert.equal(manifest.name,'Network.crm');
  assert.deepEqual(manifest.icons.map(i=>i.sizes),['192x192','512x512']);
  for(const icon of manifest.icons)assert.ok(fs.existsSync('.'+icon.src));
  const svg=fs.readFileSync('icons/connected-n.svg','utf8');
  assert.equal((svg.match(/<circle /g)||[]).length,4);
  assert.match(svg,/M76 192V64L180 192V64/);
});

// Regenerates docs/examples/qqq-rewrap.gif: the visual test "qqq re-wraps a long statement" saves a
// PNG per step (RECORD_QQQ_DIR), then the frames are assembled here. Needs `npm run build` first.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import gifenc from 'gifenc';
import { PNG } from 'pngjs';

const { GIFEncoder, applyPalette, quantize } = gifenc;

const dir = mkdtempSync(join(tmpdir(), 'qqq-frames-'));
const r = spawnSync(
  'npx',
  [
    'playwright',
    'test',
    '-c',
    'packages/web/visual/playwright.config.ts',
    '-g',
    'qqq',
    '--project=desktop',
  ],
  { stdio: 'inherit', env: { ...process.env, RECORD_QQQ_DIR: dir } },
);
if (r.status !== 0) process.exit(r.status ?? 1);

const frames = [
  ['1-before', 2000],
  ['2-qq', 900],
  ['3-after', 3000],
];
const gif = GIFEncoder();
for (const [name, delay] of frames) {
  const { data, width, height } = PNG.sync.read(readFileSync(join(dir, `${name}.png`)));
  const palette = quantize(data, 64);
  gif.writeFrame(applyPalette(data, palette), width, height, { palette, delay, repeat: 0 });
}
gif.finish();
mkdirSync('docs/examples', { recursive: true });
writeFileSync('docs/examples/qqq-rewrap.gif', gif.bytes());
rmSync(dir, { recursive: true });

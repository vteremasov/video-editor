import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { indexMp4File } from '../src/shared/mp4-index';
for (const name of ['test-quicktime.mov', 'test-rotated.mov', 'test-bframes.mov', 'test-gap.mov']) {
  const file = new File([await readFile(`public/media/${name}`)], name);
  const { info, parsed } = await indexMp4File(file);
  const video = info.tracks.find(t => t.kind === 'video')!;
  const gap = name.includes('gap') ? .25 : 0;
  assert.ok(Math.abs(video.durationSec - (1 + gap)) < .05);
  assert.ok(Math.abs((video.presentationStartSec ?? 0) - gap) < .001);
  if (name.includes('rotated')) assert.equal(Math.abs(video.rotationDeg!), 90);
  const samples = parsed.find(t => t.kind === 'video')!.index;
  assert.ok(Math.abs(Math.min(...samples.ptsSec) - gap) < .001, `${name}: edit list normalizes first presentation timestamp`);
  if (name.includes('bframes')) assert.ok(samples.dtsSec[0] < 0, 'decoder preroll is retained');
  console.log(name, 'duration:', video.durationSec, 'rotation:', video.rotationDeg, 'first PTS:', Math.min(...samples.ptsSec));
}

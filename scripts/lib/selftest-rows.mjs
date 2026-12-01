// The self-test of a build: `sample` rows drawn at random from the published base are described AGAIN from their pictures (the cache, or fetched again) and must be what the base holds,
// within SAME_PICTURE_GAP. It catches a base whose ids and vectors got out of step (a shuffled row, a shard written from the wrong slice) and a decoder that changed a lot under the job. A
// picture that Scryfall has scanned again since the row was made may differ: the build tolerates 2 % of the sample.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseIndex } from "./plugin.bundle.mjs";
import { gunzip, rowOf, rowsOfRaw } from "./rows.mjs";
import { pictureFile } from "./pictures.mjs";
import { existsSync } from "node:fs";

/**
 * How far a row may be from what its picture gives today, as the mean difference of its values in 4-bit steps. It cannot be zero: the rows published before 2026-11-30 were made from the JPEG
 * "small" picture, which Scryfall removes after 2027-01-01, and the same card's WebP "thumb" gives about one value in ten that is one step away. Measured that day on 1 053 cards, against the
 * published base: the same card is 0.194 away at most (median 0.094; from "small" itself, 0 for all of them); a wrong row drawn at random is 0.959 away at least, and the closest wrong row of
 * the WHOLE base, looked for with 300 of those pictures, 0.396 (5 % of them have one under 0.875).
 */
export const SAME_PICTURE_GAP = 0.3;
const NAMES = ["hog", "tinylum", "dct"];

/** The mean difference between the values of two rows, in 4-bit steps. */
export function rowGap(a, b) {
	let sum = 0;
	let count = 0;
	for (const n of NAMES) for (let i = 0; i < a.q[n].length; i++, count++) sum += Math.abs(a.q[n][i] - b.q[n][i]);
	return sum / count;
}

/** A small deterministic generator, so a failing sample can be drawn again. */
function lcg(seed) {
	let s = seed >>> 0;
	return () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32;
}

export async function selfTest({ out, cache, pictures, sample, describePictures, m, fetchPictures, log }) {
	const index = parseIndex(JSON.parse(readFileSync(join(out, "index.json"), "utf8")));
	const rows = index.shards.flatMap((s) => rowsOfRaw(gunzip(readFileSync(join(out, s.file))), s.rows));
	const byId = new Map(pictures.map((p) => [p.illustration, p]));
	const rnd = lcg(Number(index.date.replace(/-/g, "")));
	const chosen = [];
	for (let tries = 0; chosen.length < Math.min(sample, rows.length) && tries < sample * 20; tries++) {
		const r = rows[Math.floor(rnd() * rows.length)];
		if (byId.has(r.id) && !chosen.some((c) => c.id === r.id)) chosen.push(r);
	}
	const need = chosen.map((r) => byId.get(r.id)).filter((p) => !existsSync(pictureFile(cache, p.illustration)));
	const got = need.length ? await fetchPictures(need, cache, { log: () => {} }) : { failed: [] };
	const list = chosen.map((r) => byId.get(r.id)).filter((p) => !got.failed.includes(p.illustration));
	const { described } = describePictures(list);
	let same = 0;
	let different = 0;
	let exact = 0;
	let widest = 0; // the farthest row that still passed: a drift that grows shows here before it fails
	for (const r of chosen) {
		const d = described.get(r.id);
		if (!d) continue;
		const gap = rowGap(rowOf(r.id, d, m), r);
		if (gap <= SAME_PICTURE_GAP) {
			same++;
			if (gap === 0) exact++;
			widest = Math.max(widest, gap);
		} else different++;
	}
	return { checked: same + different, same, exact, widest, different, refetched: need.length - got.failed.length };
}

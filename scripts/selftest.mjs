// Tests of the fingerprint data job's own code, with synthetic data (no network, no picture): node tools/fingerprint-data/selftest.mjs
// Every gate is shown able to FAIL (a base broken on purpose must be refused), and the formats are checked against the plugin's own reader.
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { listPictures } from "./lib/bulk.mjs";
import { fetchPictures, pictureFile } from "./lib/pictures.mjs";
import { SAME_PICTURE_GAP, selfTest } from "./lib/selftest-rows.mjs";
import { runGates } from "./lib/gates.mjs";
import { FIXED_M, baseChanged, buildShards, indexOf, packShardRaw, quantize, rowOf, rowsOfRaw } from "./lib/rows.mjs";
import { readMovedFile } from "./lib/moved.mjs";
import { readState } from "./lib/state.mjs";
import { DESCRIPTORS, DESCRIPTOR_DIMS, indexMoved, parseIndex, parseMovedAddress } from "./lib/plugin.bundle.mjs";

let passed = 0;
const failures = [];
async function test(name, fn) {
	try {
		await fn();
		passed++;
		console.log("ok   ", name);
	} catch (e) {
		failures.push(name);
		console.log("FAIL ", name, "\n     ", String(e?.stack ?? e).split("\n").slice(0, 3).join("\n      "));
	}
}
const throwsWith = async (fn, re) => { let err; try { await fn(); } catch (e) { err = e; } assert.ok(err, "should have been refused"); assert.match(String(err.message), re); };

let seed = 12345;
const rnd = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
const uuid = (i) => { const h = (i + 1).toString(16).padStart(12, "0"); return `00000000-0000-4000-8000-${h}`; };
const randomRow = (i) => { const d = {}; for (const n of DESCRIPTORS) { d[n] = new Float32Array(DESCRIPTOR_DIMS[n]); for (let k = 0; k < d[n].length; k++) d[n][k] = (rnd() - 0.5) * 2 * FIXED_M[n] * 0.6; } return rowOf(uuid(i), d, FIXED_M); };
const rows = Array.from({ length: 50 }, (_, i) => randomRow(i));
const small = { minRows: 10, bands: { hog: [0, 15], tinylum: [0, 15], dct: [0, 15] } };
function writeBase(dir, rowList, perShard = 20, m = FIXED_M, previous = []) {
	mkdirSync(dir, { recursive: true });
	const shards = buildShards(rowList, perShard, previous);
	for (const s of shards) writeFileSync(join(dir, s.file), s.gz);
	writeFileSync(join(dir, "index.json"), JSON.stringify(indexOf(shards, m, "2026-11-11")));
	return shards;
}
const tmp = mkdtempSync(join(tmpdir(), "fpselftest-"));
let n = 0;
const fresh = () => join(tmp, "b" + n++);

await test("quantisation: clipped to 0..15, symmetric about the middle", () => {
	assert.equal(quantize(-10, 1), 0);
	assert.equal(quantize(10, 1), 15);
	assert.equal(quantize(0, 1), 8); // 7.5 rounds up
	assert.equal(quantize(1, 1), 15);
	assert.equal(quantize(-1, 1), 0);
});
await test("a shard packed here is read back by the PLUGIN's reader, nibble for nibble (low nibble first)", () => {
	const raw = packShardRaw(rows.slice(0, 7)); // 7 rows: an odd number of nibbles, so the padding is exercised
	const back = rowsOfRaw(raw, 7);
	back.forEach((r, i) => { assert.equal(r.id, rows[i].id); for (const d of DESCRIPTORS) assert.deepEqual([...r.q[d]], [...rows[i].q[d]]); });
});
await test("an index written here is accepted by the plugin's parser, and refused when it is not what the plugin reads", () => {
	const dir = fresh();
	writeBase(dir, rows);
	const idx = JSON.parse(readFileSync(join(dir, "index.json"), "utf8"));
	assert.ok(parseIndex(idx));
	assert.equal(parseIndex({ ...idx, n: idx.n + 1 }), null);
	assert.equal(parseIndex({ ...idx, shards: [{ ...idx.shards[0], file: "../x" }] }), null);
});
await test("moved: an index can carry the address devices are sent to; the plugin's parser still reads it and sees the address, and without one the field is absent", () => {
	const dir = fresh();
	const shards = writeBase(dir, rows);
	const plain = indexOf(shards, FIXED_M, "2026-11-11");
	assert.ok(!("moved" in plain));
	assert.equal(indexMoved(plain), null);
	const pointing = indexOf(shards, FIXED_M, "2026-11-11", "https://files.example.org/fp");
	assert.equal(pointing.moved, "https://files.example.org/fp");
	assert.ok(parseIndex(JSON.parse(JSON.stringify(pointing))), "an index with the field is still an index the plugin reads");
	assert.equal(indexMoved(JSON.parse(JSON.stringify(pointing))), "https://files.example.org/fp");
});
await test("moved-to.txt: no file, or nothing but comments, means not moved; one address is read the way the plugin compares it; anything the plugin would not follow STOPS the job", async () => {
	const dir = fresh();
	mkdirSync(dir, { recursive: true });
	const file = (text) => { const f = join(dir, `m${n++}.txt`); writeFileSync(f, text); return f; };
	assert.equal(readMovedFile(undefined), null);
	assert.equal(readMovedFile(join(dir, "absent.txt")), null);
	assert.equal(readMovedFile(file("")), null);
	assert.equal(readMovedFile(file("# nothing here\n\n  # still nothing\n")), null);
	assert.equal(readMovedFile(file("# the new place\nhttps://new.example.org/fp/\n")), "https://new.example.org/fp");
	assert.equal(readMovedFile(file("https://NEW.example.org/a/./b//\r\n")), "https://new.example.org/a/b");
	for (const bad of ["http://new.example.org/fp", "https://1.2.3.4/fp", ["https://user:pw", "new.example.org/fp"].join("@"), "https://new.example.org/fp?x=1", "https://new.example.org/fp#x", "https://localhost/fp", "new.example.org/fp", "https://a.example.org/x\nhttps://b.example.org/y"]) {
		await throwsWith(async () => readMovedFile(file(bad)), /one address only|is not an address the plugin follows/);
	}
	assert.equal(parseMovedAddress("https://new.example.org/fp"), "https://new.example.org/fp");
});
await test("gate: a moved address the plugin follows, in the form it compares, passes; one it would ignore or read differently is refused", async () => {
	const withMoved = (value) => { const dir = fresh(); writeBase(dir, rows); const idx = JSON.parse(readFileSync(join(dir, "index.json"), "utf8")); idx.moved = value; writeFileSync(join(dir, "index.json"), JSON.stringify(idx)); return dir; };
	assert.equal(runGates({ dir: withMoved("https://new.example.org/fp"), ...small }).rowsSeen, 50);
	for (const bad of ["https://new.example.org/fp/", "http://new.example.org/fp", "https://1.2.3.4/fp", 7, ""]) await throwsWith(async () => runGates({ dir: withMoved(bad), ...small }), /moved address is not one the plugin follows/);
});
await test("a run publishes when the moved address changes, appears or goes away, and not when it stays the same", () => {
	const shards = buildShards(rows, 20);
	const index = indexOf(shards, FIXED_M, "2026-11-11");
	const same = shards.map((s) => ({ ...s, reused: true }));
	const state = (moved) => ({ index, moved });
	const run = (extra) => baseChanged({ state: state(null), newRows: 0, shards: same, index, moved: null, ...extra });
	assert.equal(run({}), false);
	assert.equal(run({ moved: "https://new.example.org/fp" }), true);
	assert.equal(baseChanged({ state: state("https://new.example.org/fp"), newRows: 0, shards: same, index, moved: "https://new.example.org/fp" }), false);
	assert.equal(baseChanged({ state: state("https://new.example.org/fp"), newRows: 0, shards: same, index, moved: null }), true);
	assert.equal(baseChanged({ state: state("https://a.example.org/fp"), newRows: 0, shards: same, index, moved: "https://b.example.org/fp" }), true);
	assert.equal(run({ newRows: 1 }), true);
	assert.equal(run({ state: null }), true);
});
await test("a shard whose content did not change keeps the previous file BYTES; one that changed does not", () => {
	const first = buildShards(rows, 20);
	const prev = first.map((s) => ({ file: s.file, raw: s.raw, gz: Buffer.from(gzipSync(s.raw, { level: 1 })) })); // a different compressor: same content, other bytes
	const again = buildShards(rows, 20, prev);
	again.forEach((s, i) => { assert.ok(s.reused); assert.ok(s.gz === prev[i].gz); });
	const changed = buildShards([...rows.slice(0, 49), randomRow(999)], 20, prev);
	assert.ok(changed[0].reused && changed[1].reused && !changed[2].reused);
});
await test("gates: a sound base passes", () => {
	const dir = fresh();
	writeBase(dir, rows);
	assert.equal(runGates({ dir, ...small }).rowsSeen, 50);
});
await test("gate: a flipped byte in a shard is refused (hash)", async () => {
	const dir = fresh();
	writeBase(dir, rows);
	const gz = readFileSync(join(dir, "s1.bin.gz"));
	gz[gz.length >> 1] ^= 0xff;
	writeFileSync(join(dir, "s1.bin.gz"), gz);
	await throwsWith(() => runGates({ dir, ...small }), /hash/);
});
await test("gate: an id twice is refused", async () => {
	const dir = fresh();
	writeBase(dir, [...rows.slice(0, 30), { ...rows[3] }, ...rows.slice(31)]);
	await throwsWith(() => runGates({ dir, ...small }), /twice/);
});
await test("gate: a base that shrank is refused", async () => {
	const dir = fresh();
	writeBase(dir, rows.slice(0, 40));
	const previousIndex = parseIndex(JSON.parse(readFileSync(join(dir, "index.json"), "utf8")));
	const dir2 = fresh();
	writeBase(dir2, rows.slice(0, 35));
	await throwsWith(() => runGates({ dir: dir2, previousIndex, ...small }), /shrank/);
});
await test("gate: changed quantisation ranges are refused", async () => {
	const dir = fresh();
	writeBase(dir, rows);
	const previousIndex = { ...parseIndex(JSON.parse(readFileSync(join(dir, "index.json"), "utf8"))) };
	previousIndex.m = { ...previousIndex.m, hog: previousIndex.m.hog * 2 };
	await throwsWith(() => runGates({ dir, previousIndex, ...small }), /ranges changed/);
});
await test("gate: too many pictures that could not be had is refused", async () => {
	const dir = fresh();
	writeBase(dir, rows);
	await throwsWith(() => runGates({ dir, failedPictures: 5, newRows: 50, ...small }), /could not be had/);
	runGates({ dir, failedPictures: 0, newRows: 50, ...small });
});
await test("gate: fewer rows than the floor is refused", async () => {
	const dir = fresh();
	writeBase(dir, rows.slice(0, 8));
	await throwsWith(() => runGates({ dir, minRows: 10, bands: small.bands }), /floor/);
});
await test("gate: an index that counts another number of rows than its shards is refused", async () => {
	const dir = fresh();
	writeBase(dir, rows);
	const idx = JSON.parse(readFileSync(join(dir, "index.json"), "utf8"));
	idx.n += 1;
	writeFileSync(join(dir, "index.json"), JSON.stringify(idx));
	await throwsWith(() => runGates({ dir, ...small }), /not an index/);
});
await test("gate: values that are not spread like the first base's are refused (a decoder that went wrong)", async () => {
	const dir = fresh();
	const grey = rows.map((r, i) => ({ id: r.id, q: Object.fromEntries(DESCRIPTORS.map((d) => [d, r.q[d].map(() => 15)])) }));
	writeBase(dir, grey);
	await throwsWith(() => runGates({ dir, minRows: 10, bands: { hog: [9.5, 10.7], tinylum: [7, 8], dct: [7, 8] } }), /not spread|flat/);
});
await test("gate: pictures that did not decode (flat vectors) are refused", async () => {
	const dir = fresh();
	const flat = rows.map((r, i) => (i < 5 ? { id: r.id, q: Object.fromEntries(DESCRIPTORS.map((d) => [d, r.q[d].map(() => 8)])) } : r));
	writeBase(dir, flat);
	await throwsWith(() => runGates({ dir, ...small }), /flat/);
});
await test("state: a previous base is read back; a missing index is null; a tampered shard stops the job", async () => {
	const dir = fresh();
	writeBase(dir, rows);
	const st = await readState({ dir });
	assert.equal(st.rows.length, 50);
	assert.equal(st.previous.length, 3);
	assert.equal(await readState({ dir: join(tmp, "nothing-here") }), null);
	const gz = readFileSync(join(dir, "s0.bin.gz"));
	gz[10] ^= 1;
	writeFileSync(join(dir, "s0.bin.gz"), gz);
	await throwsWith(() => readState({ dir }), /does not match its hash/);
});
await test("state: the address the previous index pointed to is read back (null when it had none)", async () => {
	const dir = fresh();
	const shards = writeBase(dir, rows);
	assert.equal((await readState({ dir })).moved, null);
	writeFileSync(join(dir, "index.json"), JSON.stringify(indexOf(shards, FIXED_M, "2026-11-11", "https://new.example.org/fp")));
	assert.equal((await readState({ dir })).moved, "https://new.example.org/fp");
});
await test("state from the site: a download that fails once is tried again; one that keeps failing STOPS the job; an http address is refused", async () => {
	const dir = fresh();
	writeBase(dir, rows);
	const calls = {};
	const site = (failFirst, failAlways) => async (url) => {
		const name = url.split("/").pop();
		calls[name] = (calls[name] ?? 0) + 1;
		if (failAlways && name === "s1.bin.gz") return { ok: false, status: 503 };
		if (failFirst && name === "s1.bin.gz" && calls[name] === 1) return { ok: false, status: 502 };
		return { ok: true, arrayBuffer: async () => { const b = readFileSync(join(dir, name)); return b.buffer.slice(b.byteOffset, b.byteOffset + b.length); } };
	};
	const st = await readState({ url: "https://example.test/fp/", fetchImpl: site(true, false), pauseMs: 1 });
	assert.equal(st.rows.length, 50);
	assert.equal(calls["s1.bin.gz"], 2);
	await throwsWith(() => readState({ url: "https://example.test/fp", fetchImpl: site(false, true), pauseMs: 1 }), /503/);
	await throwsWith(() => readState({ url: "http://example.test/fp", fetchImpl: site(false, false), pauseMs: 1 }), /https/);
});
await test("bulk list: paper only, standard layouts and tokens, one picture per face, repeats and bad entries left out", async () => {
	const pic = (p) => `https://cards.scryfall.io/thumb/front/a/b/${p}.webp?1700000000`;
	const cards = [
		{ id: "c1", layout: "normal", games: ["paper", "mtgo"], illustration_id: uuid(1), image_uris: { thumb: pic("one") } },
		{ id: "c2", layout: "normal", games: ["mtgo"], illustration_id: uuid(2), image_uris: { thumb: pic("two") } }, // not paper
		{ id: "c3", layout: "emblem", games: ["paper"], illustration_id: uuid(3), image_uris: { thumb: pic("three") } }, // an emblem: not a card you hold
		{ id: "c9", layout: "token", games: ["paper"], illustration_id: uuid(9), image_uris: { thumb: pic("nine") } }, // a token: a card you hold, its picture is described
		{ id: "c10", layout: "double_faced_token", games: ["paper"], card_faces: [{ illustration_id: uuid(10), image_uris: { thumb: pic("ten-a") } }, { illustration_id: uuid(11), image_uris: { thumb: pic("ten-b") } }] }, // a two-sided token: one picture per face
		{ id: "c4", layout: "transform", games: ["paper"], card_faces: [{ illustration_id: uuid(4), image_uris: { thumb: pic("four-a") } }, { illustration_id: uuid(5), image_uris: { thumb: pic("four-b") } }] },
		{ id: "c5", layout: "normal", games: ["paper"], illustration_id: uuid(1), image_uris: { thumb: pic("again") } }, // the same illustration again
		{ id: "c6", layout: "normal", games: ["paper"], image_uris: { thumb: pic("six") } }, // no illustration id
		{ id: "c7", layout: "normal", games: ["paper"], illustration_id: uuid(7), image_uris: { thumb: "http://evil.example/x.jpg" } }, // not the CDN
		{ id: "c8", layout: "normal", games: ["paper"], illustration_id: "not-a-uuid", image_uris: { thumb: pic("eight") } },
		{ id: "c11", layout: "normal", games: ["paper"], illustration_id: uuid(12), image_uris: { small: "https://cards.scryfall.io/small/front/a/b/eleven.jpg?1" } }, // only the former JPEG: no picture for the job
	];
	const file = join(tmp, "bulk.jsonl.gz");
	writeFileSync(file, gzipSync(cards.map((c) => JSON.stringify(c)).join("\n") + "\n"));
	const { pictures, stats } = await listPictures(file);
	assert.deepEqual(pictures.map((p) => p.illustration), [uuid(1), uuid(9), uuid(10), uuid(11), uuid(4), uuid(5)]);
	assert.equal(stats.notPaper, 1);
	assert.equal(stats.excludedLayout, 1);
	assert.equal(stats.repeated, 1);
	assert.equal(stats.badPicture, 1);
	assert.equal(stats.noIllustration, 2);
	assert.equal(stats.noPicture, 1);
});

await test("pictures: a WebP is kept, anything else (a JPEG included) is a picture that could not be had", async () => {
	const webp = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP"), Buffer.alloc(600, 1)]);
	const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(600, 1)]);
	const answer = (bytes) => ({ ok: true, status: 200, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length) });
	const dir = join(tmp, "pics");
	const todo = [{ illustration: uuid(1), uri: "webp" }, { illustration: uuid(2), uri: "jpeg" }];
	const got = await fetchPictures(todo, dir, { fetchImpl: async (uri) => answer(uri === "webp" ? webp : jpeg), concurrency: 1, log: () => {} });
	assert.equal(got.fetched, 1);
	assert.deepEqual(got.failed, [uuid(2)]);
	assert.deepEqual(readFileSync(pictureFile(dir, uuid(1))), webp);
});

await test("self-test of the rows: the same pictures in another format pass, rows out of step are found", async () => {
	const dir = join(tmp, "rows-selftest");
	const cache = join(tmp, "rows-cache");
	mkdirSync(cache, { recursive: true });
	const ids = Array.from({ length: 50 }, (_, i) => uuid(i));
	const described = ids.map(() => { const d = {}; for (const n of DESCRIPTORS) { d[n] = new Float32Array(DESCRIPTOR_DIMS[n]); for (let k = 0; k < d[n].length; k++) d[n][k] = (rnd() - 0.5) * 2 * FIXED_M[n] * 0.6; } return d; });
	writeBase(dir, ids.map((id, i) => rowOf(id, described[i], FIXED_M)));
	for (const id of ids) writeFileSync(pictureFile(cache, id), "x");
	const pictures = ids.map((illustration) => ({ illustration, uri: "unused" }));
	// `move` changes one value in `every` by one 4-bit step, as another format of the same picture does (one in ten, measured)
	const move = (d, m, every) => Object.fromEntries(DESCRIPTORS.map((n) => [n, Float32Array.from(d[n], (v, k) => (k % every === 0 ? v + (2 * m[n]) / 15 : v))]));
	const run = (give) => selfTest({ out: dir, cache, pictures, sample: 30, describePictures: (list) => ({ described: new Map(list.map((p) => [p.illustration, give(ids.indexOf(p.illustration))])) }), m: FIXED_M, fetchPictures: null, log: () => {} });
	const exact = await run((i) => described[i]);
	assert.deepEqual([exact.same, exact.exact, exact.different, exact.widest], [30, 30, 0, 0]);
	const otherFormat = await run((i) => move(described[i], FIXED_M, 10));
	assert.equal(otherFormat.different, 0);
	assert.equal(otherFormat.exact, 0);
	assert.ok(otherFormat.widest > 0.05 && otherFormat.widest <= SAME_PICTURE_GAP, String(otherFormat.widest));
	const drifted = await run((i) => move(described[i], FIXED_M, 2)); // half of the values: more than a format does
	assert.equal(drifted.different, 30);
	const outOfStep = await run((i) => described[(i + 1) % ids.length]);
	assert.equal(outOfStep.different, 30);
});

rmSync(tmp, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) process.exit(1);

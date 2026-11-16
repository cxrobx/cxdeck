import { test } from "node:test";
import assert from "node:assert/strict";

import { parseSettings, stepLevel } from "../src/volume.ts";

test("parses a device with a mute control", () => {
	assert.deepEqual(parseSettings("output volume:71, input volume:missing value, alert volume:100, output muted:true"), { level: 71, muted: true });
	assert.deepEqual(parseSettings("output volume:5, input volume:2, alert volume:100, output muted:false"), { level: 5, muted: false });
});

test("a device without a mute control reports muted as null", () => {
	assert.deepEqual(parseSettings("output volume:43, input volume:81, alert volume:100, output muted:missing value"), { level: 43, muted: null });
});

test("no output volume (e.g. a digital-only device) is unreadable", () => {
	assert.equal(parseSettings("output volume:missing value, input volume:81, alert volume:100, output muted:missing value"), null);
});

test("steps clamp to 0-100", () => {
	assert.equal(stepLevel(43, 1, 3), 46);
	assert.equal(stepLevel(43, -2, 3), 37);
	assert.equal(stepLevel(98, 3, 3), 100);
	assert.equal(stepLevel(2, -1, 3), 0);
});

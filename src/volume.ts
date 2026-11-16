/**
 * Output volume through AppleScript's `get/set volume`, which acts on whatever the
 * default output device is at that moment. Nothing is cached between calls, so a
 * device that reconnects over USB or comes back after sleep is picked up for free:
 * that cached device handle is what broke Elgato's Volume Controller for the Babyface.
 *
 * Devices without a mute control (the Babyface Pro reports `output muted:missing
 * value`) get a software mute: remember the level, set 0, restore it on unmute.
 *
 * Pure helpers are exported for tests; this file must not runtime-import a sibling.
 */
import { execFile } from "node:child_process";

export type VolumeState = { level: number; muted: boolean | null };

/** Parses `get volume settings`; `muted` is null when the device has no mute control. */
export function parseSettings(out: string): VolumeState | null {
	const level = /output volume:(\d+)/.exec(out);
	if (!level) return null;
	const m = /output muted:(true|false|missing value)/.exec(out);
	return { level: Number(level[1]), muted: !m || m[1] === "missing value" ? null : m[1] === "true" };
}

/** Next level after `ticks` dial clicks of `step`, clamped to 0–100. */
export function stepLevel(level: number, ticks: number, step: number): number {
	return Math.max(0, Math.min(100, Math.round(level + ticks * step)));
}

function osa(script: string): Promise<string> {
	return new Promise((resolve, reject) =>
		execFile("/usr/bin/osascript", ["-e", script], { timeout: 4000 }, (err, stdout) => (err ? reject(err) : resolve(stdout.trim()))),
	);
}

export async function readVolume(): Promise<VolumeState | null> {
	return parseSettings(await osa("get volume settings"));
}

export async function setLevel(level: number): Promise<void> {
	await osa(`set volume output volume ${Math.round(level)}`);
}

export async function setMuted(muted: boolean): Promise<void> {
	await osa(`set volume output muted ${muted}`);
}

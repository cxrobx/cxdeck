import streamDeck, { action, type DialAction, SingletonAction, type DialDownEvent, type DialRotateEvent, type TouchTapEvent, type WillAppearEvent, type WillDisappearEvent } from "@elgato/streamdeck";
import type { JsonObject } from "@elgato/utils";

import { volumeStripImage } from "../render";
import { readVolume, setLevel, setMuted, stepLevel, type VolumeState } from "../volume";

const STEP = 3;
const POLL_MS = 3000;

/**
 * Stream Deck +: output volume of the current default output (the Babyface Pro).
 * Rotate = ±3 per click, press or tap = mute toggle. Re-reads the device every few
 * seconds, so changes made elsewhere, sleep and USB reconnects all show up.
 */
@action({ UUID: "com.cx.herdr.volume" })
export class VolumeDial extends SingletonAction<JsonObject> {
	#dials = new Map<string, DialAction<JsonObject>>();
	#state: VolumeState | null = null;
	/** Software mute for devices without a mute control: the level to restore. */
	#softMuted: number | null = null;
	#pendingTicks = 0;
	#busy = false;
	#timer: NodeJS.Timeout | undefined;
	#image = new Map<string, string>();

	override onWillAppear(ev: WillAppearEvent<JsonObject>): void {
		if (!ev.action.isDial()) return;
		this.#dials.set(ev.action.id, ev.action);
		this.#timer ??= setInterval(() => void this.#refresh(), POLL_MS);
		void this.#refresh();
	}

	override onWillDisappear(ev: WillDisappearEvent<JsonObject>): void {
		this.#dials.delete(ev.action.id);
		this.#image.delete(ev.action.id);
		if (this.#dials.size === 0 && this.#timer) {
			clearInterval(this.#timer);
			this.#timer = undefined;
		}
	}

	override onDialRotate(ev: DialRotateEvent<JsonObject>): void {
		this.#pendingTicks += ev.payload.ticks;
		void this.#drain();
	}

	override onDialDown(ev: DialDownEvent<JsonObject>): Promise<void> {
		return this.#toggleMute(ev.action);
	}

	override onTouchTap(ev: TouchTapEvent<JsonObject>): Promise<void> {
		return this.#toggleMute(ev.action);
	}

	/** One osascript at a time; ticks that arrive meanwhile are applied together. */
	async #drain(): Promise<void> {
		if (this.#busy) return;
		this.#busy = true;
		try {
			while (this.#pendingTicks !== 0) {
				const ticks = this.#pendingTicks;
				this.#pendingTicks = 0;
				const now = await readVolume();
				if (!now) break;
				// Turning the dial unmutes, starting from the level it was muted at.
				const base = this.#softMuted ?? now.level;
				const level = stepLevel(base, ticks, STEP);
				this.#softMuted = null;
				await setLevel(level);
				if (now.muted) await setMuted(false);
				this.#state = { level, muted: now.muted === null ? null : false };
				await this.#render();
			}
		} catch (e) {
			streamDeck.logger.error(`volume set failed: ${(e as Error).message}`);
			this.#pendingTicks = 0;
		} finally {
			this.#busy = false;
		}
	}

	async #toggleMute(dial: DialAction<JsonObject>): Promise<void> {
		try {
			const now = await readVolume();
			if (!now) return void (await dial.showAlert());
			if (now.muted !== null) {
				await setMuted(!now.muted);
				streamDeck.logger.info(`volume press: ${now.muted ? "unmuted" : "muted"} (device mute)`);
			} else if (this.#softMuted !== null) {
				await setLevel(this.#softMuted);
				streamDeck.logger.info(`volume press: unmuted to ${this.#softMuted} (software mute)`);
				this.#softMuted = null;
			} else {
				this.#softMuted = now.level;
				await setLevel(0);
				streamDeck.logger.info(`volume press: muted from ${now.level} (software mute)`);
			}
			await this.#refresh();
		} catch (e) {
			streamDeck.logger.error(`volume mute failed: ${(e as Error).message}`);
			await dial.showAlert();
		}
	}

	async #refresh(): Promise<void> {
		if (this.#busy) return;
		try {
			this.#state = await readVolume();
		} catch (e) {
			this.#state = null;
			streamDeck.logger.warn(`volume read failed: ${(e as Error).message}`);
		}
		// Someone raised the volume elsewhere while soft-muted: the mute is over.
		if (this.#softMuted !== null && this.#state && this.#state.level > 0) this.#softMuted = null;
		await this.#render();
	}

	async #render(): Promise<void> {
		const s = this.#state;
		const shown = s && { level: this.#softMuted ?? s.level, muted: s.muted === true || this.#softMuted !== null };
		const image = volumeStripImage(shown);
		await Promise.all(
			[...this.#dials].map(async ([id, dial]) => {
				if (this.#image.get(id) === image) return;
				this.#image.set(id, image);
				await dial.setFeedback({ canvas: image });
			}),
		);
	}
}

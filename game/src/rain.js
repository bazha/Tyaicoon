// SPDX-License-Identifier: GPL-3.0-or-later
import {Color} from 'three';

// Stable uniforms shared by all tiles. No per-street animation or weather requests.
export const streetWetness = {value: 0};
export const overcast = {value: 0};

// Updated alongside the sky dome. The fallback covers scenes without a dome.
export const reflectedSky = {value: {
  horizon: new Color(0xb4bdc4), zenith: new Color(0x919da9), glow: new Color(0),
}};

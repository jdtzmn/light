import test from 'node:test';
import { replay } from './replay.mjs';
import { screenScenarios } from '../scenarios/screens.mjs';

// Runs each script under stock Pi, then under light, and requires the same final screen cell for cell.
const seed = process.env.LIGHT_TEST_SEED ?? 'parity-1';
const profiles = (process.env.LIGHT_TEST_PROFILE ?? 'fullscreen,regular').split(',');

for (const profile of profiles) {
  for (const scenario of Object.keys(screenScenarios)) {
    test(`screens/${profile}/${scenario}`, async () => {
      await replay(scenario, 'both', seed, profile);
    });
  }
}

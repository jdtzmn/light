// Test extension: a load that takes a few ms, then fails; Pi reports it and loads the rest.
import { loaded } from './beat.mjs';

loaded('broken');
throw new Error('slow-load broken on purpose');

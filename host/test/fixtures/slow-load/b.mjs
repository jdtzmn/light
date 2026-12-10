// Test extension: a load that takes a few ms (see beat.mjs).
import { loaded } from './beat.mjs';

loaded('b');
export default function slow(_pi) {}

// Test extension: a load that takes a few ms (see beat.mjs).
import { loaded } from './beat.mjs';

loaded('c');
export default function slow(_pi) {}

// Test extension: a load that takes a few ms (see beat.mjs).
import { loaded } from './beat.mjs';

loaded('d');
export default function slow(_pi) {}

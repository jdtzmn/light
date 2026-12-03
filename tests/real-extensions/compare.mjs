// Check by check, the stock run against the light run (run.mjs --target stock / --target light). A check that fails
// under light but passes under stock is a Light difference; one that fails under both is stock Pi's behaviour.
// Usage: node compare.mjs [STOCK_RESULT] [LIGHT_RESULT]
import fs from 'node:fs';

const [
  stockFile = '/tmp/light-real-ext-runs/stock-eager/result.json',
  lightFile = '/tmp/light-real-ext-runs/light-eager/result.json',
] = process.argv.slice(2);
const [stock, light] = [stockFile, lightFile].map(file => JSON.parse(fs.readFileSync(file, 'utf8')));
const outcome = (run, name) => {
  const found = run.checks.find(c => c.name === name);
  return found ? (found.ok ? 'pass' : 'FAIL') : '-';
};
const names = [...new Set([...stock.checks, ...light.checks].map(c => c.name))];
let differences = 0;
for (const name of names) {
  const [s, l] = [outcome(stock, name), outcome(light, name)];
  const differs = l === 'FAIL' && s !== 'FAIL';
  if (differs) differences++;
  console.log(`${differs ? '!!' : '  '} stock ${s.padEnd(4)} light ${l.padEnd(4)} ${name}`);
}
for (const run of [stock, light])
  for (const step of run.steps.filter(s => !s.ok)) console.log(`!! ${run.target} step failed: ${step.name}`);
for (const key of ['injection', 'settleMs', 'titles', 'timings', 'leftovers'])
  console.log(`${key}\n  stock ${JSON.stringify(stock[key])}\n  light ${JSON.stringify(light[key])}`);
console.log(`${differences} check(s) fail under light only`);
process.exit(differences || light.steps.some(s => !s.ok) ? 1 : 0);

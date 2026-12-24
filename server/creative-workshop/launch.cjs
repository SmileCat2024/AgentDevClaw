// Trusted gate: never start the engine before its owner has registered this process.
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const lines = createInterface({ input: process.stdin });
let engine;
lines.on('line', line => {
  if (engine) return void engine.stdin.write(line + '\n');
  const { file, args } = JSON.parse(line);
  engine = spawn(file, args, { windowsHide: true, stdio: ['pipe', 'inherit', 'inherit'] });
  engine.stdin.on('error', () => {});
  engine.once('error', err => console.error(err.message));
  engine.once('close', code => process.exit(code ?? 1));
});
lines.on('close', () => {
  if (engine) engine.stdin.end();
  else process.exit(1);
});
process.stdout.write('ready\n');

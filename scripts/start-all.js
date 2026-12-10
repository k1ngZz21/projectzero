// Starts the three APIs and the web UI as four separate processes.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { ROOT } from '../shared/env.js';

const services = [
  ['api-mysql', 'api-mysql/server.js'],
  ['api-sqlite', 'api-sqlite/server.js'],
  ['api-mongo', 'api-mongo/server.js'],
  ['web', 'web/server.js'],
];
const children = services.map(([name, file]) => {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(ROOT, file)], { cwd: ROOT, stdio: 'inherit' });
  child.on('exit', (code) => console.log(`[${name}] exited with code ${code}`));
  return child;
});
const stop = () => { for (const c of children) c.kill(); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
console.log('LinkUp starting... open http://localhost:5100  (Ctrl+C stops all services)');

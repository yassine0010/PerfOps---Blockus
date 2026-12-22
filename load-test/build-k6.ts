import { execSync } from 'child_process';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const esbuildBin = path.resolve(__dirname, '../client/node_modules/.bin/esbuild');
const outDir = path.resolve(__dirname, 'dist');
const targets = [
  {
    input: path.resolve(__dirname, 'k6/k6-blokus-workload.ts'),
    output: path.resolve(outDir, 'k6-blokus-workload.js'),
  },
  {
    input: path.resolve(__dirname, 'k6/k6-cross-node.ts'),
    output: path.resolve(outDir, 'k6-cross-node.js'),
  },
];

if (!fs.existsSync(outDir)) {
  fs.mkdirSync(outDir, { recursive: true });
}

console.log(`📦 Bundling k6 workload scripts...`);

try {
  for (const target of targets) {
    console.log(`   ${target.input} -> ${target.output}`);
    const cmd = `"${esbuildBin}" "${target.input}" --bundle --format=esm --external:k6 --external:k6/* --outfile="${target.output}"`;
    execSync(cmd, { stdio: 'inherit' });
  }
  console.log(`✅ Build complete! You can now run: k6 run "${targets[0].output}"`);
} catch (err) {
  console.error(`❌ Build failed:`, err);
  process.exit(1);
}

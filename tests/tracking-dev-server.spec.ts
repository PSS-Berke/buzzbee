import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';

/**
 * `npm run dev` leaves nothing behind that would end up in a commit. Next now
 * writes a file of its own into the project when it starts (AGENTS.md, for AI
 * coding tools) unless next.config.ts says not to.
 *
 * Started for real, on a site of one page in a folder of its own, with our own
 * next.config.ts and tsconfig.json. The real folder is in use by the other
 * tests.
 */

const ROOT = path.join(__dirname, '..');

test('starting the site for development adds no file and changes none', async ({ request }, testInfo) => {
  const dir = testInfo.outputPath('dev-site');
  mkdirSync(path.join(dir, 'app'), { recursive: true });
  mkdirSync(path.join(dir, 'public'));
  writeFileSync(path.join(dir, 'app/page.tsx'), 'export default function Page() {\n  return null;\n}\n');
  writeFileSync(path.join(dir, 'public/hello.txt'), 'hello');
  const OURS = ['next.config.ts', 'package.json', 'tsconfig.json'];
  for (const name of OURS) copyFileSync(path.join(ROOT, name), path.join(dir, name));
  symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'));
  // What is there already, and the two things .gitignore keeps out of every commit.
  const known = [...readdirSync(dir), '.next', 'next-env.d.ts'];

  const server = spawn(process.execPath, [path.join(ROOT, 'node_modules/next/dist/bin/next'), 'dev', '-p', '0'], {
    cwd: dir,
    env: { ...process.env, NEXT_TELEMETRY_DISABLED: '1' },
  });
  let said = '';
  server.stdout.on('data', (chunk) => (said += chunk));
  server.stderr.on('data', (chunk) => (said += chunk));
  const ended = new Promise((resolve) => server.on('close', resolve));
  try {
    const address = () => /http:\/\/localhost:\d+/.exec(said)?.[0];
    await expect.poll(address, { timeout: 30_000 }).toBeTruthy();
    // It says it is ready before it writes its files, and answers only after.
    expect(await (await request.get(`${address()}/hello.txt`)).text()).toBe('hello');

    // A new folder counts for the files in it. (On a build machine Next makes an empty one, which no commit takes.)
    const added = readdirSync(dir)
      .filter((name) => !known.includes(name))
      .flatMap((name) => (statSync(path.join(dir, name)).isDirectory() ? readdirSync(path.join(dir, name), { recursive: true, encoding: 'utf8' }) : [name]));
    expect(added).toEqual([]);
    for (const name of OURS) expect(readFileSync(path.join(dir, name), 'utf8'), name).toBe(readFileSync(path.join(ROOT, name), 'utf8'));
  } finally {
    server.kill();
    await ended;
    rmSync(dir, { recursive: true, force: true });
  }
});

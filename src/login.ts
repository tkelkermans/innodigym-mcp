#!/usr/bin/env node
import { createInterface } from 'node:readline/promises';
import { InnodigymError, saveToken, sessionFile } from './auth.js';
import { InnodigymClient } from './client.js';

async function hiddenInput(label: string): Promise<string> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('Use an interactive terminal, or provide credentials through environment variables.');
  process.stdout.write(label);
  const input = process.stdin;
  const priorRaw = Boolean(input.isRaw);
  input.setRawMode(true);
  input.resume();
  input.setEncoding('utf8');
  try {
    return await new Promise<string>((resolve, reject) => {
      let text = '';
      const onData = (chunk: string) => {
        for (const char of chunk) {
          if (char === '\u0003' || char === '\u0004') {
            input.off('data', onData); reject(new Error('Login cancelled.')); return;
          }
          if (char === '\r' || char === '\n') {
            input.off('data', onData); resolve(text); return;
          }
          if (char === '\u007f' || char === '\b') text = text.slice(0, -1);
          else if (char >= ' ') text += char;
        }
      };
      input.on('data', onData);
    });
  } finally {
    input.setRawMode(priorRaw);
    input.pause();
    process.stdout.write('\n');
  }
}

async function main() {
  if (process.argv.includes('--token')) {
    const token = await hiddenInput('Existing Innodigym token (hidden): ');
    const api = new InnodigymClient(async () => token);
    await api.request('app/getInfo');
    await saveToken(sessionFile(), token);
  } else {
    let email = process.env.INNODIGYM_EMAIL;
    if (!email) {
      if (!process.stdin.isTTY) throw new Error('Run npm run login in an interactive terminal.');
      const prompt = createInterface({ input: process.stdin, output: process.stdout });
      try { email = (await prompt.question('Innodigym email: ')).trim(); }
      finally { prompt.close(); }
    }
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('A valid Innodigym email is required.');
    const password = process.env.INNODIGYM_PASSWORD ?? await hiddenInput('Innodigym password (hidden): ');
    if (!password) throw new Error('Password cannot be empty.');
    const api = new InnodigymClient(async () => undefined);
    const token = await api.login(email, password);
    await new InnodigymClient(async () => token).request('app/getInfo');
    await saveToken(sessionFile(), token, email);
  }
  console.error(`Signed in. Session saved locally with permissions 600: ${sessionFile()}`);
  console.error('The password was not saved. You can now start the MCP server.');
}

main().catch(error => {
  console.error(error instanceof InnodigymError ? error.message : 'Login failed or was cancelled. Use an interactive terminal and check the session path and email.');
  process.exitCode = 1;
});

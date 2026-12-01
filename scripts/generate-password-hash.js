#!/usr/bin/env node
// ARS Live - Password Hash Generator
//
// Generates a bcrypt hash for the break-glass admin password and prints
// the exact .env.local line to set.
//
// NOTE: lib/config.ts reads AUTH_PASSWORD (NOT ADMIN_PASSWORD_HASH —
// that was the old, wrong name this script used to print; following it
// made the server refuse to start with "Missing required environment
// variable: AUTH_PASSWORD"). The hash printed below goes in .env.local
// as AUTH_PASSWORD=<hash>. See also .env.example and
// docker-compose.production.yml, which use the same name.

const bcrypt = require('bcryptjs');
const readline = require('readline');

// Read a password without echoing it to the terminal, so it never lands
// in the scrollback / a screen recording / a shared terminal log.
// Uses stdin raw mode on a TTY: every typed char is swallowed, Enter
// submits, Backspace deletes, Ctrl+C aborts. If stdin is not a TTY
// (e.g. piped input) raw mode is unavailable, so we fall back to plain
// readline — in that case the password WILL echo; only use the fallback
// with input redirected from a file you control, never typed live.
function readPasswordSilent(prompt) {
  if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== 'function') {
    console.error(
      'Warning: stdin is not a TTY, password will be visible while typing.'
    );
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    return new Promise((resolve) => {
      rl.question(prompt, (password) => {
        rl.close();
        resolve(password);
      });
    });
  }

  return new Promise((resolve) => {
    process.stdout.write(prompt);
    const stdin = process.stdin;
    stdin.setRawMode(true);
    stdin.resume();
    let password = '';

    const cleanup = () => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener('data', onData);
    };

    const onData = (chunk) => {
      for (const ch of chunk.toString('utf8')) {
        if (ch === '\n' || ch === '\r') {
          cleanup();
          process.stdout.write('\n');
          resolve(password);
          return;
        }
        if (ch === '\u0003') {
          // Ctrl+C
          cleanup();
          process.stdout.write('\n');
          process.exit(130);
        }
        if (ch === '\u007f' || ch === '\b') {
          password = password.slice(0, -1);
          continue;
        }
        password += ch;
      }
    };

    stdin.on('data', onData);
  });
}

async function main() {
  console.log('ARS Live - Password Hash Generator');
  console.log('=================================\n');

  const password = await readPasswordSilent('Enter password to hash: ');

  if (!password) {
    console.error('\nError: Password cannot be empty');
    process.exit(1);
  }

  try {
    const hash = await bcrypt.hash(password, 10);
    console.log('\nGenerated hash:');
    console.log(hash);
    console.log('\nAdd this to your .env.local file:');
    console.log(`AUTH_PASSWORD=${hash}`);
  } catch (error) {
    console.error('\nError generating hash:', error.message);
    process.exit(1);
  }
}

main();

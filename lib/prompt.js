// Minimal interactive prompts: text, hidden (password), yes/no and numbered choices.
// Lines are read through an async iterator so piped input (tests, scripts) is not lost
// while the script is busy between questions.

import { createInterface } from 'node:readline';
import { c } from './util.js';

let rl = null;
let lines = null;

export const canPrompt = () => !!process.stdin.isTTY;

function abort() {
  process.stdout.write('\n');
  console.log(c.yellow('Aborted by user. Nothing else was changed.'));
  process.exit(130);
}

function reader() {
  if (!rl) {
    rl = createInterface({ input: process.stdin, output: process.stdout, terminal: !!process.stdin.isTTY });
    rl.on('SIGINT', abort); // without this, Ctrl+C only pauses readline and the script hangs
    lines = rl[Symbol.asyncIterator]();
  }
  return rl;
}

export function closePrompts() {
  rl?.close();
  rl = null;
  lines = null;
}

const q = (question) => `${c.cyan('?')} ${c.bold(question)}`;
const hint = (text) => (text ? ` ${c.dim(`(${text})`)}` : '');

async function readLine(promptText) {
  const r = reader();
  if (process.stdin.isTTY) {
    r.setPrompt(promptText);
    r.prompt();
  } else {
    process.stdout.write(promptText);
  }
  const { value, done } = await lines.next();
  if (done) throw new Error('Input ended before all questions were answered');
  if (!process.stdin.isTTY) process.stdout.write('\n');
  return value.trim();
}

// def: default value, accepted with Enter. defLabel replaces it on screen (e.g. a URL without its password).
export async function ask(question, { def, defLabel, required = true, validate } = {}) {
  const shown = def ? hint(`Enter = ${defLabel ?? def}`) : '';
  for (;;) {
    const answer = (await readLine(`${q(question)}${shown} ${c.dim('>')} `)) || def || '';
    if (!answer && required) {
      console.log(`  ${c.yellow('An answer is required.')}`);
      continue;
    }
    const problem = answer && validate?.(answer);
    if (problem) {
      console.log(`  ${c.yellow(problem)}`);
      continue;
    }
    return answer;
  }
}

// Password input: nothing is echoed except '*'. Falls back to a normal line when not a terminal.
export async function askHidden(question, { def, defLabel } = {}) {
  const shown = def ? hint(`Enter = ${defLabel ?? 'keep current'}`) : '';
  const text = `${q(question)}${shown} ${c.dim('>')} `;
  for (;;) {
    let answer;
    if (!process.stdin.isTTY) {
      answer = await readLine(text);
    } else {
      closePrompts(); // readline must not consume the raw keystrokes
      answer = await rawHidden(text);
    }
    if (answer) return answer;
    if (def) return def;
    console.log(`  ${c.yellow('A password is required.')}`);
  }
}

function rawHidden(promptText) {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    process.stdout.write(promptText);
    stdin.setRawMode(true);
    stdin.setEncoding('utf8');
    stdin.resume();
    let value = '';
    const finish = () => {
      stdin.off('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stdout.write('\n');
      resolve(value);
    };
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') return finish();
        if (ch === '\u0003') {
          stdin.setRawMode(false);
          abort();
        }
        if (ch === '\b' || ch === '\u007f') {
          if (value) {
            value = value.slice(0, -1);
            process.stdout.write('\b \b');
          }
        } else if (ch >= ' ') {
          value += ch;
          process.stdout.write('*');
        }
      }
    };
    stdin.on('data', onData);
  });
}

export async function confirm(question, def = false) {
  for (;;) {
    const a = (await readLine(`${q(question)} ${c.dim(def ? '[Y/n]' : '[y/N]')} ${c.dim('>')} `)).toLowerCase();
    if (!a) return def;
    if (['y', 'yes'].includes(a)) return true;
    if (['n', 'no'].includes(a)) return false;
    console.log(`  ${c.yellow('Please answer y or n.')}`);
  }
}

// Returns the index of the chosen option.
export async function choose(question, options, def = 1) {
  console.log(q(question));
  options.forEach((o, i) => console.log(`    ${c.cyan(`${i + 1})`)} ${o}${i + 1 === def ? c.dim('  (default)') : ''}`));
  for (;;) {
    const raw = await readLine(`  ${c.dim(`Choose 1-${options.length}`)} ${c.dim('>')} `);
    const n = raw ? Number(raw) : def;
    if (Number.isInteger(n) && n >= 1 && n <= options.length) return n - 1;
    console.log(`  ${c.yellow(`Enter a number from 1 to ${options.length}.`)}`);
  }
}

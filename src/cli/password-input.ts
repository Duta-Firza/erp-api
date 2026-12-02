import type { Readable } from 'node:stream';
import { checkPassword, describePasswordProblem } from '../iam/passwords/password-policy';
import { CliError } from './cli-io';

const MAX_ATTEMPTS = 5;

/**
 * Asks for a new password twice until it passes the policy and both entries match (ORG-01: a weak
 * password is refused and asked again). `prompt` must not echo the input.
 */
export async function askNewPassword(
  prompt: (question: string) => Promise<string>,
  out: (line: string) => void,
): Promise<string> {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const password = await prompt('New password: ');
    const problems = checkPassword(password);
    if (problems.length > 0) {
      for (const problem of problems) {
        out(describePasswordProblem(problem));
      }
      continue;
    }
    if ((await prompt('Repeat the password: ')) !== password) {
      out('The passwords do not match.');
      continue;
    }
    return password;
  }
  throw new CliError(`No valid password after ${MAX_ATTEMPTS} attempts.`);
}

/**
 * `--password-stdin`: the whole of standard input, without the final line break. It must pass the
 * policy, since there is nobody to ask again.
 */
export async function readPasswordFromStream(stream: Readable): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer));
  }
  const password = Buffer.concat(chunks)
    .toString('utf8')
    .replace(/\r?\n$/, '');
  const problems = checkPassword(password);
  if (problems.length > 0) {
    throw new CliError(problems.map(describePasswordProblem).join(' '));
  }
  return password;
}

/** Reads a line from the terminal without echoing it. */
export function promptHidden(question: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    return Promise.reject(
      new CliError('No terminal to ask for a password. Use --password-stdin.', 2),
    );
  }
  return new Promise((resolve, reject) => {
    let value = '';
    const finish = (error?: Error) => {
      stdin.off('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stdout.write('\n');
      if (error) {
        reject(error);
      } else {
        resolve(value);
      }
    };
    const onData = (chunk: string) => {
      for (const character of chunk) {
        if (character === '\r' || character === '\n') {
          finish();
          return;
        }
        if (character === '\u0003') {
          finish(new CliError('Cancelled.'));
          return;
        }
        if (character === '\u007f' || character === '\b') {
          value = value.slice(0, -1);
        } else {
          value += character;
        }
      }
    };
    process.stdout.write(question);
    stdin.setRawMode(true);
    stdin.setEncoding('utf8');
    stdin.resume();
    stdin.on('data', onData);
  });
}

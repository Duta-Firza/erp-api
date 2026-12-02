import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { checkPassword } from '../iam/passwords/password-policy';
import { CliError } from './cli-io';
import { SEED_PASSWORD } from './commands/seed.command';
import { askNewPassword, readPasswordFromStream } from './password-input';

function scripted(answers: string[]) {
  const questions: string[] = [];
  const prompt = async (question: string) => {
    questions.push(question);
    const answer = answers.shift();
    if (answer === undefined) {
      throw new Error('no more answers');
    }
    return answer;
  };
  return { prompt, questions };
}

describe('askNewPassword', () => {
  it('refuses a short or common password and asks again', async () => {
    const lines: string[] = [];
    const { prompt, questions } = scripted([
      'short',
      'password123',
      'Kopi-tubruk-di-Makassar',
      'Kopi-tubruk-di-Makassar',
    ]);
    expect(await askNewPassword(prompt, (line) => lines.push(line))).toBe(
      'Kopi-tubruk-di-Makassar',
    );
    expect(lines).toEqual([
      'The password must have at least 10 characters.',
      'The password is too common. Choose another one.',
    ]);
    expect(questions).toEqual([
      'New password: ',
      'New password: ',
      'New password: ',
      'Repeat the password: ',
    ]);
  });

  it('asks again when the two entries differ', async () => {
    const lines: string[] = [];
    const { prompt } = scripted([
      'first-long-password',
      'other-long-password',
      'final-long-password',
      'final-long-password',
    ]);
    expect(await askNewPassword(prompt, (line) => lines.push(line))).toBe('final-long-password');
    expect(lines).toEqual(['The passwords do not match.']);
  });

  it('gives up after five attempts', async () => {
    const { prompt } = scripted(Array.from({ length: 5 }, () => 'short'));
    await expect(askNewPassword(prompt, () => undefined)).rejects.toBeInstanceOf(CliError);
  });
});

describe('readPasswordFromStream', () => {
  it('reads standard input without the final line break', async () => {
    expect(await readPasswordFromStream(Readable.from(['Kopi-tubruk', '-di-Makassar\n']))).toBe(
      'Kopi-tubruk-di-Makassar',
    );
  });

  it('refuses a weak password, since nobody can be asked again', async () => {
    await expect(readPasswordFromStream(Readable.from(['password123\n']))).rejects.toThrow(
      /too common/,
    );
  });
});

describe('seed password', () => {
  it('passes the password policy', () => {
    expect(checkPassword(SEED_PASSWORD)).toEqual([]);
  });
});

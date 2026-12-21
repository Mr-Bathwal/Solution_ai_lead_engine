import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { OWN_SECRETS, newSecrets } from '../src/ops/secrets.js';

describe('secrets:new', () => {
  test('makes only the missing secrets, long enough for every check, and never shows one already set', () => {
    const env = { HOLDOUT_SALT: 'already-the-production-salt', CONTACT_KEY_SECRET: '  ' };
    const out = newSecrets(env);
    assert.deepEqual(out.kept, ['HOLDOUT_SALT']);
    assert.equal(out.made.length, OWN_SECRETS.length - 1, 'a blank value counts as missing');
    assert.ok(!out.lines.join('\n').includes('already-the-production-salt'));
    for (const name of out.made) {
      const line = out.lines.find((l) => l.startsWith(`${name}=`));
      const value = line.slice(name.length + 1);
      assert.ok(value.length >= 32, `${name} is at least 32 characters`);
      assert.match(value, /^[A-Za-z0-9_-]+$/, `${name} needs no quoting in .env or a shell`);
    }
  });

  test('two runs never give the same value', () => {
    const a = newSecrets({}).lines.filter((l) => !l.startsWith('#'));
    const b = newSecrets({}).lines.filter((l) => !l.startsWith('#'));
    assert.equal(a.length, OWN_SECRETS.length);
    for (let i = 0; i < a.length; i += 1) assert.notEqual(a[i], b[i]);
  });

  test('Parameter Store lines never overwrite, and odd prefixes or regions are refused', () => {
    // a laptop's development values say nothing about what is stored: AWS refuses the ones already there
    const dev = Object.fromEntries(OWN_SECRETS.map((s) => [s.name, 'a-development-value']));
    const lines = newSecrets(dev, { ssm: '/leadengine/prod', region: 'ap-south-1' }).lines.filter((l) => !l.startsWith('#'));
    assert.equal(lines.length, OWN_SECRETS.length);
    assert.ok(!lines.join('\n').includes('a-development-value'));
    for (const l of lines) {
      assert.match(l, /^aws ssm put-parameter --region ap-south-1 --type SecureString --name '\/leadengine\/prod\/[A-Z_]+' --value '[A-Za-z0-9_-]+'$/);
      assert.ok(!l.includes('--overwrite'));
    }
    assert.throws(() => newSecrets({}, { ssm: 'leadengine/prod' }), /prefix/);
    assert.throws(() => newSecrets({}, { ssm: '/leadengine/prod/' }), /prefix/);
    assert.throws(() => newSecrets({}, { ssm: "/x'; rm -rf /" }), /prefix/);
    assert.throws(() => newSecrets({}, { ssm: '/leadengine/prod', region: 'ap-south-1; ls' }), /region/);
    assert.throws(() => newSecrets({}, { ssm: 'C:/Program Files/Git/leadengine/prod' }), /MSYS_NO_PATHCONV/, 'Git Bash rewrote it');
  });
});

import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { artifactKey, differences, type JsonObject, readSettings, redact, render, serialize, sha256Hex, targetOf } from '../scripts/cfn-template';
import appTemplate from './fixtures/app-template.json';

const root = join(import.meta.dir, '..');
const scratch = mkdtempSync(join(tmpdir(), 'cfn-template-test-'));
afterAll(() => { rmSync(scratch, { recursive: true, force: true }); });

/** Made-up account hashes; the first two are the allowlist of the fixture. */
const HASH = `fakeHashOne-${'0'.repeat(31)}`;
const HASHES = `${HASH},fakeHashTwo_${'0'.repeat(31)}`;
const OTHER_HASH = `fakeHashNew-${'0'.repeat(31)}`;
const ENV = {
    AWS_DEPLOYMENT_BUCKET_NAME: 'caldav-mcp-artifacts-example', AWS_EXECUTION_ROLE_ARN: 'arn:aws:iam::111122223333:role/caldav-mcp-prod-execution',
    AUTH_KEYRING_PARAMETER: '/caldav-mcp/prod/auth-keyring', ALLOWED_APPLE_ID_HASHES: HASHES,
};
const settings = readSettings(ENV);
const SHA = 'a'.repeat(64);

test('a render matches the full application template, without a published version or exports', () => {
    const template = render(settings, artifactKey(SHA));
    expect(template).toEqual(appTemplate);
    expect(serialize(template)).not.toContain('<<');
});

test('the settings reach the function', () => {
    const template = render(readSettings({ ...ENV, ALLOWED_APPLE_ID_HASHES: OTHER_HASH }), 'key');
    expect(template.Resources.ApiLambdaFunction).toMatchObject({ Properties: { Role: ENV.AWS_EXECUTION_ROLE_ARN } });
    expect((template.Resources.ApiLambdaFunction as { Properties: JsonObject }).Properties.Environment).toEqual({ Variables: {
        PUBLIC_BASE_URL: { 'Fn::ImportValue': 'caldav-mcp-prod-public-origin' }, AUTH_KEYRING_PARAMETER: ENV.AUTH_KEYRING_PARAMETER, ALLOWED_APPLE_ID_HASHES: OTHER_HASH,
        CREDENTIAL_TABLE_NAME: { Ref: 'CredentialTable' }, DOWNLOAD_BUCKET_NAME: { 'Fn::ImportValue': 'caldav-mcp-prod-download-bucket' },
    } });
});

const malformed = [HASH.slice(1), `${HASH}0`, `${HASH},`, `,${HASH}`, `${HASH}, ${HASH}`, ` ${HASH}`, `${HASH}\n`, `${HASH};${HASH}`, `${HASH.slice(1)}+`];

test('a malformed allowlist is refused, with or without placeholders, and the error does not show it', () => {
    for (const value of malformed) {
        for (const placeholders of [false, true]) {
            let message = 'accepted';
            try { readSettings({ ...ENV, ALLOWED_APPLE_ID_HASHES: value }, placeholders); } catch (error) { message = String(error); }
            expect(message).toStartWith('Error: ALLOWED_APPLE_ID_HASHES must be');
            expect(message).not.toContain('fakeHash');
            expect(message).not.toContain(HASH.slice(1));
        }
    }
});

test('a template with an empty, malformed or missing allowlist is no deployment target', () => {
    for (const value of ['', undefined, [HASH], ...malformed]) {
        const template = render(settings, 'key');
        const { Properties: { Environment: environment } } = template.Resources.ApiLambdaFunction as { Properties: { Environment: { Variables: JsonObject } } };
        environment.Variables.ALLOWED_APPLE_ID_HASHES = value;
        expect(() => targetOf(template)).toThrow(/^the template's ALLOWED_APPLE_ID_HASHES is empty or malformed, which would lock everyone out$/u);
    }
});

test('redaction hides exactly the standalone 43-character tokens', () => {
    expect(redact(`x.ALLOWED_APPLE_ID_HASHES: live "${HASHES}", rendered (absent)`)).toBe('x.ALLOWED_APPLE_ID_HASHES: live "<redacted>,<redacted>", rendered (absent)');
    expect(redact(HASH)).toBe('<redacted>');
    for (const kept of [`ApiLambdaVersion${'a'.repeat(43)}`, HASH.slice(1), `${HASH}0`, SHA, ENV.AWS_EXECUTION_ROLE_ARN]) { expect(redact(`${kept}: live`)).toBe(`${kept}: live`); }
});

test('wrong settings are refused, with or without placeholders; missing ones only without', () => {
    for (const [name, value, message] of [
        ['AWS_EXECUTION_ROLE_ARN', 'arn:aws:iam::111122223333:role/other', 'AWS_EXECUTION_ROLE_ARN'], ['AUTH_KEYRING_PARAMETER', '/other', 'keyring'],
    ] as const) {
        for (const placeholders of [false, true]) { expect(() => readSettings({ ...ENV, [name]: value }, placeholders)).toThrow(message); }
    }
    for (const name of ['AWS_DEPLOYMENT_BUCKET_NAME', 'AWS_EXECUTION_ROLE_ARN', 'AUTH_KEYRING_PARAMETER', 'ALLOWED_APPLE_ID_HASHES']) {
        // GitHub passes a missing variable as an empty string.
        expect(() => readSettings({ ...ENV, [name]: '' })).toThrow(`${name} is not set`);
        const template = render(readSettings({ ...ENV, [name]: '' }, true), 'key');
        expect(() => targetOf(template)).toThrow();
    }
    expect(targetOf(render(settings, 'key'))).toEqual({ bucket: ENV.AWS_DEPLOYMENT_BUCKET_NAME, key: 'key', account: '111122223333' });
});

test('the code location is exactly a bucket and a key', () => {
    for (const code of [{ S3ObjectVersion: 'v1' }, { ZipFile: 'x' }, { S3Key: undefined }]) {
        const template = render(settings, 'key');
        const { Properties: properties } = template.Resources.ApiLambdaFunction as { Properties: JsonObject };
        properties.Code = { ...properties.Code as JsonObject, ...code };
        expect(() => targetOf(template)).toThrow('exactly S3Bucket and S3Key');
    }
});

test('the comparison reports each difference with its path and ignores object key order', () => {
    const live = { Properties: { TableName: 'other', KeySchema: [{ AttributeName: 'pk' }] }, Extra: { Type: 'AWS::SNS::Topic' } };
    const rendered = { Properties: { KeySchema: [{ AttributeName: 'sk' }], TableName: 'caldav-mcp-prod-state' }, DeletionPolicy: 'Retain' };
    expect(differences(live, rendered, 'Resources.CredentialTable')).toEqual([
        'Resources.CredentialTable.Properties.TableName: live "other", rendered "caldav-mcp-prod-state"',
        'Resources.CredentialTable.Properties.KeySchema[0].AttributeName: live "pk", rendered "sk"',
        'Resources.CredentialTable.Extra: live {"Type":"AWS::SNS::Topic"}, rendered (absent)',
        'Resources.CredentialTable.DeletionPolicy: live (absent), rendered "Retain"',
    ]);
    expect(differences({ a: 1, b: 2 }, { b: 2, a: 1 })).toEqual([]);
});

const run = (script: string, args: string[], env: Record<string, string>) => {
    const result = Bun.spawnSync([process.execPath, '--no-install', join(root, 'scripts', script), ...args], { cwd: scratch, env });
    return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
};

test('the render command names the zip by its digest and writes the template; placeholders need the flag', () => {
    const zip = join(scratch, 'function.zip');
    const out = join(scratch, 'template.json');
    writeFileSync(zip, 'zip bytes');
    expect(run('cfn-template.ts', ['--zip', zip, '--out', out], ENV)).toMatchObject({ code: 0, err: '' });
    expect(readFileSync(out, 'utf8')).toBe(serialize(render(settings, artifactKey(sha256Hex('zip bytes')))));
    expect(run('cfn-template.ts', ['--zip', zip, '--out', out], {})).toMatchObject({ code: 1, err: 'cfn-template: AWS_DEPLOYMENT_BUCKET_NAME is not set\n' });
    expect(run('cfn-template.ts', ['--zip', zip, '--out', out, '--allow-placeholders'], {}).code).toBe(0);
});

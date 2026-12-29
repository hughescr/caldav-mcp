/**
 * Renders infra/app.yml into the CloudFormation template of the application stack.
 *
 *   bun scripts/cfn-template.ts --out FILE [--zip FILE] [--allow-placeholders]
 *
 * Settings come from the environment (the GitHub repository variables of the same names):
 * AWS_DEPLOYMENT_BUCKET_NAME, AWS_EXECUTION_ROLE_ARN, AUTH_KEYRING_PARAMETER and
 * ALLOWED_APPLE_ID_HASHES.
 * With --allow-placeholders a missing setting gets a value that scripts/cfn-deploy.ts
 * refuses, so that a pull request without repository variables can still render and lint.
 *
 * A template rendered with the real settings holds the allowlist. This repository is public,
 * and so are its CI artifacts and logs: never publish such a template.
 *
 * Uses only Bun and Node built-ins: the deploy job runs without installed packages.
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

/** The application stack, which must exist already. */
export const STACK_NAME = 'caldav-mcp-prod';
/** The region of the application stack. */
export const REGION = 'us-west-2';
/** The stack's own tags. CloudFormation copies them to every taggable resource, the table included. */
export const STACK_TAGS: Readonly<Record<string, string>> = { Project: 'caldav-mcp', STAGE: 'prod' };
/** The logical id of the Lambda function. */
export const FUNCTION_ID = 'ApiLambdaFunction';
/** The zip that `bun run build` writes. */
export const DEFAULT_ZIP = 'dist/function.zip';
const AUTH_KEYRING_PARAMETER = '/caldav-mcp/prod/auth-keyring';
/** One or more account hashes from `bun run apple-id-hash`: an empty list would lock everyone out. */
const ALLOWLIST = /^[A-Za-z0-9_-]{43}(,[A-Za-z0-9_-]{43})*$/u;
/** Inside the only prefix that the CI role may read and write (GitHubDeployRole in infra/bootstrap.yml). */
const ARTIFACT_PREFIX = 'serverless/caldav-mcp/prod/sha256/';
const PLACEHOLDER_BUCKET = 'caldav-mcp-artifacts-unconfigured';
const PLACEHOLDER_ACCOUNT = '000000000000';
const ROLE_ARN = /^arn:aws:iam::(\d{12}):role\/caldav-mcp-prod-execution$/u;

/** A JSON object of unknown content. */
export type JsonObject = { [key: string]: unknown };
/** The parts of a CloudFormation template that these scripts use. */
export interface Template extends JsonObject { Description: string; Resources: Record<string, JsonObject>; Outputs: Record<string, JsonObject> }
/** The checked deployment settings. */
export interface Settings { bucket: string; roleArn: string; keyringParameter: string; allowlist: string }

/** Whether a JSON value is an object, not an array or null. */
export const isObject = (value: unknown): value is JsonObject => typeof value === 'object' && value !== null && !Array.isArray(value);
/**
 * Every path at which two JSON values differ. The order of object keys does not matter. The
 * lines hold the values, and so possibly account hashes: print them only through `redact`.
 */
export function differences(live: unknown, rendered: unknown, path = ''): string[] {
    if (Array.isArray(live) && Array.isArray(rendered) && live.length === rendered.length) {
        return live.flatMap((value, index) => differences(value, rendered[index], `${path}[${index}]`));
    }
    if (isObject(live) && isObject(rendered)) {
        return [...new Set([...Object.keys(live), ...Object.keys(rendered)])].flatMap(key => differences(live[key], rendered[key], path ? `${path}.${key}` : key));
    }
    return Object.is(live, rendered) ? [] : [`${path}: live ${JSON.stringify(live) ?? '(absent)'}, rendered ${JSON.stringify(rendered) ?? '(absent)'}`];
}
/** The sha256 of the data in lower-case hexadecimal digits. */
export const sha256Hex = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex');
/** The S3 key of the zip whose bytes have this sha256. */
export const artifactKey = (sha256: string): string => `${ARTIFACT_PREFIX}${sha256}.zip`;
/**
 * Hides every account hash in a line of output, because CI logs are public: a base64url token of
 * exactly 43 characters. A longer token, such as the logical id of a published version, stays.
 */
export const redact = (line: string): string => line.replaceAll(/(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/gu, '<redacted>');

/** Reads and checks the deployment settings. */
export function readSettings(env: Readonly<Record<string, string | undefined>>, allowPlaceholders = false): Settings {
    const required = (name: string, placeholder: string): string => {
        const value = env[name];
        if (value) { return value; }
        if (allowPlaceholders) { return placeholder; }
        throw new Error(`${name} is not set`);
    };
    const settings: Settings = {
        bucket: required('AWS_DEPLOYMENT_BUCKET_NAME', PLACEHOLDER_BUCKET),
        roleArn: required('AWS_EXECUTION_ROLE_ARN', `arn:aws:iam::${PLACEHOLDER_ACCOUNT}:role/caldav-mcp-prod-execution`),
        keyringParameter: required('AUTH_KEYRING_PARAMETER', ''),
        allowlist: required('ALLOWED_APPLE_ID_HASHES', ''),
    };
    if (!ROLE_ARN.test(settings.roleArn)) { throw new Error('AWS_EXECUTION_ROLE_ARN is not the ARN of the role caldav-mcp-prod-execution'); }
    if (settings.keyringParameter !== AUTH_KEYRING_PARAMETER && settings.keyringParameter !== '') { throw new Error('Unexpected auth keyring parameter name'); }
    // The message leaves the value out, because CI logs are public.
    if (!ALLOWLIST.test(settings.allowlist) && settings.allowlist !== '') { throw new Error('ALLOWED_APPLE_ID_HASHES must be a comma-separated list, without spaces, of account hashes from `bun run apple-id-hash`'); }
    return settings;
}

/** The template that runs the code at `key` in the artifact bucket. */
export function render(settings: Settings, key: string): Template {
    const values: Record<string, string> = {
        ArtifactBucket: settings.bucket,
        ArtifactKey: key,
        ExecutionRoleArn: settings.roleArn,
        AuthKeyringParameter: settings.keyringParameter,
        AllowedAppleIdHashes: settings.allowlist,
    };
    const fill = (value: unknown): unknown => {
        if (Array.isArray(value)) { return value.map(fill); }
        if (isObject(value)) { return Object.fromEntries(Object.entries(value).map(([name, inner]) => [name, fill(inner)])); }
        const name = typeof value === 'string' ? /^<<(.*)>>$/u.exec(value)?.[1] : undefined;
        if (name === undefined) { return value; }
        const replacement = values[name];
        if (replacement === undefined) { throw new Error(`infra/app.yml uses the unknown placeholder <<${name}>>`); }
        return replacement;
    };
    return fill(Bun.YAML.parse(readFileSync(join(import.meta.dir, '..', 'infra', 'app.yml'), 'utf8'))) as Template;
}

/** The artifact location and account of a template; refuses unexpected or placeholder settings. */
export function targetOf(template: JsonObject): { bucket: string; key: string; account: string } {
    const at = (value: unknown, ...path: string[]): unknown => path.reduce((inner, name) => isObject(inner) ? inner[name] : undefined, value);
    const properties = at(template, 'Resources', FUNCTION_ID, 'Properties');
    const code = at(properties, 'Code');
    // Nothing else, above all no S3ObjectVersion: the key names the bytes, and a version could select others.
    const { S3Bucket: bucket, S3Key: key, ...others } = isObject(code) ? code : {};
    if (typeof bucket !== 'string' || typeof key !== 'string' || Object.keys(others).length > 0) { throw new Error(`the Code of the template's ${FUNCTION_ID} must be exactly S3Bucket and S3Key`); }
    const account = ROLE_ARN.exec(String(at(properties, 'Role')))?.[1];
    if (account === undefined || account === PLACEHOLDER_ACCOUNT || bucket === PLACEHOLDER_BUCKET) { throw new Error('the template was rendered without the real deployment settings'); }
    if (at(properties, 'Environment', 'Variables', 'AUTH_KEYRING_PARAMETER') !== AUTH_KEYRING_PARAMETER) { throw new Error('Unexpected auth keyring parameter name'); }
    const allowlist = at(properties, 'Environment', 'Variables', 'ALLOWED_APPLE_ID_HASHES');
    if (typeof allowlist !== 'string' || !ALLOWLIST.test(allowlist)) { throw new Error('the template\'s ALLOWED_APPLE_ID_HASHES is empty or malformed, which would lock everyone out'); }
    return { bucket, key, account };
}

/** The exact text of a template that is written to a file or sent to CloudFormation. */
export const serialize = (template: Template): string => `${JSON.stringify(template, null, 2)}\n`;

if (import.meta.main) {
    try {
        const { values } = parseArgs({ options: { out: { type: 'string' }, zip: { type: 'string', default: DEFAULT_ZIP }, 'allow-placeholders': { type: 'boolean', default: false } } });
        if (!values.out) { throw new Error('--out FILE is required'); }
        const text = serialize(render(readSettings(process.env, values['allow-placeholders']), artifactKey(sha256Hex(readFileSync(values.zip)))));
        writeFileSync(values.out, text);
        process.stdout.write(`Rendered ${values.out}: sha256 ${sha256Hex(text)}\n`);
    } catch (error) {
        process.stderr.write(`cfn-template: ${error instanceof Error ? error.message : String(error)}\n`);
        process.exitCode = 1;
    }
}

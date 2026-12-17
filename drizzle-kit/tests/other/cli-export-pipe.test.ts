import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';

const binPath = resolve(process.cwd(), 'dist', 'bin.js');
const skipDistTests = process.env.DRIZZLE_KIT_SKIP_DIST_TESTS === '1';
const missingDist = !existsSync(binPath);
const skipForMissingDist = !skipDistTests && missingDist;

if (skipForMissingDist && !process.env.CI) {
	// eslint-disable-next-line no-console
	console.warn(
		`[export-pipe] skipping: dist/bin.js is not built. `
			+ `Run \`pnpm --filter drizzle-kit build\` to enable this regression test, `
			+ `or set DRIZZLE_KIT_SKIP_DIST_TESTS=1 to silence this warning.`,
	);
}

type CliResult = { stdout: string; stderr: string; code: number | null };

const runCli = (args: string[], slowConsumer: boolean): Promise<CliResult> => {
	return new Promise((resolvePromise) => {
		const child = spawn(process.execPath, [binPath, ...args], {
			cwd: process.cwd(),
			stdio: ['ignore', 'pipe', 'pipe'],
			// `pnpm test` sets this prefix to resolve the CLI unit-test fixtures; the schema paths here are explicit.
			env: { ...process.env, TEST_CONFIG_PATH_PREFIX: '' },
		});
		const stdoutChunks: Buffer[] = [];
		const stderrChunks: Buffer[] = [];
		let resumeTimer: ReturnType<typeof setTimeout> | undefined;

		if (slowConsumer) {
			// Pause the reader after the first chunk so the CLI cannot flush a large output to the pipe at once.
			child.stdout.once('data', (chunk: Buffer) => {
				stdoutChunks.push(chunk);
				child.stdout.pause();
				resumeTimer = setTimeout(() => {
					child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
					child.stdout.resume();
				}, 250);
			});
		} else {
			child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
		}
		child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
		child.on('close', (code) => {
			if (resumeTimer) clearTimeout(resumeTimer);
			resolvePromise({
				stdout: Buffer.concat(stdoutChunks).toString('utf8'),
				stderr: Buffer.concat(stderrChunks).toString('utf8'),
				code,
			});
		});
	});
};

describe('drizzle-kit export pipe output', () => {
	let tmpDir: string;
	let schemaPath: string;

	beforeAll(() => {
		if (skipForMissingDist && process.env.CI) {
			throw new Error(
				`export-pipe regression requires a built dist/bin.js. Run \`pnpm --filter drizzle-kit build\` first.`,
			);
		}
		mkdirSync('tests/tmp', { recursive: true });
		tmpDir = mkdtempSync('tests/tmp/dk-export-pipe-');
		schemaPath = join(tmpDir, 'schema.ts');
		let schema = 'import { pgTable, text } from "drizzle-orm/pg-core";\n';
		for (let i = 0; i < 2000; i++) {
			schema +=
				`export const t${i} = pgTable("a_table_with_a_long_name_${i}", { id: text().primaryKey(), value: text().notNull(), other: text().notNull() });\n`;
		}
		writeFileSync(schemaPath, schema);
	});

	afterAll(() => {
		if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
	});

	test.skipIf(skipDistTests || skipForMissingDist)(
		'export --sql is not truncated when stdout is a slow pipe and exits 0',
		async () => {
			const args = ['export', '--sql', '--dialect', 'postgresql', '--schema', schemaPath];
			const redirected = await runCli(args, false);
			const piped = await runCli(args, true);

			expect(redirected.stderr).toBe('');
			expect(piped.stderr).toBe('');
			expect(redirected.code).toBe(0);
			expect(piped.code).toBe(0);
			expect(Buffer.byteLength(redirected.stdout)).toBeGreaterThan(131_072);
			expect(Buffer.byteLength(piped.stdout)).toBe(Buffer.byteLength(redirected.stdout));
			expect(piped.stdout).toBe(redirected.stdout);
		},
		30_000,
	);

	test.skipIf(skipDistTests || skipForMissingDist)(
		'export still exits non-zero when the schema is missing',
		async () => {
			const result = await runCli(
				['export', '--sql', '--dialect', 'postgresql', '--schema', join(tmpDir, 'missing.ts')],
				false,
			);

			expect(result.code).toBe(1);
			expect(result.stdout).toBe('');
			expect(result.stderr).toMatch(/No schema files found/);
		},
		30_000,
	);
});
